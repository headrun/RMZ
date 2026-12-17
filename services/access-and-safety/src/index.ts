import { createHmac } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { domain } from '@rmz/contracts/access-and-safety';
import { domain as identity } from '@rmz/contracts/identity-and-tenancy';
import { authority, envelope, type Authority } from '@rmz/contracts/core';
import {
  definePostgresService, defineService, ServiceError, type Context, type DurableContext, type GatewayCall,
  type Handlers, type PersistenceOptions,
} from '@rmz/service-runtime';
import { Broadcasts, type Delivery } from './broadcasts.ts';
import { digest, ensure, key, live, sameScope, type Options, type Output, type Scope, Partition } from './model.ts';
import { Operations } from './operations.ts';

export type { Campaign, Duty, Entitlement, Options, Reader, Recipient, Round, Scope, Site } from './model.ts';
type Status = {
  original: Pick<Authority, 'principal' | 'resource' | 'shiftId' | 'grantId' | 'role'>;
  operation: string;
  record: Output<'getAccessOperationStatus'>;
};
type VisitorLookup = Scope & { authority: Authority; validationId: string };
const partitionKey = (scope: Scope) => key(scope.tenant, scope.campus);

export function createService(options: Options = {}, state?: DurableContext, broadcastKey?: Buffer) {
  const partitions = new Map<string, Operations>();
  const statuses = state?.map<string, Status[]>('operationStatus') ?? new Map<string, Status[]>();
  const processed = state?.map<string, string>('processedIdentityEvents') ?? new Map<string, string>();
  for (const source of options.sites ?? []) {
    if (state && !sameScope(source, state.actor)) continue;
    const index = partitionKey(source);
    ensure(!partitions.has(index), 'INVALID_INPUT');
    partitions.set(index, new Operations(new Partition(structuredClone(source), options, state)));
  }
  function site(scope: Scope) {
    const operations = partitions.get(partitionKey(scope));
    ensure(operations);
    return operations;
  }
  const broadcasts = new Broadcasts(scope => options.sites?.some(s => sameScope(scope, s)) === true, state, broadcastKey);

  function worker(name: string, scope: Scope, resource = scope.campus, role = 'access-worker') {
    if (!state) return;
    const actor = state.actor;
    ensure(sameScope(actor, scope) && actor.resource === resource && actor.role === role
      && actor.permissions.includes(domain.name + '.' + name));
    site(actor);
  }

  // Synchronous transitions run without awaiting an external operation.
  // Status carries an identifier only, even for a credential or restricted case.
  function command<T extends { version: number }>(context: Context, run: (s: Operations) => T, resultId: (value: T) => string) {
    const { authority: actor, operationId, operation } = context;
    ensure(operationId, 'INVALID_INPUT');
    live(options, actor, operation);
    const s = site(context);
    const { principal, resource, shiftId, grantId, role } = actor;
    const index = key(context.tenant, context.campus, operationId);
    const records = statuses.get(index) ?? [];
    const status: Status = {
      operation, original: { principal, resource, shiftId, grantId, role },
      record: { operationId, status: 'PENDING', version: 0 },
    };
    records.push(status);
    statuses.set(index, records);
    try {
      const result = run(s);
      status.record = { operationId, status: 'COMMITTED', version: result.version, resultId: resultId(result) };
      return structuredClone(result);
    } catch (error) {
      status.record.status = error instanceof ServiceError && error.code !== 'UNKNOWN_OUTCOME' ? 'REJECTED' : 'REVIEW';
      throw error;
    }
  }

  function lookup(actor: Authority, id: string) {
    const entries = statuses.get(key(actor.tenant, actor.campus, id));
    ensure(entries, 'NOT_FOUND');
    const permitted = entries.filter(({ original: prior, operation }) => {
      if (prior.resource !== actor.resource || prior.role !== actor.role ||
        !actor.permissions.includes(domain.name + '.' + operation)) return false;
      const own = prior.principal === actor.principal && prior.grantId === actor.grantId && prior.shiftId === actor.shiftId;
      return own || (!!prior.shiftId && !!actor.shiftId && options.successor?.(actor, prior, operation) === true);
    });
    ensure(permitted.length > 0);
    ensure(permitted.length === 1, 'CONFLICT');
    const entry = permitted[0];
    live(options, actor, entry.operation);
    return entry.record;
  }

  const handlers: Handlers<typeof domain> = {
    issueCampusCredential: (input, c) => command(c, s => s.passes.issue(c.authority, input), v => v.credentialId),
    validateCampusPass: (input, c) => command(c, s => s.passes.validate(c.authority, input), v => v.validationId),
    confirmCampusPassage: (input, c) => command(c, s => s.passes.confirmAtReader(c.authority, input), v => v.passageId),
    listMyCampusEntries: (input, c) => site(c).passes.list(c, input),
    listGateExceptions: (input, c) => site(c).passes.gate(c, input),
    createIncident: (input, c) => command(c, s => s.safety.create(c, input), v => v.incidentId),
    updateIncidentLocation: (input, c) => command(c, s => s.safety.locate(c.authority, input), v => v.incidentId),
    listIncidentAlerts: (input, c) => site(c).safety.list(c, input),
    acceptIncident: (input, c) => command(c, s => s.safety.accept(c.authority, input), v => v.incidentId),
    recordIncidentResponse: (input, c) => command(c, s => s.safety.respond(c.authority, input), v => v.incidentId),
    getIncident: (input, c) => site(c).safety.get(c, input),
    getPatrolRound: (input, c) => site(c).getRound(c.authority, input.id),
    recordPatrolCheckpoint: (input, c) => command(c, s => s.record(c.authority, input), v => v.roundId),
    getSecurityOverview: (input, c) => site(c).overview(c, input),
    createEmergencyBroadcast: (input, c) => command(c, s => broadcasts.create(s.partition, c.authority, input), v => v.broadcastId),
    getEmergencyBroadcast: (input, c) => broadcasts.status(c.authority, input.id),
    listCampusAlerts: (input, c) => broadcasts.list(site(c).partition, c, input),
    acknowledgeCampusAlert: (input, c) => command(c, s => broadcasts.acknowledge(s.partition, c.authority, input), v => v.id),
    getAccessOperationStatus: (input, c) => lookup(c.authority, input.id),
  };

  const runtime = defineService(domain, handlers);
  function checkAccess(call: GatewayCall, actor: Authority, output: unknown) {
    live(options, actor, call.operation);
    const operations = site(call);
    if (call.operation === 'acceptIncident') {
      const accepted = output as Output<'acceptIncident'>;
      operations.safety.checkAssignment(actor, accepted.incidentId, accepted.location);
    }
    if (call.operation === 'issueCampusCredential') operations.passes.recheckIssue(actor, output as Output<'issueCampusCredential'>);
    if (call.operation === 'validateCampusPass') operations.passes.recheckValidation(actor, (output as Output<'validateCampusPass'>).validationId);
  }
  return {
    async dispatch(request: GatewayCall) {
      const call = structuredClone(request);
      const parsed = authority.safeParse(call.authority);
      if (!parsed.success || call.domain !== domain.name || !Object.hasOwn(domain.operations, call.operation)) {
        return runtime.dispatch(call);
      }
      const actor = parsed.data;
      ensure(sameScope(call, actor) && (!state || isDeepStrictEqual(actor, state.actor)));
      live(options, actor, call.operation);
      site(call);
      const output = await runtime.dispatch(call);
      // Replays bypass the handler. Never release an old proof or an earlier assignee's location.
      try {
        checkAccess(call, actor, output);
      } catch (error) {
        // Only an intentional scan denial can retain an exception. A grant lost
        // after a positive decision must roll the entire transition back.
        if (state && call.operation === 'validateCampusPass') state.beforeCommit(async () => { throw error; });
        throw error;
      }
      return output;
    },
    checkReplay(call: GatewayCall, value: unknown) {
      ensure(state && sameScope(state.actor, call));
      const actor = state.actor;
      const operations = site(call);
      checkAccess(call, actor, value);
      if (actor.role === 'visitor' || actor.role === 'employee') ensure(operations.partition.self(actor));
      if (call.operation === 'recordPatrolCheckpoint') operations.getRound(actor, (value as Output<'getPatrolRound'>).roundId);
      if (call.operation === 'recordIncidentResponse' && actor.role === 'guard') {
        operations.safety.checkAssignment(actor, (value as Output<'recordIncidentResponse'>).incidentId);
      }
    },

    // Private adapter methods, never bound as public gateway operations.
    consumeIdentity(scope: Scope, value: unknown) {
      worker('consumeIdentity', scope);
      const event = envelope.parse(value);
      ensure(event.source === '/services/' + identity.name && event.tenantid === scope.tenant && event.campusid === scope.campus);
      ensure(event.type === 'identity.employee.offboarded' || event.type === 'identity.grant.revoked', 'INVALID_INPUT');
      const data = identity.emits[event.type].parse(event.data);
      const offboard = 'employmentId' in data;
      ensure(event.subject === (offboard ? data.employmentId : data.grantId), 'INVALID_INPUT');
      const ref = key(scope.tenant, scope.campus, event.id);
      const hash = digest({ ...event, data });
      if (processed.has(ref)) {
        ensure(processed.get(ref) === hash, 'CONFLICT');
        return 0;
      }
      const count = site(scope).passes.revoke(data.principalId, event.subject, event.entityversion, offboard);
      processed.set(ref, hash);
      return count;
    },
    resolveVisitorValidation(input: VisitorLookup) {
      const actor = authority.parse(input.authority);
      worker('resolveVisitorValidation', input, actor.resource, 'visitor-worker');
      ensure(sameScope(input, actor));
      live(options, actor, 'validateCampusPass');
      return site(input).passes.resolve(actor, input.validationId);
    },
    verifyParkingPass(input: VisitorLookup) {
      const actor = authority.parse(input.authority);
      ensure(state?.permission === 'access-and-safety.verifyParkingPass');
      worker('verifyParkingPass', input, actor.resource, 'mobility-worker');
      ensure(sameScope(input, actor) && actor.role === 'parking');
      live(options, actor, 'validateCampusPass');
      const { subject, reader, result } = site(input).passes.recheckValidation(actor, input.validationId);
      ensure(reader.purpose === 'PARKING' && reader.readerId === actor.resource);
      ensure(subject.kind === 'EMPLOYEE' && subject.employmentId);
      return { holder: subject.holder, employmentId: subject.employmentId, expiresAt: result.expiresAt };
    },
    verifyParcelRecipient(input: VisitorLookup & { parcelId: string; recipientId: string; locationId: string }) {
      const actor = authority.parse(input.authority);
      ensure(state?.permission === 'access-and-safety.verifyParcelRecipient');
      worker('verifyParcelRecipient', input, actor.resource, 'visitor-worker');
      ensure(sameScope(input, actor) && actor.role === 'reception' && actor.resource === input.locationId);
      live(options, actor, 'validateCampusPass');
      const { subject, reader, scanId } = site(input).passes.recheckValidation(actor, input.validationId);
      const prefix = 'parcel-' + input.parcelId + '-';
      return reader.purpose === 'RECEPTION' && reader.readerId === input.locationId
        && subject.kind === 'EMPLOYEE' && subject.holder === input.recipientId
        && scanId.startsWith(prefix) && scanId.length > prefix.length;
    },
    processEscalations(scope: Scope) {
      worker('processEscalations', scope, site(scope).partition.site.teamId);
      return site(scope).safety.processEscalations();
    },
    recordBroadcastDelivery(input: Delivery) {
      worker('recordBroadcastDelivery', input);
      broadcasts.record(input);
    },
    receiveBroadcast(input: Parameters<Broadcasts['receive']>[2]) {
      ensure(state);
      worker('receiveBroadcast', state.actor);
      broadcasts.receive(site(state.actor).partition, state.actor, input);
    },
    reconcileBroadcast(input: Parameters<Broadcasts['reconcile']>[0]) {
      ensure(state);
      worker('reconcileBroadcast', state.actor);
      broadcasts.reconcile(input);
    },
    outbox(scope: Scope) {
      worker('outbox', scope);
      const { partition, safety } = site(scope);
      return { ...safety.outbox(), ...broadcasts.pending(scope, partition.now()) };
    },
  };
}

export function createPostgresService(options: Options, persistence: PersistenceOptions) {
  // Messages cross independently authorised repository partitions in the same private service.
  const signingKey = createHmac('sha256', persistence.key).update('access-and-safety/broadcast-transfer/v1').digest();
  return definePostgresService(domain, persistence, state => createService(options, state, signingKey), {
    checkReplay(instance, call, value) { instance.checkReplay(call, value); },
    keepRefusal(call, code) {
      return call.operation === 'validateCampusPass' && ['FORBIDDEN', 'EXPIRED', 'CONFLICT'].includes(code);
    },
  });
}
