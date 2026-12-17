import { createApiClient, type ApiRequest } from '@rmz/api-clients';
import { guidance, operations, statusByCode, type ErrorCode, type Output } from '@rmz/contracts';
import { expect, it } from 'vitest';
import { PendingAction } from '../src/index.ts';
import { actor, identity, instant, provision } from './fixture.ts';

const at = (offset: number) => new Date(instant + offset).toISOString();
const active = { startsAt: at(-60_000), endsAt: at(60_000) };
const [sample] = operations.listRetailListings.example.output.items;
const listing = { ...sample, ...active, content: { ...sample.content, hours: [active] } };
const offer = { ...operations.listActiveOffers.example.output.items[0], ...active };
const home = operations.getHome.example.output;
const gallery = { ...operations.getPublication.example.output, ...active };
const poll = { ...home.items[1], ...active };
const vote = operations.submitSurveyResponse.example.input;
const event = operations.createCampusEvent.example.output;
const held = operations.registerForEvent.output.parse(operations.registerForEvent.example.output);
const confirmed = operations.getEventRegistration.output.parse(operations.getEventRegistration.example.output);
const cancelled = operations.cancelEventRegistration.output.parse(operations.cancelEventRegistration.example.output);
const register = operations.registerForEvent.example.input;
const cancel = operations.cancelEventRegistration.example.input;
const meal = operations.getFoodOrder.example.output;
const repair = operations.getServiceRequest.example.output;
const rating = { kind: 'SERVICE', evidenceId: repair.id, score: 4 } as const;
const ballot = () => ({ ...vote, answers: vote.answers.map(a => ({ ...a })) });
const posted = (requests: ApiRequest[]) => requests.filter(req => req.method === 'POST');

// Use the real SDK error envelope for terminal refusals, separate from transport loss.
function withRefusals(reply: (request: ApiRequest) => { error: ErrorCode } | { result: unknown }) {
  const api = createApiClient({ authority: actor, transport: async request => {
    const correlationId = request.headers['x-correlation-id'];
    const headers = { 'x-correlation-id': correlationId };
    const response = request.path === '/api/v1/auth/session' ? { result: identity } : reply(request);
    if ('error' in response) {
      const code = response.error;
      return { status: statusByCode[code], headers, body: {
        code, message: 'Synthetic rejection', correlationId, retry: guidance[code][1],
      } };
    }
    return { status: 200, headers, body: await response.result };
  } });
  return provision(() => undefined, { identity: { api, authority: actor } });
}

it('E20 filters retail hours, publication windows and offer targets while retaining location and terms', async () => {
  const brand = { ...offer, id: 'brand-offer', content: { ...offer.content,
    sponsor: { kind: 'BRAND', brandId: 'brand-6' }, terms: 'Weekdays only' } };
  const closed = { ...listing, id: 'shop-3', content: { ...listing.content,
    format: 'RETAIL', hours: [{ ...active, endsAt: at(0) }] } };
  const f = provision(req => req.path.startsWith('/api/v1/retail-listings') ? {
    items: [listing, closed, { ...listing, id: 'shop-4', openNow: false },
      { ...listing, id: 'old', endsAt: at(0) }, { ...listing, id: 'future', startsAt: at(1) }], nextCursor: 'more',
  } : { items: [offer, brand, { ...offer, id: 'ended', endsAt: at(0) }] });
  const session = await f.start();
  const { retail } = session.community;
  expect(await retail.listings({ cursor: 'page-2' })).toEqual({
    items: [listing, { ...closed, openNow: false }, { ...listing, id: 'shop-4', openNow: false }], nextCursor: 'more',
  });
  expect((await retail.offers()).items).toEqual([offer, brand]);
  expect((await retail.offers({ outletId: 'outlet-2' })).items).toEqual([offer]);
  expect((await retail.offers({ outletId: 'unrelated' })).items).toEqual([]);
  expect(f.requests.map(r => r.path)).toContain('/api/v1/retail-listings?cursor=page-2');
  await session.close();
});

it('E20/E30 labels paid placements and suppresses a withdrawn gallery even in an earlier feed still in flight', async () => {
  const ad = { ...gallery, id: 'ad-1', content: {
    kind: 'PAID_PLACEMENT', campaignId: 'campaign-3', sponsor: offer.content.sponsor,
    creative: { assetId: 'art-1', alt: 'Festival' },
  } };
  const news = { ...gallery, id: 'news-1', content: { kind: 'NEWS', body: 'Campus news' } };
  const alert = { ...gallery, id: 'message-1', content: { kind: 'ANNOUNCEMENT', body: 'Library opening' } };
  let withdrawn = false;
  let resolve!: (data: unknown) => void;
  let started!: () => void;
  const waiting = new Promise<void>(done => { started = done; });
  const f = withRefusals(req => {
    if (req.path === '/api/v1/home') return { result: new Promise(done => { resolve = done; started(); }) };
    if (req.path.endsWith('/ad-1')) return { result: ad };
    if (req.path.endsWith('/restricted')) return { error: 'FORBIDDEN' };
    return withdrawn ? { error: 'NOT_FOUND' } : { result: gallery };
  });
  const session = await f.start();
  const { detail } = session.community.publications;
  expect((await detail(gallery.id))?.content).toEqual(gallery.content);
  const delayed = session.home();
  await waiting;
  withdrawn = true;
  await expect(detail(gallery.id)).resolves.toBeNull();
  resolve({ ...home, items: [gallery, ad, news, alert, { ...offer, endsAt: at(0) }] });
  expect((await delayed).items).toMatchObject([{ ...ad, placementLabel: 'Paid placement' }, news, alert]);
  expect(await detail('ad-1')).toMatchObject({ placementLabel: 'Paid placement' });
  await expect(detail('restricted')).rejects.toMatchObject({ code: 'FORBIDDEN' });
  await session.close();
});

it('E30 refuses expired snapshots and old revisions after reading newer publication details', async () => {
  let expired = false;
  const f = provision(req => req.path === '/api/v1/home' ?
    { ...home, items: [poll], refreshAt: expired ? at(0) : at(60_000) } : { ...poll, version: 3 });
  const session = await f.start();
  expect((await session.community.publications.detail(poll.id))?.version).toBe(3);
  expect((await session.home()).items).toEqual([]);
  expired = true;
  await expect(session.home()).rejects.toMatchObject({ code: 'EXPIRED' });
  await session.close();
});

it('E30 clears a first read interrupted by withdrawal and requires fresh detail before showing a replacement', async () => {
  let release!: () => void;
  const waiting = new Promise<void>(done => { release = done; });
  let version = poll.version;
  const f = provision(async req => {
    if (req.path === '/api/v1/home') return { ...home, items: [{ ...poll, version }] };
    await waiting;
    return { ...poll, version };
  });
  const session = await f.start();
  const { detail, invalidate } = session.community.publications;
  const delayed = detail(poll.id);
  invalidate(poll.id);
  const refreshed = detail(poll.id);
  release();
  await expect(delayed).resolves.toBeNull();
  await expect(refreshed).resolves.toBeNull();
  expect((await session.home()).items).toEqual([]);
  expect((await detail(poll.id))?.version).toBe(version);
  invalidate(poll.id);
  await expect(detail(poll.id)).resolves.toBeNull();
  version++;
  expect((await detail(poll.id))?.version).toBe(version);
  expect((await session.home()).items).toMatchObject([{ id: poll.id, version }]);
  await session.close();
  expect(() => invalidate(poll.id)).toThrow();
});

it.each([0, held.pricePaise])('E28 verifies registration, funding and cancellation for %i paise', async pricePaise => {
  const show = { ...event, pricePaise, salesOpenAt: at(-1) };
  let ticket: Output<'getEventRegistration'> = { ...held, pricePaise };
  const source = { sourceType: 'EVENT', sourceId: held.id } as const;
  const payment = { ...source, obligationId: 'ob-1', version: 1, grossPaise: pricePaise,
    discountPaise: 0, benefitPaise: 0, cashDuePaise: pricePaise,
    ...(pricePaise ? { status: 'OPEN' } : { status: 'CONFIRMED', receiptId: 'zero-receipt' }) };
  const reserved: boolean[] = [];
  const f = provision(req => {
    if (req.method === 'POST') reserved.push(f.pending.open.has(req.headers['idempotency-key']));
    if (req.path === '/api/v1/events') return { items: [show,
      { ...show, id: 'old', endsAt: at(0) }, { ...show, id: 'gone', state: 'CANCELLED' }] };
    if (req.path === '/api/v1/payment-intents') return payment;
    if (req.path === '/api/v1/registrations' && req.method === 'GET') return { items: [ticket] };
    if (req.path.endsWith('/cancel')) ticket = { ...cancelled, pricePaise };
    return ticket;
  });
  const session = await f.start();
  const { events } = session.community;
  expect((await events.list()).items).toEqual([show]);
  const sending = events.register(register);
  await expect(events.register(register)).rejects.toMatchObject({ code: 'CONFLICT' });
  await expect(sending).resolves.toEqual(ticket);
  expect(await session.checkout.open(source)).toEqual(payment);
  await expect(events.ticket(show.id, ticket.id)).rejects.toMatchObject({ code: 'CONFLICT' });
  ticket = { ...confirmed, pricePaise };
  expect((await events.history()).items).toEqual([ticket]);
  expect(await events.ticket(show.id, ticket.id)).toEqual(ticket);
  await expect(events.ticket('another-event', ticket.id)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  await expect(events.ticket(show.id, 'other-ticket')).rejects.toMatchObject({ code: 'FORBIDDEN' });
  await expect(events.cancel({ ...cancel, expectedVersion: 1 })).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
  expect(await events.cancel(cancel)).toEqual({ ...cancelled, pricePaise });
  await expect(events.ticket(show.id, ticket.id)).rejects.toMatchObject({ code: 'CONFLICT' });
  expect(reserved).toEqual([true, true, true]);
  expect(f.pending.open.size).toBe(0);
  expect(posted(f.requests).map(req => req.path)).toEqual([
    '/api/v1/registrations', '/api/v1/payment-intents', '/api/v1/registrations/reg-42/cancel',
  ]);
  await session.close();
});

it('E28 blocks repeat admission, reversed funding, an expired hold and a cancelled ticket', async () => {
  let ticket: Output<'getEventRegistration'> = { ...held, holdUntil: at(0) };
  const f = provision(() => ticket);
  const session = await f.start();
  const { events } = session.community;
  await expect(events.cancel({ id: held.id, expectedVersion: held.version })).rejects.toMatchObject({ code: 'EXPIRED' });
  await expect(session.checkout.open({ sourceType: 'EVENT', sourceId: held.id })).rejects.toMatchObject({ code: 'EXPIRED' });
  ticket = { ...confirmed, state: 'ADMITTED' };
  await expect(events.cancel(cancel)).rejects.toMatchObject({ code: 'CONFLICT' });
  await expect(events.ticket(event.id, ticket.id)).rejects.toMatchObject({ code: 'CONFLICT' });
  ticket = { ...confirmed, funding: 'REVERSED' };
  await expect(events.ticket(event.id, ticket.id)).rejects.toMatchObject({ code: 'CONFLICT' });
  ticket = { ...cancelled, funding: 'REVERSED' };
  await expect(events.ticket(event.id, ticket.id)).rejects.toMatchObject({ code: 'CONFLICT' });
  expect(posted(f.requests)).toHaveLength(0);
  await session.close();
});

async function interrupted(effect: Promise<unknown>) {
  const error: unknown = await effect.catch((reason: unknown) => reason);
  if (!(error instanceof PendingAction)) throw new Error('An opaque reference was expected');
  return error.reference;
}

it.each(['registerForEvent', 'cancelEventRegistration'] as const)(
  'E28 recovers %s by the same authorised operation and ticket after restart', async operation => {
    const creating = operation === 'registerForEvent';
    const first = provision(req => {
      if (req.method === 'GET') return confirmed;
      if (creating) throw new Error('Lost response');
      return cancelled; // Simulate a stale readback after a successful cancellation.
    });
    const session = await first.start();
    const { events } = session.community;
    const act = () => creating ? events.register(register) : events.cancel(cancel);
    const ref = await interrupted(act());
    expect(ref.operation).toBe(operation);
    expect(ref.operationId).toBe(posted(first.requests)[0].headers['idempotency-key']);
    await expect(act()).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(posted(first.requests)).toHaveLength(1);
    await session.close();

    const result = creating ? held : cancelled;
    const statusPath = '/api/v1/event-operations/' + ref.operationId + '?operation=' + operation;
    let status = { id: ref.operationId, outcome: { status: 'MISSING' } };
    let ticket = creating ? { ...result, eventId: 'other-event' } : { ...confirmed, version: result.version };
    const resumed = provision(req => req.path === statusPath ? status : ticket, { journal: first.pending });
    const next = await resumed.start();
    for (const field of ['principal', 'resource', 'tenant', 'campus', 'grantId']) {
      await expect(next.recover({ ...ref, [field]: 'someone-else' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    }
    expect(resumed.requests).toHaveLength(1);
    expect(await next.recover(ref)).toEqual({ status: 'MISSING' });
    const outcome = { status: 'COMMITTED', resourceId: result.id, version: result.version };
    status = { id: 'other-operation', outcome };
    await expect(next.recover(ref)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    status = { id: ref.operationId, outcome };
    await expect(next.recover(ref)).rejects.toMatchObject({ code: creating ? 'FORBIDDEN' : 'CONFLICT' });
    expect(first.pending.open.size).toBe(1);
    ticket = result;
    expect(await next.recover(ref)).toEqual(result);
    expect(first.pending.open.size).toBe(0);
    expect(posted(resumed.requests)).toHaveLength(0);
    await next.close();
  });

it('E29 links each score only to an admitted ticket, fulfilled meal or closed repair', async () => {
  let finished = false;
  const f = provision(req => {
    if (req.path.startsWith('/api/v1/orders/')) return finished ? { ...meal, status: 'COLLECTED' } : meal;
    if (req.path.startsWith('/api/v1/requests/')) return finished ? { ...repair, state: 'CLOSED', resolution: 'Fixed' } : repair;
    if (req.path.startsWith('/api/v1/registrations/')) return finished ? { ...confirmed, state: 'ADMITTED' } : confirmed;
    return operations.submitRating.example.output;
  });
  const session = await f.start();
  const { submit } = session.community.feedback;
  const reviews = [
    { kind: 'EVENT', evidenceId: confirmed.id, score: 3 },
    { kind: 'OUTLET', evidenceId: meal.orderId, score: 5 }, rating,
  ] as const;
  for (const review of reviews) await expect(submit(review)).rejects.toMatchObject({ code: 'CONFLICT' });
  finished = true;
  for (const review of reviews) {
    await expect(submit({ ...review, evidenceId: 'unrelated' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const saving = submit(review);
    await expect(submit(review)).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(saving).resolves.toEqual(operations.submitRating.example.output);
  }
  expect(posted(f.requests).map(req => JSON.parse(req.body ?? 'null'))).toEqual(reviews);
  expect(f.pending.open.size).toBe(0);
  await session.close();
});

it('E30 checks the revision and each survey question before accepting a ballot', async () => {
  const question = poll.content.question;
  const survey = { ...poll, content: { kind: 'SURVEY', questions: [question, { ...question, questionId: 'q2' }] } };
  const f = provision(req => req.method === 'POST' ? operations.submitSurveyResponse.example.output : survey);
  const session = await f.start();
  const { respond } = session.community.publications;
  await expect(respond({ ...ballot(), expectedVersion: 1 })).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
  const answer = ballot().answers[0];
  for (const answers of [[answer], [answer, answer], [answer, { questionId: 'q2', choiceId: 'missing' }]]) {
    await expect(respond({ ...vote, answers })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  }
  const input = { ...vote, answers: [answer, { questionId: 'q2', choiceId: 'c1' }] };
  const sending = respond(input);
  input.answers[0].choiceId = 'c1';
  await expect(respond(input)).rejects.toMatchObject({ code: 'CONFLICT' });
  await expect(sending).resolves.toEqual(operations.submitSurveyResponse.example.output);
  expect(posted(f.requests)).toHaveLength(1);
  expect(JSON.parse(posted(f.requests)[0].body ?? 'null')).toEqual({
    expectedVersion: vote.expectedVersion, answers: [...vote.answers, { questionId: 'q2', choiceId: 'c1' }],
  });
  await session.close();
});

it('E30 surfaces a definitive repeat-vote denial and refuses voting after withdrawal', async () => {
  let posts = 0;
  let withdrawn = false;
  const f = withRefusals(req => {
    if (req.method === 'GET') return withdrawn ? { error: 'NOT_FOUND' } : { result: poll };
    return ++posts === 1 ? { result: operations.submitSurveyResponse.example.output } : { error: 'CONFLICT' };
  });
  const session = await f.start();
  const { respond } = session.community.publications;
  expect(await respond(ballot())).toEqual(operations.submitSurveyResponse.example.output);
  await expect(respond(ballot())).rejects.toMatchObject({ code: 'CONFLICT' });
  withdrawn = true;
  await expect(respond(ballot())).rejects.toMatchObject({ code: 'NOT_FOUND' });
  expect(posts).toBe(2);
  expect(f.pending.open.size).toBe(0);
  await session.close();
});

it('E30 refuses to vote from a previous detail when the latest check is unavailable', async () => {
  let available = true;
  const f = withRefusals(() => available ? { result: poll } : { error: 'UNAVAILABLE' });
  const session = await f.start();
  const { detail, respond } = session.community.publications;
  await expect(detail(poll.id)).resolves.toMatchObject(poll);
  available = false;
  await expect(respond(ballot())).rejects.toMatchObject({ code: 'UNAVAILABLE' });
  expect(f.pending.reserve).not.toHaveBeenCalled();
  await session.close();
});

it.each(['submitRating', 'submitSurveyResponse'] as const)(
  'E29/E30 looks up %s after timeout without storing or resending answers', async operation => {
    const first = provision(req => {
      if (req.method === 'POST') throw new Error('Disconnected');
      return operation === 'submitRating' ? { ...repair, state: 'CLOSED', resolution: 'Fixed' } : poll;
    });
    const session = await first.start();
    const act = () => operation === 'submitRating'
      ? session.community.feedback.submit(rating) : session.community.publications.respond(ballot());
    const ref = await interrupted(act());
    expect(ref.operation).toBe(operation);
    expect(first.pending.open.get(ref.operationId)).toEqual(ref);
    expect(JSON.stringify(ref)).not.toMatch(/answers|choiceId|questionId|score|resolution|title/);
    await expect(act()).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(posted(first.requests)).toHaveLength(1);
    await session.close();

    let ready = false;
    const receipt = operations[operation].example.output;
    const resumed = provision(() => ({ outcome: ready ? { ...receipt, status: 'COMMITTED' } : { status: 'PENDING' } }),
      { journal: first.pending });
    const next = await resumed.start();
    expect(await next.recover(ref)).toEqual({ status: 'PENDING' });
    expect(first.pending.open.size).toBe(1);
    ready = true;
    expect(await next.recover(ref)).toEqual({ ...receipt, status: 'COMMITTED' });
    expect(first.pending.open.size).toBe(0);
    const path = '/api/v1/content/operations/' + ref.operationId + '?operation=' + operation;
    expect(resumed.requests.slice(1).map(req => [req.method, req.path])).toEqual([['GET', path], ['GET', path]]);
    await next.close();
  });
