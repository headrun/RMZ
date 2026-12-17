import type { Authority } from '@rmz/contracts/core';
import { domain } from '@rmz/contracts/reporting';
import type { GatewayCall } from '@rmz/service-runtime';
import { createService, type Report, type ReportingOptions } from '../src/index.ts';

export const scope = { tenant: 't1', campus: 'c1', resource: 'outlet-1' };
export const actor: Authority = {
  ...scope, role: 'outlet', principal: 'p1', grantId: 'g1', grantVersion: 5, shiftId: 's1', sessionId: 'session-1',
  permissions: Object.values(domain.operations).map(op => op.permission),
};
export const start = Date.parse('2026-12-15T18:30:00Z');
export const initial: Report = {
  version: 11, day: '2026-12-15', asOf: new Date(start).toISOString(), freshness: 'CURRENT',
  result: { type: 'OUTLET_DAILY', salesPaise: 22000, refundsPaise: 1000, payoutsPaise: 20000,
    orders: 3, ratings: 2, ratingSum: 9 },
};
export const selection = { day: initial.day, type: initial.result.type };
export const request = { exportId: 'export-1', snapshotVersion: 11, ...selection };
export const ref = { ...scope, exportId: request.exportId };
export const claim = { exportId: request.exportId, expectedVersion: 3 };
export const event = {
  eventId: 'interaction-1', occurredAt: new Date(start).toISOString(), client: 'partner-portal',
  catalogueId: 'outlet.report.viewed', release: '1.0.0', outcome: 'VIEWED', durationMs: 80,
};

export function fixture(overrides: ReportingOptions = {}) {
  let time = start;
  let counter = 0;
  const row = { ...scope, role: actor.role, report: structuredClone(initial), bytesProcessed: 512 };
  const service = createService({
    now: () => time, maximumBytesBilled: 1024, bigQuery: { read: async () => row },
    canAccessReport: async () => true,
    permitsInteraction: async (origin, data) => origin.role === 'outlet' && origin.resource === scope.resource &&
      data.client === event.client && data.release === event.release && data.catalogueId === event.catalogueId,
    ...overrides,
  });
  function call(operation: keyof typeof domain.operations, input: GatewayCall['input'], actorChanges: Partial<Authority> = {},
    operationId = 'synthetic-operation-key-' + ++counter) {
    const authority = { ...actor, ...actorChanges };
    return service.dispatch({
      domain: 'reporting', operation, input, authority, operationId, tenant: authority.tenant,
      campus: authority.campus, correlationId: 'trace',
    });
  }
  const status = () => call('getReportExport', { exportId: ref.exportId });
  async function ready() {
    await call('requestReportExport', request);
    await service.processExport(ref);
  }
  return { service, call, row, ready, status, advance: (ms: number) => { time += ms; } };
}

export const benefitsInput = { id: actor.resource, day: initial.day, snapshotVersion: initial.version };
export const benefits = {
  outletId: actor.resource, day: initial.day, asOf: initial.asOf, version: initial.version,
  discountPaise: 450, voucherRedemptions: 1, voucherPaise: 600, pointsRedeemed: 4, pointsValuePaise: 400,
};
export const benefitView = {
  ...scope, role: actor.role, day: initial.day, version: initial.version, asOf: initial.asOf, bytesProcessed: 100,
  components: [
    { componentId: 'd', kind: 'DISCOUNT', state: 'CONFIRMED', paise: 500, reversedPaise: 50 },
    { componentId: 'd', kind: 'DISCOUNT', state: 'CONFIRMED', paise: 500, reversedPaise: 50 },
    { componentId: 'v', kind: 'VOUCHER', state: 'CONFIRMED', paise: 800, reversedPaise: 200 },
    { componentId: 'returned', kind: 'VOUCHER', state: 'CONFIRMED', paise: 200, reversedPaise: 200 },
    { componentId: 'disputed', kind: 'VOUCHER', state: 'DISPUTED', paise: 400, reversedPaise: 0 },
    { componentId: 'p', kind: 'POINTS', state: 'CONFIRMED', paise: 500, reversedPaise: 100, points: 5, reversedPoints: 1 },
    { componentId: 'pending', kind: 'DISCOUNT', state: 'PENDING', paise: 500, reversedPaise: 0 },
  ],
} as const;
