import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { domain } from '@rmz/contracts/mobility';
import type { Authority, ErrorCode } from '@rmz/contracts/core';
import { ServiceError, type Context, type Handlers } from '@rmz/service-runtime';
import { guestSite, type ActiveVisit, type VisitorAccess } from './guest.ts';

type Ops = typeof domain.operations;
export type Actions = Handlers<typeof domain>;
export type Result<K extends keyof Ops> = ReturnType<Ops[K]['output']['parse']>;
export type Ticket = Result<'getParkingSession'>;
export type Reservation = Result<'getEvReservation'>;
type Proof = Parameters<Actions['identifyParkingVehicle']>[0]['proof'];
type Slot = Result<'listEvSlots'>['slots'][number];
export type MeterAction = NonNullable<Parameters<Actions['reconcileEvSession']>[0]['action']>;
type Bay = Result<'listParkingBays'>['bays'][number];
export type Scope = Pick<Authority, 'tenant' | 'campus' | 'resource'>;
export type Duty = Pick<Authority, 'principal' | 'shiftId'>;
type Vehicle = Result<'listMobilityVehicles'>['vehicles'][number] & {
  owner: string; payer: Ticket['payer']; identityHint: string;
};
export type Tariff = { feePaise: number; benefitPaise: number };
export interface Inventory extends Scope {
  bays: Omit<Bay, 'occupied'>[];
  vehicles: Vehicle[];
  evSlots: (Slot & Tariff)[];
  evQuota: number;
}
export interface MeterEvidence {
  reservationId: string; slotId: string; tariffId: string; reading: NonNullable<Reservation['reading']>;
  state: 'CHARGING' | 'INTERRUPTED' | 'COMPLETED';
  invoice?: { obligationId: string; receiptId?: string; amountPaise: number; invoiceId: string };
}
export interface Options {
  inventory?: Inventory[];
  now?: () => number;
  // Called even for idempotent replays. Include visit-specific residual rights here.
  current?: (actor: Authority, operation: string, targetId?: string) => boolean;
  // The current S05 entitlement for this exact, authenticated visitor grant.
  visitorAccess?: (actor: Authority) => VisitorAccess | undefined;
  eligible?: (scope: Scope, vehicleId: string) => boolean;
  identify?: (scope: Scope, proof: Proof) => {
    vehicleId: string; passageId: string; direction: 'IN' | 'OUT'; expiresAt: string; visit?: ActiveVisit;
    linkedId?: string;
  } | undefined;
  /** Verify a short-lived reader decision against the original on-duty operator. */
  identifyPass?: (scope: Scope, actor: Authority, validationId: string) => Promise<ReturnType<NonNullable<Options['identify']>>>;
  /** Resolve plate and tag observations against this facility's registered vehicles. */
  identifyReading?: (scope: Scope, actor: Authority, proof: Exclude<Proof, { method: 'CAMPUS_PASS' }>,
    registered: readonly string[]) => Promise<ReturnType<NonNullable<Options['identify']>>>;
  assignment?: (scope: Scope, assignmentId: string) => Required<Duty> | undefined;
  deliverPin?: (scope: Scope, owner: string, sessionId: string, pin: string) => void;
  // An encrypted, in-app delivery is never queued for an external provider.
  inAppPin?: (scope: Scope, owner: string) => boolean;
  readPin?: (owner: string, id: string) => string | undefined;
  quote?: (scope: Scope, sessionId: string, mode: Ticket['service']['mode']) => Tariff;
  slotAvailable?: (scope: Scope, slotId: string, version: number) => boolean;
  walkIn?: (scope: Scope, slot: Slot) => boolean;
  // Optional, trusted feed. Existing vehicles and booked slots cannot be changed.
  supplement?: (scope: Scope) => Pick<Inventory, 'vehicles' | 'evSlots'> | undefined;
  meter?: (scope: Scope, reservationId: string) => MeterEvidence | undefined;
  control?: (scope: Scope, action: MeterAction, current: Reservation, slot: Slot & Tariff) => MeterEvidence | undefined;
  canRecover?: (actor: Authority, operationId: string, originalPrincipal: string) => boolean;
  verifiedMissing?: (actor: Authority, operationId: string) => boolean;
}
export type Payment = {
  source: 'PARKING' | 'EV'; id: string; obligationId: string; cashPaise: number;
} & ({ state: 'SETTLED'; receiptId: string } | { state: 'UNPAID' | 'REVERSED' });
export type Work =
  | { type: 'parking.exit-authorised'; data: ReturnType<typeof domain.emits['parking.exit-authorised']['parse']> }
  | { type: 'collect' | 'visitor-checkout' | 'verify-zero' | 'request-payment' | 'escalate' | 'reverse' | 'release-benefit';
      sourceId: string; obligationId: string; cashPaise: number };
type Valet = {
  duty: Required<Duty>; expires: number; mac: Buffer; failures: number;
  recipient?: string;
  requestedAt?: string; offer?: { assignmentId: string; duty: Required<Duty> };
};
export type Parking = {
  view: Ticket; vehicle: Vehicle; valet?: Valet; visit?: ActiveVisit; paymentOpenedAt?: string;
  /** Older sessions did not preserve the allocation before a bay changed pools. */
  poolAtEntry?: Bay['pool'];
};
export type Ev = { view: Reservation; vehicle: Vehicle; slot: Slot & Tariff; invoiceId?: string };
type Operation = {
  principal: string; grantId: string; role: string; shiftId?: string;
  operation: string; entityId: string; version: number;
};

export function requireThat(condition: unknown, code: ErrorCode = 'CONFLICT'): asserts condition {
  if (!condition) throw new ServiceError(code);
}
export function checkVersion(record: { version: number }, expected: number) {
  requireThat(record.version === expected, 'VERSION_CONFLICT');
}
export function matches(a: Duty, b: Duty) {
  return a.principal === b.principal && a.shiftId === b.shiftId;
}
export const key = ({ tenant, campus, resource }: Scope) => JSON.stringify([tenant, campus, resource]);
export const at = (millis: number) => new Date(millis).toISOString();
export const businessKey = (campus: string, id: string) => JSON.stringify([campus, id]);

export class Facility {
  readonly scope: Scope;
  readonly bays: Bay[];
  readonly parking = new Map<string, Parking>();
  readonly dropoffs = new Map<string, Result<'requestValetDropoff'>>();
  readonly ev = new Map<string, Ev>();
  readonly operations = new Map<string, Operation[]>();
  readonly work = new Map<string, Work>();
  readonly releases = new Map<string, { duty: Required<Duty>; reason: string }>();
  version = 1;

  constructor(readonly inventory: Inventory) {
    const { tenant, campus, resource, bays } = inventory;
    this.scope = { tenant, campus, resource };
    this.bays = bays.map(bay => ({ ...bay, occupied: false }));
  }

  remember(ctx: Context, record: { id: string; version: number }) {
    const { principal, grantId, role, shiftId } = ctx.authority;
    const records = this.operations.get(ctx.operationId!) ?? [];
    records.push({
      principal, grantId, role, shiftId, operation: ctx.operation, entityId: record.id, version: record.version,
    });
    this.operations.set(ctx.operationId!, records);
  }

  action(type: Exclude<Work['type'], 'parking.exit-authorised'>, record: Ticket | Reservation) {
    const { settlement } = record;
    const index = JSON.stringify([type, settlement.obligationId]);
    if (!this.work.has(index)) this.work.set(index, {
      type, sourceId: record.id, obligationId: settlement.obligationId,
      cashPaise: settlement.state === 'UNPRICED' ? 0 : settlement.cashPaise,
    });
  }

  price(record: Ticket | Reservation, tariff: Tariff) {
    const { feePaise, benefitPaise } = tariff;
    requireThat([feePaise, benefitPaise].every(Number.isSafeInteger) &&
      benefitPaise >= 0 && feePaise >= benefitPaise, 'UNAVAILABLE');
    record.settlement = { state: 'PENDING', obligationId: record.settlement.obligationId,
      feePaise, benefitPaise, cashPaise: feePaise - benefitPaise };
    // A zero due requires verified funding and a receipt too. No cash command.
    if (!record.settlement.cashPaise) this.action('verify-zero', record);
    else if ('payer' in record && record.payer === 'VISITOR') this.action('visitor-checkout', record);
    else this.action('collect', record);
  }

  authorise(view: Ticket) {
    const settlement = view.settlement.state;
    requireThat(view.state === 'EXIT_REQUESTED' && (settlement === 'PENDING' || settlement === 'SETTLED'));
    view.state = 'EXIT_AUTHORISED';
    this.work.set(view.id, { type: 'parking.exit-authorised', data: {
      sessionId: view.id, obligationId: view.settlement.obligationId, settlement,
    } });
  }
}

export class Store {
  readonly facilities = new Map<string, Facility>();
  readonly passages = new Set<string>();
  readonly activeCars = new Set<string>();
  readonly claims = new Map<string, Ev>();
  readonly providerSessions = new Map<string, string>();
  readonly now: () => number;

  constructor(readonly options: Options, private readonly secret: Buffer = randomBytes(32)) {
    this.now = options.now ?? Date.now;
    const physicalBays = new Set<string>();
    const slots = new Map<string, Slot>();
    const schedules = new Map<string, Slot[]>();
    for (const inventory of structuredClone(options.inventory ?? [])) {
      const { campus, vehicles, evSlots, bays } = inventory;
      requireThat(!this.facilities.has(key(inventory)) && new Set(vehicles.map(v => v.id)).size === vehicles.length);
      const fixed = new Set<string>();
      for (const bay of bays) {
        const id = businessKey(campus, bay.id);
        requireThat(!physicalBays.has(id));
        physicalBays.add(id);
        if (bay.fixedVehicleId) {
          requireThat(bay.pool === 'FIXED' && !fixed.has(bay.fixedVehicleId) &&
            vehicles.some(v => v.id === bay.fixedVehicleId));
          fixed.add(bay.fixedVehicleId);
        }
      }
      for (const slot of evSlots) {
        const id = businessKey(campus, slot.id);
        const prior = slots.get(id);
        requireThat(Date.parse(slot.startsAt) < Date.parse(slot.endsAt) && (!prior ||
          (prior.chargerId === slot.chargerId && prior.startsAt === slot.startsAt && prior.endsAt === slot.endsAt)));
        if (!prior) {
          const charger = businessKey(campus, slot.chargerId);
          const schedule = schedules.get(charger) ?? [];
          schedule.push(slot);
          schedules.set(charger, schedule);
          slots.set(id, slot);
        }
      }
      this.facilities.set(key(inventory), new Facility(inventory));
    }
    // A physical interval must have one canonical identifier across tenants.
    for (const schedule of schedules.values()) {
      schedule.sort((a, b) => Date.parse(a.startsAt) - Date.parse(b.startsAt));
      for (let i = 1; i < schedule.length; i++) {
        requireThat(Date.parse(schedule[i - 1].endsAt) <= Date.parse(schedule[i].startsAt));
      }
    }
  }

  facility(scope: Scope) {
    const site = this.facilities.get(key(scope));
    requireThat(site, 'FORBIDDEN');
    return site;
  }

  site({ authority, operation, operationId }: Context, roles: string[], targetId?: string) {
    requireThat(roles.includes(authority.role), 'FORBIDDEN');
    if (['parking', 'valet'].includes(authority.role)) requireThat(authority.shiftId, 'FORBIDDEN');
    // The runtime queues mutations behind its replay guard. Check authority
    // again on execution in case duty ended after dispatch.
    if (operationId) requireThat(this.options.current?.(authority, operation, targetId), 'FORBIDDEN');
    if (authority.role === 'visitor') return guestSite(this, authority, operation, targetId);
    return this.facility(authority);
  }

  mac(...parts: string[]) {
    return createHmac('sha256', this.secret).update(JSON.stringify(parts)).digest();
  }

  page<T extends { id: string }>(ctx: Context, rows: T[], cursor?: string) {
    const a = ctx.authority;
    const token = (id: string) => this.mac(key(a), a.principal, a.grantId, a.role, ctx.operation, id).toString('base64url');
    // The ID contract requires an alphanumeric start. Legacy MACs never contain a dot.
    const prefix = 'v1.';
    const signature = cursor?.startsWith(prefix) ? cursor.slice(prefix.length) : cursor;
    const from = cursor ? rows.findIndex(row => token(row.id) === signature) + 1 : 0;
    requireThat(!cursor || from > 0, 'INVALID_INPUT');
    const items = rows.slice(from, from + 100);
    const more = from + items.length < rows.length ? { nextCursor: prefix + token(items.at(-1)!.id) } : {};
    return { items, ...more };
  }

  active(site: Facility, vehicleId: string) {
    const vehicle = site.inventory.vehicles.find(v => v.id === vehicleId);
    requireThat(vehicle && this.options.eligible?.(site.scope, vehicleId), 'FORBIDDEN');
    return vehicle;
  }

  obligation() { return { state: 'UNPRICED' as const, obligationId: randomUUID() }; }
}
