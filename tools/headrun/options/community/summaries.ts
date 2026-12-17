import { operations, type Authority, type Input, type OperationName, type Output } from '@rmz/contracts';
import { ServiceError } from '@rmz/service-runtime';
import { confirmedBookings } from '../../../../services/bookings/src/pilot-report.ts';
import { outletRatings } from '../../../../services/content-and-community/src/pilot-report.ts';
import { usedBays } from '../../../../services/mobility/src/pilot-report.ts';
import { outletLedger, voucherRedemptions } from '../../../../services/payments-and-finance/src/pilot-report.ts';
import type { BenefitComponent, Report, Selection } from '../../../../services/reporting/src/index.ts';
import { confirmedArrivals } from '../../../../services/visitors-and-parcels/src/pilot-report.ts';
import type { CampusPersistence, FixtureContext } from '../../runtime/types.ts';
import { paisePerPoint } from '../commerce/checkout.ts';
import { dayMs, ist, outlet, seedActor, site } from './scope.ts';

export type Owners = Pick<CampusPersistence, 'content-and-community' | 'payments-and-finance' |
  'events' | 'mobility' | 'bookings' | 'visitors-and-parcels' | 'reporting'>;
type Result = Report['result'];
type Sale = Output<'getOrganiserEventSales'>['items'][number];
type Order = Output<'listOutletOrders'>['items'][number];
type Overview = Output<'getSecurityOverview'>;
type Settlement = Extract<Result, { type: 'ORGANISER_SALES' }>['settlements'][number];
type Source = 'getDailyReconciliation' | 'getSecurityOverview' | 'getOrganiserEventSales' | 'listOutletOrders';

const payments = seedActor('payments-worker', site.campus, 'payments-and-finance.lookup');
const parking = seedActor('mobility-worker', 'parking-a', 'mobility.worker');
const bookings = seedActor('booking-recovery', 'tower-a', 'bookings.recovery');
const arrivals = seedActor('outbox-publisher', 'desk-a', 'events.publish');

export const businessDay = (at: number) => new Date(at + ist).toISOString().slice(0, 10);
function check(ok: unknown): asserts ok {
  if (!ok) throw new ServiceError('UNAVAILABLE');
}

function security(rows: Overview['rows'], incidents: number, rounds: number): Result {
  const gates = new Set<string>(), duties = new Set<string>(), cases = new Set<string>(), patrols = new Set<string>();
  let completed = 0;
  const responseTimes: number[] = [];
  for (const row of rows) {
    if (row.kind === 'GATE' && row.status === 'LIVE') gates.add(row.gateId);
    if (row.kind === 'DUTY') duties.add(row.dutyId);
    if (row.kind === 'ROUND') {
      check(!patrols.has(row.roundId));
      patrols.add(row.roundId);
      if (row.completedAt) completed++;
    }
    if (row.kind === 'INCIDENT') {
      check(!cases.has(row.incident.incidentId));
      cases.add(row.incident.incidentId);
      if (row.acknowledgedAt) {
        const delay = Date.parse(row.acknowledgedAt) - Date.parse(row.incident.openedAt);
        check(delay >= 0);
        responseTimes.push(delay);
      }
    }
  }
  check(cases.size === incidents && patrols.size === rounds);
  responseTimes.sort((a, b) => a - b);
  const responses = responseTimes.length;
  const medianResponseMs = responses ? Math.round((responseTimes[Math.floor((responses - 1) / 2)] +
    responseTimes[Math.floor(responses / 2)]) / 2) : null;
  return { type: 'SECURITY_DAILY', staffedGates: duties.size ? gates.size : 0, guardsOnDuty: duties.size,
    roundsCompleted: completed, incidents, responses, medianResponseMs };
}

function organiserSales(eventId: string, day: string, items: Sale[], gross: number, confirmed: number): Result {
  const groups = new Map<string, Settlement>();
  let admissions = 0, bookings = 0, salesPaise = 0, refundsPaise = 0;
  let total = 0, booked = 0;
  const ids = new Set<string>();
  for (const item of items) {
    check(!ids.has(item.registrationId));
    ids.add(item.registrationId);
    const active = item.state === 'CONFIRMED' || item.state === 'ADMITTED';
    if (active) booked++;
    const receipt = item.receipt;
    check(!active || receipt);
    if (receipt) total += item.pricePaise;
    if (!receipt || businessDay(Date.parse(item.bookedAt)) !== day) continue;
    if (active) bookings++;
    if (item.state === 'ADMITTED') admissions++;
    salesPaise += item.pricePaise;
    refundsPaise += receipt.refundedCashPaise;
    if (!receipt.dueAt) {
      check(!receipt.partnerPayablePaise && !receipt.settledAt);
      continue;
    }
    const dueOn = businessDay(Date.parse(receipt.dueAt));
    const paidOn = receipt.settledAt ? businessDay(Date.parse(receipt.settledAt)) : null;
    const termsVersion = receipt.terms.version;
    const key = JSON.stringify([receipt.terms.termsId, termsVersion, dueOn, paidOn]);
    const group = groups.get(key) ?? { termsVersion, dueOn, paidOn, payoutPaise: 0 };
    group.payoutPaise += receipt.partnerPayablePaise;
    groups.set(key, group);
  }
  check(total === gross && booked === confirmed);
  if (groups.size > 100) throw new ServiceError('RATE_LIMITED');
  const settlements = [...groups.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, group]) => group);
  return { type: 'ORGANISER_SALES', eventId, bookings, admissions, salesPaise, refundsPaise, settlements };
}

function allocations(rows: Awaited<ReturnType<typeof outletLedger>>['benefits']) {
  const components: BenefitComponent[] = [];
  for (const { discount, voucher, value, points } of rows) {
    // These ephemeral labels identify disjoint components within one verified
    // balance. S13 stores only net totals, never order or payment references.
    const add = (kind: BenefitComponent['kind'], paise: number, count?: number) => {
      if (paise) components.push({ componentId: 'allocation-' + components.length,
        kind, state: 'CONFIRMED', paise, reversedPaise: 0, ...(count && { points: count }) });
    };
    add('DISCOUNT', discount);
    add('VOUCHER', voucher);
    add('POINTS', value, points);
  }
  return components;
}

// Owner lists are bounded even if an upstream cursor is corrupt. Never publish
// a first-page subtotal or let a retry of a report consume unbounded work.
async function pages<T>(load: (cursor?: string) => Promise<{ items: T[]; nextCursor?: string }>) {
  const rows: T[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await load(cursor);
    rows.push(...page.items);
    cursor = page.nextCursor;
    if (rows.length > 500 || cursor && (seen.has(cursor) || seen.size >= 9)) throw new ServiceError('RATE_LIMITED');
    if (cursor) seen.add(cursor);
  } while (cursor);
  return rows;
}

export async function summary(context: FixtureContext, owners: Owners, actor: Authority, selection: Selection):
  Promise<{ result: Result; components?: BenefitComponent[] }> {
  const { day, type, itemId } = selection;
  const from = new Date(day + 'T00:00:00+05:30');
  const until = new Date(from.getTime() + dayMs);
  function permitted(name: OperationName) {
    const permission = operations[name].permission;
    if (!context.current(actor) || !actor.permissions.includes(permission) || !context.assigned(actor, permission)) {
      throw new ServiceError('FORBIDDEN');
    }
  }
  async function read<K extends Source>(name: K, input: Input<K>) {
    permitted(name);
    const response = await context.readForMember?.(actor, actor.resource, name, input);
    permitted(name);
    check(response);
    return response;
  }
  switch (type) {
    case 'FINANCE_DAILY': {
      const ledger = await read('getDailyReconciliation', { businessDay: day });
      check(ledger.businessDay === day);
      return { result: { type, reconciliationId: 'pilot-ledger-' + day + '-v' + ledger.version,
        collectionsPaise: ledger.collectedPaise, refundsPaise: ledger.refundedPaise, payoutsPaise: ledger.payoutPaise,
        retainedPaise: ledger.retainedPaise, disputedPaise: ledger.heldPaise, carryForwardPaise: ledger.carriedPaise,
        unexplainedItems: ledger.unexplainedCount } };
    }
    case 'SECURITY_DAILY': {
      let incidents = -1, rounds = -1;
      const rows = await pages<Overview['rows'][number]>(async cursor => {
        const page = await read('getSecurityOverview', { day, cursor, limit: 100 });
        const count = page.openIncidents + page.closedIncidents;
        check(page.day === day && (incidents < 0 || incidents === count && rounds === page.roundsDue));
        incidents = count;
        rounds = page.roundsDue;
        return { items: page.rows, nextCursor: page.nextCursor };
      });
      return { result: security(rows, incidents, rounds) };
    }
    case 'TENANT_USAGE': {
      const [bays, visitors, vouchers, confirmed] = await Promise.all([
        usedBays(owners.mobility, parking, from, until),
        confirmedArrivals(owners['visitors-and-parcels'].pool, arrivals, from, until),
        voucherRedemptions(owners['payments-and-finance'].pool, payments, from, until),
        confirmedBookings(owners.bookings.pool, bookings, from, until),
      ]);
      return { result: { type, ...bays, visitorArrivals: visitors,
        voucherRedemptions: vouchers, confirmedBookings: confirmed } };
    }
    case 'OUTLET_DAILY': {
      permitted('getRatingSummary');
      const items = await pages<Order>(cursor => read('listOutletOrders', { id: outlet, cursor }));
      check(items.every(order => order.outletId === outlet));
      const orders = items.filter(row => businessDay(Date.parse(row.createdAt)) === day &&
        ['ACCEPTED','PREPARING','READY','COLLECTED','DELIVERED'].includes(row.status));
      check(orders.every(row => !row.reviewOpen));
      const [{ benefits, ...money }, scores] = await Promise.all([
        outletLedger(owners['payments-and-finance'].pool, payments, outlet, orders, paisePerPoint),
        outletRatings(owners['content-and-community'].pool, actor, from, until),
      ]);
      return { result: { type, orders: orders.length, ...money, ...scores }, components: allocations(benefits) };
    }
    case 'ORGANISER_SALES': {
      check(itemId);
      let gross = -1, confirmed = -1;
      const items = await pages<Sale>(async cursor => {
        const page = await read('getOrganiserEventSales', { id: itemId, cursor });
        check(page.eventId === itemId && (gross < 0 || gross === page.grossPaise && confirmed === page.bookedCount));
        gross = page.grossPaise;
        confirmed = page.bookedCount;
        return page;
      });
      return { result: organiserSales(itemId, day, items, gross, confirmed) };
    }
    case 'CONTENT_ENGAGEMENT':
      // No approved view/tap catalogue or redemption source. Poll response
      // counts are available through S12 and are not evidence of a view.
      throw new ServiceError('UNAVAILABLE');
  }
}
