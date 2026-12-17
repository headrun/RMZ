import { z } from 'zod';
import { id, instant, revision } from '@rmz/contracts/core';
import type { Domain } from '@rmz/contracts/core';

const binding = z.strictObject({
  id, version: revision, state: z.enum(['ACTIVE', 'REVOKED', 'EXPIRED']), expiresAt: instant,
});
const notification = z.strictObject({
  id, version: revision, recordedAt: instant,
  state: z.enum([
    'QUEUED', 'DISPATCHING', 'UNKNOWN', 'ACCEPTED', 'DELIVERED',
    'RETRY_WAIT', 'FAILED', 'SUPPRESSED',
  ]),
  channel: z.enum(['SMS', 'EMAIL', 'PUSH', 'WHATSAPP']).optional(),
});
const outcome = z.enum(['ACCEPTED', 'DELIVERED', 'RETRYABLE_FAILURE', 'PERMANENT_FAILURE', 'UNKNOWN']);
const receipt = z.strictObject({
  id, version: revision, notificationId: id, attemptId: id, observedAt: instant, outcome,
});

const topic = z.enum(['ORDERS', 'VISITS', 'BOOKINGS', 'SERVICES', 'COMMUNITY', 'SAFETY', 'SECURITY']);
const channel = z.enum(['IN_APP', 'PUSH', 'SMS', 'EMAIL', 'WHATSAPP']);
const change = z.strictObject({ topic, channel, enabled: z.boolean() });
const preferences = z.strictObject({
  version: revision,
  settings: z.array(change.extend({ locked: z.boolean() })).min(1).max(35),
});
const activity = z.strictObject({
  id, topic, title: z.string().min(1).max(140), recordedAt: instant, read: z.boolean(),
  target: z.enum(['ORDER', 'VISIT', 'PARCEL', 'BOOKING', 'REPAIR', 'NOTICE', 'INCIDENT', 'EVENT']),
  targetId: id,
});
const read = z.strictObject({ ids: z.array(id).min(1).max(100) });
const orderPush = { topic: 'ORDERS', channel: 'PUSH', enabled: true };
const orderUpdate = {
  id: 'notice-901', topic: 'ORDERS', title: 'Order ready', recordedAt: '2026-12-17T05:10:00Z',
  read: false, target: 'ORDER', targetId: 'order-1',
};

const registration = {
  id: 'bind-201', version: 1, state: 'ACTIVE', expiresAt: '2026-12-17T13:00:00Z',
};
const queued = {
  id: 'intent-301', version: 1, state: 'QUEUED', recordedAt: '2026-12-17T05:10:00Z',
};
const evidence = {
  attemptId: 'attempt-401', observedAt: '2026-12-17T05:10:06Z', outcome: 'DELIVERED',
};
const recorded = { ...evidence, id: 'receipt-501', notificationId: queued.id, version: 1 };

export const domain = {
  name: 'notifications',
  operations: {
    getNotificationPreferences: {
      method: 'GET', path: '/api/v1/notifications/preferences',
      permission: 'notifications.getNotificationPreferences',
      input: z.strictObject({}), output: preferences,
      example: { input: {}, output: { version: 1, settings: [{ ...orderPush, enabled: false, locked: false }] } },
    },
    updateNotificationPreferences: {
      method: 'POST', path: '/api/v1/notifications/preferences',
      permission: 'notifications.updateNotificationPreferences',
      input: z.strictObject({ expectedVersion: revision, changes: z.array(change).min(1).max(35) }),
      output: preferences,
      example: {
        input: { expectedVersion: 1, changes: [orderPush] },
        output: { version: 2, settings: [{ ...orderPush, locked: false }] },
      },
    },
    listActivityNotifications: {
      method: 'GET', path: '/api/v1/notifications/activity',
      permission: 'notifications.listActivityNotifications',
      input: z.strictObject({}), output: z.strictObject({ items: z.array(activity).max(100) }),
      example: { input: {}, output: { items: [orderUpdate] } },
    },
    markNotificationsRead: {
      method: 'POST', path: '/api/v1/notifications/activity/read',
      permission: 'notifications.markNotificationsRead',
      input: read, output: read,
      example: { input: { ids: [orderUpdate.id] }, output: { ids: [orderUpdate.id] } },
    },
    getNotificationOperation: {
      method: 'GET', path: '/api/v1/notifications/operations/{id}',
      permission: 'notifications.getNotificationOperation',
      input: z.strictObject({ id, operation: z.enum(['updateNotificationPreferences', 'markNotificationsRead']) }),
      output: z.strictObject({
        outcome: z.discriminatedUnion('status', [
          z.strictObject({ status: z.literal('COMMITTED'), id, version: revision }),
          z.strictObject({ status: z.enum(['MISSING', 'PENDING']) }),
        ]),
      }),
      example: {
        input: { id: 'request-451', operation: 'updateNotificationPreferences' },
        output: { outcome: { status: 'COMMITTED', id: 'request-451', version: 2 } },
      },
    },
    bindNotificationDevice: {
      method: 'POST', path: '/api/v1/notifications/bindings',
      permission: 'notifications.bindNotificationDevice',
      input: z.strictObject({
        bindingId: id, registrationRef: id, platform: z.enum(['IOS', 'ANDROID']),
        app: z.enum(['employee', 'security', 'parking-valet', 'delivery-runner', 'facilities', 'front-office']),
      }),
      output: binding,
      example: {
        input: {
          bindingId: registration.id, registrationRef: 'reg-101', app: 'front-office', platform: 'IOS',
        },
        output: registration,
      },
    },
    getNotificationBinding: {
      method: 'GET', path: '/api/v1/notifications/bindings/{id}',
      permission: 'notifications.getNotificationBinding',
      input: z.strictObject({ id }), output: binding,
      example: { input: { id: registration.id }, output: registration },
    },
    revokeNotificationDevice: {
      method: 'POST', path: '/api/v1/notifications/bindings/{id}/revoke',
      permission: 'notifications.revokeNotificationDevice',
      input: z.strictObject({ id, expectedVersion: revision }), output: binding,
      example: {
        input: { id: registration.id, expectedVersion: 1 },
        output: { ...registration, state: 'REVOKED', version: 2 },
      },
    },
    resolveNotificationHint: {
      method: 'GET', path: '/api/v1/notifications/hints/{id}',
      permission: 'notifications.resolveNotificationHint',
      input: z.strictObject({ id, bindingId: id }),
      output: z.strictObject({
        id, version: revision, targetId: id,
        target: z.enum(['VISIT', 'PARCEL', 'ORDER', 'BOOKING', 'REPAIR', 'INCIDENT', 'NOTICE']),
      }),
      example: {
        input: { id: 'hint-902', bindingId: 'bind-employee-12' },
        output: { id: 'arrival-901', version: 3, target: 'VISIT', targetId: 'visit-711' },
      },
    },
    queueNotification: {
      method: 'POST', path: '/api/v1/notifications/messages',
      permission: 'notifications.queueNotification',
      input: z.strictObject({ intentId: id }), output: notification,
      example: { input: { intentId: queued.id }, output: queued },
    },
    getNotificationStatus: {
      method: 'GET', path: '/api/v1/notifications/messages/{id}',
      permission: 'notifications.getNotificationStatus',
      input: z.strictObject({ id }), output: notification,
      example: {
        input: { id: queued.id }, output: { ...queued, state: 'DELIVERED', channel: 'SMS', version: 4 },
      },
    },
    recordNotificationReceipt: {
      method: 'POST', path: '/api/v1/notifications/messages/{id}/receipts',
      permission: 'notifications.recordNotificationReceipt',
      input: z.strictObject({
        id, expectedVersion: revision, receiptId: id, attemptId: id, observedAt: instant, outcome,
      }),
      output: receipt,
      example: {
        input: { id: queued.id, expectedVersion: 3, receiptId: recorded.id, ...evidence },
        output: recorded,
      },
    },
    getNotificationReceipt: {
      method: 'GET', path: '/api/v1/notifications/receipts/{id}',
      permission: 'notifications.getNotificationReceipt',
      input: z.strictObject({ id }), output: receipt,
      example: { input: { id: recorded.id }, output: recorded },
    },
  },
  emits: {},
  consumes: [
    'identity.grant.revoked', 'identity.employee.offboarded', 'visitor.arrival-confirmed',
    'order.ready', 'booking.confirmed', 'incident.created', 'repair.closed',
  ],
} as const satisfies Domain;
