import { createHmac, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import { id, type Authority } from '@rmz/contracts/core';
import { domain } from '@rmz/contracts/visitors-and-parcels';
import { ServiceError, type Context, type GatewayCall } from '@rmz/service-runtime';
import {
  ensure, iso, key, sameStaff, scope, staff, version,
  type Actions, type VisitorStore, type Output, type Scope, type Staff,
} from './common.ts';

type Parcel = Scope & {
  record: Output<'logParcel'>;
  recipientId: string;
  resource: string;
  role: 'guard' | 'reception';
  custodian?: Staff;
  incoming?: Staff;
  code?: { digest: Buffer; expiresAt: number; failures: number; intentId: string; deliveryPending: boolean };
  collection?: Output<'collectParcel'>;
};
type ParcelAudit = Scope & {
  actor: string; resource: string; parcelId: string; shiftId?: string; reason: string; at: string;
};
const recipient = (p: Parcel) => ({ ...scope(p), recipientId: p.recipientId, resource: p.resource });
const atDesk = (a: Authority, p: Parcel) => a.resource === p.resource && a.role === p.role;

export function parcelHandlers(store: VisitorStore) {
  const { options, now } = store;
  const parcels = store.map<Parcel>('parcels');
  const consignments = store.set('consignments');
  const proofs = store.set('consumedParcelProofs');
  const audit = store.state?.list<ParcelAudit>('parcelAudit') ?? [];
  const pepper = store.state?.secret('parcelPickup') ?? randomBytes(32);
  const digest = (p: Parcel, code: string) =>
    createHmac('sha256', pepper).update(key(p, p.record.id, p.recipientId, code)).digest();
  // The independent delivery key and a random intent ID let a worker produce the same
  // challenge after commit. Persist only the verification digest, never the code.
  function pickupChallenge(p: Parcel, intentId: string) {
    if (!store.state) return randomInt(0, 1_000_000).toString().padStart(6, '0');
    const secret = store.state.secret('parcelDelivery');
    let count = 0;
    let sample: number;
    do {
      sample = createHmac('sha256', secret)
        .update(key(p, p.record.id, p.recipientId, intentId, String(count++))).digest().readUInt32BE();
    } while (sample >= 4_294_000_000); // Unbiased reduction to the six-digit range.
    return (sample % 1_000_000).toString().padStart(6, '0');
  }
  const isRecipient = (a: Authority, p: Parcel) => a.role === 'employee' && p.recipientId === a.principal &&
    p.record.state !== 'DRAFT' && store.assigned(a, p.resource);

  function log(ctx: Context, p: Parcel, reason: string) {
    audit.push({ ...scope(ctx), resource: p.resource, actor: ctx.authority.principal, shiftId: ctx.authority.shiftId,
      parcelId: p.record.id, reason, at: iso(now()) });
  }
  function lookup(ctx: Context, id: string, expected: number) {
    const actor = store.authorize(ctx, 'guard', 'reception', 'employee');
    const p = parcels.get(key(ctx, id));
    ensure(p && (atDesk(actor, p) || isRecipient(actor, p)));
    const location = options.resolveLocation?.({ ...scope(ctx), locationId: p.record.locationId });
    ensure(location && location.resource === p.resource && location.role === p.role);
    version(p.record.version, expected);
    ensure(p.record.state !== 'COLLECTED', 'CONFLICT');
    ensure(options.isRecipientActive?.(recipient(p)) === true);
    return p;
  }
  function save(ctx: Context, p: Parcel, reason: string) {
    p.record.version++;
    log(ctx, p, reason);
    return store.record(ctx, p.record.id, p.record.version, structuredClone(p.record));
  }
  function receive(ctx: Context, p: Parcel) {
    p.custodian = staff(ctx.authority);
    p.record.state = 'HELD';
    p.record.custody = { state: 'ACCEPTED' };
    store.intents.push({ ...scope(p), resource: p.resource, purpose: 'PARCEL_RECEIVED', recipientId: p.recipientId,
      resourceId: p.record.id, intentId: randomUUID() });
  }

  const handlers = {
    logParcel({ consignmentId, recipientId, locationId, action }, ctx) {
      const actor = store.authorize(ctx, 'guard', 'reception');
      ensure(options.resolveLocation && options.isRecipientActive, 'UNAVAILABLE');
      const location = options.resolveLocation({ ...scope(ctx), locationId });
      ensure(location && location.role === actor.role && location.resource === actor.resource);
      ensure(options.isRecipientActive({ ...scope(ctx), resource: actor.resource, recipientId }) === true);
      const businessKey = key(ctx, consignmentId);
      ensure(!consignments.has(businessKey), 'CONFLICT');
      const p: Parcel = {
        ...scope(ctx), resource: location.resource, role: location.role, recipientId,
        record: { id: randomUUID(), locationId, version: 0, state: 'DRAFT', release: 'PENDING', custody: { state: 'UNASSIGNED' } },
      };
      if (action === 'RECEIVE') receive(ctx, p);
      consignments.add(businessKey);
      parcels.set(key(ctx, p.record.id), p);
      return save(ctx, p, action);
    },
    receiveParcelDraft({ id, expectedVersion }, ctx) {
      store.authorize(ctx, 'guard', 'reception');
      const p = lookup(ctx, id, expectedVersion);
      ensure(p.record.state === 'DRAFT', 'CONFLICT');
      receive(ctx, p);
      return save(ctx, p, 'RECEIVE');
    },
    listParcels({ cursor, parcelId }, ctx) {
      const actor = store.authorize(ctx, 'guard', 'reception', 'employee');
      const items = [...parcels.values()].filter(p => key(ctx) === key(p) && (!parcelId || p.record.id === parcelId)
        && (atDesk(actor, p) || isRecipient(actor, p))).map(p => ({
          ...p.record,
          ...(atDesk(actor, p) && p.record.state === 'HELD' && {
            mine: !!p.custodian && sameStaff(actor, p.custodian), awaitingMe: !!p.incoming && sameStaff(actor, p.incoming),
          }),
        }));
      const { rows, nextCursor } = store.page(ctx, items, cursor, parcelId);
      return { parcels: rows, nextCursor };
    },
    decideParcelRelease({ id, expectedVersion, decision }, ctx) {
      store.authorize(ctx, 'employee');
      const p = lookup(ctx, id, expectedVersion);
      ensure(p.record.release !== decision, 'CONFLICT');
      p.code = undefined;
      p.record.release = decision;
      return save(ctx, p, decision);
    },
    requestParcelPickupCode({ id: parcelId, expectedVersion, reason }, ctx) {
      store.authorize(ctx, 'employee');
      const p = lookup(ctx, parcelId, expectedVersion);
      ensure(p.record.release === 'APPROVED' && p.record.custody.state === 'ACCEPTED' && p.custodian && !p.incoming);
      ensure(reason === 'INITIAL' ? !p.code : p.code && (reason === 'LOST' || p.code.expiresAt <= now()), 'CONFLICT');
      const expires = now() + 10 * 60_000;
      const expiresAt = iso(expires);
      let intentId: string;
      let code: string;
      do { intentId = randomUUID(); code = pickupChallenge(p, intentId); }
      while (p.code && timingSafeEqual(p.code.digest, digest(p, code)));
      let sealedRef: string | undefined;
      if (!store.state) {
        ensure(options.sealPickupCode, 'UNAVAILABLE');
        sealedRef = options.sealPickupCode({ ...recipient(p), pickupCode: code, intentId, expiresAt });
        ensure(id.safeParse(sealedRef).success && sealedRef !== code, 'UNAVAILABLE');
      }
      p.code = { digest: digest(p, code), expiresAt: expires, failures: 0, intentId, deliveryPending: !!store.state };
      store.intents.push({ ...scope(p), resource: p.resource, purpose: 'PARCEL_CODE', recipientId: p.recipientId,
        resourceId: parcelId, intentId, ...(sealedRef && { sealedRef }) });
      p.record.version++;
      log(ctx, p, reason);
      return store.record(ctx, parcelId, p.record.version, { id: parcelId, version: p.record.version, expiresAt, intentId });
    },
    // This non-journalled read is available only to the authenticated recipient.
    // It cannot take a worker delivery, rotate a code, or authorize release.
    getParcelPickupCode({ id }, ctx) {
      const actor = store.authorize(ctx, 'employee');
      const p = parcels.get(key(ctx, id));
      ensure(p && isRecipient(actor, p) && p.record.custody.state === 'ACCEPTED' && p.custodian && !p.incoming);
      lookup(ctx, id, p.record.version);
      ensure(p.record.release === 'APPROVED');
      ensure(p.code, 'NOT_FOUND');
      ensure(store.state, 'UNAVAILABLE');
      const { intentId, expiresAt } = liveCode(p, p.code.intentId);
      const pickupCode = pickupChallenge(p, intentId);
      ensure(timingSafeEqual(digest(p, pickupCode), p.code.digest));
      store.state.beforeCommit(async () => { liveCode(p, intentId); });
      return { id, version: p.record.version, pickupCode, expiresAt: iso(expiresAt) };
    },
    offerParcelHandover({ id, incomingAssignmentId, expectedVersion }, ctx) {
      const actor = store.authorize(ctx, 'guard', 'reception');
      const p = lookup(ctx, id, expectedVersion);
      ensure(p.custodian && !p.incoming && sameStaff(actor, p.custodian));
      ensure(options.resolveAssignment, 'UNAVAILABLE');
      const incoming = options.resolveAssignment({ ...scope(ctx), resource: p.resource, incomingAssignmentId });
      ensure(incoming && incoming.resource === p.resource && incoming.role === actor.role &&
        incoming.principal !== actor.principal && incoming.shiftId);
      p.incoming = staff(incoming);
      p.record.custody = { state: 'OFFERED', transferId: randomUUID() };
      return save(ctx, p, 'OFFERED');
    },
    acceptParcelHandover({ id, transferId, expectedVersion }, ctx) {
      const actor = store.authorize(ctx, 'guard', 'reception');
      const p = lookup(ctx, id, expectedVersion);
      ensure(p.incoming && sameStaff(actor, p.incoming) && p.record.custody.state === 'OFFERED'
        && transferId === p.record.custody.transferId);
      p.custodian = staff(actor);
      p.incoming = undefined;
      p.record.custody = { state: 'ACCEPTED' };
      return save(ctx, p, 'ACCEPTED');
    },
    async collectParcel({ id, locationId, recipientProofId, pickupCode, expectedVersion }, ctx) {
      const actor = store.authorize(ctx, 'guard', 'reception');
      const p = lookup(ctx, id, expectedVersion);
      ensure(locationId === p.record.locationId && p.custodian && sameStaff(actor, p.custodian) && !p.incoming);
      ensure(p.record.release === 'APPROVED' && p.code);
      if (p.code.expiresAt <= now()) {
        log(ctx, p, 'CODE_EXPIRED');
        throw new ServiceError('EXPIRED');
      }
      ensure(p.code.failures < 5, 'RATE_LIMITED');
      const proof = key(ctx, recipientProofId);
      ensure(!proofs.has(proof));
      const verify = () => options.verifyRecipient?.({
        ...recipient(p), locationId, recipientProofId, parcelId: id, authority: structuredClone(actor),
      });
      ensure(await verify() === true);
      // Verification can yield to another operator in the local writer. Recheck
      // all versioned custody and approval state and the unused proof together.
      lookup(ctx, id, expectedVersion);
      ensure(!proofs.has(proof));
      const { expiresAt } = liveCode(p, p.code.intentId);
      if (!timingSafeEqual(digest(p, pickupCode), p.code.digest)) {
        p.code.failures++;
        log(ctx, p, 'CODE_REJECTED');
        throw new ServiceError('FORBIDDEN');
      }
      const collectionId = randomUUID();
      store.state?.beforeCommit(async () => {
        ensure(await verify() === true && options.isRecipientActive?.(recipient(p)) === true);
        ensure(expiresAt > now(), 'EXPIRED');
      });
      proofs.add(proof);
      p.code = undefined;
      p.record = { ...p.record, version: expectedVersion + 1, state: 'COLLECTED', custody: { state: 'RELEASED' } };
      log(ctx, p, 'COLLECTED');
      p.collection = { id, version: p.record.version, state: 'COLLECTED', collectionId, collectedAt: iso(now()) };
      return store.record(ctx, collectionId, p.record.version, p.collection);
    },
  } satisfies Partial<Actions>;
  function parcelAudit() {
    const actor = store.worker('visitors-and-parcels.parcelAudit');
    return structuredClone(audit.filter(entry => !actor || entry.resource === actor.resource));
  }
  function liveCode(p: Parcel, intentId: string) {
    ensure(p.record.state === 'HELD' && p.record.release === 'APPROVED' && p.code?.intentId === intentId);
    ensure(options.isRecipientActive?.(recipient(p)) === true);
    ensure(p.code.expiresAt > now(), 'EXPIRED');
    ensure(p.code.failures < 5, 'RATE_LIMITED');
    return p.code;
  }
  function takePickupCode(intentId: string) {
    const actor = store.worker('visitors-and-parcels.takePickupCode');
    ensure(actor && store.state);
    const intent = store.intents.find(i => i.intentId === intentId && i.purpose === 'PARCEL_CODE');
    ensure(intent && actor.resource === intent.resource);
    const p = parcels.get(key(actor, intent.resourceId));
    ensure(p && p.resource === actor.resource && p.recipientId === intent.recipientId);
    const code = liveCode(p, intentId);
    ensure(code.deliveryPending);
    const pickupCode = pickupChallenge(p, intentId);
    ensure(timingSafeEqual(digest(p, pickupCode), code.digest));
    code.deliveryPending = false;
    return pickupCode;
  }
  function checkParcelReplay(call: GatewayCall, value: unknown) {
    if (!call.operation.includes('Parcel')) return;
    const actor = store.state?.actor;
    const { id } = value as { id: string };
    const p = actor && parcels.get(key(actor, id));
    ensure(actor && p && (atDesk(actor, p) || isRecipient(actor, p)));
    const location = options.resolveLocation?.({ ...scope(p), locationId: p.record.locationId });
    ensure(location && location.resource === p.resource && location.role === p.role);
    ensure(options.isRecipientActive?.(recipient(p)) === true);
    if (call.operation === 'requestParcelPickupCode') {
      liveCode(p, domain.operations.requestParcelPickupCode.output.parse(value).intentId);
    } else if (call.operation === 'offerParcelHandover') {
      const { custody } = domain.operations.offerParcelHandover.output.parse(value);
      ensure(custody.state === 'OFFERED' && p.record.custody.state === 'OFFERED' &&
        p.record.custody.transferId === custody.transferId && p.custodian && sameStaff(p.custodian, actor));
    }
  }
  return { handlers, parcelAudit, takePickupCode, checkParcelReplay };
}
