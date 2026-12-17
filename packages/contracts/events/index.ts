import { z } from 'zod';
import { id, instant, revision, paise } from '@rmz/contracts/core';
import type { Domain } from '@rmz/contracts/core';

const byId = z.strictObject({ id });
const change = byId.extend({ expectedVersion: revision });
const page = z.strictObject({ cursor: id.optional() });
const details = z.strictObject({
  title: z.string().min(1).max(160), venueId: id, doorIds: z.array(id).min(1).max(100),
  capacity: z.int().positive().max(2147483647), pricePaise: paise,
  salesOpenAt: instant, salesCloseAt: instant, admissionOpensAt: instant,
  admissionClosesAt: instant, startsAt: instant, endsAt: instant,
});
const listing = details.extend({ id, version: revision, state: z.enum(['PUBLISHED', 'CANCELLED']) });
const terms = z.strictObject({
  termsId: id, version: revision, effectiveAt: instant, partnerShareBps: z.int().min(0).max(10000),
  dueBasis: z.enum(['POST_EVENT', 'FULFILMENT']), delayDays: z.int().nonnegative(),
});
const registration = z.strictObject({
  id, eventId: id, version: revision, pricePaise: paise, holdUntil: instant,
  state: z.enum(['HELD', 'CONFIRMED', 'ADMITTED', 'CANCELLED', 'EXPIRED']),
  funding: z.enum(['PENDING', 'CONFIRMED', 'RELEASED', 'REVERSAL_PENDING', 'PARTIAL', 'REVERSED']),
});
const sale = z.strictObject({
  registrationId: id, version: revision, state: registration.shape.state, bookedAt: instant,
  funding: registration.shape.funding, pricePaise: paise,
  receipt: z.strictObject({
    obligationId: id, terms, discountPaise: paise, benefitPaise: paise, cashPaise: paise,
    refundedCashPaise: paise, partnerPayablePaise: paise, dueAt: instant.nullable(),
    settledAt: instant.nullable(), payoutId: id.nullable(),
  }).nullable(),
});
const decision = z.enum(['ADMITTED', 'DUPLICATE']);

const eventId = 'event-42';
const registrationId = 'reg-42';
const schedule = {
  title: 'Evening concert', venueId: 'hall-7', doorIds: ['door-a', 'door-b'],
  capacity: 80, pricePaise: 20000, salesOpenAt: '2027-01-10T03:30:00Z',
  salesCloseAt: '2027-01-15T12:00:00Z', admissionOpensAt: '2027-01-15T12:00:00Z',
  admissionClosesAt: '2027-01-15T13:00:00Z', startsAt: '2027-01-15T12:30:00Z',
  endsAt: '2027-01-15T14:00:00Z',
};
const published = { ...schedule, id: eventId, version: 1, state: 'PUBLISHED' };
const agreement = {
  termsId: 'terms-2', version: 3, effectiveAt: '2027-01-01T00:00:00Z',
  partnerShareBps: 8000, dueBasis: 'POST_EVENT', delayDays: 2,
};
const held = {
  id: registrationId, eventId, version: 1, pricePaise: schedule.pricePaise,
  holdUntil: '2027-01-10T04:10:00Z', state: 'HELD', funding: 'PENDING',
};
const confirmed = { ...held, version: 2, state: 'CONFIRMED', funding: 'CONFIRMED' };

export const domain = {
  name: 'events',
  operations: {
    createCampusEvent: {
      method: 'POST', path: '/api/v1/events', permission: 'events.createCampusEvent',
      input: details.extend({ eventRef: id }), output: listing.extend({ state: z.literal('PUBLISHED') }),
      example: { input: { ...schedule, eventRef: 'show-42' }, output: published },
    },
    listCampusEvents: {
      method: 'GET', path: '/api/v1/events', permission: 'events.listCampusEvents',
      input: page, output: z.strictObject({ items: z.array(listing).max(50), nextCursor: id.optional() }),
      example: { input: {}, output: { items: [published] } },
    },
    cancelCampusEvent: {
      method: 'POST', path: '/api/v1/events/{id}/cancel', permission: 'events.cancelCampusEvent',
      input: change, output: listing.extend({ state: z.literal('CANCELLED') }),
      example: {
        input: { id: eventId, expectedVersion: 1 },
        output: { ...published, version: 2, state: 'CANCELLED' },
      },
    },
    getOrganiserTerms: {
      method: 'GET', path: '/api/v1/event-organiser/terms', permission: 'events.getOrganiserTerms',
      input: z.strictObject({}), output: terms,
      example: { input: {}, output: agreement },
    },
    getOrganiserEventSales: {
      method: 'GET', path: '/api/v1/events/{id}/sales', permission: 'events.getOrganiserEventSales',
      input: page.extend({ id }),
      output: z.strictObject({
        eventId: id, asOf: instant, bookedCount: z.int().nonnegative(), grossPaise: paise,
        items: z.array(sale).max(50), nextCursor: id.optional(),
      }),
      example: {
        input: { id: eventId },
        output: {
          eventId, asOf: '2027-01-17T14:15:00Z', bookedCount: 1, grossPaise: 20000,
          items: [{
            registrationId, version: 3, state: 'ADMITTED', bookedAt: '2027-01-10T04:00:00Z',
            funding: 'CONFIRMED', pricePaise: 20000,
            receipt: {
              obligationId: 'obligation-42', terms: agreement, discountPaise: 0, benefitPaise: 0,
              cashPaise: 20000, refundedCashPaise: 0, partnerPayablePaise: 16000,
              dueAt: '2027-01-17T14:00:00Z', settledAt: '2027-01-17T14:10:00Z',
              payoutId: 'payout-42',
            },
          }],
        },
      },
    },
    registerForEvent: {
      method: 'POST', path: '/api/v1/registrations', permission: 'events.registerForEvent',
      input: z.strictObject({ eventId: id, expectedVersion: revision }), output: registration,
      example: { input: { eventId, expectedVersion: 1 }, output: held },
    },
    listMyEventRegistrations: {
      method: 'GET', path: '/api/v1/registrations', permission: 'events.listMyEventRegistrations',
      input: page, output: z.strictObject({ items: z.array(registration).max(50), nextCursor: id.optional() }),
      example: { input: {}, output: { items: [confirmed] } },
    },
    getEventRegistration: {
      method: 'GET', path: '/api/v1/registrations/{id}', permission: 'events.getEventRegistration',
      input: byId, output: registration,
      example: { input: { id: registrationId }, output: confirmed },
    },
    cancelEventRegistration: {
      method: 'POST', path: '/api/v1/registrations/{id}/cancel',
      permission: 'events.cancelEventRegistration',
      input: change, output: registration.extend({ state: z.literal('CANCELLED') }),
      example: {
        input: { id: registrationId, expectedVersion: 2 },
        output: { ...confirmed, version: 3, state: 'CANCELLED', funding: 'REVERSAL_PENDING' },
      },
    },
    validateEventTicket: {
      method: 'POST', path: '/api/v1/tickets/validate', permission: 'events.validateEventTicket',
      input: z.strictObject({ eventId: id, expectedVersion: revision, doorId: id, presentationRef: id }),
      output: z.strictObject({ eventId: id, decision, version: revision }),
      example: {
        input: { eventId, expectedVersion: 1, doorId: 'door-a', presentationRef: 'presentation-7' },
        output: { eventId, decision: 'ADMITTED', version: 3 },
      },
    },
    getEventOperation: {
      method: 'GET', path: '/api/v1/event-operations/{id}', permission: 'events.getEventOperation',
      input: byId.extend({
        operation: z.enum([
          'createCampusEvent', 'cancelCampusEvent', 'registerForEvent',
          'cancelEventRegistration', 'validateEventTicket',
        ]),
      }),
      output: byId.extend({
        outcome: z.discriminatedUnion('status', [
          z.strictObject({ status: z.enum(['MISSING', 'PENDING', 'REVIEW']) }),
          z.strictObject({ status: z.literal('COMMITTED'), resourceId: id, version: revision }),
          z.strictObject({ status: z.literal('SCANNED'), eventId: id, decision, version: revision }),
        ]),
      }),
      example: {
        input: { id: 'synthetic-event-operation-41', operation: 'validateEventTicket' },
        output: {
          id: 'synthetic-event-operation-41',
          outcome: { status: 'SCANNED', eventId, decision: 'ADMITTED', version: 3 },
        },
      },
    },
  },
  emits: {
    'ticket.admitted': z.strictObject({ eventId: id, organiserId: id, doorId: id }),
  },
  consumes: ['funding.confirmed', 'funding.reversed', 'identity.employee.offboarded', 'identity.grant.revoked'],
} as const satisfies Domain;
