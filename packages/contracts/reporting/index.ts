import { z } from 'zod';
import { id, instant, paise, revision, type Domain } from '@rmz/contracts/core';

const count = z.int().nonnegative();
const day = z.iso.date();
const variants = [
  z.strictObject({
    type: z.literal('TENANT_USAGE'), fixedBaysUsed: count, flexibleBaysUsed: count,
    visitorArrivals: count, voucherRedemptions: count, confirmedBookings: count,
  }),
  z.strictObject({
    type: z.literal('SECURITY_DAILY'), staffedGates: count, guardsOnDuty: count,
    roundsCompleted: count, incidents: count, responses: count, medianResponseMs: count.nullable(),
  }),
  z.strictObject({
    type: z.literal('CONTENT_ENGAGEMENT'), publicationId: id,
    views: count, taps: count, redemptions: count,
  }),
  z.strictObject({
    type: z.literal('FINANCE_DAILY'), reconciliationId: id, collectionsPaise: paise,
    refundsPaise: paise, payoutsPaise: paise, retainedPaise: paise,
    disputedPaise: paise, carryForwardPaise: paise, unexplainedItems: count,
  }),
  z.strictObject({
    type: z.literal('OUTLET_DAILY'), orders: count, salesPaise: paise, refundsPaise: paise,
    payoutsPaise: paise, ratings: count, ratingSum: count,
  }),
  z.strictObject({
    type: z.literal('ORGANISER_SALES'), eventId: id, bookings: count, admissions: count,
    salesPaise: paise, refundsPaise: paise, settlements: z.array(z.strictObject({
      termsVersion: revision, payoutPaise: paise, dueOn: day, paidOn: day.nullable(),
    })).max(100),
  }),
] as const;
const result = z.discriminatedUnion('type', variants);
const reportType = z.enum(variants.map(variant => variant.shape.type.value));
const selection = z.strictObject({ type: reportType, day, itemId: id.optional() });

const report = z.strictObject({
  day, version: revision, asOf: instant, freshness: z.enum(['CURRENT', 'DELAYED', 'GAP']), result,
});
const exportRef = z.strictObject({ exportId: id });
const queued = z.strictObject({ status: z.literal('QUEUED') });
const exportState = z.discriminatedUnion('status', [
  queued,
  z.strictObject({ status: z.literal('RUNNING') }),
  z.strictObject({ status: z.literal('READY'), expiresAt: instant }),
  z.strictObject({ status: z.literal('CLAIMED'), downloadId: id, expiresAt: instant }),
  z.strictObject({ status: z.literal('ACCESSED'), accessedAt: instant }),
  z.strictObject({ status: z.literal('FAILED'), reason: z.enum(['SOURCE_GAP', 'LIMIT', 'UNAVAILABLE']) }),
  z.strictObject({ status: z.literal('EXPIRED') }),
]);
const exportReceipt = exportRef.extend({ version: revision, snapshotVersion: revision, state: queued });
const claimed = exportRef.extend({ downloadId: id, expiresAt: instant, version: revision });
const interactionRef = z.strictObject({ eventId: id });
const accepted = interactionRef.extend({ status: z.literal('ACCEPTED'), acceptedAt: instant, version: revision });

const exampleSelection = { type: 'OUTLET_DAILY', day: '2026-12-15' };
const exportId = 'exp_demo_01';
const expiresAt = '2026-12-15T18:47:00Z';
const downloadId = 'download_demo_01';
const eventId = 'interaction_demo_01';
const exampleReceipt = { eventId, status: 'ACCEPTED', acceptedAt: '2026-12-15T18:36:01Z', version: 1 };
const csv = 'day,orders,salesPaise,refundsPaise,payoutsPaise,ratings,ratingSum\r\n2026-12-15,5,100000,5000,90000,3,13\r\n';

export const domain = {
  name: 'reporting',
  operations: {
    getOutletBenefits: {
      method: 'GET', path: '/api/v1/reports/outlets/{id}/benefits', permission: 'reporting.getOutletBenefits',
      input: z.strictObject({ id, day, snapshotVersion: revision }),
      output: z.strictObject({
        outletId: id, day, version: revision, asOf: instant, discountPaise: paise,
        voucherRedemptions: count, voucherPaise: paise, pointsRedeemed: count, pointsValuePaise: paise,
      }),
      example: {
        input: { id: 'cafe-a', day: '2026-12-15', snapshotVersion: 3 },
        output: {
          outletId: 'cafe-a', day: '2026-12-15', version: 3, asOf: '2026-12-15T06:00:00Z',
          discountPaise: 2500, voucherRedemptions: 2, voucherPaise: 5000,
          pointsRedeemed: 4, pointsValuePaise: 400,
        },
      },
    },
    getScopedReport: {
      method: 'GET', path: '/api/v1/reports/{type}', permission: 'reporting.getScopedReport',
      input: selection, output: report,
      example: {
        input: exampleSelection,
        output: {
          day: exampleSelection.day, version: 7, asOf: '2026-12-15T18:30:00Z', freshness: 'CURRENT',
          result: {
            type: exampleSelection.type, orders: 5, salesPaise: 100000, refundsPaise: 5000,
            payoutsPaise: 90000, ratings: 3, ratingSum: 13,
          },
        },
      },
    },
    requestReportExport: {
      method: 'POST', path: '/api/v1/exports', permission: 'reporting.requestReportExport',
      input: selection.extend({ exportId: id, snapshotVersion: revision }), output: exportReceipt,
      example: {
        input: { ...exampleSelection, exportId, snapshotVersion: 7 },
        output: { exportId, version: 1, snapshotVersion: 7, state: { status: 'QUEUED' } },
      },
    },
    getReportExport: {
      method: 'GET', path: '/api/v1/exports/{exportId}', permission: 'reporting.getReportExport',
      input: exportRef, output: exportReceipt.extend({ state: exportState }),
      example: {
        input: { exportId },
        output: { exportId, version: 3, snapshotVersion: 7, state: { status: 'READY', expiresAt: '2026-12-15T19:00:00Z' } },
      },
    },
    claimReportDownload: {
      method: 'POST', path: '/api/v1/exports/{exportId}/download', permission: 'reporting.claimReportDownload',
      input: exportRef.extend({ expectedVersion: revision }), output: claimed,
      example: {
        input: { exportId, expectedVersion: 3 },
        output: { exportId, downloadId, expiresAt, version: 4 },
      },
    },
    downloadReportExport: {
      method: 'GET', path: '/api/v1/exports/{exportId}/downloads/{downloadId}',
      permission: 'reporting.downloadReportExport',
      input: exportRef.extend({ downloadId: id }),
      output: exportRef.extend({ version: revision, contentType: z.literal('text/csv'), csv: z.string().min(1).max(1048576) }),
      example: {
        input: { exportId, downloadId },
        output: { exportId, version: 5, contentType: 'text/csv', csv },
      },
    },
    recordClientInteraction: {
      method: 'POST', path: '/api/v1/analytics/interactions', permission: 'reporting.recordClientInteraction',
      input: interactionRef.extend({
        occurredAt: instant, client: id, release: id, catalogueId: id, itemId: id.optional(),
        outcome: z.enum(['VIEWED', 'SUCCEEDED', 'DENIED', 'FAILED', 'CANCELLED']),
        durationMs: count.optional(),
      }),
      output: accepted,
      example: {
        input: {
          eventId, occurredAt: '2026-12-15T18:36:00Z', client: 'partner-portal',
          release: '1.0.0', catalogueId: 'outlet.report.viewed', outcome: 'VIEWED', durationMs: 92,
        },
        output: exampleReceipt,
      },
    },
    getClientInteraction: {
      method: 'GET', path: '/api/v1/analytics/interactions/{eventId}', permission: 'reporting.getClientInteraction',
      input: interactionRef, output: accepted,
      example: { input: { eventId }, output: exampleReceipt },
    },
  },
  emits: {},
  consumes: [
    'visitor.arrival-confirmed', 'parking.exit-authorised', 'funding.reversed',
    'delivery.completed', 'booking.confirmed', 'ticket.admitted', 'content.withdrawn',
  ],
} as const satisfies Domain;
