import { z } from 'zod';
import { id, instant, revision } from '@rmz/contracts/core';
import type { Domain } from '@rmz/contracts/core';

const page = { cursor: id.optional(), limit: z.int().min(1).max(100).optional() };
const nextPage = { nextCursor: id.optional() };
const change = z.strictObject({ id, expectedVersion: revision });
const medium = z.enum(['ROTATING_QR', 'NFC', 'APPLE_WALLET', 'GOOGLE_WALLET']);
const crossing = z.enum(['PARKING', 'GATE', 'TURNSTILE', 'RECEPTION']);
const use = z.enum([...crossing.options, 'VERIFY_ONLY', 'EVENT']);
const direction = z.enum(['IN', 'OUT']);
const passage = z.strictObject({
  passageId: id, readerId: id, purpose: crossing, direction, occurredAt: instant, version: revision,
});
const location = z.discriminatedUnion('source', [
  z.strictObject({
    source: z.literal('DEVICE'), observedAt: instant, latitude: z.number().min(-90).max(90),
    longitude: z.number().min(-180).max(180), accuracyMetres: z.number().nonnegative(),
  }),
  z.strictObject({
    source: z.literal('INDOOR'), observedAt: instant, zoneId: id, floor: z.string().min(1).max(32),
  }),
  z.strictObject({
    source: z.literal('MANUAL'), observedAt: instant, landmark: z.string().min(1).max(160),
    floor: z.string().min(1).max(32).optional(),
  }),
]);
const state = z.enum(['OPEN', 'ACKNOWLEDGED', 'ON_SCENE', 'CLOSED']);
const incident = z.strictObject({
  incidentId: id, openedAt: instant, state, escalationLevel: revision, version: revision,
});
const history = z.strictObject({
  event: z.enum(['OPENED', 'LOCATED', 'OFFERED', 'ACCEPTED', 'ESCALATED', 'ARRIVED', 'CLOSED']),
  at: instant, version: revision, dutyId: id.optional(),
});
const round = z.strictObject({
  roundId: id, dueAt: instant, remainingCheckpointIds: z.array(id),
  completedAt: instant.optional(), version: revision,
});
const broadcast = z.strictObject({
  broadcastId: id, kind: z.enum(['DRILL', 'EMERGENCY']),
  state: z.enum(['QUEUED', 'DISPATCHING', 'RECONCILING', 'COMPLETE', 'PARTIAL_FAILURE']),
  version: revision,
});
const at = '2026-12-16T03:30:00Z';
const later = '2026-12-16T03:30:30Z';
const exampleIncident = {
  incidentId: 'sos1', state: 'OPEN', openedAt: at, escalationLevel: 0, version: 1,
} as const;
const exampleLocation = { source: 'MANUAL', landmark: 'Test lift B', floor: 'B2', observedAt: later } as const;
const examplePassage = {
  passageId: 'cross1', readerId: 'gate1', purpose: 'GATE', direction: 'IN', occurredAt: '2026-12-16T03:30:05Z', version: 1,
} as const;
const exampleRound = { roundId: 'round1', dueAt: '2026-12-16T04:00:00Z', version: 1 } as const;

export const domain = {
  name: 'access-and-safety',
  operations: {
    issueCampusCredential: {
      method: 'POST', path: '/api/v1/passes/credentials',
      permission: 'access-and-safety.issueCampusCredential',
      input: z.strictObject({ issuanceId: id, medium }),
      output: z.strictObject({ passId: id, credentialId: id, medium, presentationRef: id, expiresAt: instant, version: revision }),
      example: {
        input: { issuanceId: 'issue1', medium: 'ROTATING_QR' },
        output: { passId: 'pass1', credentialId: 'cred1', medium: 'ROTATING_QR', presentationRef: 'demoRef1', expiresAt: later, version: 1 },
      },
    },
    validateCampusPass: {
      method: 'POST', path: '/api/v1/passes/validate',
      permission: 'access-and-safety.validateCampusPass',
      input: z.strictObject({ readerId: id, scanId: id, presentationRef: id }),
      output: z.strictObject({
        validationId: id, purpose: use, kind: z.enum(['EMPLOYEE', 'VISITOR', 'CAB', 'COURIER']),
        expiresAt: instant, version: revision,
      }),
      example: {
        input: { readerId: 'gate1', scanId: 'scan1', presentationRef: 'demoRef1' },
        output: { validationId: 'decision1', purpose: 'GATE', kind: 'EMPLOYEE', expiresAt: later, version: 1 },
      },
    },
    confirmCampusPassage: {
      method: 'POST', path: '/api/v1/passes/validations/{id}/passages',
      permission: 'access-and-safety.confirmCampusPassage',
      input: change.extend({ passageId: id }), output: passage,
      example: { input: { id: 'decision1', expectedVersion: 1, passageId: 'cross1' }, output: examplePassage },
    },
    listMyCampusEntries: {
      method: 'GET', path: '/api/v1/passes/entries',
      permission: 'access-and-safety.listMyCampusEntries',
      input: z.strictObject(page),
      output: z.strictObject({ entries: z.array(passage).max(100), ...nextPage }),
      example: { input: { limit: 10 }, output: { entries: [examplePassage] } },
    },
    listGateExceptions: {
      method: 'GET', path: '/api/v1/gates/{id}/exceptions',
      permission: 'access-and-safety.listGateExceptions',
      input: z.strictObject({ id, ...page }),
      output: z.strictObject({
        entryCount: revision, exceptions: z.array(z.strictObject({
          scanId: id, at: instant, reason: z.enum(['DENIED', 'EXPIRED', 'UNVERIFIED']),
        })).max(100), ...nextPage,
      }),
      example: {
        input: { id: 'gate1' },
        output: { entryCount: 1, exceptions: [{ scanId: 'scan2', at: later, reason: 'EXPIRED' }] },
      },
    },
    createIncident: {
      method: 'POST', path: '/api/v1/incidents',
      permission: 'access-and-safety.createIncident',
      input: z.strictObject({ signalId: id, location: location.optional() }), output: incident,
      example: { input: { signalId: 'signal1' }, output: exampleIncident },
    },
    updateIncidentLocation: {
      method: 'POST', path: '/api/v1/incidents/{id}/location',
      permission: 'access-and-safety.updateIncidentLocation',
      input: change.extend({ location }), output: incident,
      example: {
        input: { id: 'sos1', expectedVersion: 1, location: exampleLocation },
        output: { ...exampleIncident, version: 2 },
      },
    },
    listIncidentAlerts: {
      method: 'GET', path: '/api/v1/incidents',
      permission: 'access-and-safety.listIncidentAlerts',
      input: z.strictObject(page),
      output: z.strictObject({ alerts: z.array(incident).max(100), ...nextPage }),
      example: { input: {}, output: { alerts: [exampleIncident] } },
    },
    acceptIncident: {
      method: 'POST', path: '/api/v1/incidents/{id}/accept',
      permission: 'access-and-safety.acceptIncident',
      input: change, output: incident.extend({ location: location.optional() }),
      example: {
        input: { id: 'sos1', expectedVersion: 2 },
        output: { ...exampleIncident, state: 'ACKNOWLEDGED', version: 3, location: exampleLocation },
      },
    },
    recordIncidentResponse: {
      method: 'POST', path: '/api/v1/incidents/{id}/responses',
      permission: 'access-and-safety.recordIncidentResponse',
      input: change.extend({
        response: z.discriminatedUnion('action', [
          z.strictObject({ action: z.literal('OFFER'), targetDutyId: id }),
          z.strictObject({ action: z.literal('ESCALATE') }),
          z.strictObject({ action: z.literal('ARRIVE') }),
          z.strictObject({ action: z.literal('CLOSE'), outcome: z.enum(['RESOLVED', 'REFERRED', 'FALSE_ALARM']) }),
        ]),
      }),
      output: incident,
      example: {
        input: { id: 'sos1', expectedVersion: 3, response: { action: 'ARRIVE' } },
        output: { ...exampleIncident, state: 'ON_SCENE', version: 4 },
      },
    },
    getIncident: {
      method: 'GET', path: '/api/v1/incidents/{id}',
      permission: 'access-and-safety.getIncident',
      input: z.strictObject({ id, ...page }),
      output: incident.extend({ location: location.optional(), history: z.array(history).max(100), ...nextPage }),
      example: {
        input: { id: 'sos1' },
        output: { ...exampleIncident, history: [{ event: 'OPENED', at, version: 1 }] },
      },
    },
    getPatrolRound: {
      method: 'GET', path: '/api/v1/patrols/{id}',
      permission: 'access-and-safety.getPatrolRound',
      input: z.strictObject({ id }), output: round,
      example: { input: { id: 'round1' }, output: { ...exampleRound, remainingCheckpointIds: ['point1'] } },
    },
    recordPatrolCheckpoint: {
      method: 'POST', path: '/api/v1/patrols/checkpoints',
      permission: 'access-and-safety.recordPatrolCheckpoint',
      input: z.strictObject({ roundId: id, checkpointId: id, proofId: id, expectedVersion: revision }),
      output: round,
      example: {
        input: { roundId: 'round1', checkpointId: 'point1', proofId: 'proof1', expectedVersion: 1 },
        output: { ...exampleRound, remainingCheckpointIds: [], completedAt: later, version: 2 },
      },
    },
    getSecurityOverview: {
      method: 'GET', path: '/api/v1/security/overview',
      permission: 'access-and-safety.getSecurityOverview',
      input: z.strictObject({ day: z.iso.date().optional(), ...page }),
      output: z.strictObject({
        asOf: instant, day: z.iso.date(), openIncidents: revision, closedIncidents: revision,
        roundsDue: revision, roundsOnTime: revision,
        rows: z.array(z.discriminatedUnion('kind', [
          z.strictObject({ kind: z.literal('GATE'), gateId: id, status: z.enum(['LIVE', 'OFFLINE', 'UNKNOWN']), denied: revision }),
          z.strictObject({ kind: z.literal('DUTY'), dutyId: id, zoneId: id }),
          z.strictObject({ kind: z.literal('ROUND'), roundId: id, dueAt: instant, completedAt: instant.optional() }),
          z.strictObject({ kind: z.literal('INCIDENT'), incident, acknowledgedAt: instant.optional(), arrivedAt: instant.optional() }),
        ])).max(100), ...nextPage,
      }),
      example: {
        input: { day: '2026-12-16' },
        output: {
          asOf: at, day: '2026-12-16', openIncidents: 1, closedIncidents: 0, roundsDue: 1, roundsOnTime: 0,
          rows: [{ kind: 'GATE', gateId: 'gate1', status: 'LIVE', denied: 0 },
            { kind: 'DUTY', dutyId: 'duty1', zoneId: 'zone1' },
            { kind: 'ROUND', roundId: 'round1', dueAt: exampleRound.dueAt },
            { kind: 'INCIDENT', incident: exampleIncident }],
        },
      },
    },
    createEmergencyBroadcast: {
      method: 'POST', path: '/api/v1/emergency-broadcasts',
      permission: 'access-and-safety.createEmergencyBroadcast',
      input: z.strictObject({ campaignId: id, kind: broadcast.shape.kind, templateId: id, templateVersion: revision }),
      output: broadcast,
      example: {
        input: { campaignId: 'exercise1', kind: 'DRILL', templateId: 'testTemplate', templateVersion: 1 },
        output: { broadcastId: 'alert1', kind: 'DRILL', state: 'QUEUED', version: 1 },
      },
    },
    getEmergencyBroadcast: {
      method: 'GET', path: '/api/v1/emergency-broadcasts/{id}',
      permission: 'access-and-safety.getEmergencyBroadcast',
      input: z.strictObject({ id }),
      output: broadcast.extend({
        cohorts: z.array(z.strictObject({
          cohort: z.enum(['PILOT', 'LEGACY', 'ACTIVE_VISITOR']),
          intended: revision, delivered: revision, pending: revision, failed: revision,
        })).length(3),
      }),
      example: {
        input: { id: 'alert1' },
        output: { broadcastId: 'alert1', kind: 'DRILL', state: 'PARTIAL_FAILURE', version: 4, cohorts: [
          { cohort: 'PILOT', intended: 2, delivered: 2, pending: 0, failed: 0 },
          { cohort: 'LEGACY', intended: 1, delivered: 0, pending: 0, failed: 1 },
          { cohort: 'ACTIVE_VISITOR', intended: 1, delivered: 1, pending: 0, failed: 0 },
        ] },
      },
    },
    listCampusAlerts: {
      method: 'GET', path: '/api/v1/campus-alerts',
      permission: 'access-and-safety.listCampusAlerts',
      input: z.strictObject({ broadcastId: id.optional(), ...page }),
      output: z.strictObject({
        alerts: z.array(z.strictObject({
          broadcastId: id, kind: broadcast.shape.kind, message: z.string().min(1).max(1000),
          issuedAt: instant, expiresAt: instant, version: revision, acknowledgedAt: instant.optional(),
        })).max(100), ...nextPage,
      }),
      example: {
        input: { broadcastId: 'alert1' },
        output: { alerts: [{
          broadcastId: 'alert1', kind: 'DRILL', message: 'Test drill only. No action required.',
          issuedAt: at, expiresAt: '2026-12-16T04:00:00Z', version: 1,
        }] },
      },
    },
    acknowledgeCampusAlert: {
      method: 'POST', path: '/api/v1/campus-alerts/{id}/acknowledgements',
      permission: 'access-and-safety.acknowledgeCampusAlert',
      input: change,
      output: z.strictObject({ id, version: revision, acknowledgedAt: instant }),
      example: {
        input: { id: 'alert1', expectedVersion: 1 },
        output: { id: 'alert1', version: 1, acknowledgedAt: later },
      },
    },
    getAccessOperationStatus: {
      method: 'GET', path: '/api/v1/access-operations/{id}',
      permission: 'access-and-safety.getAccessOperationStatus',
      input: z.strictObject({ id }),
      output: z.strictObject({
        operationId: id, status: z.enum(['COMMITTED', 'REJECTED', 'PENDING', 'REVIEW']),
        resultId: id.optional(), version: revision,
      }),
      example: { input: { id: 'op1' }, output: { operationId: 'op1', status: 'COMMITTED', resultId: 'decision1', version: 1 } },
    },
  },
  emits: { 'incident.created': z.strictObject({ incidentId: id }) },
  consumes: ['identity.grant.revoked', 'identity.employee.offboarded'],
} as const satisfies Domain;
