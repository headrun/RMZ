import { z } from 'zod';
import { id, instant, revision, paise } from '@rmz/contracts/core';
import type { Domain } from '@rmz/contracts/core';

const byId = z.strictObject({ id });
const change = byId.extend({ expectedVersion: revision });
const cursor = z.strictObject({ cursor: id.optional() });
const page = cursor.extend({ id });
const item = z.strictObject({
  sku: id, name: z.string().min(1).max(160), pricePaise: paise, stock: z.int().nonnegative(),
});
const menuPage = z.strictObject({
  outletId: id, version: revision, asOf: instant, items: z.array(item).max(100), nextCursor: id.optional(),
});
const line = z.strictObject({ sku: id, quantity: z.int().positive().max(99) });
const pricedLines = z.array(line.extend({ pricePaise: paise })).min(1).max(50);
const mode = z.enum(['PICKUP', 'DESK']);
const fulfilment = z.discriminatedUnion('mode', [
  z.strictObject({ mode: z.literal('PICKUP') }),
  z.strictObject({ mode: z.literal('DESK'), destinationId: id }),
]);
const status = z.enum([
  'AWAITING_FUNDING', 'POS_PENDING', 'ACCEPTED', 'PREPARING', 'READY',
  'COLLECTED', 'DELIVERED', 'REJECTED', 'EXPIRED', 'CANCELLED',
]);
const order = z.strictObject({
  orderId: id, outletId: id, fulfilment: mode, status, reviewOpen: z.boolean(),
  grossPaise: paise, version: revision, createdAt: instant,
});
const orders = z.strictObject({ items: z.array(order).max(100), nextCursor: id.optional() });
const code = z.string().regex(/^[0-9]{6}$/);
const outletId = 'cafe-a';
const orderId = 'meal-42';
const cartId = 'cart-9';
const asOf = '2026-12-15T06:00:00Z';
const expiresAt = '2026-12-15T06:05:00Z';
const selection = { sku: 'lunch', quantity: 1 };
const lines = [{ ...selection, pricePaise: 20000 }];
const placed = {
  orderId, outletId, fulfilment: 'PICKUP', status: 'AWAITING_FUNDING', reviewOpen: false,
  grossPaise: 20000, version: 1, createdAt: '2026-12-15T06:01:00Z',
};
const ready = { ...placed, status: 'READY', version: 5 };

export const domain = {
  name: 'food-ordering',
  operations: {
    listCampusOutlets: {
      method: 'GET', path: '/api/v1/outlets', permission: 'food-ordering.listCampusOutlets',
      input: cursor,
      output: z.strictObject({
        items: z.array(z.strictObject({
          outletId: id, name: z.string().min(1).max(160), open: z.boolean(), version: revision,
        })).max(100),
        nextCursor: id.optional(),
      }),
      example: { input: {}, output: { items: [{ outletId, name: 'Cafe A', open: true, version: 12 }] } },
    },
    getOutletMenu: {
      method: 'GET', path: '/api/v1/outlets/{id}/menu', permission: 'food-ordering.getOutletMenu',
      input: page,
      output: menuPage,
      example: {
        input: { id: outletId },
        output: { outletId, version: 12, asOf, items: [{ sku: 'lunch', name: 'Lunch', pricePaise: 20000, stock: 2 }] },
      },
    },
    getOutletStock: {
      method: 'GET', path: '/api/v1/outlets/{id}/stock', permission: 'food-ordering.getOutletStock',
      input: page, output: menuPage,
      example: {
        input: { id: outletId },
        output: { outletId, version: 12, asOf, items: [{ sku: 'lunch', name: 'Lunch', pricePaise: 20000, stock: 2 }] },
      },
    },
    syncOutletMenu: {
      method: 'POST', path: '/api/v1/outlets/{id}/menu-sync', permission: 'food-ordering.syncOutletMenu',
      input: change,
      output: z.strictObject({ outletId: id, version: revision, asOf: instant }),
      example: { input: { id: outletId, expectedVersion: 11 }, output: { outletId, version: 12, asOf } },
    },
    quoteFoodCart: {
      method: 'POST', path: '/api/v1/outlets/{id}/carts', permission: 'food-ordering.quoteFoodCart',
      input: change.extend({ lines: z.array(line).min(1).max(50) }),
      output: z.strictObject({
        cartId: id, outletId: id, menuVersion: revision, lines: pricedLines, grossPaise: paise,
        expiresAt: instant, version: revision,
      }),
      example: {
        input: { id: outletId, expectedVersion: 12, lines: [selection] },
        output: { cartId, outletId, menuVersion: 12, lines, grossPaise: 20000, expiresAt, version: 1 },
      },
    },
    placeFoodOrder: {
      method: 'POST', path: '/api/v1/orders', permission: 'food-ordering.placeFoodOrder',
      input: z.strictObject({ cartId: id, expectedVersion: revision, fulfilment, checkout: z.literal('SELECT_METHOD').optional() }),
      output: order,
      example: { input: { cartId, expectedVersion: 1, fulfilment: { mode: 'PICKUP' } }, output: placed },
    },
    getFoodOrder: {
      method: 'GET', path: '/api/v1/orders/{id}', permission: 'food-ordering.getFoodOrder',
      input: byId, output: order.extend({ lines: pricedLines, timeline: z.array(z.strictObject({ status, at: instant })).max(100).optional() }),
      example: { input: { id: orderId }, output: { ...ready, lines } },
    },
    listMyFoodOrders: {
      method: 'GET', path: '/api/v1/me/food-orders', permission: 'food-ordering.listMyFoodOrders',
      input: cursor, output: orders,
      example: { input: {}, output: { items: [ready] } },
    },
    getFoodPickupCode: {
      method: 'GET', path: '/api/v1/orders/{id}/pickup-code', permission: 'food-ordering.getFoodPickupCode',
      input: byId,
      output: z.strictObject({ orderId: id, outletId: id, code, expiresAt: instant, version: revision }),
      example: {
        input: { id: orderId },
        output: { orderId, outletId, code: '002156', expiresAt: '2026-12-15T06:25:00Z', version: 5 },
      },
    },
    redeemFoodPickup: {
      method: 'POST', path: '/api/v1/orders/{id}/pickup', permission: 'food-ordering.redeemFoodPickup',
      input: change.extend({ code }),
      output: z.strictObject({
        orderId: id, status: z.literal('COLLECTED'), collectedAt: instant, version: revision,
      }),
      example: {
        input: { id: orderId, expectedVersion: 5, code: '002156' },
        output: { orderId, status: 'COLLECTED', collectedAt: '2026-12-15T06:17:00Z', version: 6 },
      },
    },
    listOutletOrders: {
      method: 'GET', path: '/api/v1/outlets/{id}/orders', permission: 'food-ordering.listOutletOrders',
      input: page, output: orders,
      example: { input: { id: outletId }, output: { items: [ready] } },
    },
    reconcileFoodOrder: {
      method: 'POST', path: '/api/v1/orders/{id}/reconciliation', permission: 'food-ordering.reconcileFoodOrder',
      input: change, output: order,
      example: {
        input: { id: orderId, expectedVersion: 2 }, output: { ...placed, status: 'ACCEPTED', version: 3 },
      },
    },
    getFoodOperation: {
      method: 'GET', path: '/api/v1/food-operations/{id}', permission: 'food-ordering.getFoodOperation',
      input: byId,
      output: z.strictObject({
        operationId: id, resourceId: id, version: revision,
        outcome: z.enum(['COMMITTED', 'PENDING', 'REVIEW']),
      }),
      example: {
        input: { id: 'op-42-8jKQe9w4EhB3cS1jVr' },
        output: { operationId: 'op-42-8jKQe9w4EhB3cS1jVr', resourceId: orderId, version: 1, outcome: 'COMMITTED' },
      },
    },
  },
  emits: {
    'order.ready': z.strictObject({ orderId: id, outletId: id, fulfilment: mode }),
  },
  consumes: [
    'funding.confirmed', 'funding.reversed', 'delivery.completed',
    'identity.grant.revoked', 'identity.employee.offboarded',
  ],
} as const satisfies Domain;
