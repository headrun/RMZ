import { operations, type Input } from '@rmz/contracts';
import { expect, it } from 'vitest';
import { provision } from './fixture.ts';
import { PendingAction, type Pending } from '../src/index.ts';

const meeting = { startsAt: '2027-01-05T04:00:00Z', endsAt: '2027-01-05T06:00:00Z', meetingPlaceId: 'room-b6' };
it('W-03/04 resolves contacts once, corrects issues and sends only the reviewed opaque group', async () => {
  const contacts = Array.from({ length: 25 }, (_, i) => ({ rowRef: 'row-' + i, email: 'guest-' + i + '@example.invalid' }));
  const f = provision(req => {
    if (req.path.endsWith('/guests/recent')) return operations.listRecentGuests.example.output;
    if (req.path.endsWith('/guests/resolve')) return {
      rows: contacts.map(({ rowRef }, i) => ({ rowRef, guestId: 'guest-' + i })),
    };
    if (req.path.endsWith('visit-roster-reviews')) {
      const { guests } = JSON.parse(req.body!) as Input<'reviewVisitRoster'>;
      return { issues: guests[0].guestId === guests[1].guestId ? [{ row: 2, reason: 'DUPLICATE' }] : [] };
    }
    if (req.path.endsWith('/visits')) {
      const { guests } = JSON.parse(req.body!) as Input<'createVisit'>;
      return { id: 'group', version: 1, members: guests.map(({ guestId }, index) => ({
        guestId, memberId: 'member-' + index, version: 1, state: index ? 'EXPECTED' : 'PENDING_APPROVAL',
        delivery: index ? 'QUEUED' : 'HELD',
      })) };
    }
    if (req.path.includes('/visits?')) return operations.listExpectedVisitors.example.output;
    throw new Error();
  });
  const e = await f.start();
  const prior = (await e.visitors.recent()).guests[0];
  const duplicate = { guestId: prior.guestId, channel: 'EMAIL' as const };
  const corrected = await e.visitors.review({ guests: [duplicate, duplicate], ...meeting });
  expect(corrected.state).toBe('CORRECT');
  expect(corrected).not.toHaveProperty('send');
  const { rows } = await e.visitors.resolve({ contacts });
  const guests = rows.map(row => {
    if ('issue' in row) throw new Error();
    return { guestId: row.guestId, channel: 'EMAIL' as const };
  });
  const review = await e.visitors.review({ guests, ...meeting, groupLabel: 'Workshop' });
  if (review.state !== 'REVIEWED') throw new Error();
  guests[0].guestId = 'changed-after-review';
  const first = review.send();
  await expect(review.send()).rejects.toMatchObject({ code: 'CONFLICT' });
  const group = await first;
  expect(group.members).toHaveLength(25);
  expect(group.members[0]).toMatchObject({ guestId: 'guest-0', state: 'PENDING_APPROVAL', delivery: 'HELD' });
  expect(group.members[1].delivery).toBe('QUEUED');
  const roster = await e.visitors.list({ from: meeting.startsAt, until: meeting.endsAt });
  expect(roster.visits[0].arrivalCount).toBe(0);
  for (const req of f.requests.filter(req => !req.path.endsWith('/resolve'))) {
    expect(req.body ?? '').not.toMatch(/@example.invalid|changed-after-review/);
  }
  expect(f.requests.filter(req => req.path.endsWith('/visits'))).toHaveLength(1);
  expect(f.pending.open.size).toBe(0);
  await e.close();
});
it('retains an opaque reference on a lost invitation, refuses another actor and looks up without sending again', async () => {
  const f = provision(req => {
    if (req.path.endsWith('/visit-roster-reviews')) return { issues: [] };
    if (req.path.endsWith('/visits')) throw new Error();
    if (req.path.includes('/visitor-operations/')) return { outcome: { state: 'COMMITTED', resultId: 'visit-1', version: 1 } };
    throw new Error();
  });
  const first = await f.start();
  const review = await first.visitors.review({ ...meeting, guests: [{ guestId: 'guest-a', channel: 'SMS' }] });
  if (review.state !== 'REVIEWED') throw new Error();
  const error = await review.send().catch(error => error);
  expect(error).toBeInstanceOf(PendingAction);
  const ref: Pending = error.reference;
  expect(f.pending.open.get(ref.operationId)).toEqual(ref);
  expect(JSON.stringify(ref)).not.toMatch(/guest-a|SMS|room-b6/);
  await first.close();
  await expect(review.send()).rejects.toThrow();
  const next = await provision(req => {
    expect(req.method).toBe('GET');
    expect(req.path.endsWith(ref.operationId)).toBe(true);
    return { outcome: { state: 'COMMITTED', resultId: 'visit-1', version: 1 } };
  }, { journal: f.pending }).start();
  for (const key of ['principal', 'tenant', 'campus', 'resource', 'grantId']) {
    await expect(next.recover({ ...ref, [key]: 'other' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
  }
  expect(await next.recover(ref)).toMatchObject({ state: 'COMMITTED', resultId: 'visit-1' });
  expect(f.pending.open.size).toBe(0);
  await next.close();
});

it('quarantines a mismatched revocation receipt and will not resolve an expired reference', async () => {
  const f = provision(() => ({ ...operations.revokeVisitMember.example.output, memberId: 'other' }));
  const first = await f.start();
  const error = await first.visitors.revoke(operations.revokeVisitMember.example.input).catch(error => error);
  expect(error).toBeInstanceOf(PendingAction);
  const ref: Pending = error.reference;
  expect(f.pending.open.get(ref.operationId)).toEqual(ref);
  await first.close();
  const next = provision(() => { throw new Error('Unexpected lookup'); },
    { journal: f.pending, now: () => ref.expiresAt });
  const fresh = await next.start();
  await expect(fresh.recover(ref)).rejects.toMatchObject({ code: 'EXPIRED' });
  expect(next.requests).toHaveLength(1);
  expect(f.pending.open.size).toBe(1);
  await fresh.close();
});
