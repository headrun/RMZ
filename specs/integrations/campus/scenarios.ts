// Synthetic exchanges for private adapter conformance, independent of vendor selection.
import type { z } from 'zod';
import type { Provider, protocols } from './contract.ts';

type Pair<T> = T extends { input: infer I extends z.ZodType; output: infer O extends z.ZodType }
  ? { input: z.infer<I>; output: z.infer<O> } : never;
type Fixture = { [P in Provider]: { [K in keyof typeof protocols[P]]: Pair<typeof protocols[P][K]> } };

export const scope = { campusId: 'north', tenantId: 'alpha' };
export const now = '2027-01-05T03:10:00Z';
const expiresAt = '2027-01-05T03:15:00Z';
const observed = (accountId: string, eventId: string, sequence: number, occurredAt = now) =>
  ({ ...scope, accountId, eventId, occurredAt, sequence,
    interfaceVersion: 'fixture-1', environment: 'SIMULATION' as const });
const ack = (eventId: string) => ({ eventId, result: 'APPLIED' } as const);
const lookup = (operationId: string, resourceId: string, version: number) =>
  ({ input: { operationId }, output: { status: 'COMMITTED', resourceId, version } } as const);
const credential = { credentialId: 'cred-1', state: 'ACTIVE', version: 1 } as const;
const car = { sessionId: 'park-1', bayId: 'bay-1' };
const attempt = { sessionId: car.sessionId, obligationId: 'due-1', attemptId: 'attempt-1' };
const charge = { ...attempt, amountPaise: 4000, currency: 'INR', state: 'CAPTURED' } as const;
const slot = { slotId: 'slot-1', chargerId: 'charger-1' };
const reservation = { ...slot, reservationId: 'ev-1' };
const confirmed = { ...reservation, state: 'CONFIRMED', obligationId: 'due-3', version: 2 } as const;
const meter = {
  ...confirmed, state: 'INTERRUPTED', providerSessionId: 'operator-1', meterId: 'meter-1',
  tariffId: 'tariff-1', startWh: 4000, latestWh: 6000, asOf: '2027-01-05T04:30:00Z', version: 4,
} as const;
const billed = {
  ...meter, state: 'COMPLETED', asOf: '2027-01-05T04:31:00Z', version: 5,
  invoiceId: 'invoice-1', amountPaise: 3000, currency: 'INR',
} as const;
const map = { mapVersion: 7, policyRef: 'guest-visit-1' };
const lobby = { locationId: 'lobby', buildingId: 'A', floorId: 'G' };
const lift = { locationId: 'lift', buildingId: 'B', floorId: 'G' };
const room = { locationId: 'meeting', buildingId: 'B', floorId: '2' };

export const exchanges = {
  access: {
    provision: {
      input: { passId: 'pass-1', credentialId: 'cred-1', kind: 'EMPLOYEE',
        medium: 'ROTATING_QR', expiresAt, policyRef: 'policy-1' },
      output: credential,
    },
    revoke: {
      input: { credentialId: 'cred-1', expectedVersion: 1 },
      output: { ...credential, state: 'REVOKED', version: 2 },
    },
    status: { input: { credentialId: 'cred-1' }, output: credential },
    scan: {
      input: { ...observed('reader-ops', 'scan-1', 1), scanId: 'scan-1', readerId: 'gate-1',
        medium: 'ROTATING_QR', presentationRef: 'demo-ref-1' },
      output: { decision: 'ALLOW', validationId: 'validation-1', expiresAt },
    },
    passage: {
      input: { ...observed('reader-ops', 'cross-1', 2), readerId: 'gate-1', purpose: 'GATE',
        direction: 'IN', validationId: 'validation-1', passageId: 'passage-1' },
      output: ack('cross-1'),
    },
    lookup: lookup('op-issue', 'cred-1', 1),
  },
  parking: {
    identify: {
      input: { laneId: 'lane-1', readRef: 'read-1', method: 'PLATE' }, output: { result: 'NO_READ' },
    },
    inventory: {
      input: { poolId: 'pool-1' },
      output: { asOf: now, version: 4, fixedQuota: 0, fixedUsed: 0, flexibleQuota: 1, flexibleUsed: 0,
        bays: [{ bayId: car.bayId, levelId: 'B1', pool: 'FLEXIBLE', free: true, version: 2 }] },
    },
    claim: {
      input: { ...car, vehicleId: 'car-1', mode: 'SELF', expectedVersion: 2,
        proof: { method: 'CAMPUS_PASS', validationId: 'validation-parking' } },
      output: { ...car, state: 'PARKED', version: 1 },
    },
    custody: {
      input: { sessionId: 'valet-1', expectedVersion: 4,
        action: { type: 'RETURN', returnAuthorisationId: 'return-1' } },
      output: { sessionId: 'valet-1', bayId: 'bay-2', state: 'RETURNED', version: 5 },
    },
    quote: {
      input: { sessionId: car.sessionId },
      output: { quoteId: 'quote-1', amountPaise: 5000, currency: 'INR', validUntil: expiresAt },
    },
    release: {
      input: { sessionId: car.sessionId, expectedVersion: 2, obligationId: 'due-1',
        proof: { method: 'FASTAG', observationId: 'exit-1' },
        approval: { type: 'PENDING_EXCEPTION', exceptionId: 'case-1' } },
      output: { ...car, state: 'EXIT_AUTHORISED', version: 3 },
    },
    exit: {
      input: { ...observed('lanes', 'exit-1', 1), sessionId: car.sessionId,
        laneId: 'lane-1', passageId: 'passage-exit' },
      output: ack('exit-1'),
    },
    fastag: { input: { ...observed('lanes', 'payment-1', 2), ...charge }, output: ack('payment-1') },
    fastagStatus: { input: attempt, output: charge },
    session: { input: { sessionId: car.sessionId }, output: { ...car, state: 'EXITED', version: 4 } },
    lookup: lookup('op-release', car.sessionId, 3),
  },
  ev: {
    availability: {
      input: { from: now, until: '2027-01-06T03:10:00Z' },
      output: { asOf: now, slots: [{ ...slot, available: true, version: 6, amountPaise: 3000,
        startsAt: '2027-01-05T04:00:00Z', endsAt: '2027-01-05T05:00:00Z', tariffId: 'tariff-1' }] },
    },
    reserve: {
      input: { reservationId: 'ev-1', slotId: 'slot-1', expectedVersion: 6 },
      output: { ...reservation, state: 'HELD', expiresAt, version: 1 },
    },
    confirm: {
      input: { reservationId: 'ev-1', expectedVersion: 1, obligationId: 'due-3', fundingId: 'fund-1' },
      output: confirmed,
    },
    cancel: {
      input: { reservationId: 'ev-2', expectedVersion: 1 },
      output: { ...reservation, reservationId: 'ev-2', state: 'CANCELLED', version: 2 },
    },
    reservation: { input: { reservationId: 'ev-1' }, output: meter },
    reading: {
      input: { ...observed('chargers', 'meter-5', 5, billed.asOf), snapshot: billed },
      output: ack('meter-5'),
    },
    settlement: {
      input: { invoiceId: billed.invoiceId, providerSessionId: meter.providerSessionId },
      output: { settlementId: 'settlement-1', invoiceId: billed.invoiceId, obligationId: 'due-3',
        providerSessionId: meter.providerSessionId, amountPaise: 3000, currency: 'INR', state: 'SETTLED' },
    },
    lookup: lookup('op-confirm', 'ev-1', 2),
  },
  maps: {
    destinations: {
      input: map, output: { mapVersion: 7, locations: [{ ...lobby, kind: 'LANDMARK' }, { ...room, kind: 'ROOM' }] },
    },
    route: {
      input: { ...map, fromLocationId: 'lobby', toLocationId: 'meeting', stepFree: true },
      output: { state: 'FOUND', mapVersion: 7, legs: [
        { edgeId: 'walk', from: lobby, to: lift }, { edgeId: 'elevator', from: lift, to: room },
      ] },
    },
  },
} satisfies Fixture;
