// Consumer contract checks only. No mock authorisation, app runtime or partner calls.
import { readFileSync } from 'node:fs';

import { operations, type Operation, type OperationName } from '@rmz/contracts';
import { expect, test } from 'vitest';

import * as hooks from '../../../../packages/query-hooks/src/index.ts';

function rows(path: string) {
  return readFileSync(new URL(path, import.meta.url), 'utf8')
    .split('\n').filter(line => line.startsWith('| '))
    .map(line => line.split('|').slice(1, -1).map(cell => cell.trim()));
}

function list(value: string) {
  return value === '—' ? [] : value.split(',').map(item => item.trim());
}

function capabilities(value: string) {
  return list(value).flatMap(range => {
    const [start, end = start] = range.split(/[–-]/).map(Number);
    return Array.from({ length: end - start + 1 }, (_, i) => start + i);
  });
}

const register = rows('../../../../docs/assurance/TRACEABILITY.md');
const screens = rows('../README.md').filter(([id]) => /^E\d+$/.test(id));
const cases = rows('../TESTS.md');
const journeys = cases.filter(([id]) => id.startsWith('W-'));
const lookups = new Map(cases.filter(([owner]) => /^[a-z-]+$/.test(owner)).map(([owner, read]) => [owner, read]));
const calls = [
  ...screens.flatMap(([, , , reads, writes]) => [
    ...list(reads).map(name => [name, 'GET']),
    ...list(writes).map(name => [name, 'POST']),
  ]),
  ...Array.from(lookups.values(), name => [name, 'GET']),
  ['recordClientInteraction', 'POST'],
];

function operation(name: string): Operation {
  if (!Object.hasOwn(operations, name)) throw new Error(`Unknown shared operation ${name}`);
  return operations[name as OperationName];
}

test('screen references cover exactly the ACT-01 PRDs and W-01 through W-05', () => {
  const actor = register.find(([id]) => id === 'ACT-01');
  expect(actor?.[2]).toBe('A01 Employee');
  const ids = new Map(screens.map(([id, , prds]) => [id, capabilities(prds)]));
  expect(ids.size).toBe(30);
  expect(screens.length).toBe(ids.size);
  expect(new Set([...ids.values()].flat())).toEqual(new Set(capabilities(actor![3])));
  const assigned = register.filter(([, , actorId, app]) => actorId === 'ACT-01' && app === 'A01');
  expect(journeys.map(row => row[0])).toEqual(assigned.map(row => row[0]));
  expect(journeys).toHaveLength(5);
  for (const [id, regions, integrations] of journeys) {
    const covered = list(regions).flatMap(region => {
      expect(ids.has(region), `${id} references ${region}`).toBe(true);
      return ids.get(region)!;
    });
    const required = assigned.find(row => row[0] === id)![4];
    expect(covered, id).toEqual(expect.arrayContaining(capabilities(required)));
    for (const integration of list(integrations)) {
      expect(register.some(([ref]) => ref === integration && ref.startsWith('INT-')), id).toBe(true);
    }
  }
});

test('each mapped operation has the right verb, permission, example and recovery owner', () => {
  for (const row of screens) {
    expect(row).toHaveLength(6);
    expect([...list(row[3]), ...list(row[4])].length, row[0]).toBeGreaterThan(0);
  }
  const owners = new Set<string>();
  for (const [name, method] of calls) {
    const op = operation(name);
    expect(op.method, name).toBe(method);
    const hook = 'use' + name[0].toUpperCase() + name.slice(1);
    expect(Reflect.get(hooks, hook), hook).toBeTypeOf('function');
    const domain = op.permission.split('.')[0];
    owners.add(domain);
    const permission = ['requestOtp', 'verifySignIn'].includes(name) ? 'bootstrap' : name;
    expect(op.permission, name).toBe(`${domain}.${permission}`);
    const input = op.input.parse(op.example.input);
    op.output.parse(op.example.output);
    for (const field of ['principal', 'tenant', 'campus', 'role', 'grantId', 'permissions']) {
      expect(op.input.safeParse({ ...input, [field]: 'foreign' }).success, `${name}.${field}`).toBe(false);
    }
    if (method === 'POST') {
      const lookup = lookups.get(domain);
      expect(lookup, `missing recovery for ${name}`).toBeTruthy();
      expect(operation(lookup!).permission).toBe(`${domain}.${lookup}`);
    }
  }
  expect(owners.size).toBe(13);
});

test('Employee mapping excludes staff, guest, administrator and service-only commands', () => {
  const restricted = [
    'assignOperatorDuty', 'configureCampusAccess', 'offboardEmployee', 'queueNotification',
    'validateCampusPass', 'confirmCampusPassage', 'acceptIncident', 'recordIncidentResponse',
    'createEmergencyBroadcast', 'releaseParking', 'returnValetVehicle', 'checkInVisitor', 'collectParcel',
    'getVisitorItinerary', 'redeemFoodPickup', 'completeDelivery', 'recordFundingDecision', 'createRefund',
    'assignServiceRequest', 'setBookingSlotAvailability', 'validateEventTicket', 'schedulePublication',
    'getScopedReport',
  ] satisfies OperationName[];
  for (const name of restricted) expect(calls.map(([key]) => key)).not.toContain(name);
});

test('W-01 supports contact-free code and OTP, site review and purpose-specific withdrawal', () => {
  const { verifySignIn, getConsentChoices, setConsentChoice } = operations;
  const code = { kind: 'CODE', code: 'A'.repeat(43) };
  verifySignIn.input.parse({ proof: code });
  expect(verifySignIn.input.safeParse({ proof: { ...code, email: 'x@example.invalid' } }).success).toBe(false);
  operations.requestOtp.input.parse({ target: { kind: 'INVITATION', invitationId: 'invite-11' } });
  verifySignIn.input.parse({ proof: { kind: 'OTP', challengeId: 'challenge-11', otp: '123456' } });
  verifySignIn.output.parse({ result: { state: 'REVIEW', caseId: 'case-11' } });
  const { choices } = getConsentChoices.output.parse(getConsentChoices.example.output);
  expect(choices.some(choice => choice.decision === 'UNANSWERED')).toBe(true);
  const selected = choices.find(choice => choice.decision === 'ACCEPTED')!;
  const update = { id: selected.purposeId, expectedVersion: selected.version, decision: 'WITHDRAWN' };
  expect(setConsentChoice.input.safeParse(update).success).toBe(false);
  setConsentChoice.input.parse({ ...update, noticeVersion: selected.noticeVersion });
  for (const request of [{ kind: 'ACCESS' }, { kind: 'CORRECTION', evidenceRef: 'proof' }, { kind: 'ERASURE' }]) {
    operations.requestIdentityPrivacy.input.parse({ request });
  }
});

test('W-02 uses a single pass family, separate entry history and the original payment obligation', () => {
  for (const medium of ['ROTATING_QR', 'NFC', 'APPLE_WALLET', 'GOOGLE_WALLET']) {
    operations.issueCampusCredential.input.parse({ issuanceId: `issue-${medium}`, medium });
  }
  operations.listMyCampusEntries.input.parse({});
  const { getParkingSession, listParkingSessions } = operations;
  const parked = listParkingSessions.output.parse(listParkingSessions.example.output).sessions[0];
  getParkingSession.input.parse({ id: parked.id });
  const exit = getParkingSession.output.parse(getParkingSession.example.output);
  expect(exit.settlement).toMatchObject({ state: 'SETTLED', receiptId: expect.any(String) });
  operations.getPaymentIntent.input.parse({ id: exit.settlement.obligationId });
});

test('W-03 and W-04 keep contacts in Identity and carry only opaque guests into a visit', () => {
  const { resolveGuestContacts, listRecentGuests, reviewVisitRoster, createVisit } = operations;
  const contacts = Array.from({ length: 25 }, (_, i) => ({
    rowRef: `row-${i}`, email: `guest-${i}@example.invalid`,
  }));
  resolveGuestContacts.input.parse({ contacts });
  const { rows } = resolveGuestContacts.output.parse({
    rows: contacts.map(({ rowRef }, i) => ({ rowRef, guestId: `guest-${i}` })),
  });
  const guests = rows.map(row => {
    if ('issue' in row) throw new Error('Roster needs correction');
    return { guestId: row.guestId, channel: 'EMAIL' };
  });
  reviewVisitRoster.input.parse({ guests });
  expect(reviewVisitRoster.input.safeParse({ guests: [{ ...guests[0], ...contacts[0] }] }).success).toBe(false);
  const one = listRecentGuests.output.parse(listRecentGuests.example.output).guests[0];
  const visit = { ...createVisit.example.input, guests: [{ guestId: one.guestId, channel: 'WHATSAPP' }] };
  createVisit.input.parse(visit);
  createVisit.input.parse({ ...visit, invitationId: 'another-visit', groupLabel: 'Study group', guests });
  expect(createVisit.input.safeParse({ ...visit, guests: [] }).success).toBe(false);
});

test('W-05 links the meal to an eligible desk, then funds a distinct court hold', () => {
  const { listDeliveryDestinations, placeFoodOrder, createBookingHold, createPaymentIntent } = operations;
  const desk = listDeliveryDestinations.output.parse(listDeliveryDestinations.example.output).destinations[0];
  const order = placeFoodOrder.example.input;
  placeFoodOrder.input.parse({ ...order, fulfilment: { mode: 'DESK', destinationId: desk.destinationId } });
  for (const fulfilment of [{ mode: 'DESK' }, { mode: 'PICKUP', destinationId: desk.destinationId }]) {
    expect(placeFoodOrder.input.safeParse({ ...order, fulfilment }).success).toBe(false);
  }
  const meal = placeFoodOrder.output.parse({ ...placeFoodOrder.example.output, fulfilment: 'DESK' });
  createPaymentIntent.input.parse({ sourceType: 'FOOD', sourceId: meal.orderId });
  operations.startPaymentAttempt.input.parse({ id: 'meal-obligation', expectedVersion: 1, method: 'MEAL_CARD' });
  operations.getDeliveryProgress.input.parse({ id: meal.orderId });
  const hold = createBookingHold.output.parse(createBookingHold.example.output);
  createPaymentIntent.input.parse({ sourceType: 'BOOKING', sourceId: hold.bookingId });
  operations.confirmBooking.input.parse({
    bookingId: hold.bookingId, expectedVersion: hold.version, obligationId: 'court-obligation',
  });
  operations.getBooking.input.parse({ id: hold.bookingId });
});

test('PRD-30 supports immediate SOS without a fix and a separate manual update', () => {
  const { createIncident, updateIncidentLocation } = operations;
  createIncident.input.parse({ signalId: 'signal-7' });
  const incident = createIncident.output.parse(createIncident.example.output);
  const update = { id: incident.incidentId, expectedVersion: incident.version };
  const location = { source: 'MANUAL', landmark: 'West lift', floor: 'B2' };
  expect(updateIncidentLocation.input.safeParse({ ...update, location }).success).toBe(false);
  updateIncidentLocation.input.parse({ ...update, location: { ...location, observedAt: '2026-12-16T03:31:00Z' } });
  expect(createIncident.input.safeParse({ signalId: 'signal-7', state: 'ACKNOWLEDGED' }).success).toBe(false);
});

test('PRD-31 resolves an opaque notice into a targeted alert read without push contents', () => {
  const hint = operations.resolveNotificationHint.output.parse({
    id: 'hint-1', targetId: 'broadcast-1', target: 'NOTICE', version: 1,
  });
  operations.listCampusAlerts.input.parse({ broadcastId: hint.targetId });
  expect(operations.resolveNotificationHint.output.safeParse({ ...hint, message: 'private' }).success).toBe(false);
});
