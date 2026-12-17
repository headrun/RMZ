import { z } from 'zod';
import { id, instant, revision } from '@rmz/contracts/core';
import type { Domain } from '@rmz/contracts/core';

const text = z.string().min(1).max(1000).regex(/\S/);
const label = z.string().min(1).max(120).regex(/\S/);
const page = z.strictObject({ cursor: id.optional() });
const nextCursor = id.nullable();
const byId = z.strictObject({ id });
const change = z.strictObject({ id, expectedVersion: revision });
const location = z.strictObject({
  id, buildingId: id, floorId: id, label,
  kind: z.enum(['BUILDING', 'FLOOR', 'LANDMARK', 'ROOM', 'OUTLET', 'AMENITY', 'STOP']),
});
const step = z.strictObject({ location, instruction: label });
const priority = z.enum(['URGENT', 'HIGH', 'NORMAL', 'LOW']);
const request = z.strictObject({
  id, version: revision, locationId: id, towerId: id, title: label, priority,
  state: z.enum(['OPEN', 'ASSIGNED', 'IN_PROGRESS', 'CLOSED']),
  dueAt: instant, overdue: z.boolean(), updatedAt: instant,
});
const requestDetails = request.extend({
  photoRef: id.optional(), repairPhotoRef: id.optional(),
  details: text, assigneeId: id.nullable(), progress: text.nullable(), resolution: text.nullable(),
});
const reportKind = z.enum(['LOST', 'FOUND']);
const item = z.strictObject({
  id, version: revision, kind: reportKind, category: label, locationId: id,
  state: z.enum(['REPORTED', 'HELD', 'TRANSFER_PENDING', 'RETURNED']),
});
const claim = z.strictObject({
  id, version: revision, itemId: id, state: z.enum(['SUBMITTED', 'VERIFIED', 'DENIED', 'RETURNED']),
  updatedAt: instant,
});
const helpChannel = z.enum(['CHAT', 'TICKET']);
const helpCase = z.strictObject({
  id, version: revision, channel: helpChannel, subject: label,
  state: z.enum(['OPEN', 'RESOLVED']), updatedAt: instant,
});
const message = z.strictObject({
  id, sequence: revision, sender: z.enum(['REQUESTER', 'LOBBY']), body: text, sentAt: instant,
});
const run = z.strictObject({
  runId: id,
  stops: z.array(z.strictObject({ locationId: id, departureAt: instant })).min(2).max(40),
});
const schedule = z.strictObject({ lineName: label, runs: z.array(run).min(1).max(100) });
const timetable = schedule.extend({ id, version: revision, publishedAt: instant });

// Synthetic examples show successive versions within a single verified scope.
const at = '2026-12-15T04:00:00Z';
const lobby = { id: 'lobby-a', buildingId: 'tower-a', floorId: 'ground', kind: 'LANDMARK', label: 'East lobby' };
const room = { id: 'room-6b', buildingId: 'tower-b', floorId: 'level-6', kind: 'ROOM', label: 'Room 6B' };
const opened = {
  id: 'repair-1', version: 1, towerId: 'tower-b', locationId: room.id,
  title: 'Light flickering', priority: 'NORMAL', state: 'OPEN',
  dueAt: '2026-12-15T05:00:00Z', overdue: false, updatedAt: at,
};
const assigned = { ...opened, version: 2, state: 'ASSIGNED', priority: 'HIGH' };
const working = { ...assigned, version: 3, state: 'IN_PROGRESS' };
const details = 'Ceiling light by the door';
const progress = 'Inspecting the light';
const reported = { id: 'item-1', version: 1, kind: 'FOUND', category: 'Bag', locationId: room.id, state: 'REPORTED' };
const held = { ...reported, version: 2, state: 'HELD' };
const submitted = { id: 'claim-1', itemId: held.id, version: 1, state: 'SUBMITTED', updatedAt: at };
const verified = { ...submitted, version: 2, state: 'VERIFIED' };
const conversation = {
  id: 'help-1', version: 1, channel: 'CHAT', subject: 'Locker hours', state: 'OPEN', updatedAt: at,
};
const inquiry = 'When do the lockers open?';
const answer = 'The lockers open at 8 am.';
const shuttle = {
  lineName: 'East loop',
  runs: [{ runId: 'run-1', stops: [
    { locationId: 'stop-a', departureAt: '2026-12-15T04:30:00Z' },
    { locationId: 'stop-b', departureAt: '2026-12-15T04:45:00Z' },
  ] }],
};
const published = { ...shuttle, id: 'line-1', version: 2, publishedAt: at };

export const domain = {
  name: 'workplace-services',
  operations: {
    listWayfindingLocations: {
      method: 'GET', path: '/api/v1/locations', permission: 'workplace-services.listWayfindingLocations',
      input: page.extend({ buildingId: id.optional(), floorId: id.optional() }),
      output: z.strictObject({ mapVersion: revision, locations: z.array(location), nextCursor }),
      example: { input: {}, output: { mapVersion: 4, locations: [lobby, room], nextCursor: null } },
    },
    getIndoorRoute: {
      method: 'GET', path: '/api/v1/routes', permission: 'workplace-services.getIndoorRoute',
      input: z.strictObject({ fromLocationId: id, toLocationId: id, stepFree: z.boolean(), mapVersion: revision }),
      output: z.strictObject({ mapVersion: revision, steps: z.array(step).min(2) }),
      example: {
        input: { fromLocationId: lobby.id, toLocationId: room.id, stepFree: true, mapVersion: 4 },
        output: { mapVersion: 4, steps: [
          { location: lobby, instruction: 'Follow the covered walkway to Tower B.' },
          { location: { ...lobby, id: 'lift-b', buildingId: 'tower-b', label: 'Tower B lift' }, instruction: 'Take the lift to level 6.' },
          { location: room, instruction: 'Room 6B is on the left.' },
        ] },
      },
    },
    listDeliveryDestinations: {
      method: 'GET', path: '/api/v1/delivery-destinations', permission: 'workplace-services.listDeliveryDestinations',
      input: page,
      output: z.strictObject({ destinations: z.array(z.strictObject({ destinationId: id, label })), nextCursor }),
      example: {
        input: {},
        output: { destinations: [{ destinationId: 'desk-1', label: 'Tower B, level 6, desk 14' }], nextCursor: null },
      },
    },
    createServiceRequest: {
      method: 'POST', path: '/api/v1/requests', permission: 'workplace-services.createServiceRequest',
      input: z.strictObject({ requestRef: id, locationId: id, title: label, details: text, photoRef: id.optional() }),
      output: request,
      example: { input: { requestRef: 'draft-1', locationId: room.id, title: opened.title, details }, output: opened },
    },
    listServiceRequests: {
      method: 'GET', path: '/api/v1/requests', permission: 'workplace-services.listServiceRequests',
      input: page.extend({ openOnly: z.boolean() }),
      output: z.strictObject({ requests: z.array(request), nextCursor }),
      example: { input: { openOnly: true }, output: { requests: [assigned], nextCursor: null } },
    },
    getServiceRequest: {
      method: 'GET', path: '/api/v1/requests/{id}', permission: 'workplace-services.getServiceRequest',
      input: byId, output: requestDetails,
      example: {
        input: { id: opened.id },
        output: { ...working, details, assigneeId: 'tech-1', progress, resolution: null },
      },
    },
    assignServiceRequest: {
      method: 'POST', path: '/api/v1/requests/{id}/assign', permission: 'workplace-services.assignServiceRequest',
      input: change.extend({ assigneeId: id, priority }), output: request,
      example: { input: { id: opened.id, expectedVersion: 1, assigneeId: 'tech-1', priority: 'HIGH' }, output: assigned },
    },
    updateRepairProgress: {
      method: 'POST', path: '/api/v1/requests/{id}/progress', permission: 'workplace-services.updateRepairProgress',
      input: change.extend({ progress: text }), output: request,
      example: { input: { id: opened.id, expectedVersion: 2, progress }, output: working },
    },
    closeRepair: {
      method: 'POST', path: '/api/v1/requests/{id}/close', permission: 'workplace-services.closeRepair',
      input: change.extend({ resolution: text, proofRef: id, repairPhotoRef: id.optional() }), output: request,
      example: {
        input: { id: opened.id, expectedVersion: 3, resolution: 'Light replaced and tested', proofRef: 'proof-1' },
        output: { ...working, version: 4, state: 'CLOSED' },
      },
    },
    reportWorkplaceItem: {
      method: 'POST', path: '/api/v1/items', permission: 'workplace-services.reportWorkplaceItem',
      input: z.strictObject({
        reportRef: id, kind: reportKind, category: label, locationId: id, description: text, photoRef: id.optional(),
        // Reception can reference a lost report. The service resolves the eligible reporter.
        matchedLostReportId: id.optional(),
      }),
      output: item,
      example: {
        input: { reportRef: 'report-1', kind: 'FOUND', category: 'Bag', locationId: room.id, description: 'Blue carry bag' },
        output: reported,
      },
    },
    listWorkplaceItems: {
      method: 'GET', path: '/api/v1/items', permission: 'workplace-services.listWorkplaceItems',
      input: page, output: z.strictObject({ items: z.array(item.extend({
        matched: z.boolean().optional(), mine: z.boolean().optional(), awaitingMe: z.boolean().optional(),
      })), nextCursor }),
      example: { input: {}, output: { items: [held], nextCursor: null } },
    },
    getWorkplaceItem: {
      method: 'GET', path: '/api/v1/items/{id}', permission: 'workplace-services.getWorkplaceItem',
      input: byId, output: item.extend({ description: text, photoRef: id.optional() }),
      example: { input: { id: held.id }, output: { ...held, description: 'Blue carry bag' } },
    },
    acceptItemCustody: {
      method: 'POST', path: '/api/v1/items/{id}/accept', permission: 'workplace-services.acceptItemCustody',
      input: change, output: item,
      example: { input: { id: reported.id, expectedVersion: 1 }, output: held },
    },
    offerItemCustody: {
      method: 'POST', path: '/api/v1/items/{id}/transfer', permission: 'workplace-services.offerItemCustody',
      input: change.extend({ recipientId: id }), output: item,
      example: {
        input: { id: held.id, expectedVersion: 2, recipientId: 'desk-2' },
        output: { ...held, version: 3, state: 'TRANSFER_PENDING' },
      },
    },
    createItemClaim: {
      method: 'POST', path: '/api/v1/claims', permission: 'workplace-services.createItemClaim',
      input: z.strictObject({ itemId: id, ownership: text, evidenceRef: id.optional() }), output: claim,
      example: { input: { itemId: held.id, ownership: 'Yellow stitching inside the flap' }, output: submitted },
    },
    listItemClaims: {
      method: 'GET', path: '/api/v1/claims', permission: 'workplace-services.listItemClaims',
      input: page, output: z.strictObject({ claims: z.array(claim), nextCursor }),
      example: { input: {}, output: { claims: [submitted], nextCursor: null } },
    },
    getItemClaim: {
      method: 'GET', path: '/api/v1/claims/{id}', permission: 'workplace-services.getItemClaim',
      input: byId, output: claim.extend({ ownership: text, evidenceRef: id.optional() }),
      example: { input: { id: submitted.id }, output: { ...submitted, ownership: 'Yellow stitching inside the flap' } },
    },
    reviewItemClaim: {
      method: 'POST', path: '/api/v1/claims/{id}/review', permission: 'workplace-services.reviewItemClaim',
      input: change.extend({ decision: z.enum(['VERIFY', 'DENY']), decisionRef: id }), output: claim,
      example: { input: { id: submitted.id, expectedVersion: 1, decision: 'VERIFY', decisionRef: 'check-1' }, output: verified },
    },
    recordItemReturn: {
      method: 'POST', path: '/api/v1/claims/{id}/return', permission: 'workplace-services.recordItemReturn',
      input: change.extend({ expectedItemVersion: revision, receiptRef: id }), output: claim,
      example: {
        input: { id: verified.id, expectedVersion: 2, expectedItemVersion: 4, receiptRef: 'receipt-1' },
        output: { ...verified, version: 3, state: 'RETURNED' },
      },
    },
    openHelpCase: {
      method: 'POST', path: '/api/v1/help-cases', permission: 'workplace-services.openHelpCase',
      input: z.strictObject({ caseRef: id, channel: helpChannel, subject: label, body: text }),
      output: helpCase,
      example: { input: { caseRef: 'draft-2', channel: 'CHAT', subject: conversation.subject, body: inquiry }, output: conversation },
    },
    listHelpCases: {
      method: 'GET', path: '/api/v1/help-cases', permission: 'workplace-services.listHelpCases',
      input: page, output: z.strictObject({ cases: z.array(helpCase), nextCursor }),
      example: { input: {}, output: { cases: [conversation], nextCursor: null } },
    },
    getHelpHistory: {
      method: 'GET', path: '/api/v1/help-cases/{id}/messages', permission: 'workplace-services.getHelpHistory',
      input: page.extend({ id }), output: z.strictObject({ helpCase, messages: z.array(message), nextCursor }),
      example: {
        input: { id: conversation.id },
        output: { helpCase: conversation, messages: [
          { id: 'msg-1', sequence: 1, sender: 'REQUESTER', body: inquiry, sentAt: at },
        ], nextCursor: null },
      },
    },
    replyToHelpCase: {
      method: 'POST', path: '/api/v1/help-cases/{id}/messages', permission: 'workplace-services.replyToHelpCase',
      input: change.extend({ messageRef: id, body: text }), output: helpCase,
      example: {
        input: { id: conversation.id, expectedVersion: 1, messageRef: 'msg-2', body: answer },
        output: { ...conversation, version: 2 },
      },
    },
    resolveHelpCase: {
      method: 'POST', path: '/api/v1/help-cases/{id}/resolve', permission: 'workplace-services.resolveHelpCase',
      input: change.extend({ messageRef: id, resolution: text }), output: helpCase,
      example: {
        input: { id: conversation.id, expectedVersion: 2, messageRef: 'msg-3', resolution: 'Opening hours confirmed.' },
        output: { ...conversation, version: 3, state: 'RESOLVED' },
      },
    },
    publishShuttleTimetable: {
      method: 'POST', path: '/api/v1/shuttle-timetables/{id}', permission: 'workplace-services.publishShuttleTimetable',
      input: change.extend(schedule.shape), output: timetable,
      example: { input: { id: published.id, expectedVersion: 1, ...shuttle }, output: published },
    },
    listShuttleTimetables: {
      method: 'GET', path: '/api/v1/shuttle-timetables', permission: 'workplace-services.listShuttleTimetables',
      input: page, output: z.strictObject({ timetables: z.array(timetable), nextCursor }),
      example: { input: {}, output: { timetables: [published], nextCursor: null } },
    },
    getWorkplaceOperation: {
      method: 'GET', path: '/api/v1/workplace-operations/{id}', permission: 'workplace-services.getWorkplaceOperation',
      input: byId, output: z.strictObject({
        result: z.discriminatedUnion('state', [
          z.strictObject({ state: z.literal('COMMITTED'), recordId: id, version: revision }),
          z.strictObject({ state: z.enum(['MISSING', 'PENDING', 'REVIEW']) }),
        ]),
      }),
      example: { input: { id: 'operation-1' }, output: { result: { state: 'COMMITTED', recordId: opened.id, version: 4 } } },
    },
  },
  emits: { 'repair.closed': z.strictObject({ requestId: id, requesterId: id }) },
  consumes: ['identity.grant.revoked', 'identity.employee.offboarded'],
} as const satisfies Domain;
