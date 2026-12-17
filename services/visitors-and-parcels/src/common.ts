import { createHmac, randomBytes } from 'node:crypto';
import type { Authority, ErrorCode } from '@rmz/contracts/core';
import type { domain } from '@rmz/contracts/visitors-and-parcels';
import { ServiceError, type Context, type DurableContext, type Handlers } from '@rmz/service-runtime';

type Operations = typeof domain.operations;
export type Input<K extends keyof Operations> = ReturnType<Operations[K]['input']['parse']>;
export type Output<K extends keyof Operations> = ReturnType<Operations[K]['output']['parse']>;
export type Staff = Pick<Authority, 'principal' | 'role' | 'resource' | 'shiftId'>;
export type Scope = Pick<Authority, 'tenant' | 'campus'>;
export type Guest = Input<'createVisit'>['guests'][number];
export type Actions = Handlers<typeof domain>;
export type Validation = {
  kind: 'VISITOR' | 'CAB' | 'COURIER';
  purpose: 'RECEPTION' | 'GATE';
  memberId?: string;
  entitlementId: string;
  readerId: string;
  scanId: string;
  version: number;
};
type Resource = Scope & { resource: string };
export type Host = Resource & { hostId: string; grantId: string; grantVersion: number };
type Recipient = Resource & { recipientId: string };
export type OutstandingLookup = Scope & Input<'getOutstandingVisitService'> & { guestId: string };
export type OutstandingOwnerQuery = OutstandingLookup & {
  resource: string; entitlementId: string; checkedOutAt: string;
};
export type OutstandingOwnerProof = OutstandingOwnerQuery & {
  openedAt: string; expiresAt: string; version: number; open: boolean;
};
export type OutstandingVisitEntitlement<K extends OutstandingLookup['kind'] = OutstandingLookup['kind']> =
  Omit<OutstandingOwnerProof, 'open' | 'id' | 'kind'> & { visitId: string; kind: K };
export interface Options {
  now?: () => number;
  // Synchronous writer and adapter checks for the local single-writer instance.
  active?: (authority: Authority, operation: string) => boolean;
  // Translate an employment or tenant grant to a permitted target. Staff duty is always exact.
  assignedResource?: (authority: Authority, resource: string) => boolean;
  isHostActive?: (origin: Host) => boolean;
  // Resolve only grants covered by the verified writer-side revocation record.
  revokedGrants?: (request: Scope & { eventId: string; principalId: string; version: number } &
    ({ employmentId: string } | { grantId: string })) => readonly string[] | undefined;
  resolveMeetingPlace?: (request: Scope & { meetingPlaceId: string }) => string | undefined;
  resolveGuest?: (request: Host & Guest) => 'ELIGIBLE' | 'NEEDS_APPROVAL' | 'CHANNEL_UNAVAILABLE' | 'INELIGIBLE';
  invitationDelivery?: (request: Scope & { memberId: string; intentId: string; channel: Guest['channel'] }) =>
    'QUEUED' | 'DELIVERED' | 'FAILED' | 'UNKNOWN';
  resolveVisitorValidation?: (request: Scope & { validationId: string; authority: Authority }) =>
    Validation | undefined | Promise<Validation | undefined>;
  // The owner verifies the exact original guest, visit, tower, service and opening time on each read.
  resolveOutstanding?: (request: Readonly<OutstandingOwnerQuery>) =>
    OutstandingOwnerProof | undefined | Promise<OutstandingOwnerProof | undefined>;
  // A synthetic direct-entry fixture must explicitly name a designated reader and its gate.
  syntheticDirectEntry?: (request: Host) => { readerId: string; gateId: string; version: number } | undefined;
  verifyBooking?: (request: Host & Input<'preapproveVehicleVisit'>) => boolean;
  resolveLocation?: (request: Scope & { locationId: string }) => { resource: string; role: 'guard' | 'reception' } | undefined;
  isRecipientActive?: (request: Recipient) => boolean;
  resolveAssignment?: (request: Resource & { incomingAssignmentId: string }) => Staff | undefined;
  /** Independent read-only validation, bound to the desk operator, parcel and recipient. */
  verifyRecipient?: (request: Recipient & {
    authority: Authority; recipientProofId: string; locationId: string; parcelId: string;
  }) => boolean | Promise<boolean>;
  // Only the secure delivery adapter sees the plaintext. It returns an opaque reference.
  sealPickupCode?: (request: Recipient & { pickupCode: string; intentId: string; expiresAt: string }) => string;
  successor?: (authority: Authority, original: Staff, operation: string) => boolean;
  reconcileMissing?: (authority: Authority, operationId: string) =>
    { state: 'NOT_RECEIVED' } | { state: 'REVIEW'; caseId: string };
}
export function ensure(condition: unknown, code: ErrorCode = 'FORBIDDEN'): asserts condition {
  if (!condition) throw new ServiceError(code);
}
export function version(current: number, expected: number) {
  ensure(current === expected, 'VERSION_CONFLICT');
}
export function scope({ tenant, campus }: Scope): Scope { return { tenant, campus }; }
export function key({ tenant, campus }: Scope, ...values: string[]) {
  return JSON.stringify([tenant, campus, ...values]);
}
export function staff({ principal, role, shiftId, resource }: Staff): Staff {
  return { principal, role, shiftId, resource };
}
export function sameStaff(a: Staff, b: Staff) {
  return a.principal === b.principal && a.shiftId === b.shiftId && a.resource === b.resource && a.role === b.role;
}
export const iso = (time: number) => new Date(time).toISOString();
export function activeWindow(item: { startsAt: string; endsAt: string }, now: number) {
  ensure(now >= Date.parse(item.startsAt), 'FORBIDDEN');
  ensure(now < Date.parse(item.endsAt), 'EXPIRED');
}
type Intent = Resource & {
  purpose: 'VISITOR_INVITE' | 'PARCEL_RECEIVED' | 'PARCEL_CODE';
  intentId: string; recipientId: string; resourceId: string; channel?: Guest['channel']; sealedRef?: string;
  superseded?: boolean;
};
type Receipt = { actor: Staff; grantId: string; operation: string; resultId: string; version: number };

export class VisitorStore {
  readonly now: () => number;
  readonly intents: Intent[];
  private readonly operations: Map<string, Receipt[]>;
  private readonly cursorSecret: Buffer;
  constructor(readonly options: Options, readonly state?: DurableContext) {
    this.now = options.now ?? Date.now;
    this.intents = state?.list<Intent>('notificationIntents') ?? [];
    this.operations = this.map('operationReceipts');
    this.cursorSecret = state?.secret('visitorCursor') ?? randomBytes(32);
  }

  map<T>(name: string) {
    return this.state?.map<string, T>(name) ?? new Map<string, T>();
  }
  set(name: string) {
    return this.state?.set<string>(name) ?? new Set<string>();
  }
  worker(permission: string, resource?: string) {
    if (!this.state) return;
    const actor = this.state.actor;
    ensure(actor.role === 'visit-worker' && actor.permissions.includes(permission));
    ensure(resource === undefined || actor.resource === resource);
    return actor;
  }
  notifications() {
    const actor = this.worker('visitors-and-parcels.notificationIntents');
    return structuredClone(this.intents.filter(intent => !intent.superseded && (!actor || intent.resource === actor.resource)));
  }

  checkActive(actor: Authority, operation: string) {
    ensure(this.options.active, 'UNAVAILABLE');
    let allowed: boolean;
    try {
      allowed = this.options.active(structuredClone(actor), operation);
    } catch {
      throw new ServiceError('UNAVAILABLE');
    }
    ensure(allowed === true);
  }
  authorize({ authority, operation }: Context, ...roles: string[]) {
    ensure(roles.includes(authority.role));
    if (['guard', 'reception'].includes(authority.role)) ensure(authority.shiftId);
    // A POST can have waited on the shared command journal since dispatch.
    this.checkActive(authority, operation);
    return authority;
  }
  assigned(actor: Authority, resource: string) {
    return actor.resource === resource || (['employee', 'tenant-admin'].includes(actor.role) &&
      this.options.assignedResource?.(structuredClone(actor), resource) === true);
  }
  record<T>(ctx: Context, resultId: string, version: number, output: T) {
    const id = key(ctx, ctx.operationId!);
    const receipts = this.operations.get(id) ?? [];
    receipts.push({ actor: staff(ctx.authority), grantId: ctx.authority.grantId, operation: ctx.operation, resultId, version });
    this.operations.set(id, receipts);
    return output;
  }
  status(ctx: Context, id: string) {
    const actor = this.authorize(ctx, 'reception', 'guard', 'tenant-admin', 'employee');
    const receipts = this.operations.get(key(ctx, id));
    if (!receipts) {
      // A fresh process cannot infer non-receipt from an empty in-memory journal.
      const outcome = this.options.reconcileMissing?.(structuredClone(actor), id);
      ensure(outcome, 'UNKNOWN_OUTCOME');
      return { outcome };
    }
    const matches = receipts.filter(r => actor.resource === r.actor.resource && actor.role === r.actor.role &&
      actor.permissions.includes('visitors-and-parcels.' + r.operation) &&
      ((sameStaff(actor, r.actor) && r.grantId === actor.grantId) ||
       (actor.shiftId && r.actor.shiftId && this.options.successor?.(structuredClone(actor), { ...r.actor }, r.operation) === true)));
    ensure(matches.length > 0);
    if (matches.length !== 1) return { outcome: { state: 'REVIEW', caseId: id } };
    this.checkActive(actor, matches[0].operation);
    const { resultId, version } = matches[0];
    return { outcome: { state: 'COMMITTED', resultId, version } };
  }

  page<T extends { id: string }>(ctx: Context, items: T[], cursor?: string, filter = '') {
    const a = ctx.authority;
    // A newly opened database connection need not return rows in insertion order.
    if (this.state) items.sort((left, right) => left.id.localeCompare(right.id, 'en'));
    const cursorOf = (row: T) => createHmac('sha256', this.cursorSecret)
      .update(JSON.stringify([ctx.tenant, ctx.campus, staff(a), a.grantId, a.grantVersion, ctx.operation, filter, row.id]))
      .digest('hex');
    const start = cursor ? items.findIndex(row => cursorOf(row) === cursor) + 1 : 0;
    ensure(!cursor || start > 0, 'INVALID_INPUT');
    const rows = items.slice(start, start + 50);
    return { rows, nextCursor: start + rows.length < items.length ? cursorOf(rows.at(-1)!) : undefined };
  }
}
