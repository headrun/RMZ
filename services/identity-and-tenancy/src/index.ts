import { randomUUID } from 'node:crypto';
import type { Output } from '@rmz/contracts';
import { authority, envelope, version as schemaVersion } from '@rmz/contracts/core';
import { domain } from '@rmz/contracts/identity-and-tenancy';
import { definePostgresService, defineService, ServiceError, type DurableContext, type PersistenceOptions, type Context, type GatewayCall, type Handlers } from '@rmz/service-runtime';
import type { Controls, PasswordCheck } from './authority.ts';
import { postgresAdapters } from './postgres.ts';
import { checkImportPolicy, enrolment } from './enrolment.ts';
import { checkImportDispatch, identityOutcomeKey } from './import-recovery.ts';
import { privacy } from './privacy.ts';
import { check, createState, grantView, iso, key, page, same, scope, version, type Options, type Site } from './state.ts';

export { createAdminPasswordVerifier } from './authority.ts';
export type { EmployeeResourceEntitlement, EmployeeResourceGrant, EmployeeResourceSource, Employment } from './resources.ts';
export { isVisitorGrant, type Visitor, type VisitorActive, type VisitorAssignment, type VisitorEvidence, type VisitorGrant } from './visitor.ts';
export type { ActiveParking, VisitorEligibility, VisitorService } from './visitor-services.ts';
export type { Options, SessionCompletion } from './state.ts';

type Departure = Output<'getEmployeeDeparture'>;
type Outcome = Output<'getIdentityOperation'>;
type Audit = Site & { actor: string; operation: string; correlationId: string; at: string; ok: boolean };

export function createService(options: Options = {}, state?: DurableContext, controls?: Controls) {
  const store = createState(options, state, controls);
  const { engine, active, clock, members, sessions, subjects } = store;
  const employees = enrolment(store);
  const data = privacy(store);
  const departures = store.map<Departure>('departures');
  const receipts = store.map<string>('departureReceipts');
  const outcomes = store.map<Map<string, Outcome>>('outcomes');
  const events = state?.list<typeof envelope._output>('events') ?? [];
  const audit = state?.list<Audit>('audit') ?? [];

  function emit(c: Context, principalId: string, subject: string, revision: number, offboard = false) {
    const type = offboard ? 'identity.employee.offboarded' : 'identity.grant.revoked';
    const payload = offboard ? { employmentId: subject, principalId } : { grantId: subject, principalId };
    const event = envelope.parse({
      specversion: '1.0', schemaversion: schemaVersion, id: randomUUID(), source: '/services/' + domain.name, type,
      subject, time: iso(clock()), datacontenttype: 'application/json', tenantid: c.tenant, campusid: c.campus,
      entityversion: revision, correlationid: c.correlationId, causationid: c.operationId,
      data: domain.emits[type].parse(payload),
    });
    events.push(event);
    state?.publish(event, store.digest(key(c, type, subject, String(revision))));
  }
  function member(c: Context, id: string) {
    const item = members.get(key(c, id));
    check(item && item.uid !== c.authority.principal);
    return item;
  }
  function revokeGuestChildren(c: Context, grantId: string) {
    for (const guest of store.visitIndex.values()) {
      if ((guest.baseGrantId !== grantId && guest.parentGrantId !== grantId) || !same(guest, c) || guest.revoked) continue;
      guest.revoked = true;
      emit(c, guest.uid, guest.grantId, (guest.version ?? 1) + 1);
    }
  }
  function revokeChildren(c: Context, grantId: string) {
    for (const child of store.resources.values()) {
      if (child.parentGrantId !== grantId || !same(child, c) || child.revoked) continue;
      child.revoked = true;
      emit(c, child.principal, child.grantId, child.version + 1);
    }
  }
  const handlers = {
    ...employees.handlers,
    ...data.handlers,
    async verifySignIn({ proof }, c) {
      if (proof.kind === 'OTP' || proof.kind === 'ADMIN') await engine.prepareChallenge(proof.challengeId);
      try {
        if (proof.kind === 'VISITOR') return data.exchange(c, proof.invitationId, proof.proof);
        const login = proof.kind === 'ADMIN' ? await engine.signInAdmin(proof, scope(c))
          : proof.kind === 'OTP' ? engine.signInWithOtp(proof, scope(c)) : engine.signInWithCode(proof, scope(c));
        if ('review' in login) return employees.reviewDomain(c, login.uid);
        return store.signedIn(c, login, proof.kind === 'ADMIN');
      } catch {
        throw new ServiceError('UNAUTHENTICATED');
      }
    },
    getIdentitySession(query, c) {
      const session = active(c);
      const { items, ...cursor } = page(store.bindings(session), query);
      const { uid, sessionId, version } = session;
      return { uid, sessionId, version, expiresAt: iso(session.visit?.until ?? engine.inspect(store.token(session)).expiresAt),
        grants: items.map(b => grantView(b.grant, b.record.authority.grantVersion)), ...cursor };
    },
    revokeIdentitySession({ id, expectedVersion }, c) {
      const session = active(c);
      check(id === session.sessionId);
      version(session, expectedVersion);
      engine.signOut(store.token(session));
      sessions.delete(id);
      return { sessionId: id, version: session.version + 1, bindings: 'PENDING' };
    },
    issueLoginCode({ id, expectedVersion }, c) {
      const session = active(c);
      const employee = member(c, id);
      check(!options.loginCodeEligible || options.loginCodeEligible(c.authority, employee.uid, id) === true);
      version(employee, expectedVersion);
      check(!departures.has(key(c, id)));
      try {
        const result = engine.issueLoginCode(store.token(session), { ...scope(c), uid: employee.uid });
        return { code: result.code, expiresAt: iso(result.expiresAt), version: ++employee.version };
      } catch {
        throw new ServiceError('FORBIDDEN');
      }
    },
    revokeGrant({ id, expectedVersion }, c) {
      const session = active(c);
      const guest = store.visitIndex.get(id);
      if (guest) {
        check(c.authority.role === 'site-admin' && same(c, guest) && !guest.revoked &&
          guest.uid !== c.authority.principal && subjects.get(key(c, guest.baseGrantId)) === guest.uid);
        check(expectedVersion === (guest.version ?? 1), 'VERSION_CONFLICT');
        guest.revoked = true;
        emit(c, guest.uid, id, expectedVersion + 1);
        revokeGuestChildren(c, id);
        return { grantId: id, version: expectedVersion + 1, localAccess: 'DENIED', legacyDenial: 'PENDING' };
      }
      const child = store.resources.get(id);
      if (child) {
        check(same(c, child) && child.principal !== c.authority.principal && !child.revoked &&
          subjects.get(key(c, child.parentGrantId)) === child.principal);
        version(child, expectedVersion);
        child.revoked = true;
        emit(c, child.principal, id, child.version + 1);
        return { grantId: id, version: child.version + 1, localAccess: 'DENIED', legacyDenial: 'PENDING' };
      }
      const uid = subjects.get(key(c, id));
      check(uid && uid !== c.authority.principal);
      const grant = engine.grantsFor(uid).find(g => g.grantId === id && g.tenantId === c.tenant && g.campusId === c.campus);
      check(grant && grant.role !== 'site-admin' && grant.role !== 'tenant-admin');
      check(c.authority.role === 'site-admin' || grant.role === 'employee');
      check(expectedVersion === 1, 'VERSION_CONFLICT');
      engine.revokeGrant(store.token(session), { uid, ...scope(c), role: grant.role, grantId: id });
      if (grant.role === 'visitor') revokeGuestChildren(c, id);
      if (grant.role === 'employee' && grant.resourceId) employees.retire(c, grant.resourceId);
      revokeChildren(c, id);
      emit(c, uid, id, 2);
      return { grantId: id, version: 2, localAccess: 'DENIED', legacyDenial: 'PENDING' };
    },
    offboardEmployee({ id, expectedVersion }, c) {
      const session = active(c);
      const employee = member(c, id);
      const { uid } = employee;
      version(employee, expectedVersion);
      check(!departures.has(key(c, id)), 'CONFLICT');
      const target = engine.grantsFor(uid).filter(g => g.tenantId === c.tenant && g.campusId === c.campus);
      // Operator duties are separately assigned and must not be silently terminated by a tenant.
      check(c.authority.role === 'site-admin' || target.every(g => g.role === 'employee'));
      const grant = target.find(g => g.role === 'employee' && g.resourceId === id);
      if (grant) {
        engine.revokeGrant(store.token(session), { uid, ...scope(c), role: 'employee' });
        revokeChildren(c, grant.grantId);
        emit(c, uid, grant.grantId, 2);
      }
      employees.retire(c, id);
      const departure: Departure = { employmentId: id, version: ++employee.version,
        localAccess: 'DENIED', legacyDenial: 'PENDING', cancellations: 'PENDING', inventoryRestoration: 'PENDING' };
      departures.set(key(c, id), departure);
      emit(c, uid, id, departure.version, true);
      return departure;
    },
    getEmployeeDeparture({ id }, c) {
      active(c);
      member(c, id);
      const departure = departures.get(key(c, id));
      check(departure, 'NOT_FOUND');
      return departure;
    },
    getIdentityOperation({ id }, c) {
      active(c);
      const byOperation = outcomes.get(identityOutcomeKey(c.authority, id));
      if (!byOperation) return { operationId: id, state: 'MISSING', version: 0 };
      // A status query carries no operation name. Never guess between different commands.
      check(byOperation.size === 1, 'CONFLICT');
      return byOperation.values().next().value;
    },
  } satisfies Handlers<typeof domain>;

  const service = defineService(domain, handlers);
  async function dispatch(call: GatewayCall): Promise<unknown> {
    check(call && call.tenant !== 'identity-vault' && call.campus !== 'identity-vault');
    if (state) check(call.tenant === state.actor.tenant && call.campus === state.actor.campus);
    const { tenant, campus, correlationId, operation, operationId } = call;
    const actor = authority.safeParse(call.authority);
    if (!actor.success || !Object.hasOwn(domain.operations, operation)) return service.dispatch(call);
    const context = { tenant, campus, authority: actor.data, operation };
    const op = domain.operations[operation as keyof typeof domain.operations];
    check(tenant === actor.data.tenant && campus === actor.data.campus && call.domain === domain.name);
    let ok = false;
    let pending: Outcome | undefined;
    try {
      check(actor.data.permissions.includes(op.permission));
      // Replays bypass handlers. Revalidate here and again at the point of use.
      active(context);
      if (op.method === 'POST' && operationId) {
        if (state && operation === 'importEmployees') checkImportDispatch(state, operationId);
        const k = identityOutcomeKey(actor.data, operationId);
        const byOperation = outcomes.get(k) ?? new Map<string, Outcome>();
        if (!byOperation.has(operation) || byOperation.get(operation)?.state === 'REJECTED') {
          pending = { operationId, state: 'PENDING', version: 0 };
          byOperation.set(operation, pending);
          outcomes.set(k, byOperation);
        }
      }
      const output = await service.dispatch(call);
      if (pending) {
        const result = output as Record<string, unknown>;
        const ref = result.requestId ?? result.caseId ?? result.importId ?? result.employmentId ?? result.grantId ??
          result.purposeId ?? result.appointmentId;
        pending.state = 'COMMITTED';
        pending.version = Number(result.version ?? 1);
        if (typeof ref === 'string') pending.resultRef = ref;
      }
      ok = true;
      return output;
    } catch (error) {
      if (pending && error instanceof ServiceError && error.code !== 'UNKNOWN_OUTCOME') {
        pending.state = 'REJECTED';
      }
      throw error;
    } finally {
      audit.push({ actor: actor.data.principal, tenant, campus, operation, correlationId, at: iso(clock()), ok });
    }
  }
  // Only a trusted reconciliation adapter may submit verified evidence here.
  function acknowledgeDeparture(site: Site, id: string, expectedVersion: number, part: 'legacyDenial' | 'inventoryRestoration' | 'cancellations', proofRef: string) {
    store.requireReceipt(site, id, 'acknowledgeDeparture');
    const row = departures.get(key(site, id));
    check(row && proofRef && row[part] === 'PENDING');
    version(row, expectedVersion);
    receipts.set(key(site, id, part), proofRef);
    row[part] = 'VERIFIED';
    row.version++;
  }
  function snapshot<T>(action: string, read: () => T) {
    if (state) store.requireReceipt(state.actor, state.actor.tenant, action);
    return structuredClone(read());
  }
  return {
    dispatch, writer: store.writer, resourceGrants: store.resourceGrants, parkingGrant: store.parkingGrant,
    lookup: store.lookup, acknowledgeDeparture, acknowledgePrivacy: data.acknowledgePrivacy,
    outbox: () => snapshot('outbox', () => events),
    invitations: () => snapshot('invitations', employees.invitationQueue),
    readAudit: () => snapshot('readAudit', () => audit),
  };
}

/** Trusted workers use run. Public callers use dispatch exclusively. */
export function createPostgresService(options: Options, config: PersistenceOptions) {
  const persistence = { ...config, key: Buffer.from(config.key) };
  const { writer, resourceGrants, parkingGrant, deliver, scoped, load, preflight } = postgresAdapters(options, persistence);
  function bind(operation?: string, candidate?: PasswordCheck) {
    return definePostgresService(domain, persistence, state => {
      const service = createService(scoped(state), state, { load: uid => load(state, uid), candidate });
      // Check the live writer before the business-refusal handler can record
      // a decision. A session lost after peer authorization proves no outcome.
      if (operation === 'importEmployees') {
        check(service.lookup(state.actor)?.authority.permissions.includes(domain.operations.importEmployees.permission));
      }
      // Self-revocation intentionally deletes its session. All other protected
      // replies need a live grant at the end of processing, including replays.
      if (operation && state.actor.role !== 'bootstrap' && operation !== 'revokeIdentitySession') {
        state.beforeCommit(async () => {
          check(service.lookup(state.actor)?.authority.permissions.includes(domain.name + '.' + operation));
        });
      }
      return service;
    }, {
      keepRefusal: (call, code) => call.operation === 'verifySignIn' && code === 'UNAUTHENTICATED',
      checkReplay(instance, call) {
        if (!call.authority) return;
        const current = instance.lookup(call.authority);
        check(current?.authority.permissions.includes(domain.name + '.' + call.operation));
        if (call.operation === 'importEmployees') {
          checkImportPolicy(options, domain.operations.importEmployees.input.parse(call.input).source);
        }
      },
    });
  }
  const service = bind();
  const run: typeof service.run = async (actor, permission, work) => {
    check(actor.role === 'identity-reconciler' && actor.permissions.includes(permission) &&
      ['acknowledgePrivacy', 'acknowledgeDeparture', 'invitations', 'outbox', 'readAudit']
        .some(name => permission === domain.name + '.' + name));
    return service.run({ ...actor, permissions: [permission] }, permission, work);
  };
  async function dispatch(call: GatewayCall) {
    check(call && typeof call === 'object', 'INVALID_INPUT');
    const { operation, tenant, campus } = call;
    const request = operation === 'verifySignIn' ? structuredClone(call) : call;
    const candidate = operation === 'verifySignIn' ? await preflight(request) : undefined;
    let output;
    try { output = await bind(operation, candidate).dispatch(request); }
    finally { candidate?.digest.fill(0); }
    // The durable intent has committed and the lock is released. Idempotent
    // request retries can resume an interrupted wakeup without a second send.
    if (operation === 'requestOtp') {
      const { challengeId } = output as Output<'requestOtp'>;
      try { await deliver({ tenant, campus }, challengeId); }
      catch { /* Preserve the uniform bootstrap response, including on adapter failure. */ }
    }
    return output;
  }
  return { dispatch, run, writer, resourceGrants, parkingGrant };
}
