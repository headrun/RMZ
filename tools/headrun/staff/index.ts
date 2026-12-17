import { timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import type { Authority } from '@rmz/contracts/core';
import { domain } from '@rmz/contracts/identity-and-tenancy';
import { withScope } from '../../../packages/db-core/src/index.ts';
import { pilotCsrf, type PilotAuthOptions, type registerPilotAuth } from '../auth/index.ts';
import { adminScope, type MemberIdentity } from '../auth/store.ts';
import { isCompanyRecipient } from '../edge/otp.ts';
import { grants } from '../runtime/grants.ts';
import { staffCommand, staffResult, staffRoster, staffSlots, type StaffCommand } from './contracts.ts';
import { dutiesConflict, eligibleMembers, latestChanges, type StaffChange } from './registry.ts';

export { activeStaff, activeStaffAtWriter, activeStaffByPrincipal, staffDirectory, type StaffDuty } from './registry.ts';

type Auth = Pick<ReturnType<typeof registerPilotAuth>, 'current' | 'verifyStepUp'>;
type Directory = Awaited<ReturnType<MemberIdentity['directory']>>;
const path = '/_auth/admin/staff';
const grant = 'pilot-site-admin-headrun';
const uuid = z.uuid().lowercase();
const hour = 3_600_000;

class Refusal extends Error {
  constructor(readonly status: 400 | 401 | 403 | 404 | 409) { super('Staff request refused'); }
}

async function authorize(request: FastifyRequest, auth: Auth, secret: string) {
  const sessionId = request.headers['x-rmz-session-id'];
  if (!uuid.safeParse(sessionId).success) throw new Refusal(401);
  const session = await auth.current(request, 'admin', false);
  if (!session || session.sessionId !== sessionId) throw new Refusal(401);
  const csrf = request.headers['x-csrf-token'];
  const actor = adminScope(session);
  const siteAdmin = grants(session).find(row => row.authority.grantId === grant);
  if (session.portal !== 'admin' || !session.mfaVerified || session.role !== 'site-admin' ||
      session.tenant !== 'headrun' || session.campus !== 'headrun-pilot' || session.principal !== 'pilot-administrator' ||
      !siteAdmin?.sessionActive || !siteAdmin.grantActive || siteAdmin.level !== 3 ||
      siteAdmin.authority.principal !== session.principal || siteAdmin.authority.role !== session.role ||
      siteAdmin.authority.resource !== session.tenant ||
      !siteAdmin.authority.permissions.includes(domain.operations.assignOperatorDuty.permission) ||
      request.headers['x-rmz-grant-id'] !== grant || typeof csrf !== 'string' || !/^[\w-]{43}$/.test(csrf) ||
      !timingSafeEqual(Buffer.from(csrf), Buffer.from(pilotCsrf(secret, session))) ||
      !actor || actor.sessionId !== sessionId || actor.role !== session.role || actor.resource !== session.portal ||
      actor.tenant !== session.tenant || actor.campus !== session.campus || actor.grantVersion !== 1 || actor.shiftId ||
      !/^[0-9a-f]{64}$/.test(actor.principal) || !/^[0-9a-f]{64}$/.test(actor.grantId)) throw new Refusal(403);
  return actor;
}

// Serialize revisions on the same invitation lock as replacement sign-in,
// logout and disablement. The restricted runtime also has an INSERT policy
// checking this exact MFA session and account revision at the writer.
async function asAdmin<T>(options: PilotAuthOptions, actor: Authority, signal: AbortSignal,
  work: (db: PoolClient) => Promise<T>) {
  signal.throwIfAborted();
  return withScope(options.pool, actor, async db => {
    await db.query(`SELECT set_config('pilot.session_lookup','',true),
      pg_advisory_xact_lock(hashtextextended($1,0))`, [actor.principal]);
    const active = await db.query(`SELECT 1 FROM pilot_auth.sessions s
      JOIN pilot_auth.accounts a USING (tenant,campus,subject,revision)
      WHERE s.session_id=$1 AND s.principal='pilot-administrator' AND s.binding=$2 AND s.subject=$3
        AND s.portal='admin' AND s.role_name='site-admin' AND s.mfa_verified AND NOT s.revoked AND NOT a.disabled
        AND s.expires_at > clock_timestamp() AND s.idle_until > clock_timestamp()
      FOR UPDATE OF s,a`, [actor.sessionId, actor.grantId, actor.principal]);
    if (active.rowCount !== 1) throw new Refusal(401);
    signal.throwIfAborted();
    const result = await work(db);
    signal.throwIfAborted();
    return result;
  });
}

async function roster(db: PoolClient, directory: Directory) {
  const { rows, now } = await latestChanges(db);
  const members = eligibleMembers(directory, now).map(({ employmentId }) => ({
    employmentId, displayName: 'Employee ' + employmentId.slice(0, 8).toUpperCase(),
  }));
  const slots = staffSlots.map(slot => {
    const row = rows.find(item => item.slot_id === slot.slotId);
    if (!row) return { ...slot, revision: 0 };
    // Keep a departure or a scheduled shift visible for explicit revocation.
    return {
      ...slot, revision: row.revision, lastOperationId: row.operation_id,
      ...(!row.revoked && row.ends_at.getTime() > now && { assignment: {
        employmentId: row.employee_ref, startsAt: row.starts_at.toISOString(), endsAt: row.ends_at.toISOString(),
      } }),
    };
  });
  return staffRoster.parse({ members, slots });
}

async function receipt(db: PoolClient, operationId: string) {
  const { rows: [row] } = await db.query<Pick<StaffChange, 'slot_id' | 'revision' | 'revoked'>>(`
    SELECT slot_id,revision,revoked FROM pilot_auth.staff_assignments WHERE operation_id=$1`, [operationId]);
  return row && staffResult.parse({
    ok: true, operationId, slotId: row.slot_id, revision: row.revision, action: row.revoked ? 'REVOKE' : 'ASSIGN',
  });
}

async function change(db: PoolClient, actor: Authority, command: StaffCommand, directory: Directory) {
  const { action, operationId, slotId, expectedRevision } = command;
  const slot = staffSlots.find(s => s.slotId === slotId);
  if (!slot) throw new Refusal(400);
  const { rows, now } = await latestChanges(db);
  const previous = rows.find(row => row.slot_id === slotId);
  if ((previous?.revision ?? 0) !== expectedRevision || await receipt(db, operationId)) throw new Refusal(409);
  let employmentId: string;
  let principal: string;
  let startsAt: Date;
  let endsAt: Date;
  if (action === 'REVOKE') {
    if (!previous || previous.revoked || previous.ends_at.getTime() <= now) throw new Refusal(409);
    employmentId = previous.employee_ref;
    principal = previous.employee_principal;
    startsAt = previous.starts_at;
    endsAt = previous.ends_at;
  } else {
    startsAt = new Date(command.startsAt);
    endsAt = new Date(command.endsAt);
    if (startsAt.getTime() < now - 300_000 || startsAt.getTime() > now + 7 * 24 * hour ||
        endsAt.getTime() <= now) throw new Refusal(400);
    const member = eligibleMembers(directory, now).find(item => item.employmentId === command.employmentId);
    if (!member || (member.grantEndsAtMs ?? Infinity) < endsAt.getTime()) throw new Refusal(403);
    ({ employmentId, principal } = member);
    // A slot may be scheduled only after release. The writer and all readers
    // use the same rules for overlapping shifts held by one employee.
    if (rows.some(row => !row.revoked && row.ends_at.getTime() > now && (row.slot_id === slotId ||
      startsAt < row.ends_at && endsAt > row.starts_at && dutiesConflict({ slotId, principal, employmentId },
        { slotId: row.slot_id, principal: row.employee_principal, employmentId: row.employee_ref })))) throw new Refusal(409);
  }
  const revision = expectedRevision + 1;
  await db.query(`INSERT INTO pilot_auth.staff_assignments
    (slot_id,revision,portal,role_name,resource,employee_ref,employee_principal,
      starts_at,ends_at,revoked,operation_id,admin_session_id)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
  [slotId, revision, slot.portal, slot.role, slot.resource, employmentId, principal,
    startsAt, endsAt, action === 'REVOKE', operationId, actor.sessionId]);
  return staffResult.parse({ ok: true, operationId, action, slotId, revision });
}

/** Private host endpoints. No identity, portal or eligibility comes from a client-side selector. */
export function registerStaffRoutes(app: FastifyInstance, auth: Auth, options: PilotAuthOptions) {
  const members = options.identity.members;
  if (!members || options.memberDomain !== 'headrun.com' || options.staffEnabled !== true) return;
  const origin = options.origin ?? 'https://rmz.headrun.ai';
  const administrativeAddresses = [options.email.trim().toLowerCase(), options.firstAdministratorEmail]
    .filter(isCompanyRecipient);
  async function candidates(signal: AbortSignal) {
    const excluded = new Set<string>();
    for (const address of administrativeAddresses) {
      const employee = await members!.findEmploymentIdForDuty(address, signal);
      if (employee) excluded.add(employee);
    }
    return (await members!.directory(signal)).filter(item => !excluded.has(item.employmentId) &&
      item.principal !== options.identity.nominee?.principal);
  }
  app.register(async routes => {
    routes.addHook('onRequest', async (request, reply) => {
      reply.header('cache-control', 'private, no-store').header('x-content-type-options', 'nosniff');
      if (request.url.includes('?')) throw new Refusal(400);
      const site = request.headers['sec-fetch-site'];
      const media = request.headers['content-type']?.split(';')[0].trim().toLowerCase();
      if (site && site !== 'same-origin' || request.headers.origin && request.headers.origin !== origin ||
          request.method === 'POST' && (request.headers.origin !== origin || media !== 'application/json'))
        throw new Refusal(403);
    });
    routes.setErrorHandler((error, _request, reply) => {
      const code = (error as { statusCode?: number }).statusCode;
      const status = error instanceof Refusal ? error.status : code === 400 || code === 413 || code === 415 ? code : 503;
      return reply.code(status).send({ ok: false });
    });
    routes.get(path, async request => {
      const signal = AbortSignal.timeout(15_000);
      const actor = await authorize(request, auth, options.secret);
      const directory = await candidates(signal);
      return asAdmin(options, actor, signal, db => roster(db, directory));
    });
    routes.get<{ Params: { operationId: string } }>(path + '/:operationId', async request => {
      const signal = AbortSignal.timeout(15_000);
      const actor = await authorize(request, auth, options.secret);
      const operation = uuid.safeParse(request.params.operationId);
      if (!operation.success) throw new Refusal(400);
      const result = await asAdmin(options, actor, signal, db => receipt(db, operation.data));
      if (!result) throw new Refusal(404);
      return result;
    });
    routes.post(path, { bodyLimit: 2_048 }, async request => {
      const signal = AbortSignal.timeout(15_000);
      const actor = await authorize(request, auth, options.secret);
      const command = staffCommand.safeParse(request.body);
      if (!command.success) throw new Refusal(400);
      if (!await auth.verifyStepUp(request, 'admin', command.data.totp, signal)) throw new Refusal(403);
      const directory = command.data.action === 'ASSIGN' ? await candidates(signal) : [];
      return asAdmin(options, actor, signal, db => change(db, actor, command.data, directory));
    });
  });
}
