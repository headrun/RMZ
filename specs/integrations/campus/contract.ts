// Private, normalised service ↔ adapter boundary. Never a client API or a vendor wire schema.
import { z } from 'zod';
import { failure, id, instant, paise, revision } from '@rmz/contracts/core';
import type { Authority } from '@rmz/contracts/core';

const query = <I extends z.ZodType, O extends z.ZodType>(input: I, output: O) =>
  ({ direction: 'query', input, output } as const);
const command = <I extends z.ZodType, O extends z.ZodType>(input: I, output: O) =>
  ({ direction: 'command', input, output } as const);
const callback = <I extends z.ZodType, O extends z.ZodType>(input: I, output: O) =>
  ({ direction: 'callback', input, output } as const);

// Account and site come from authenticated channel configuration. Compare to persisted
// resource ownership as well as the caller's verified authority before applying an event.
export const binding = z.strictObject({
  accountId: id, tenantId: id, campusId: id, interfaceVersion: id,
  environment: z.enum(['SIMULATION', 'SANDBOX', 'LIVE']),
});
const observation = binding.extend({
  eventId: id, sequence: z.int().positive(), occurredAt: instant,
});
const ack = z.strictObject({ eventId: id, result: z.enum(['APPLIED', 'DUPLICATE', 'REVIEW']) });
const lookup = query(z.strictObject({ operationId: id }), z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('COMMITTED'), resourceId: id, version: revision }),
  z.strictObject({ status: z.enum(['NOT_RECEIVED', 'PENDING', 'REJECTED', 'UNKNOWN']) }),
]));
const medium = z.enum(['ROTATING_QR', 'NFC', 'APPLE_WALLET', 'GOOGLE_WALLET']);
const credential = z.strictObject({
  credentialId: id, state: z.enum(['ACTIVE', 'EXPIRED', 'REVOKED']), version: revision,
});
const access = {
  provision: command(z.strictObject({
    passId: id, credentialId: id, kind: z.enum(['EMPLOYEE', 'VISITOR', 'CAB', 'COURIER']),
    medium, expiresAt: instant, policyRef: id,
  }), credential.extend({ state: z.literal('ACTIVE') })),
  revoke: command(z.strictObject({ credentialId: id, expectedVersion: revision }),
    credential.extend({ state: z.literal('REVOKED') })),
  status: query(z.strictObject({ credentialId: id }), credential),
  // A reader asks Access for a short-lived decision. A scan does not prove a passage.
  scan: callback(observation.extend({
    scanId: id, readerId: id, medium, presentationRef: id,
  }), z.discriminatedUnion('decision', [
    z.strictObject({ decision: z.literal('ALLOW'), validationId: id, expiresAt: instant }),
    z.strictObject({ decision: z.literal('DENY'), reason: z.enum(['EXPIRED', 'REVOKED', 'UNVERIFIED', 'FORBIDDEN']) }),
  ])),
  passage: callback(observation.extend({
    readerId: id, purpose: z.enum(['GATE', 'TURNSTILE', 'PARKING', 'RECEPTION']),
    direction: z.enum(['IN', 'OUT']), validationId: id, passageId: id,
  }), ack),
  lookup,
};

const vehicleProof = z.discriminatedUnion('method', [
  z.strictObject({ method: z.enum(['FASTAG', 'PLATE']), observationId: id }),
  z.strictObject({ method: z.literal('CAMPUS_PASS'), validationId: id }),
]);
const bay = z.strictObject({
  bayId: id, levelId: id, pool: z.enum(['FIXED', 'FLEXIBLE']), free: z.boolean(), version: revision,
});
const session = z.strictObject({
  sessionId: id, bayId: id, version: revision,
  state: z.enum(['PARKED', 'IN_CUSTODY', 'RETURN_REQUESTED', 'RETURNED', 'EXIT_AUTHORISED', 'EXITED']),
});
const update = z.strictObject({ sessionId: id, expectedVersion: revision });
const attempt = z.strictObject({ sessionId: id, obligationId: id, attemptId: id });
const fastag = attempt.extend({
  amountPaise: paise, currency: z.literal('INR'),
  state: z.enum(['PENDING', 'CAPTURED', 'FAILED', 'REVERSED']),
});
const parking = {
  identify: query(z.strictObject({ laneId: id, readRef: id, method: z.enum(['FASTAG', 'PLATE']) }),
    z.discriminatedUnion('result', [
      z.strictObject({ result: z.literal('MATCH'), vehicleId: id, observationId: id }),
      z.strictObject({ result: z.enum(['NO_READ', 'AMBIGUOUS']) }),
    ])),
  inventory: query(z.strictObject({ poolId: id }), z.strictObject({
    asOf: instant, version: revision, fixedQuota: revision, fixedUsed: revision,
    flexibleQuota: revision, flexibleUsed: revision, bays: z.array(bay),
  })),
  claim: command(z.strictObject({
    sessionId: id, vehicleId: id, proof: vehicleProof, bayId: id, expectedVersion: revision,
    mode: z.enum(['SELF', 'VALET']),
  }), session.extend({ state: z.enum(['PARKED', 'IN_CUSTODY']) })),
  custody: command(update.extend({ action: z.discriminatedUnion('type', [
    z.strictObject({ type: z.literal('ACCEPT_TRANSFER'), handoverId: id }),
    z.strictObject({ type: z.literal('REQUEST_RETURN') }),
    z.strictObject({ type: z.literal('RETURN'), returnAuthorisationId: id }),
  ]) }), session.extend({ state: z.enum(['IN_CUSTODY', 'RETURN_REQUESTED', 'RETURNED']) })),
  quote: query(z.strictObject({ sessionId: id }), z.strictObject({
    quoteId: id, amountPaise: paise, currency: z.literal('INR'), validUntil: instant,
  })),
  release: command(update.extend({
    obligationId: id, proof: vehicleProof,
    approval: z.discriminatedUnion('type', [
      z.strictObject({ type: z.literal('FUNDED'), fundingId: id }),
      z.strictObject({ type: z.literal('ZERO_DUE'), receiptId: id }),
      z.strictObject({ type: z.literal('PENDING_EXCEPTION'), exceptionId: id }),
    ]),
  }), session.extend({ state: z.literal('EXIT_AUTHORISED') })),
  // Physical release and FASTag outcome can arrive independently, in either order.
  exit: callback(observation.extend({ sessionId: id, laneId: id, passageId: id }), ack),
  fastag: callback(observation.extend(fastag.shape), ack),
  fastagStatus: query(attempt, fastag),
  session: query(z.strictObject({ sessionId: id }), session),
  lookup,
};

const booking = z.strictObject({ reservationId: id, slotId: id, chargerId: id, version: revision });
const hold = booking.extend({ state: z.literal('HELD'), expiresAt: instant });
const booked = booking.extend({ state: z.literal('CONFIRMED'), obligationId: id });
const closed = booking.extend({ state: z.enum(['CANCELLED', 'EXPIRED']) });
const meter = z.strictObject({
  providerSessionId: id, meterId: id, startWh: z.int().nonnegative(), latestWh: z.int().nonnegative(),
  tariffId: id, asOf: instant,
});
const charging = booked.extend({ state: z.enum(['CHARGING', 'INTERRUPTED']), ...meter.shape });
const invoice = charging.extend({
  state: z.literal('COMPLETED'), invoiceId: id, amountPaise: paise, currency: z.literal('INR'),
});
const ev = {
  availability: query(z.strictObject({ from: instant, until: instant }), z.strictObject({
    asOf: instant, slots: z.array(z.strictObject({
      slotId: id, chargerId: id, startsAt: instant, endsAt: instant, available: z.boolean(),
      tariffId: id, amountPaise: paise, version: revision,
    })),
  })),
  reserve: command(z.strictObject({ reservationId: id, slotId: id, expectedVersion: revision }), hold),
  confirm: command(z.strictObject({
    reservationId: id, expectedVersion: revision, obligationId: id, fundingId: id,
  }), booked),
  cancel: command(z.strictObject({ reservationId: id, expectedVersion: revision }), closed),
  reservation: query(z.strictObject({ reservationId: id }),
    z.discriminatedUnion('state', [hold, booked, closed, charging, invoice])),
  reading: callback(observation.extend({ snapshot: z.discriminatedUnion('state', [charging, invoice]) }), ack),
  settlement: query(z.strictObject({ invoiceId: id, providerSessionId: id }), z.strictObject({
    settlementId: id, invoiceId: id, obligationId: id, providerSessionId: id,
    amountPaise: paise, currency: z.literal('INR'), state: z.enum(['PENDING', 'SETTLED', 'DISPUTED']),
  })),
  lookup,
};

const location = z.strictObject({ locationId: id, buildingId: id, floorId: id });
const audience = z.strictObject({ policyRef: id, mapVersion: revision });
const maps = {
  destinations: query(audience, z.strictObject({
    mapVersion: revision, locations: z.array(location.extend({
      kind: z.enum(['LANDMARK', 'ROOM', 'OUTLET', 'AMENITY']),
    })),
  })),
  route: query(audience.extend({ fromLocationId: id, toLocationId: id, stepFree: z.boolean() }),
    z.discriminatedUnion('state', [
      z.strictObject({
        state: z.literal('FOUND'), mapVersion: revision,
        legs: z.array(z.strictObject({ edgeId: id, from: location, to: location })).min(1),
      }),
      z.strictObject({ state: z.literal('NO_ROUTE') }),
    ])),
};

export const protocols = { access, parking, ev, maps } as const;
export type Provider = keyof typeof protocols;

// Both simulator and live implementations implement these same ports. Authority stays
// server-side. Server commands carry an opaque operation ID even if the vendor times out.
type Context = { authority: Authority; binding: z.infer<typeof binding>; correlationId: string };
type Operation = { direction: 'query' | 'command' | 'callback'; input: z.ZodType; output: z.ZodType };
type Handler<T> = T extends Operation
  ? (context: T['direction'] extends 'command' ? Context & { operationId: string } : Context,
    input: z.infer<T['input']>) => Promise<
      { ok: true; value: z.infer<T['output']> } | { ok: false; error: z.infer<typeof failure> }
    >
  : never;
export type Ports<P extends Provider> = { [K in keyof typeof protocols[P]]: Handler<typeof protocols[P][K]> };
