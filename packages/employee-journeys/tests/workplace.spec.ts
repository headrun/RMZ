import { createApiClient, type ApiRequest } from '@rmz/api-clients';
import { operations, type Output } from '@rmz/contracts';
import { expect, it } from 'vitest';
import { PendingAction, type Pending } from '../src/index.ts';
import { actor, binding, identity, provision } from './fixture.ts';

const route = operations.getIndoorRoute.example;
const locations = operations.listWayfindingLocations.example.output;
const repair = operations.createServiceRequest.example;
const opened = { ...repair.output, towerId: actor.resource };
const working = { ...operations.getServiceRequest.example.output, towerId: actor.resource };
const report = operations.reportWorkplaceItem.example;
const claim = operations.createItemClaim.example;
const claimDetails = operations.getItemClaim.example.output;
const help = operations.openHelpCase.example;
const reply = { ...operations.replyToHelpCase.example.input, body: 'And on Saturday?' };
const original = operations.getHelpHistory.example.output;
const first = original.messages[0];
const second = { ...first, id: reply.messageRef, sequence: 2, body: reply.body };
const answered = { helpCase: operations.replyToHelpCase.example.output, messages: [first, second], nextCursor: null };
const resolved = {
  helpCase: operations.resolveHelpCase.example.output,
  messages: [...answered.messages, { ...first, id: 'msg-3', sequence: 3, sender: 'LOBBY', body: 'Daily at 8 am.' }],
  nextCursor: null,
};

it.each(['ROOM', 'OUTLET', 'AMENITY'])('E22 routes from a chosen landmark to a %s across floors without GPS', async kind => {
  const destination = { ...locations.locations[1], kind, id: kind.toLowerCase() };
  const steps = [...route.output.steps.slice(0, -1), { location: destination, instruction: 'Continue to the left.' }];
  const f = provision(req => req.path.endsWith('/locations')
    ? { ...locations, locations: [locations.locations[0], destination] } : { ...route.output, steps });
  const e = await f.start();
  const [origin, target] = (await e.workplace.locations()).locations;
  const plan = await e.workplace.route({ ...route.input, fromLocationId: origin.id, toLocationId: target.id });
  expect(plan.steps.map(row => row.location.floorId)).toEqual(['ground', 'ground', 'level-6']);
  expect(plan.steps[1].instruction).toContain('lift');
  expect(f.requests.at(-1)?.path).toEqual('/api/v1/routes?fromLocationId=lobby-a&mapVersion=4&stepFree=true&toLocationId=' + target.id);
  await e.close();
});

it('E22 rejects stale maps, mismatched floors and routes ending outside the requested destination', async () => {
  const f = provision(req => req.path.includes('/locations') ? locations : route.output);
  const e = await f.start();
  await e.workplace.locations();
  await expect(e.workplace.route({ ...route.input, mapVersion: 3 })).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
  expect(f.requests).toHaveLength(2);
  await expect(e.workplace.locations({ buildingId: 'tower-a' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
  await expect(e.workplace.locations({ floorId: 'ground' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
  await expect(e.workplace.route({ ...route.input, mapVersion: 5 })).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
  await expect(e.workplace.route({ ...route.input, toLocationId: 'restricted' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
  await e.close();
});

it('E24 records once before dispatch and follows the assigned repair through fresh, confirmed closure', async () => {
  const assigned = { ...operations.assignServiceRequest.example.output, towerId: actor.resource };
  let detail: unknown = { ...working, ...assigned, progress: null };
  const f = provision(req => {
    if (req.method === 'POST') {
      expect(f.pending.open.get(req.headers['idempotency-key'])).toMatchObject({ businessId: repair.input.requestRef });
      return opened;
    }
    if (req.path.endsWith('?openOnly=true')) return { requests: [assigned], nextCursor: null };
    return detail;
  });
  const e = await f.start();
  const pending = e.workplace.raise(repair.input);
  await expect(e.workplace.raise(repair.input)).rejects.toMatchObject({ code: 'CONFLICT' });
  expect(await pending).toMatchObject({ state: 'ASSIGNED', assigneeId: working.assigneeId });
  expect((await e.workplace.requests({ openOnly: true })).requests[0].state).toBe('ASSIGNED');
  detail = working;
  expect(await e.workplace.request(opened.id)).toMatchObject({
    state: 'IN_PROGRESS', progress: working.progress, resolution: null,
  });
  expect(f.pending.open.size).toBe(0);
  expect(f.requests.filter(req => req.method === 'POST')).toHaveLength(1);
  detail = { ...working, state: 'CLOSED', version: 4 };
  await expect(e.workplace.request(opened.id)).rejects.toMatchObject({ code: 'CONFLICT' });
  detail = { ...working, state: 'CLOSED', version: 4, resolution: 'Tested and repaired' };
  expect(await e.workplace.request(opened.id)).toMatchObject({ state: 'CLOSED', resolution: 'Tested and repaired' });
  await expect(e.workplace.requests({ openOnly: true })).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
  await e.close();
});

it('E24 refuses records from another tower, a mismatched request or an unverified scope', async () => {
  const f = provision(req => req.path.includes('?') ? { requests: [repair.output], nextCursor: null } :
    { ...working, towerId: 'another-tower' });
  const e = await f.start();
  await expect(e.workplace.requests()).rejects.toMatchObject({ code: 'FORBIDDEN' });
  await expect(e.workplace.request(opened.id)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  await expect(e.workplace.request('someone-else')).rejects.toMatchObject({ code: 'FORBIDDEN' });
  await e.close();
  const unbound = provision(() => opened, { journal: undefined });
  const withoutJournal = await unbound.start();
  await expect(withoutJournal.workplace.raise(repair.input)).rejects.toMatchObject({ code: 'UNAVAILABLE' });
  expect(unbound.requests).toHaveLength(1);
  await withoutJournal.close();
});

it.each(['LOST', 'FOUND'] as const)('E25 reports %s and reads the matching row across pages without a desk lookup', async kind => {
  const row = { ...report.output, kind };
  const f = provision(req => {
    if (req.method === 'POST') return row;
    if (req.path.endsWith('/items')) return { items: [], nextCursor: 'second' };
    if (req.path.endsWith('/items?cursor=second')) return { items: [row], nextCursor: null };
    throw new Error();
  });
  const e = await f.start();
  expect(await e.workplace.report({ ...report.input, kind })).toEqual(row);
  expect(f.pending.open.size).toBe(0);
  expect(e.workplace).not.toHaveProperty('acceptItemCustody');
  await e.close();
});

it('E25 observes a denial and a separate staff-confirmed return through the employee’s own claims', async () => {
  let current = claimDetails;
  const denied = { ...claim.output, id: 'denied', itemId: 'item-2', state: 'DENIED', version: 2 };
  const f = provision(req => {
    if (req.method === 'POST') return claim.output;
    if (req.path.endsWith('/claims')) return { claims: [denied, claim.output], nextCursor: null };
    if (req.path.endsWith('/denied')) return { ...denied, ownership: 'Synthetic ownership note' };
    return current;
  });
  const e = await f.start();
  expect((await e.workplace.claim(claim.input)).state).toBe('SUBMITTED');
  expect((await e.workplace.claims()).claims).toEqual([denied, claim.output]);
  expect((await e.workplace.claimStatus(denied.id)).state).toBe('DENIED');
  current = { ...claimDetails, ...operations.reviewItemClaim.example.output };
  expect((await e.workplace.claimStatus(current.id)).state).toBe('VERIFIED');
  current = { ...claimDetails, ...operations.recordItemReturn.example.output };
  expect((await e.workplace.claimStatus(current.id)).state).toBe('RETURNED');
  await expect(e.workplace.claimStatus('other-claim')).rejects.toMatchObject({ code: 'FORBIDDEN' });
  expect(f.requests.filter(req => req.method === 'POST')).toHaveLength(1);
  expect(e.workplace).not.toHaveProperty('recordItemReturn');
  await e.close();
});

it.each(['TICKET', 'CHAT'] as const)('E26 resumes a %s by sequence, discards overlap and verifies lobby closure', async channel => {
  let thread: typeof original | typeof answered | typeof resolved = original;
  const f = provision(req => {
    if (req.method === 'POST') {
      if (req.path.endsWith('/messages')) thread = answered;
      return { ...thread.helpCase, channel };
    }
    const helpCase = { ...thread.helpCase, channel };
    if (req.path.endsWith('/help-cases')) return { cases: [helpCase], nextCursor: null };
    if (thread === resolved && !req.path.includes('?cursor=')) {
      return { helpCase, messages: [first, second], nextCursor: 'next' };
    }
    return { helpCase, messages: thread === resolved ? thread.messages.slice(1) : thread.messages, nextCursor: null };
  });
  const e = await f.start();
  const opened = await e.workplace.open({ ...help.input, channel });
  expect(opened.messages).toEqual([first]);
  expect((await e.workplace.cases()).cases[0]).toMatchObject({ channel, state: 'OPEN' });
  expect((await e.workplace.reply(reply)).messages).toEqual([first, second]);
  await expect(e.workplace.reply(reply)).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
  thread = resolved;
  const resumed = await e.workplace.history(reply.id, 1);
  expect(resumed.messages.map(row => row.sequence)).toEqual([2, 3]);
  expect(resumed.helpCase.state).toBe('RESOLVED');
  await expect(e.workplace.reply({ ...reply, expectedVersion: 3 })).rejects.toMatchObject({ code: 'CONFLICT' });
  expect(f.requests.filter(req => req.method === 'POST')).toHaveLength(2);
  expect(f.pending.open.size).toBe(0);
  await e.close();
});

it('E26 withholds wrong-case, noncontiguous, conflicting and mixed-revision conversations', async () => {
  let snapshot: unknown = original;
  const f = provision(req => req.path.includes('?cursor=') ? resolved : snapshot);
  const e = await f.start();
  await expect(e.workplace.history('another-case')).rejects.toMatchObject({ code: 'FORBIDDEN' });
  for (snapshot of [
    { ...answered, messages: [second] },
    { ...answered, messages: [first, { ...first, body: 'Conflicting message' }, second] },
    { ...answered, nextCursor: 'stale' },
    { ...resolved, messages: [...answered.messages, { ...resolved.messages[2], sender: 'REQUESTER' }] },
  ]) await expect(e.workplace.history(reply.id)).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
  await e.close();
});

it('E26 discards an in-flight conversation on lock even when the transport ignores cancellation', async () => {
  let release!: (snapshot: typeof original) => void;
  let started!: () => void;
  const request = new Promise<void>(resolve => { started = resolve; });
  const delayed = new Promise<typeof original>(resolve => { release = resolve; });
  const f = provision(() => { started(); return delayed; });
  const e = await f.start();
  const history = e.workplace.history(original.helpCase.id);
  const rejected = expect(history).rejects.toMatchObject({ name: 'InactiveSessionError' });
  await request;
  await e.close();
  release(original);
  await rejected;
  await expect(e.workplace.history(original.helpCase.id)).rejects.toMatchObject({ name: 'InactiveSessionError' });
  expect(f.requests).toHaveLength(2);
});

const shuttleActor = {
  ...actor, grantId: 'campus-grant', resource: actor.campus, permissions: [operations.listShuttleTimetables.permission],
};
const shuttleIdentity = () => binding(() => ({
  ...identity, grants: [...identity.grants, {
    ...identity.grants[0], grantId: shuttleActor.grantId, resourceId: shuttleActor.resource,
  }],
}));

it('E27 rechecks the campus timetable and distinguishes no service, failed refresh, revision and stale data', async () => {
  const requests: ApiRequest[] = [];
  const published = operations.listShuttleTimetables.example.output;
  let response: unknown = { timetables: [], nextCursor: null };
  const campus = binding(() => {
    if (!response) throw new Error('Interrupted');
    return response;
  }, shuttleActor, requests);
  const f = provision(() => { throw new Error(); }, {
    identity: shuttleIdentity(), actions: { listShuttleTimetables: campus },
  });
  const e = await f.start();
  expect((await e.workplace.shuttles()).timetables).toEqual([]);
  response = published;
  expect((await e.workplace.shuttles()).timetables).toEqual(published.timetables);
  response = undefined;
  await expect(e.workplace.shuttles()).rejects.toMatchObject({ code: 'UNAVAILABLE' });
  const revised = { ...published.timetables[0], version: 3, lineName: 'East loop via library' };
  response = { timetables: [revised], nextCursor: null };
  expect((await e.workplace.shuttles()).timetables[0]).toEqual(revised);
  response = published;
  await expect(e.workplace.shuttles()).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
  expect(requests).toHaveLength(5);
  expect(requests.every(req => req.headers['x-campus-id'] === actor.campus)).toBe(true);
  await e.close();
});

it('E27 refuses the tower grant, a foreign campus and a campus binding for a tower recovery', async () => {
  const f = provision(() => operations.listShuttleTimetables.example.output);
  const e = await f.start();
  await expect(e.workplace.shuttles()).rejects.toMatchObject({ code: 'FORBIDDEN' });
  expect(f.requests).toHaveLength(1);
  await e.close();
  const foreign = provision(() => undefined, {
    identity: shuttleIdentity(), actions: {
      listShuttleTimetables: binding(() => undefined, { ...shuttleActor, campus: 'another-campus' }),
    },
  });
  await expect(foreign.start()).rejects.toMatchObject({ code: 'FORBIDDEN' });
  const mismatched = provision(() => undefined, {
    identity: shuttleIdentity(), actions: {
      getWorkplaceOperation: binding(() => undefined, { ...shuttleActor, permissions: actor.permissions }),
    },
  });
  const wrong = await mismatched.start();
  await expect(wrong.workplace.raise(repair.input)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  expect(mismatched.pending.reserve).not.toHaveBeenCalled();
  await wrong.close();
});

it('respects writer denial for a restricted destination, unrelated case, repair and competing claim', async () => {
  const api = createApiClient({
    authority: actor,
    transport: async request => {
      const correlationId = request.headers['x-correlation-id'];
      const headers = { 'x-correlation-id': correlationId };
      if (request.path.endsWith('/auth/session')) return { status: 200, headers, body: identity };
      return { status: 403, headers, body: { code: 'FORBIDDEN', correlationId, retry: 'NEVER', message: 'Denied' } };
    },
  });
  const f = provision(() => undefined, { identity: { authority: actor, api } });
  const e = await f.start();
  for (const read of [
    () => e.workplace.route(route.input), () => e.workplace.request(opened.id),
    () => e.workplace.history(help.output.id), () => e.workplace.claim(claim.input),
  ]) await expect(read()).rejects.toMatchObject({ code: 'FORBIDDEN', retry: 'NEVER' });
  expect(f.pending.reserve).toHaveBeenCalledTimes(1);
  expect(f.pending.open.size).toBe(0);
  await e.close();
});

const effects = [
  ['createServiceRequest', working.id, 1, working],
  ['reportWorkplaceItem', report.output.id, 1, report.output],
  ['createItemClaim', claim.output.id, 1, claimDetails],
  ['openHelpCase', help.output.id, 1, resolved],
  ['replyToHelpCase', help.output.id, 2, resolved],
] as const;
it.each(effects)('recovers %s after interruption using the original key and current authorized reads only',
  async (operation, recordId, version, expected) => {
    const before = provision(req => {
      if (req.method === 'POST') throw new Error('Lost response');
      return original;
    });
    const e = await before.start();
    const invoke = {
      createServiceRequest: () => e.workplace.raise(repair.input),
      reportWorkplaceItem: () => e.workplace.report({ ...report.input, kind: 'FOUND' }),
      createItemClaim: () => e.workplace.claim(claim.input),
      openHelpCase: () => e.workplace.open({ ...help.input, channel: 'CHAT' }),
      replyToHelpCase: () => e.workplace.reply(reply),
    }[operation];
    const error = await invoke().catch(error => error);
    expect(error).toBeInstanceOf(PendingAction);
    const ref: Pending = error.reference;
    expect(ref.operation).toBe(operation);
    expect(before.pending.open.get(ref.operationId)).toEqual(ref);
    expect(before.requests.at(-1)?.headers['idempotency-key']).toBe(ref.operationId);
    expect(JSON.stringify(ref)).not.toMatch(/Ceiling|Light|room-6b|Bag|Yellow|locker|Saturday|msg-2/i);
    await expect(invoke()).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(before.requests.filter(req => req.method === 'POST')).toHaveLength(1);
    await e.close();

    let result: Output<'getWorkplaceOperation'>['result'] = { state: 'MISSING' };
    const after = provision(req => {
      if (req.path.endsWith('/workplace-operations/' + ref.operationId)) return { result };
      if (req.path.endsWith('/items')) return { items: [report.output], nextCursor: null };
      if (req.path.endsWith('/requests/repair-1')) return working;
      if (req.path.endsWith('/claims/claim-1')) return claimDetails;
      if (req.path.endsWith('/help-cases/help-1/messages')) return resolved;
      throw new Error();
    }, { journal: before.pending });
    const next = await after.start();
    for (const key of ['principal', 'tenant', 'campus', 'resource', 'grantId']) {
      await expect(next.recover({ ...ref, [key]: 'other' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    }
    expect(after.requests).toHaveLength(1);
    for (const state of ['MISSING', 'PENDING', 'REVIEW'] as const) {
      result = { state };
      expect(await next.recover(ref)).toEqual(result);
      expect(before.pending.open.has(ref.operationId)).toBe(true);
    }
    result = { state: 'COMMITTED', recordId, version: 8 };
    await expect(next.recover(ref)).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
    expect(before.pending.open.has(ref.operationId)).toBe(true);
    result = { state: 'COMMITTED', recordId, version };
    const recovery = next.recover(ref);
    await expect(next.recover(ref)).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(await recovery).toEqual(expected);
    expect(before.pending.open.size).toBe(0);
    expect(after.requests.every(req => req.method === 'GET')).toBe(true);
    await next.close();
  });

it('preserves an acknowledged report when its readback is missing, cyclic or from another change', async () => {
  let page: unknown = { items: [], nextCursor: 'repeat' };
  const f = provision(req => req.method === 'POST' ? report.output : req.path.includes('/workplace-operations/')
    ? { result: { state: 'COMMITTED', recordId: report.output.id, version: 1 } } : page);
  const e = await f.start();
  const error = await e.workplace.report({ ...report.input, kind: 'FOUND' }).catch(error => error);
  expect(error).toBeInstanceOf(PendingAction);
  page = { items: [], nextCursor: null };
  await expect(e.recover(error.reference)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  page = { items: [{ ...report.output, id: 'different' }], nextCursor: null };
  await expect(e.recover(error.reference)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  expect(f.pending.open.size).toBe(1);
  expect(f.requests.filter(req => req.method === 'POST')).toHaveLength(1);
  await e.close();
});
