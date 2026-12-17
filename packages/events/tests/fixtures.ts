import { randomBytes } from 'node:crypto';
import type { Authority } from '@rmz/contracts';
import type { Command, Commit, Verify } from '../src/index.ts';

export const digestKey = randomBytes(32);
export const employee: Authority = {
  tenant: 'tenant-1', campus: 'campus-1', resource: 'tower-1', sessionId: 'session-1',
  principal: 'member-1', grantId: 'grant-1', grantVersion: 1, role: 'employee',
  permissions: ['bookings.confirmBooking'],
};
export const publisher: Authority = {
  ...employee, principal: 'publisher', grantId: 'publisher-1', role: 'outbox-publisher',
  permissions: ['events.publish','events.replay'],
};
export const consumer: Authority = {
  ...employee, principal: 'consumer', grantId: 'consumer-1', role: 'notification-worker',
  permissions: ['events.consume'],
};
export const verify: Verify = async (actor, permission) =>
  actor.tenant === employee.tenant && actor.campus === employee.campus && actor.resource === employee.resource
  && actor.permissions.includes(permission);
export const request: Command<'confirmBooking'> = {
  operation: 'confirmBooking', operationId: 'operation-synthetic-booking-001', correlationId: 'trace-1',
  input: { bookingId: 'court-reservation-1', obligationId: 'obligation-1', expectedVersion: 1 },
};
const { bookingId, obligationId } = request.input;
export const commit: Commit = {
  receipt: { resultId: bookingId, version: 2, state: 'CONFIRMED' },
  events: [{ type: 'booking.confirmed', subject: bookingId, businessKey: bookingId, entityVersion: 2,
    data: { bookingId, obligationId } }],
};
