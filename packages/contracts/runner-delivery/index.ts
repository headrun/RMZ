import { z } from 'zod';
import { id, instant, revision } from '@rmz/contracts/core';
import type { Domain } from '@rmz/contracts/core';

const state = z.enum([
  'AVAILABLE', 'ASSIGNED', 'PICKED_UP', 'TRANSFER_PENDING', 'HANDOVER_FAILED', 'DELIVERED',
]);
const reason = z.enum(['RECIPIENT_UNAVAILABLE', 'DESK_INACCESSIBLE', 'TRANSFER_FAILED']);
const byId = z.strictObject({ id });
const command = byId.extend({ expectedVersion: revision });
const progress = byId.extend({ state, version: revision, updatedAt: instant });
const destinationLabel = z.string().min(1).max(80);
const queueEntry = byId.extend({ outletId: id, version: revision });
const queueItem = z.discriminatedUnion('action', [
  queueEntry.extend({ action: z.literal('CLAIM'), state: z.literal('AVAILABLE') }),
  queueEntry.extend({ action: z.literal('CONTINUE'), state: state.exclude(['AVAILABLE', 'DELIVERED']) }),
  queueEntry.extend({ action: z.literal('ACCEPT_CUSTODY'), state: z.literal('TRANSFER_PENDING') }),
]);
const proof = progress.extend({ state: z.literal('DELIVERED'), orderId: id, completedAt: instant });

const job = { id: 'delivery-42' };
const orderId = 'order-42';
const outletId = 'outlet-5';
const operationId = '9f2abde1-702f-4df5-8461-8dac107eb222';
const pickedUp = { ...job, state: 'PICKED_UP', version: 3, updatedAt: '2026-12-16T07:02:00Z' };
const completedAt = '2026-12-16T07:12:00Z';
const delivered = { ...job, state: 'DELIVERED', version: 7, updatedAt: completedAt, orderId, completedAt };

export const domain = {
  name: 'runner-delivery',
  operations: {
    listDeliveryJobs: {
      method: 'GET', path: '/api/v1/deliveries',
      permission: 'runner-delivery.listDeliveryJobs',
      input: z.strictObject({ cursor: id.optional() }),
      output: z.strictObject({ items: z.array(queueItem).max(50), nextCursor: id.optional() }),
      example: {
        input: {},
        output: { items: [{ ...job, outletId, state: 'AVAILABLE', version: 1, action: 'CLAIM' }] },
      },
    },
    getDeliveryProgress: {
      method: 'GET', path: '/api/v1/orders/{id}/delivery',
      permission: 'runner-delivery.getDeliveryProgress',
      input: byId, output: progress,
      example: { input: { id: orderId }, output: pickedUp },
    },
    claimDelivery: {
      method: 'POST', path: '/api/v1/deliveries/{id}/claim',
      permission: 'runner-delivery.claimDelivery',
      input: command, output: progress.extend({ state: z.literal('ASSIGNED') }),
      example: {
        input: { ...job, expectedVersion: 1 },
        output: { ...job, state: 'ASSIGNED', version: 2, updatedAt: '2026-12-16T07:01:00Z' },
      },
    },
    releaseDelivery: {
      method: 'POST', path: '/api/v1/deliveries/{id}/release',
      permission: 'runner-delivery.releaseDelivery',
      input: command, output: progress.extend({ state: z.literal('AVAILABLE') }),
      example: {
        input: { ...job, expectedVersion: 2 },
        output: { ...job, state: 'AVAILABLE', version: 3, updatedAt: '2026-12-16T07:01:30Z' },
      },
    },
    getDeliveryDestination: {
      method: 'GET', path: '/api/v1/deliveries/{id}/destination',
      permission: 'runner-delivery.getDeliveryDestination',
      input: byId,
      output: byId.extend({
        orderId: id, outletId: id, version: revision,
        tower: destinationLabel, floor: destinationLabel, desk: destinationLabel,
      }),
      example: {
        input: job,
        output: { ...job, orderId, outletId, version: 2, tower: 'Tower B', floor: '07', desk: 'D-12' },
      },
    },
    pickUpDelivery: {
      method: 'POST', path: '/api/v1/deliveries/{id}/pickup',
      permission: 'runner-delivery.pickUpDelivery',
      input: command, output: progress.extend({ state: z.literal('PICKED_UP') }),
      example: { input: { ...job, expectedVersion: 2 }, output: pickedUp },
    },
    reportDeliveryFailure: {
      method: 'POST', path: '/api/v1/deliveries/{id}/failure',
      permission: 'runner-delivery.reportDeliveryFailure',
      input: command.extend({ reason }),
      output: progress.extend({ state: z.literal('HANDOVER_FAILED'), reason }),
      example: {
        input: { ...job, expectedVersion: 3, reason: 'RECIPIENT_UNAVAILABLE' },
        output: {
          ...job, state: 'HANDOVER_FAILED', version: 4, updatedAt: '2026-12-16T07:07:00Z',
          reason: 'RECIPIENT_UNAVAILABLE',
        },
      },
    },
    offerDeliveryTransfer: {
      method: 'POST', path: '/api/v1/deliveries/{id}/transfer',
      permission: 'runner-delivery.offerDeliveryTransfer',
      input: command.extend({ incomingShiftId: id }),
      output: progress.extend({ state: z.literal('TRANSFER_PENDING') }),
      example: {
        input: { ...job, expectedVersion: 4, incomingShiftId: 'shift-b' },
        output: { ...job, state: 'TRANSFER_PENDING', version: 5, updatedAt: '2026-12-16T07:08:00Z' },
      },
    },
    acceptDeliveryTransfer: {
      method: 'POST', path: '/api/v1/deliveries/{id}/transfer/accept',
      permission: 'runner-delivery.acceptDeliveryTransfer',
      input: command, output: progress.extend({ state: z.literal('PICKED_UP') }),
      example: {
        input: { ...job, expectedVersion: 5 },
        output: { ...pickedUp, version: 6, updatedAt: '2026-12-16T07:09:00Z' },
      },
    },
    completeDelivery: {
      method: 'POST', path: '/api/v1/deliveries/{id}/delivered',
      permission: 'runner-delivery.completeDelivery',
      input: command, output: proof,
      example: { input: { ...job, expectedVersion: 6 }, output: delivered },
    },
    getDeliveryOperation: {
      method: 'GET', path: '/api/v1/deliveries/{id}/operations/{operationId}',
      permission: 'runner-delivery.getDeliveryOperation',
      input: byId.extend({ operationId: id }),
      output: z.strictObject({
        operationId: id,
        outcome: z.discriminatedUnion('status', [
          z.strictObject({ status: z.literal('COMMITTED'), receipt: progress }),
          z.strictObject({ status: z.enum(['MISSING', 'PENDING', 'REVIEW']) }),
        ]),
      }),
      example: {
        input: { ...job, operationId },
        output: {
          operationId,
          outcome: { status: 'COMMITTED', receipt: { ...job, state: 'DELIVERED', version: 7, updatedAt: completedAt } },
        },
      },
    },
  },
  emits: {
    'delivery.completed': z.strictObject({ orderId: id, deliveryId: id, completedAt: instant }),
  },
  consumes: ['order.ready', 'identity.grant.revoked', 'identity.employee.offboarded'],
} as const satisfies Domain;
