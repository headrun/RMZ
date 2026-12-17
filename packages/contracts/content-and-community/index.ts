import { z } from 'zod';
import { id, instant, revision } from '@rmz/contracts/core';
import type { Domain } from '@rmz/contracts/core';

const title = z.string().min(1).max(140);
const copy = z.string().min(1).max(4000);
const image = z.strictObject({ assetId: id, alt: z.string().min(1).max(240) });
const window = z.strictObject({ startsAt: instant, endsAt: instant });
const sponsor = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('OUTLET'), outletId: id }),
  z.strictObject({ kind: z.literal('BRAND'), brandId: id }),
]);
const listing = z.strictObject({
  kind: z.literal('LISTING'), outletId: id, format: z.enum(['RETAIL', 'POP_UP']),
  locationId: id, locationLabel: title, hours: z.array(window).min(1).max(62),
});
const offer = z.strictObject({ kind: z.literal('OFFER'), sponsor, terms: copy });
const question = z.strictObject({
  questionId: id, prompt: title,
  choices: z.array(z.strictObject({ choiceId: id, label: title })).min(2).max(12),
});
const content = z.discriminatedUnion('kind', [
  listing, offer,
  z.strictObject({ kind: z.literal('PAID_PLACEMENT'), sponsor, campaignId: id, creative: image }),
  z.strictObject({ kind: z.enum(['HOME', 'NEWS', 'ANNOUNCEMENT']), body: copy }),
  z.strictObject({ kind: z.literal('BANNER'), creative: image }),
  z.strictObject({ kind: z.literal('GALLERY'), eventId: id, photos: z.array(image).min(1).max(40) }),
  z.strictObject({ kind: z.literal('POLL'), question }),
  z.strictObject({ kind: z.literal('SURVEY'), questions: z.array(question).min(1).max(20) }),
]);
const draft = z.strictObject({ title, content });
const record = z.strictObject({ id, version: revision });
const publication = record.extend({ state: z.enum(['DRAFT', 'SCHEDULED', 'LIVE', 'WITHDRAWN']) });
const live = record.extend({ ...window.shape, ...draft.shape });
const update = z.strictObject({ id, expectedVersion: revision });
const page = z.strictObject({ cursor: id.optional() });
const more = z.strictObject({ nextCursor: id.optional() });
const action = z.strictObject({
  kind: z.enum(['GATE_STATUS', 'VISITOR_STATUS', 'TRACK_ORDER', 'VIEW_BOOKING', 'ORDER_FOOD', 'BOOK_AMENITY']),
  referenceId: id.optional(),
});
const ratingKind = z.enum(['OUTLET', 'EVENT', 'SERVICE']);
const command = z.enum([
  'createPublication', 'revisePublication', 'schedulePublication', 'withdrawPublication',
  'submitSurveyResponse', 'submitRating',
]);

const hours = { startsAt: '2027-01-05T03:30:00Z', endsAt: '2027-01-05T12:30:00Z' };
const outlet = { kind: 'OUTLET', outletId: 'outlet-2' };
const deal = {
  title: 'Morning special', content: { kind: 'OFFER', sponsor: outlet, terms: 'One per order' },
};
const activeDeal = { id: 'deal-1', version: 4, ...hours, ...deal };
const poll = {
  title: 'Choose the next activity',
  content: {
    kind: 'POLL',
    question: { questionId: 'q1', prompt: 'Which activity?', choices: [
      { choiceId: 'c1', label: 'Music' }, { choiceId: 'c2', label: 'Art' },
    ] },
  },
};

export const domain = {
  name: 'content-and-community',
  operations: {
    getHome: {
      method: 'GET', path: '/api/v1/home',
      permission: 'content-and-community.getHome',
      input: page,
      output: more.extend({
        snapshot: id, refreshAt: instant, actions: z.array(action).max(12),
        items: z.array(live).max(20),
      }),
      example: {
        input: {},
        output: {
          snapshot: 'home-9', refreshAt: '2027-01-05T06:31:00Z',
          actions: [{ kind: 'TRACK_ORDER', referenceId: 'order-1' }, { kind: 'VIEW_BOOKING', referenceId: 'booking-2' }],
          items: [activeDeal, { id: 'vote-1', version: 2, ...hours, ...poll }],
        },
      },
    },
    listRetailListings: {
      method: 'GET', path: '/api/v1/retail-listings',
      permission: 'content-and-community.listRetailListings',
      input: page,
      output: more.extend({ items: z.array(live.extend({ content: listing, openNow: z.boolean() })).max(20) }),
      example: {
        input: {},
        output: { items: [{
          id: 'shop-2', version: 3, startsAt: '2027-01-04T18:30:00Z', endsAt: '2027-01-05T18:30:00Z',
          title: 'Craft stall', openNow: true, content: {
            kind: 'LISTING', format: 'POP_UP', outletId: 'outlet-2', locationId: 'stall-3',
            locationLabel: 'Atrium, stall 3', hours: [hours],
          },
        }] },
      },
    },
    listActiveOffers: {
      method: 'GET', path: '/api/v1/offers',
      permission: 'content-and-community.listActiveOffers',
      input: page.extend({ outletId: id.optional() }),
      output: more.extend({ items: z.array(live.extend({ content: offer })).max(20) }),
      example: { input: { outletId: 'outlet-2' }, output: { items: [activeDeal] } },
    },
    getPublication: {
      method: 'GET', path: '/api/v1/publications/{id}',
      permission: 'content-and-community.getPublication',
      input: z.strictObject({ id }), output: live,
      example: {
        input: { id: 'gallery-1' },
        output: {
          id: 'gallery-1', version: 2, ...hours, title: 'Community day',
          content: { kind: 'GALLERY', eventId: 'event-1', photos: [{ assetId: 'photo-1', alt: 'Stage decorated with paper flowers' }] },
        },
      },
    },
    createPublication: {
      method: 'POST', path: '/api/v1/publications',
      permission: 'content-and-community.createPublication',
      input: z.strictObject({ publicationKey: id, draft }),
      output: publication.extend({ state: z.literal('DRAFT') }),
      example: {
        input: { publicationKey: 'jan-offer', draft: { ...deal, title: 'Daily special' } },
        output: { id: 'deal-1', version: 1, state: 'DRAFT' },
      },
    },
    previewPublication: {
      method: 'GET', path: '/api/v1/publications/{id}/preview',
      permission: 'content-and-community.previewPublication',
      input: z.strictObject({ id }),
      output: publication.extend({ draft, schedule: window.nullable() }),
      example: {
        input: { id: 'deal-1' },
        output: { id: 'deal-1', version: 2, state: 'DRAFT', draft: deal, schedule: null },
      },
    },
    revisePublication: {
      method: 'POST', path: '/api/v1/publications/{id}/revisions',
      permission: 'content-and-community.revisePublication',
      input: update.extend({ draft }), output: publication,
      example: {
        input: { id: 'deal-1', expectedVersion: 1, draft: deal },
        output: { id: 'deal-1', version: 2, state: 'DRAFT' },
      },
    },
    schedulePublication: {
      method: 'POST', path: '/api/v1/publications/{id}/schedule',
      permission: 'content-and-community.schedulePublication',
      input: update.extend(window.shape),
      output: publication.extend({ state: z.enum(['SCHEDULED', 'LIVE']) }),
      example: {
        input: { id: 'deal-1', expectedVersion: 2, ...hours },
        output: { id: 'deal-1', version: 3, state: 'SCHEDULED' },
      },
    },
    withdrawPublication: {
      method: 'POST', path: '/api/v1/publications/{id}/withdraw',
      permission: 'content-and-community.withdrawPublication',
      input: update, output: publication.extend({ state: z.literal('WITHDRAWN') }),
      example: {
        input: { id: 'deal-1', expectedVersion: 4 },
        output: { id: 'deal-1', version: 5, state: 'WITHDRAWN' },
      },
    },
    submitSurveyResponse: {
      method: 'POST', path: '/api/v1/publications/{id}/responses',
      permission: 'content-and-community.submitSurveyResponse',
      input: update.extend({
        answers: z.array(z.strictObject({ questionId: id, choiceId: id })).min(1).max(20),
      }),
      output: record,
      example: {
        input: { id: 'vote-1', expectedVersion: 2, answers: [{ questionId: 'q1', choiceId: 'c2' }] },
        output: { id: 'response-1', version: 1 },
      },
    },
    getSurveyResults: {
      method: 'GET', path: '/api/v1/publications/{id}/results',
      permission: 'content-and-community.getSurveyResults',
      input: z.strictObject({ id }),
      output: record.extend({
        responses: z.int().nonnegative(),
        counts: z.array(z.strictObject({ questionId: id, choiceId: id, count: z.int().nonnegative() })).max(240),
      }),
      example: {
        input: { id: 'vote-1' }, output: { id: 'vote-1', version: 2, responses: 1, counts: [
          { questionId: 'q1', choiceId: 'c1', count: 0 }, { questionId: 'q1', choiceId: 'c2', count: 1 },
        ] },
      },
    },
    submitRating: {
      method: 'POST', path: '/api/v1/ratings',
      permission: 'content-and-community.submitRating',
      input: z.strictObject({
        kind: ratingKind, evidenceId: id, score: z.int().min(1).max(5),
        comment: z.string().trim().min(1).max(500).optional(),
      }),
      output: record,
      example: {
        input: { kind: 'SERVICE', evidenceId: 'request-4', score: 5 },
        output: { id: 'rating-4', version: 1 },
      },
    },
    getRatingSummary: {
      method: 'GET', path: '/api/v1/ratings/{id}/summary',
      permission: 'content-and-community.getRatingSummary',
      input: z.strictObject({ id, kind: ratingKind }),
      output: z.strictObject({ id, kind: ratingKind, count: z.int().nonnegative(), scoreSum: z.int().nonnegative() }),
      example: {
        input: { id: 'request-4', kind: 'SERVICE' },
        output: { id: 'request-4', kind: 'SERVICE', count: 1, scoreSum: 5 },
      },
    },
    getContentOperation: {
      method: 'GET', path: '/api/v1/content/operations/{id}',
      permission: 'content-and-community.getContentOperation',
      input: z.strictObject({ id, operation: command }),
      output: z.strictObject({
        outcome: z.discriminatedUnion('status', [
          record.extend({ status: z.literal('COMMITTED') }),
          z.strictObject({ status: z.enum(['MISSING', 'PENDING']) }),
        ]),
      }),
      example: {
        input: { id: 'key-4', operation: 'submitRating' },
        output: { outcome: { status: 'COMMITTED', id: 'rating-4', version: 1 } },
      },
    },
  },
  emits: { 'content.withdrawn': z.strictObject({ publicationId: id }) },
  consumes: ['repair.closed', 'identity.grant.revoked', 'identity.employee.offboarded'],
} as const satisfies Domain;
