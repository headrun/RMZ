import type { Authority } from '@rmz/contracts';
import { domain } from '@rmz/contracts/runner-delivery';
import type { Options } from '../src/index.ts';

export const time = '2026-03-14T11:25:00.000Z';
export const tenant = 't1', campus = 'c1', resource = 'o1';
export const permissions = Object.values(domain.operations).map(op => op.permission);
export function actor(principal: string, role = 'runner', extra: Partial<Authority> = {}): Authority {
  return {
    tenant, campus, resource, principal, role, permissions,
    shiftId: 's-' + principal, sessionId: 'session-' + principal, grantId: 'grant-' + principal,
    grantVersion: 1, ...extra,
  };
}
export const a = actor('a'), b = actor('b'), c = actor('c');
export const employee = actor('customer', 'employee', { resource: 'order1', shiftId: undefined });
export const outlet = actor('shop', 'outlet');
export const worker = actor('food-worker', 'delivery-worker', {
  permissions: ['consumeDeliveryEvent', 'recoverCustody', 'readDeliveryAudit', 'verifyDelivery']
    .map(key => domain.name + '.' + key),
});
export const publisher = actor('publisher', 'outbox-publisher', { permissions: [domain.name + '.publishCompletions'] });
export function ready(orderId = 'order1', scope = worker) {
  return {
    specversion: '1.0', id: 'ready-' + orderId, type: 'order.ready',
    source: '/services/food-ordering', subject: orderId, datacontenttype: 'application/json',
    time, tenantid: scope.tenant, campusid: scope.campus, entityversion: 3,
    correlationid: 'correlation1', causationid: 'request1', schemaversion: '1.0.0',
    data: { orderId, outletId: scope.resource, fulfilment: 'DESK' },
  };
}
export function revoked(runner: Authority) {
  return {
    ...ready(), id: 'revocation-' + runner.principal, type: 'identity.grant.revoked',
    source: '/services/identity-and-tenancy', subject: runner.grantId,
    data: { principalId: runner.principal, grantId: runner.grantId },
  };
}
export function offboarded(runner: Authority) {
  return {
    ...revoked(runner), id: 'departure-' + runner.principal, type: 'identity.employee.offboarded',
    subject: 'employment1', data: { principalId: runner.principal, employmentId: 'employment1' },
  };
}
export const operationId = (n: number) => 'test-operation-synthetic-' + n;
export const address = { tenant, campus, destinationId: 'location1', tower: 'West', floor: '2', desk: 'F-3' };
export const getOrder: NonNullable<Options['loadOrder']> = query => ({
  ...query, customerId: 'customer', destinationId: 'location1', status: 'READY', funded: true, fulfilment: 'DESK',
});


export const configuration: Options = {
  clock: () => time, isCurrent: () => true, loadOrder: getOrder,
  loadDestination: () => address, loadShift: ({ shiftId }) => [a, b, c].find(d => d.shiftId === shiftId) ?? null,
};
