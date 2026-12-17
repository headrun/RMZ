import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { operations, type Authority, type Input } from '@rmz/contracts';
import { createCampusSimulator, type Binding, type Campus } from '../../../../packages/connectors/campus/src/index.ts';
import type { GatewayCall } from '../../../../packages/service-runtime/src/index.ts';
import type { CampusOptions, FixtureContext } from '../../runtime/types.ts';
import { atPilot, iso, site } from './site.ts';

type Provision = NonNullable<CampusOptions['access-and-safety']['provision']>;
type Scan = Input<'validateCampusPass'>;
type Credential = {
  reader: Campus['access'];
  medium: Input<'issueCampusCredential'>['medium'];
  expires: number;
  observations: Map<string, string>;
};
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const binding: Binding = {
  accountId: 'pilot-gate-reader', tenantId: site.tenant, campusId: site.campus,
  interfaceVersion: 'fixture-1', environment: 'SIMULATION',
};
const readerId = 'gate-a';
const feeds = new WeakMap<FixtureContext, ReturnType<typeof createFeed>>();
export const gateFeed = (context: FixtureContext) => feeds.get(context);

export function bindGateFeed(context: FixtureContext, call: () => GatewayCall | undefined) {
  if (process.env.NODE_ENV !== 'test' || process.env.RMZ_E2E_FIXTURES !== '1') return;
  const feed = createFeed(context, call);
  feeds.set(context, feed);
  return feed;
}

// The connector's reader fixtures are immutable. Each short-lived presentation
// has its own instance, scoped to the original S03 writer and to this pilot.
function createFeed(context: FixtureContext, call: () => GatewayCall | undefined) {
  const issued = new Map<string, Credential>();
  const provisions = new WeakMap<GatewayCall, Promise<boolean>>();
  const approvals = new WeakMap<GatewayCall, number>();

  function authorized(actor: Authority, operation: 'issueCampusCredential' | 'validateCampusPass') {
    const active = call();
    return active?.domain === 'access-and-safety' && active.operation === operation &&
      isDeepStrictEqual(active.authority, actor) && atPilot(actor) && context.current(actor) &&
      actor.permissions.includes(operations[operation].permission) &&
      (operation === 'issueCampusCredential' || actor.role === 'guard' && actor.resource === readerId &&
        !!actor.shiftId && context.currentDuty?.(actor, operations.validateCampusPass.permission) === true);
  }

  function provision(actor: Authority, subject: Parameters<Provision>[1], request: Parameters<Provision>[2],
    record: ReturnType<Provision>) {
    const active = call();
    const { passId, issuanceId, medium } = request;
    const { credentialId, presentationRef, expiresAt } = record;
    const { kind } = subject;
    if (!active?.operationId || !authorized(actor, 'issueCampusCredential') || !atPilot(subject) ||
      actor.principal !== subject.holder || (kind !== 'VISITOR' && kind !== 'EMPLOYEE') ||
      actor.role !== kind.toLowerCase() || !isDeepStrictEqual(active.input, { issuanceId, medium })) {
      throw new Error('Invalid test reader issuance');
    }
    const policyRef = digest([actor.principal, actor.grantId, actor.grantVersion, subject.entitlementId, subject.version]);
    const input = { passId, credentialId, medium, kind, expiresAt, policyRef };
    const { access: reader } = createCampusSimulator({
      fixtures: [{ provider: 'access', binding, readers: [{
        readerId, presentationRef, credentialId, policyRef, kind, purpose: 'GATE', direction: 'IN',
      }] }],
      now: Date.now,
      authorize(candidate, packet) {
        const origin = call();
        if (!origin || origin.correlationId !== packet.correlationId || !isDeepStrictEqual(binding, packet.binding)) return false;
        if (packet.action === 'access.provision') {
          return authorized(candidate, 'issueCampusCredential') && packet.operationId === origin.operationId &&
            isDeepStrictEqual(packet.input, input);
        }
        return packet.action === 'access.scan' && authorized(candidate, 'validateCampusPass') &&
          packet.input.medium === medium && packet.input.readerId === readerId &&
          packet.input.presentationRef === presentationRef && isDeepStrictEqual(origin.input,
            { readerId, presentationRef, scanId: packet.input.scanId });
      },
    });
    const { correlationId, operationId } = active;
    // S03's provision callback is synchronous. Its mandatory pre-commit
    // authority check joins the connector result before the QR is disclosed.
    const ready = reader.provision({ authority: actor, binding, correlationId, operationId }, input).then(result => {
      const expires = Date.parse(expiresAt);
      if (!result.ok || result.value.state !== 'ACTIVE' || result.value.credentialId !== credentialId ||
        result.value.version !== 1 || expires <= Date.now()) return false;
      const key = digest(presentationRef);
      issued.set(key, { reader, medium, expires, observations: new Map() });
      void delay(expires - Date.now(), undefined, { ref: false }).then(() => { issued.delete(key); });
      return true;
    }).catch(() => false);
    provisions.set(active, ready);
  }

  async function scan(actor: Authority, active: GatewayCall) {
    const input = operations.validateCampusPass.input.parse(active.input);
    if (call() !== active || !authorized(actor, 'validateCampusPass') || input.readerId !== readerId) return;
    const entry = issued.get(digest(input.presentationRef));
    if (!entry || entry.expires <= Date.now()) return;
    const { reader, medium, observations } = entry;
    const occurredAt = observations.get(input.scanId) ?? iso(Date.now());
    observations.set(input.scanId, occurredAt);
    const result = await reader.scan({ authority: actor, binding, correlationId: active.correlationId }, {
      ...input, ...binding, eventId: input.scanId, medium, sequence: 1, occurredAt,
    });
    if (result.ok && result.value.decision === 'ALLOW') {
      const until = Date.parse(result.value.expiresAt);
      if (until <= entry.expires) approvals.set(active, until);
    }
  }

  return {
    provision, scan,
    ready: (active: GatewayCall) => provisions.get(active) ?? true,
    approved(actor: Authority, input: Scan) {
      const active = call();
      return !!active && authorized(actor, 'validateCampusPass') && isDeepStrictEqual(active.input, input) &&
        (approvals.get(active) ?? 0) > Date.now();
    },
  };
}
