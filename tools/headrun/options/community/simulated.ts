import type { BenefitComponent, Report } from '../../../../services/reporting/src/index.ts';
import { audiences, type Sample } from './reports.ts';
import { dayMs, ist, site } from './scope.ts';

// These are isolated sample aggregates, independent of the pilot's transactional
// ledger. No contact details, personal activity, push targets or live analytics.
export function samples(now: number, publicationId: string, events: readonly string[]): Sample[] {
  const rows: Sample[] = [];
  const date = (offset: number) => new Date(now + ist - offset * dayMs).toISOString().slice(0, 10);
  // Align the sample clock and version with the IST day, even during the
  // first half hour after local midnight. A restart in the same hour is a replay.
  const version = Math.floor((now + ist) / 3_600_000);
  const asOf = new Date(version * 3_600_000 - ist).toISOString();
  function add(result: Report['result'], day = date(0)) {
    const itemId = result.type === 'CONTENT_ENGAGEMENT' ? result.publicationId
      : result.type === 'ORGANISER_SALES' ? result.eventId : undefined;
    rows.push({
      audience: { ...site, ...audiences[result.type] },
      selection: { type: result.type, day, ...(itemId ? { itemId } : {}) },
      report: { day, version, asOf, freshness: 'CURRENT', result },
    });
  }
  for (let offset = 0; offset < 7; offset++) {
    const day = date(offset);
    const weekday = new Date(day).getUTCDay();
    const used = [2, 16, 20, 19, 18, 14, 4][weekday];
    add({
      type: 'TENANT_USAGE', fixedBaysUsed: used, flexibleBaysUsed: Math.ceil(used / 4),
      visitorArrivals: Math.floor(used / 2), confirmedBookings: used + 1, voucherRedemptions: Math.floor(used / 3),
    }, day);
  }
  add({ type: 'SECURITY_DAILY', staffedGates: 1, guardsOnDuty: 2, roundsCompleted: 2, incidents: 0,
    responses: 0, medianResponseMs: null });
  add({ type: 'OUTLET_DAILY', orders: 21, salesPaise: 420_000, refundsPaise: 20_000,
    payoutsPaise: 320_000, ratings: 0, ratingSum: 0 });
  add({ type: 'FINANCE_DAILY', reconciliationId: 'pilot-day-' + date(0), collectionsPaise: 420_000,
    refundsPaise: 20_000, payoutsPaise: 320_000, retainedPaise: 80_000,
    disputedPaise: 0, carryForwardPaise: 0, unexplainedItems: 0 });
  add({ type: 'CONTENT_ENGAGEMENT', publicationId, views: 48, taps: 19, redemptions: 0 });
  for (const eventId of events) add({ type: 'ORGANISER_SALES', eventId, bookings: 0, admissions: 0,
    salesPaise: 0, refundsPaise: 0, settlements: [] });
  return rows;
}

export const benefits: BenefitComponent[] = [
  { componentId: 'pilot-discount', kind: 'DISCOUNT', state: 'CONFIRMED', paise: 2500, reversedPaise: 500 },
  { componentId: 'pilot-voucher', kind: 'VOUCHER', state: 'CONFIRMED', paise: 5000, reversedPaise: 0 },
  { componentId: 'pilot-points', kind: 'POINTS', state: 'CONFIRMED', paise: 800, reversedPaise: 0, points: 8 },
];

