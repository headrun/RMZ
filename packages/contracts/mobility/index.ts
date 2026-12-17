import { z } from 'zod';
import { id, instant, revision, paise } from '@rmz/contracts/core';
import type { Domain } from '@rmz/contracts/core';

const byId = z.strictObject({ id });
const change = byId.extend({ expectedVersion: revision });
const record = byId.extend({ version: revision });
const page = z.strictObject({ cursor: id.optional() });
const count = z.int().nonnegative();
const plateHint = z.string().min(1).max(12);
const proof = z.discriminatedUnion('method', [
  z.strictObject({ method: z.literal('CAMPUS_PASS'), validationId: id }),
  z.strictObject({ method: z.enum(['FASTAG', 'PLATE']), observationId: id }),
]);
const quotas = z.strictObject({ fixedQuota: count, flexibleQuota: count });
const availability = record.extend({
  ...quotas.shape, fixedUsed: count, flexibleUsed: count, asOf: instant,
  levels: z.array(z.strictObject({ level: id, fixedFree: count, flexibleFree: count })),
});
const priced = z.strictObject({ obligationId: id, feePaise: paise, benefitPaise: paise, cashPaise: paise });
const settlement = z.discriminatedUnion('state', [
  z.strictObject({ state: z.literal('UNPRICED'), obligationId: id }),
  priced.extend({ state: z.enum(['PENDING', 'UNPAID', 'REQUESTED', 'ESCALATED', 'REVIEW', 'REVERSED']) }),
  priced.extend({ state: z.literal('SETTLED'), receiptId: id }),
]);
const custody = z.strictObject({
  state: z.enum(['PARKED', 'REQUESTED', 'RETURNED']), handoverId: id.optional(), requestedAt: instant.optional(), readyAt: instant.optional(),
});
const dropoff = record.extend({
  vehicleId: id, requestedAt: instant, state: z.enum(['REQUESTED', 'ACCEPTED']), sessionId: id.optional(),
});
const parking = record.extend({
  exitedAt: instant.optional(), vehicleId: id.optional(),
  bayId: id, level: id, enteredAt: instant, entryMethod: z.enum(['FASTAG', 'PLATE', 'CAMPUS_PASS']),
  state: z.enum(['PARKED', 'EXIT_REQUESTED', 'EXIT_AUTHORISED', 'EXITED']),
  payer: z.enum(['EMPLOYEE', 'VISITOR', 'HOST']), settlement,
  service: z.discriminatedUnion('mode', [
    z.strictObject({ mode: z.literal('SELF') }),
    z.strictObject({ mode: z.literal('VALET'), custody }),
  ]),
});
const billing = z.enum(['PREPAID', 'METERED']);
const evSlot = record.extend({
  ratePaisePerKwh: paise.positive().optional(),
  chargerId: id, startsAt: instant, endsAt: instant, tariffId: id,
  connector: id.optional(), powerKw: z.number().positive().optional(),
  feePaise: paise.optional(), benefitPaise: paise.optional(),
});
const ev = record.extend({
  billing: billing.optional(),
  slotId: id, holdExpiresAt: instant, slot: evSlot.optional(), vehicleId: id.optional(),
  state: z.enum(['HELD', 'CONFIRMING', 'CONFIRMED', 'CHARGING', 'INTERRUPTED', 'COMPLETED',
    'CANCELLING', 'EXPIRED', 'CANCELLED', 'REVIEW']),
  reading: z.strictObject({
    providerSessionId: id, meterId: id, startWh: count, latestWh: count, asOf: instant, runningPaise: paise.optional(),
  }).optional(),
  settlement,
});

const now = '2027-01-05T03:10:00Z';
const pass = { method: 'CAMPUS_PASS', validationId: 'validation-in' };
const pool = {
  id: 'pool-1', version: 4, asOf: now, fixedQuota: 1, flexibleQuota: 2, fixedUsed: 0, flexibleUsed: 1,
  levels: [{ level: 'B1', fixedFree: 1, flexibleFree: 1 }],
};
const parked = {
  id: 'park-1', version: 1, bayId: 'bay-1', level: 'B1', enteredAt: now, entryMethod: 'CAMPUS_PASS',
  state: 'PARKED', payer: 'EMPLOYEE', service: { mode: 'SELF' },
  settlement: { state: 'UNPRICED', obligationId: 'due-1' },
};
const pending = {
  ...parked, state: 'EXIT_REQUESTED', version: 2,
  settlement: { state: 'PENDING', obligationId: 'due-1', feePaise: 5000, benefitPaise: 1000, cashPaise: 4000 },
};
const valet = {
  ...parked, id: 'park-2', bayId: 'bay-2', payer: 'VISITOR', entryMethod: 'PLATE',
  service: { mode: 'VALET', custody: { state: 'REQUESTED' } }, version: 2,
  settlement: { state: 'UNPRICED', obligationId: 'due-2' },
};
const held = {
  id: 'ev-1', version: 1, slotId: 'slot-1', holdExpiresAt: '2027-01-05T03:15:00Z',
  state: 'HELD', settlement: { state: 'UNPRICED', obligationId: 'due-3' },
};
const interrupted = {
  ...held, state: 'INTERRUPTED', version: 4,
  reading: { providerSessionId: 'operator-1', meterId: 'meter-1', startWh: 4000, latestWh: 6000,
    asOf: '2027-01-05T04:30:00Z' },
};

export const domain = {
  name: 'mobility',
  operations: {
    getParkingAvailability: {
      method: 'GET', path: '/api/v1/parking/availability', permission: 'mobility.getParkingAvailability',
      input: z.strictObject({}), output: availability,
      example: { input: {}, output: pool },
    },
    listParkingBays: {
      method: 'GET', path: '/api/v1/parking/bays', permission: 'mobility.listParkingBays',
      input: page.extend({ level: id.optional() }),
      output: z.strictObject({
        bays: z.array(record.extend({ level: id, pool: z.enum(['FIXED', 'FLEXIBLE']),
          occupied: z.boolean(), fixedVehicleId: id.optional() })).max(100),
        nextCursor: id.optional(),
      }),
      example: { input: { level: 'B1' }, output: { bays: [
        { id: 'bay-1', level: 'B1', pool: 'FLEXIBLE', version: 1, occupied: false },
        { id: 'bay-3', level: 'B1', pool: 'FIXED', version: 1, occupied: false },
      ] } },
    },
    setParkingAllocation: {
      method: 'POST', path: '/api/v1/parking/allocations/{id}', permission: 'mobility.setParkingAllocation',
      input: change.extend(quotas.shape), output: availability,
      example: {
        input: { id: 'pool-1', expectedVersion: 3, fixedQuota: 1, flexibleQuota: 2 }, output: pool,
      },
    },
    assignParkingBay: {
      method: 'POST', path: '/api/v1/parking/bays/{id}/assignment', permission: 'mobility.assignParkingBay',
      input: change.extend({ fixedVehicleId: id.nullable() }),
      output: record.extend({ fixedVehicleId: id.nullable() }),
      example: {
        input: { id: 'bay-3', expectedVersion: 1, fixedVehicleId: 'vehicle-3' },
        output: { id: 'bay-3', version: 2, fixedVehicleId: 'vehicle-3' },
      },
    },
    identifyParkingVehicle: {
      method: 'POST', path: '/api/v1/parking/identifications', permission: 'mobility.identifyParkingVehicle',
      input: z.strictObject({ proof }),
      output: z.strictObject({ vehicleId: id, plateHint, identityHint: id, activeSessionId: id.optional() }),
      example: {
        input: { proof: pass }, output: { vehicleId: 'vehicle-1', plateHint: '••42', identityHint: 'badge-1' },
      },
    },
    openParkingSession: {
      method: 'POST', path: '/api/v1/parking/sessions', permission: 'mobility.openParkingSession',
      input: z.strictObject({ proof, vehicleId: id, bayId: id, mode: z.enum(['SELF', 'VALET']) }),
      output: parking,
      example: { input: { proof: pass, vehicleId: 'vehicle-1', bayId: 'bay-1', mode: 'SELF' }, output: parked },
    },
    listParkingSessions: {
      method: 'GET', path: '/api/v1/parking/sessions', permission: 'mobility.listParkingSessions',
      input: page, output: z.strictObject({ sessions: z.array(parking).max(100), nextCursor: id.optional() }),
      example: { input: {}, output: { sessions: [parked] } },
    },
    getParkingSession: {
      method: 'GET', path: '/api/v1/parking/sessions/{id}', permission: 'mobility.getParkingSession',
      input: byId, output: parking,
      example: {
        input: { id: 'park-1' },
        output: { ...pending, state: 'EXITED', version: 5,
          settlement: { ...pending.settlement, state: 'SETTLED', receiptId: 'receipt-1' } },
      },
    },
    requestParkingExit: {
      method: 'POST', path: '/api/v1/parking/{id}/exit', permission: 'mobility.requestParkingExit',
      input: change.extend({ proof }), output: parking,
      example: {
        input: { id: 'park-1', expectedVersion: 1, proof: { method: 'FASTAG', observationId: 'exit-1' } },
        output: pending,
      },
    },
    releaseParking: {
      method: 'POST', path: '/api/v1/parking/{id}/release', permission: 'mobility.releaseParking',
      input: change.extend({ reason: z.enum(['PENDING_CONFIRMATION', 'PROVIDER_TIMEOUT']) }), output: parking,
      example: {
        input: { id: 'park-1', expectedVersion: 2, reason: 'PROVIDER_TIMEOUT' },
        output: { ...pending, state: 'EXIT_AUTHORISED', version: 3 },
      },
    },
    requestValetDropoff: {
      method: 'POST', path: '/api/v1/parking/dropoffs', permission: 'mobility.requestValetDropoff',
      input: z.strictObject({ vehicleId: id, termsAccepted: z.literal(true) }), output: dropoff,
      example: { input: { vehicleId: 'vehicle-1', termsAccepted: true },
        output: { id: 'drop-1', version: 1, vehicleId: 'vehicle-1', requestedAt: now, state: 'REQUESTED' } },
    },
    listValetDropoffs: {
      method: 'GET', path: '/api/v1/parking/dropoffs', permission: 'mobility.listValetDropoffs',
      input: page, output: z.strictObject({ dropoffs: z.array(dropoff).max(100), nextCursor: id.optional() }),
      example: { input: {}, output: { dropoffs: [
        { id: 'drop-1', version: 1, vehicleId: 'vehicle-1', requestedAt: now, state: 'REQUESTED' },
      ] } },
    },
    getValetPin: {
      method: 'GET', path: '/api/v1/parking/{id}/pin', permission: 'mobility.getValetPin',
      input: byId, output: byId.extend({ pin: z.string().regex(/^[0-9]{6}$/), expiresAt: instant }),
      example: { input: { id: 'park-2' }, output: { id: 'park-2', pin: '012345', expiresAt: now } },
    },
    requestValetReturn: {
      method: 'POST', path: '/api/v1/parking/{id}/retrieval', permission: 'mobility.requestValetReturn',
      input: change, output: parking,
      example: { input: { id: 'park-2', expectedVersion: 1 }, output: valet },
    },
    markValetReady: {
      method: 'POST', path: '/api/v1/parking/{id}/ready', permission: 'mobility.markValetReady',
      input: change, output: parking,
      example: {
        input: { id: 'park-2', expectedVersion: 2 },
        output: { ...valet, version: 3, service: { mode: 'VALET', custody: { state: 'REQUESTED', readyAt: now } } },
      },
    },
    listValetRequests: {
      method: 'GET', path: '/api/v1/parking/retrievals', permission: 'mobility.listValetRequests',
      input: page, output: z.strictObject({
        requests: z.array(record.extend({ bayId: id, task: z.discriminatedUnion('kind', [
          z.strictObject({ kind: z.literal('RETRIEVAL'), requestedAt: instant }),
          z.strictObject({ kind: z.literal('HANDOVER'), handoverId: id }),
        ]) })).max(100),
        nextCursor: id.optional(),
      }),
      example: { input: {}, output: { requests: [
        { id: 'park-2', version: 2, bayId: 'bay-2', task: { kind: 'RETRIEVAL', requestedAt: now } },
      ] } },
    },
    offerValetCustody: {
      method: 'POST', path: '/api/v1/parking/{id}/handover', permission: 'mobility.offerValetCustody',
      input: change.extend({ assignmentId: id }), output: parking,
      example: {
        input: { id: 'park-2', expectedVersion: 2, assignmentId: 'assignment-2' },
        output: { ...valet, version: 3, service: { mode: 'VALET', custody: { state: 'REQUESTED', handoverId: 'handover-2' } } },
      },
    },
    acceptValetCustody: {
      method: 'POST', path: '/api/v1/parking/{id}/acceptance', permission: 'mobility.acceptValetCustody',
      input: change.extend({ handoverId: id }), output: parking,
      example: { input: { id: 'park-2', expectedVersion: 3, handoverId: 'handover-2' }, output: { ...valet, version: 4 } },
    },
    returnValetVehicle: {
      method: 'POST', path: '/api/v1/parking/{id}/return', permission: 'mobility.returnValetVehicle',
      input: change.extend({ pin: z.string().regex(/^[0-9]{4,8}$/) }), output: parking,
      example: {
        input: { id: 'park-2', expectedVersion: 4, pin: '012345' },
        output: { ...valet, version: 5, service: { mode: 'VALET', custody: { state: 'RETURNED' } } },
      },
    },
    listMobilityVehicles: {
      method: 'GET', path: '/api/v1/mobility/vehicles', permission: 'mobility.listMobilityVehicles',
      input: page,
      output: z.strictObject({ vehicles: z.array(record.extend({ plateHint })).max(100), nextCursor: id.optional() }),
      example: { input: {}, output: { vehicles: [{ id: 'vehicle-1', plateHint: '••42', version: 1 }] } },
    },
    listEvSlots: {
      method: 'GET', path: '/api/v1/ev/slots', permission: 'mobility.listEvSlots',
      input: page.extend({ from: instant }),
      output: z.strictObject({ slots: z.array(evSlot).max(100), asOf: instant, nextCursor: id.optional() }),
      example: {
        input: { from: now }, output: { asOf: now, slots: [{
          id: 'slot-1', version: 6, chargerId: 'charger-1', tariffId: 'tariff-1',
          startsAt: '2027-01-05T04:00:00Z', endsAt: '2027-01-05T05:00:00Z',
        }] },
      },
    },
    reserveEvSlot: {
      method: 'POST', path: '/api/v1/ev/reservations', permission: 'mobility.reserveEvSlot',
      input: z.strictObject({ slotId: id, vehicleId: id, expectedVersion: revision, billing: billing.optional() }), output: ev,
      example: { input: { slotId: 'slot-1', vehicleId: 'vehicle-1', expectedVersion: 6 }, output: held },
    },
    listEvReservations: {
      method: 'GET', path: '/api/v1/ev/reservations', permission: 'mobility.listEvReservations',
      input: page, output: z.strictObject({ reservations: z.array(ev).max(100), nextCursor: id.optional() }),
      example: { input: {}, output: { reservations: [held] } },
    },
    confirmEvReservation: {
      method: 'POST', path: '/api/v1/ev/reservations/{id}/confirmation', permission: 'mobility.confirmEvReservation',
      input: change, output: ev,
      example: { input: { id: 'ev-1', expectedVersion: 1 }, output: { ...held, version: 2, state: 'CONFIRMED' } },
    },
    cancelEvReservation: {
      method: 'POST', path: '/api/v1/ev/reservations/{id}/cancellation', permission: 'mobility.cancelEvReservation',
      input: change, output: ev,
      example: { input: { id: 'ev-2', expectedVersion: 1 },
        output: { ...held, id: 'ev-2', version: 2, state: 'CANCELLED',
          settlement: { state: 'UNPRICED', obligationId: 'due-4' } } },
    },
    getEvReservation: {
      method: 'GET', path: '/api/v1/ev/reservations/{id}', permission: 'mobility.getEvReservation',
      input: byId, output: ev,
      example: { input: { id: 'ev-1' }, output: interrupted },
    },
    reconcileEvSession: {
      method: 'POST', path: '/api/v1/ev/reservations/{id}/reconciliation', permission: 'mobility.reconcileEvSession',
      input: change.extend({
        action: z.enum(['START', 'READ', 'INTERRUPT', 'RESUME', 'STOP']).optional(),
      }), output: ev,
      example: {
        input: { id: 'ev-1', expectedVersion: 4 }, output: { ...interrupted, version: 5, state: 'COMPLETED',
          settlement: { state: 'SETTLED', obligationId: 'due-3', feePaise: 3000, benefitPaise: 0,
            cashPaise: 3000, receiptId: 'receipt-3' } },
      },
    },
    getMobilityOperation: {
      method: 'GET', path: '/api/v1/mobility/operations/{id}', permission: 'mobility.getMobilityOperation',
      input: byId, output: byId.extend({
        result: z.discriminatedUnion('state', [
          z.strictObject({ state: z.literal('COMMITTED'), entityId: id, version: revision }),
          z.strictObject({ state: z.enum(['PENDING', 'REVIEW', 'NOT_RECEIVED']) }),
        ]),
      }),
      example: { input: { id: 'operation-1' },
        output: { id: 'operation-1', result: { state: 'COMMITTED', entityId: 'park-1', version: 3 } } },
    },
  },
  emits: {
    'parking.exit-authorised': z.strictObject({
      sessionId: id, obligationId: id, settlement: z.enum(['PENDING', 'SETTLED']),
    }),
  },
  consumes: ['identity.grant.revoked', 'identity.employee.offboarded', 'funding.confirmed', 'funding.reversed'],
} as const satisfies Domain;
