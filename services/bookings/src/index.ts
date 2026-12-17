import { randomUUID } from 'node:crypto';
import { domain } from '@rmz/contracts/bookings';
import { authority, id, instant, type Authority } from '@rmz/contracts/core';
import { domain as identity } from '@rmz/contracts/identity-and-tenancy';
import { domain as payments } from '@rmz/contracts/payments-and-finance';
import { defineService, ServiceError, type DurableContext, type GatewayCall } from '@rmz/service-runtime';
import { settlement, type Lookup, type Notice } from './funding.ts';
import {
  amenity, describe, inTower, key, pagination, provision, publishable, visit,
  type Allocation, type Grant, type Reservation, type Slot, type Tower,
} from './inventory.ts';

export type { Allocation, Grant, Tower } from './inventory.ts';
export type { FundingRef } from './funding.ts';
export { createPostgresService } from './postgres.ts';

type GrantCheck = { active: boolean; mfa?: boolean; employmentId?: string };
export interface Options {
  now?: () => number;
  allocations?: readonly Allocation[];
  holdMs?: number;
  checkGrant?: (grant: Grant) => GrantCheck | undefined;
  lookupFunding?: Lookup;
}
type Departure = { type: 'identity.grant.revoked' | 'identity.employee.offboarded'; data: unknown; eventId?: string };
export type LegacyCase = Tower & { bookingId: string; caseId: string };
export interface LoadedBookings {
  state: DurableContext;
  slots: Map<string, Slot>;
  reservations: Map<string, Reservation>;
  legacyCases: Map<string, LegacyCase>;
}
type Closure = {
  bookingId: string; version: number; state: 'CANCELLED' | 'FULFILLED'; verifiedAt: string; caseId?: string;
};

function bind(a: Authority): Grant {
  const { principal, tenant, campus, resource, grantId, grantVersion, shiftId, role } = a;
  return { principal, tenant, campus, resource, grantId, grantVersion, shiftId, role };
}

function requireRole(a: Authority, ...roles: string[]) {
  if (!roles.includes(a.role)) throw new ServiceError('FORBIDDEN');
}
export function currentEmployment(verdict: GrantCheck | undefined) {
  if (!verdict?.active || !verdict.employmentId || !id.safeParse(verdict.employmentId).success) {
    throw new ServiceError('FORBIDDEN');
  }
  return verdict.employmentId;
}
function expectVersion(value: { version: number }, expected: number) {
  if (value.version !== expected) throw new ServiceError('VERSION_CONFLICT');
}

// Local aggregate. Trusted lookups are synchronous so a check and its transition cannot
// interleave with another command in this instance. Multi-process use requires the SQL transaction.
export function createService(options: Options = {}, loaded?: LoadedBookings) {
  const { slots, reservations } = loaded ?? provision(options.allocations ?? []);
  const { checkGrant, now = Date.now, holdMs = 300_000 } = options;
  if (!Number.isSafeInteger(holdMs) || holdMs <= 0) throw new ServiceError('INVALID_INPUT');
  const page = pagination(loaded?.state.secret('bookings-cursors'));
  const finance = settlement(options.lookupFunding, loaded?.state);
  const legacyCases = loaded?.legacyCases ?? new Map<string, LegacyCase>();

  function check(grant: Grant): GrantCheck {
    let verdict;
    try {
      verdict = checkGrant?.({ ...grant });
    } catch {
      throw new ServiceError('UNAVAILABLE');
    }
    if (!verdict || typeof verdict.active !== 'boolean') throw new ServiceError('UNAVAILABLE');
    return verdict;
  }
  function active(grant: Grant) {
    const result = check(grant);
    if (!result.active || (grant.role === 'site-admin' && result.mfa !== true)) throw new ServiceError('FORBIDDEN');
    return result;
  }
  function expire(r: Reservation, time: number) {
    if (r.value.state === 'HELD' && time >= Date.parse(r.value.expiresAt)) finance.close(r, 'EXPIRED');
  }
  function expireSlot(s: Slot, time: number) {
    for (const bookingId of s.claims) {
      const r = reservations.get(key(s.allocation, bookingId));
      if (r) expire(r, time);
    }
  }
  function locate(a: Tower, bookingId: string) {
    const r = reservations.get(key(a, bookingId));
    if (!r || !inTower(a, r.slot)) throw new ServiceError('NOT_FOUND');
    return r;
  }
  function own(a: Authority, bookingId: string) {
    requireRole(a, 'employee');
    const employmentId = currentEmployment(active(bind(a)));
    const r = locate(a, bookingId);
    if (a.principal !== r.principal || r.employmentId !== employmentId) throw new ServiceError('NOT_FOUND');
    expire(r, now());
    return r;
  }
  function visible(a: Authority, slot: Slot, time: number) {
    if (!inTower(a, slot) || slot.allocation.allocation === 'LEGACY') return false;
    return a.role === 'site-admin' ? amenity(slot) : describe(slot, time).availability === 'PUBLISHED';
  }
  function findSlot(a: Authority, slotId: string, time: number) {
    const slot = slots.get(key(a, slotId));
    if (!slot || !visible(a, slot, time)) throw new ServiceError('NOT_FOUND');
    return slot;
  }
  function releaseHolds(slot: Slot) {
    for (const bookingId of slot.claims) {
      const r = locate(slot.allocation, bookingId);
      if (r.value.state === 'HELD') finance.close(r, 'RELEASED');
    }
  }

  // Both the command and verified Payments notices resolve the current source obligation.
  // A stale callback can never supply the decision or the amount.
  function reconcile(r: Reservation, obligationId: string | undefined, trace: string, cause: string) {
    if (r.value.owner === 'LEGACY' || !r.grant) throw new ServiceError('FORBIDDEN');
    const intent = finance.verify(r, obligationId);
    const grant = r.value.state === 'HELD' ? check(r.grant) : undefined;
    const time = now();
    expire(r, time);
    if (intent.status === 'REVERSED') {
      if (r.value.state === 'HELD') finance.close(r,
        loaded?.state.actor.role === 'employee' ? 'CANCELLED' : 'RELEASED', 'REVERSED', 'DECLINED');
      if (r.value.state === 'CONFIRMED') finance.close(r, 'CANCELLED', 'REVERSED', 'DECLINED');
    }
    if (r.value.state === 'HELD') {
      const reason = !grant?.active || grant.employmentId !== r.employmentId ? 'REVOKED'
        : describe(r.slot, time).availability !== 'PUBLISHED' || !r.slot.claims.has(r.value.bookingId) ? 'LOST_INVENTORY'
        : intent.status === 'REJECTED' || intent.status === 'EXPIRED' ? 'DECLINED' : undefined;
      if (reason) {
        // A failed employee commitment can cancel its own hold. Recovery workers can release it.
        finance.close(r, loaded?.state.actor.role === 'employee' ? 'CANCELLED' : 'RELEASED', 'PENDING', reason);
      } else if (intent.status === 'CONFIRMED' || intent.status === 'COMMITTED') {
        finance.commit(r, intent, time, trace, cause);
      }
    }
    finance.recover(r, intent);
  }

  const service = defineService(domain, {
    async listBookingSlots({ from, kind, cursor }, context) {
      const a = context.authority;
      requireRole(a, 'employee', 'site-admin');
      const time = now();
      const items = [];
      for (const s of slots.values()) {
        if (!visible(a, s, time) || (kind && s.allocation.slot.kind !== kind)
          || Date.parse(s.allocation.slot.startsAt) < Date.parse(from)) continue;
        expireSlot(s, time);
        items.push(describe(s, time));
      }
      return page(context, cursor, items, item => item.slotId, [from, kind ?? '']);
    },
    async getBookingSlot({ id }, { authority: a }) {
      requireRole(a, 'employee', 'site-admin');
      const time = now();
      const slot = findSlot(a, id, time);
      expireSlot(slot, time);
      return describe(slot, time);
    },
    async setBookingSlotAvailability({ id, availability, expectedVersion }, { authority: a }) {
      requireRole(a, 'site-admin');
      active(bind(a));
      const time = now();
      const slot = findSlot(a, id, time);
      const revision = slot.allocation.slot;
      expectVersion(revision, expectedVersion);
      if (availability === 'PUBLISHED' && !publishable(slot, time)) throw new ServiceError('CONFLICT');
      expireSlot(slot, time);
      if (availability !== revision.availability) {
        revision.availability = availability;
        revision.version++;
        if (availability === 'PAUSED') releaseHolds(slot);
      }
      return describe(slot, time);
    },
    async createBookingHold({ slotId, bookingId, expectedVersion }, { authority: a }) {
      requireRole(a, 'employee');
      const grant = bind(a);
      const employmentId = currentEmployment(active(grant));
      const time = now();
      const slot = findSlot(a, slotId, time);
      const allocation = slot.allocation;
      expectVersion(allocation.slot, expectedVersion);
      expireSlot(slot, time);
      const k = key(a, bookingId);
      if (reservations.has(k) || describe(slot, time).remaining <= 0
        || [...slot.claims].some(claim => locate(a, claim).principal === a.principal)) {
        throw new ServiceError('CONFLICT');
      }
      const expiry = Math.min(time + holdMs, Date.parse(allocation.verifiedUntil), Date.parse(allocation.slot.startsAt));
      const value = domain.operations.createBookingHold.output.parse({
        ...visit(slot, bookingId, 1), owner: 'PLATFORM', state: 'HELD', expiresAt: new Date(expiry).toISOString(),
        pricePaise: allocation.slot.pricePaise,
      });
      reservations.set(k, { slot, principal: a.principal, employmentId, grant, value });
      slot.claims.add(bookingId);
      return value;
    },
    async confirmBooking({ bookingId, obligationId, expectedVersion }, context) {
      const a = context.authority;
      const r = own(a, bookingId);
      if (r.grant?.grantId !== a.grantId || r.grant.grantVersion !== a.grantVersion) throw new ServiceError('FORBIDDEN');
      if (r.value.state === 'EXPIRED') throw new ServiceError('EXPIRED');
      expectVersion(r.value, expectedVersion);
      if (r.value.state !== 'HELD') throw new ServiceError('CONFLICT');
      reconcile(r, obligationId, context.correlationId, context.operationId ?? context.correlationId);
      return confirmedResult(r);
    },
    async getBooking({ id }, { authority: a }) {
      return { booking: own(a, id).value };
    },
    async listMyBookings({ cursor }, context) {
      const a = context.authority;
      requireRole(a, 'employee');
      const employmentId = currentEmployment(active(bind(a)));
      const time = now();
      const rows = [];
      for (const r of reservations.values()) {
        if (r.principal !== a.principal || r.employmentId !== employmentId || !inTower(a, r.slot)) continue;
        expire(r, time);
        rows.push(r.value);
      }
      return page(context, cursor, rows, row => row.bookingId, [employmentId]);
    },
    async cancelBooking({ id, expectedVersion }, { authority: a }) {
      const r = own(a, id);
      if (r.value.owner !== 'PLATFORM') throw new ServiceError('FORBIDDEN');
      if (r.value.state === 'EXPIRED') throw new ServiceError('EXPIRED');
      expectVersion(r.value, expectedVersion);
      if (r.value.state !== 'HELD' && r.value.state !== 'CONFIRMED') throw new ServiceError('CONFLICT');
      const time = now();
      expire(r, time);
      if (time >= Date.parse(r.value.startsAt)) throw new ServiceError('EXPIRED');
      finance.close(r, 'CANCELLED');
      return cancelledResult(r);
    },
    async listTowerBookings({ id, cursor }, context) {
      const a = context.authority;
      requireRole(a, 'lobby-manager');
      if (!a.shiftId || a.resource !== id) throw new ServiceError('FORBIDDEN');
      const time = now();
      const rows = [];
      for (const { value, slot } of reservations.values()) {
        if (!inTower(a, slot) || value.state !== 'CONFIRMED') continue;
        rows.push({ ...visit(slot, value.bookingId, value.version), owner: value.owner,
          state: value.state, overdue: time >= Date.parse(value.endsAt) });
      }
      return page(context, cursor, rows, row => row.bookingId);
    },
  });

  return {
    async dispatch(call: GatewayCall) {
      // Revalidate before the runtime can return a journalled success.
      const actor = authority.safeParse(call?.authority);
      if (actor.success && actor.data.tenant === call.tenant && actor.data.campus === call.campus) active(bind(actor.data));
      const value = await service.dispatch(call);
      // A local command receipt bypasses the handler. Recheck the original employment
      // even if the writer reports a replacement job under the same session and grant.
      if (!loaded && actor.success && actor.data.role === 'employee' &&
        value && typeof value === 'object' && 'bookingId' in value && typeof value.bookingId === 'string') {
        const r = locate(actor.data, value.bookingId);
        if (r.principal !== actor.data.principal || r.employmentId !== currentEmployment(active(bind(actor.data)))) {
          throw new ServiceError('FORBIDDEN');
        }
      }
      return value;
    },
    // Trusted worker entry points. Never expose these on the public gateway.
    runExpiry(scope: Tower) {
      const time = now();
      for (const s of slots.values()) if (inTower(scope, s)) {
        expireSlot(s, time);
        if (describe(s, time).availability === 'PAUSED') releaseHolds(s);
      }
    },
    loseInventory(scope: Tower, slotId: string) {
      const slot = slots.get(key(scope, slotId));
      if (!slot || !inTower(scope, slot) || slot.allocation.allocation === 'LEGACY') throw new ServiceError('NOT_FOUND');
      if (!slot.proof) return;
      slot.proof = false;
      slot.allocation.slot.version++;
      expireSlot(slot, now());
      releaseHolds(slot);
    },
    onFunding(scope: Tower, notice: Notice) {
      if (notice.type !== 'funding.confirmed' && notice.type !== 'funding.reversed') throw new ServiceError('INVALID_INPUT');
      const event = payments.emits[notice.type].safeParse(notice.data);
      if (!event.success || event.data.sourceType !== 'BOOKING'
        || (notice.eventId !== undefined && !id.safeParse(notice.eventId).success)
        || (notice.correlationId !== undefined && !id.safeParse(notice.correlationId).success)) {
        throw new ServiceError('INVALID_INPUT');
      }
      const r = locate(scope, event.data.sourceId);
      reconcile(r, event.data.obligationId, notice.correlationId ?? randomUUID(), notice.eventId ?? randomUUID());
    },
    reconcileBooking(scope: Tower, bookingId: string) {
      reconcile(locate(scope, bookingId), undefined, randomUUID(), randomUUID());
    },
    onDeparture(scope: Tower, notice: Departure) {
      if (notice.type !== 'identity.grant.revoked' && notice.type !== 'identity.employee.offboarded') {
        throw new ServiceError('INVALID_INPUT');
      }
      const event = identity.emits[notice.type].safeParse(notice.data);
      if (!event.success) throw new ServiceError('INVALID_INPUT');
      const data = event.data;
      const time = now();
      for (const r of reservations.values()) {
        if (!inTower(scope, r.slot) || r.principal !== data.principalId) continue;
        if ('grantId' in data) {
          if (r.grant?.grantId !== data.grantId) continue;
          expire(r, time);
          if (r.value.state === 'HELD') finance.close(r, 'RELEASED', 'PENDING', 'REVOKED');
        } else if (data.employmentId === r.employmentId) {
          expire(r, time);
          if (r.value.state === 'HELD') finance.close(r, 'RELEASED', 'PENDING', 'OFFBOARDED');
          if (r.value.state !== 'CONFIRMED' || Date.parse(r.value.startsAt) <= time) continue;
          if (r.value.owner === 'PLATFORM') finance.close(r, 'CANCELLED', 'PENDING', 'OFFBOARDED');
          else {
            const bookingId = r.value.bookingId;
            const k = key(scope, bookingId);
            const { tenant, campus, resource } = scope;
            if (!legacyCases.has(k)) legacyCases.set(k, { tenant, campus, resource, bookingId, caseId: randomUUID() });
          }
        }
      }
    },
    // Only a verified import from the original owner may close a legacy record.
    onLegacyClosure(scope: Tower, closure: Closure) {
      const { bookingId, state, version, verifiedAt, caseId } = closure;
      const r = locate(scope, bookingId);
      const old = r.value;
      if (old.owner !== 'LEGACY') throw new ServiceError('FORBIDDEN');
      if (!instant.safeParse(verifiedAt).success || Date.parse(verifiedAt) > now()
        || !Number.isSafeInteger(version) || !['CANCELLED','FULFILLED'].includes(state)) {
        throw new ServiceError('INVALID_INPUT');
      }
      if (version === old.version && state === old.state && verifiedAt === old.verifiedAt) return;
      if (old.state !== 'CONFIRMED' || version <= old.version || Date.parse(verifiedAt) < Date.parse(old.verifiedAt)) {
        throw new ServiceError('VERSION_CONFLICT');
      }
      const k = key(scope, bookingId);
      if (legacyCases.get(k)?.caseId !== caseId) throw new ServiceError('CONFLICT');
      r.value = { ...old, state, verifiedAt, version };
      r.slot.claims.delete(bookingId);
      legacyCases.delete(k);
    },
    recordFulfilment(scope: Tower, bookingId: string, expectedVersion: number) {
      const r = locate(scope, bookingId);
      const old = r.value;
      if (old.owner !== 'PLATFORM') throw new ServiceError('FORBIDDEN');
      expectVersion(old, expectedVersion);
      if (old.state !== 'CONFIRMED' || now() < Date.parse(old.endsAt)) throw new ServiceError('CONFLICT');
      r.value = { ...visit(r.slot, bookingId, expectedVersion + 1), state: 'FULFILLED',
        owner: 'PLATFORM', pricePaise: old.pricePaise };
      r.slot.claims.delete(bookingId);
    },
    legacyCases: (scope: Tower) => structuredClone([...legacyCases.values()].filter(c =>
      c.tenant === scope.tenant && c.campus === scope.campus && c.resource === scope.resource
    )),
    outbox: finance.outbox,
    pendingDecisions: finance.pendingDecisions,
  };
}

function confirmedResult(r: Reservation) {
  if (r.value.state === 'EXPIRED') throw new ServiceError('EXPIRED');
  if (r.value.state !== 'CONFIRMED') throw new ServiceError('CONFLICT');
  return r.value;
}
function cancelledResult(r: Reservation) {
  if (r.value.state !== 'CANCELLED') throw new ServiceError('EXPIRED');
  return r.value;
}
