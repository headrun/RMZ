import { describe, expect, it } from 'vitest';
import { command, invite } from './visitor-fixture.ts';

const denied = { code: 'FORBIDDEN', status: 403 };
const unknown = { code: 'UNKNOWN_OUTCOME', retry: 'LOOKUP' };

describe('W-03, W-06, W-13 · employee invitation, visitor web and reception', () => {
  it('accepts the same pass at the gate and desk, then commits one arrival and one host alert', async () => {
    const { visitors, notifications, host, guest, guard, first, second, binding, member,
      visit, list, scan, consume } = await invite();
    expect(member).toMatchObject({ state: 'EXPECTED', version: 1, delivery: 'QUEUED' });
    expect(visitors.notificationIntents()).toEqual([
      expect.objectContaining({ purpose: 'VISITOR_INVITE', resourceId: visit.memberId, recipientId: guest.actor.principal }),
    ]);
    const itinerary = await guest.api.call('getVisitorItinerary', visit);
    expect(itinerary).toMatchObject({ ...visit, meetingPlaceId: 'room-a' });
    const gate = await scan(guard);
    expect(gate.validation).toMatchObject({ purpose: 'GATE', kind: 'VISITOR' });
    await expect(guard.api.call('checkInVisitor', gate.checkIn, command())).rejects.toMatchObject(denied);
    const [left, right] = await Promise.all([scan(first), scan(second)]);
    expect(left.credential.passId).toBe(gate.credential.passId);
    expect(right.credential.passId).toBe(gate.credential.passId);
    expect(left.credential.credentialId).not.toBe(gate.credential.credentialId);
    expect(left.validation.purpose).toBe('RECEPTION');
    await expect(first.api.call('resolveVisitorScan', { id: left.validation.validationId }))
      .resolves.toEqual({ target: { kind: 'VISITOR', ...visit, version: 1 } });
    // Neither the gate nor a reception lookup qualifies as a check-in.
    expect(visitors.arrivalOutbox()).toHaveLength(0);
    const before = await host.api.call('listExpectedVisitors', list);
    expect(before.visits[0].arrivalCount).toBe(0);

    const keyA = command();
    const keyB = command();
    const [a, b, duplicate] = await Promise.all([
      first.api.call('checkInVisitor', left.checkIn, keyA),
      second.api.call('checkInVisitor', right.checkIn, keyB),
      first.api.call('checkInVisitor', left.checkIn, keyA),
    ]);
    expect(a).toMatchObject({ ...visit, state: 'ARRIVED', version: 2 });
    expect(b).toEqual(a);
    expect(duplicate).toEqual(a);
    await expect(first.api.call('checkInVisitor', left.checkIn, keyA)).resolves.toEqual(a);
    await expect(first.api.call('checkInVisitor', { ...left.checkIn, expectedVersion: 2 }, keyA))
      .rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT', status: 409 });
    const updated = await host.api.call('listExpectedVisitors', list, { previous: before });
    expect(updated.visits).toMatchObject([{ arrivalCount: 1, totalMembers: 1, version: 2, members: [{ state: 'ARRIVED' }] }]);
    const events = visitors.arrivalOutbox();
    expect(events).toHaveLength(1);
    const [event] = events;
    expect(event).toMatchObject({
      type: 'visitor.arrival-confirmed', tenantid: host.actor.tenant, campusid: host.actor.campus,
      subject: member.memberId, entityversion: 2, time: a.confirmedAt,
    });
    expect([keyA.idempotencyKey, keyB.idempotencyKey]).toContain(event.causationid);
    expect(event.data).toEqual({
      hostId: host.actor.principal, memberId: member.memberId, visitId: visit.id, arrivalId: a.arrivalId,
    });

    const queued = consume(event);
    expect(queued).toMatchObject({ id: a.arrivalId, state: 'QUEUED' });
    expect(consume(JSON.parse(JSON.stringify(event)))).toEqual(queued);
    expect(() => consume({ ...event, data: { ...event.data, hostId: 'someone-else' } })).toThrow('FORBIDDEN');
    const ref = { tenant: host.actor.tenant, campus: host.actor.campus, resource: host.actor.resource, id: queued.id };
    const attempt = notifications.claimAttempt(ref);
    expect(attempt).toMatchObject({ recipientRef: 'host-a', channel: 'PUSH', binding: { bindingId: binding.id } });
    expect(attempt.data).toEqual({ hintId: expect.any(String) });
    expect(consume(event)).toMatchObject({ id: queued.id, state: 'DISPATCHING' });
    expect(() => notifications.claimAttempt(ref)).toThrow('CONFLICT');
    expect(notifications.lookupAttempt(ref)).toMatchObject({
      attemptId: attempt.attemptId, providerKey: attempt.providerKey, disputed: false,
    });
    await expect(host.api.call('resolveNotificationHint', { id: attempt.data!.hintId, bindingId: binding.id }))
      .resolves.toMatchObject({ id: a.arrivalId, target: 'VISIT', targetId: visit.id });
  });

  it('rejects unrelated actors, tenants and campuses and rechecks the writer on conditional GET and POST replay', async () => {
    const { guest, visitor, first, receptionist, host, list, visit, scan, visitors, writer, cache, responses } = await invite();
    const { checkIn } = await scan(first);
    const key = command();
    const receipt = await first.api.call('checkInVisitor', checkIn, key);
    first.record.grantActive = false;
    writer.mockClear();
    await expect(first.api.call('checkInVisitor', checkIn, key)).rejects.toMatchObject(denied);
    expect(writer).toHaveBeenCalledOnce();
    expect(visitors.arrivalOutbox().map(event => event.data.arrivalId)).toEqual([receipt.arrivalId]);

    const previous = await guest.api.call('getVisitorItinerary', visit);
    for (const foreign of [
      { tenant: 'tenant-b', campus: 'campus-a' },
      { tenant: 'tenant-a', campus: 'campus-b' },
    ]) {
      const other = visitor(guest.actor.principal, foreign);
      await expect(other.api.call('getVisitorItinerary', visit)).rejects.toMatchObject(denied);
      const otherDesk = receptionist(first.actor.principal, foreign);
      await expect(otherDesk.api.call('listExpectedVisitors', list)).resolves.toEqual({ visits: [] });
    }
    await expect(visitor('guest-b').api.call('getVisitorItinerary', visit)).rejects.toMatchObject(denied);
    const read = () => guest.api.call('getVisitorItinerary', visit, { previous });
    writer.mockClear();
    cache.mockClear();
    expect(await read()).toBe(previous);
    expect(responses.at(-1)).toMatchObject({ status: 304, conditional: true });
    writer.mockRejectedValueOnce(new Error('Synthetic writer unavailable'));
    await expect(read()).rejects.toMatchObject({ code: 'UNAVAILABLE', status: 503 });
    guest.record.authority.grantVersion++;
    await expect(read()).rejects.toMatchObject(denied);
    expect(responses.at(-1)).toMatchObject({ status: 403, conditional: true });
    expect(cache).toHaveBeenCalledTimes(3);
    expect(writer).toHaveBeenCalledTimes(3);

    await expect(host.api.call('listExpectedVisitors', list)).resolves.toMatchObject({ visits: [{ arrivalCount: 1 }] });
  });

  it('invalidates a previously validated scan when the guest grant changes before confirmation', async () => {
    const { guest, first, visitors, host, list, scan } = await invite();
    const { checkIn } = await scan(first);
    guest.record.authority.grantVersion++;
    await expect(first.api.call('checkInVisitor', checkIn, command())).rejects.toMatchObject(denied);
    expect(visitors.arrivalOutbox()).toHaveLength(0);
    await expect(host.api.call('listExpectedVisitors', list)).resolves.toMatchObject({ visits: [{ arrivalCount: 0 }] });
  });

  it('suppresses a queued alert when the original host loses eligibility before dispatch', async () => {
    const { first, host, scan, visitors, notifications, consume } = await invite();
    const { checkIn } = await scan(first);
    await first.api.call('checkInVisitor', checkIn, command());
    const [event] = visitors.arrivalOutbox();
    const queued = consume(event);
    const ref = { tenant: host.actor.tenant, campus: host.actor.campus, resource: host.actor.resource, id: queued.id };
    host.record.grantActive = false;
    expect(() => consume(event)).toThrow('FORBIDDEN');
    expect(() => notifications.claimAttempt(ref)).toThrow('FORBIDDEN');
    expect(() => notifications.lookupAttempt(ref)).toThrow('NOT_FOUND');
    expect(() => notifications.claimAttempt(ref)).toThrow('CONFLICT');
  });

  it('recovers interruptions on either side of commit under fresh desk authority without a second arrival', async () => {
    const { disconnected, first, second, visitors, scan, responses, consume } = await invite();
    const before = command();
    const original = await scan(first);
    disconnected.set(before.idempotencyKey, 'before');
    await expect(first.api.call('checkInVisitor', original.checkIn, before)).rejects.toMatchObject(unknown);
    await expect(first.api.call('getVisitorOperationStatus', { id: before.idempotencyKey }))
      .resolves.toEqual({ outcome: { state: 'NOT_RECEIVED' } });
    expect(visitors.arrivalOutbox()).toHaveLength(0);
    await expect(second.api.call('getVisitorOperationStatus', { id: before.idempotencyKey }))
      .resolves.toEqual({ outcome: { state: 'REVIEW', caseId: 'case-a' } });
    const fresh = await scan(first);
    expect(fresh.validation.validationId).not.toBe(original.validation.validationId);
    const after = command();
    disconnected.set(after.idempotencyKey, 'after');
    await expect(first.api.call('checkInVisitor', fresh.checkIn, after)).rejects.toMatchObject(unknown);
    const [event] = visitors.arrivalOutbox();
    expect(event).toMatchObject({ causationid: after.idempotencyKey, correlationid: responses.at(-1)?.correlationId });
    const lookup = { id: after.idempotencyKey };
    await expect(second.api.call('getVisitorOperationStatus', lookup)).rejects.toMatchObject(denied);
    first.record.grantActive = false;
    await expect(first.api.call('getVisitorOperationStatus', lookup)).rejects.toMatchObject(denied);
    await expect(second.api.call('getVisitorOperationStatus', lookup))
      .resolves.toEqual({ outcome: { state: 'COMMITTED', resultId: event.data.arrivalId, version: 2 } });
    expect(visitors.arrivalOutbox()).toHaveLength(1);
    expect(consume(event)).toMatchObject({ id: event.data.arrivalId, state: 'QUEUED' });
  });

  it('blocks entry after checkout and grants only the named, unexpired outstanding order', async () => {
    const { first, guest, visit, list, outstanding, orderClient, advance, visitors, scan } = await invite();
    const { checkIn } = await scan(first);
    const arrival = await first.api.call('checkInVisitor', checkIn, command());
    const previous = await guest.api.call('getVisitorItinerary', visit);
    await expect(orderClient().api.call('getOutstandingVisitService', outstanding)).rejects.toMatchObject(denied);
    const checkout = await first.api.call('checkOutVisitor', { ...visit, expectedVersion: arrival.version }, command());
    expect(checkout).toMatchObject({ ...visit, state: 'CHECKED_OUT', version: 3 });
    await expect(guest.api.call('getVisitorItinerary', visit, { previous })).rejects.toMatchObject(denied);
    await expect(guest.api.call('issueCampusCredential', { issuanceId: 'later', medium: 'ROTATING_QR' }, command()))
      .rejects.toMatchObject(denied);
    await expect(first.api.call('checkInVisitor', checkIn, command())).rejects.toMatchObject(denied);
    await expect(guest.api.call('getOutstandingVisitService', outstanding)).rejects.toMatchObject(denied);
    const limited = orderClient().api;
    await expect(limited.call('getOutstandingVisitService', { ...outstanding, resourceId: 'unrelated-order' }))
      .rejects.toMatchObject(denied);
    await expect(limited.call('getOutstandingVisitService', { ...outstanding, kind: 'CLAIM' }))
      .rejects.toMatchObject(denied);
    const authorised = await limited.call('getOutstandingVisitService', outstanding);
    expect(authorised).toMatchObject({ kind: 'ORDER', resourceId: outstanding.resourceId });
    advance(60_000);
    await expect(limited.call('getOutstandingVisitService', outstanding, { previous: authorised }))
      .rejects.toMatchObject({ code: 'EXPIRED', status: 410 });
    const history = await first.api.call('listExpectedVisitors', list);
    expect(history.visits[0]).toMatchObject({ arrivalCount: 1, members: [{ state: 'CHECKED_OUT' }] });
    expect(visitors.arrivalOutbox()).toHaveLength(1);
  });
});
