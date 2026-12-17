import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { Authority, Input, Output } from '@rmz/contracts';
import { domain } from '@rmz/contracts/content-and-community';
import { createService, type ContentOptions } from '../src/index.ts';

type Action = keyof typeof domain.operations;
type Draft = Input<'createPublication'>['draft'];
const site = { tenant: 'tenant-A', campus: 'north' };
const rights = Object.values(domain.operations).map(op => op.permission);
const morning = '2027-02-08T03:30:00Z';
const noon = '2027-02-08T06:30:00Z';
const closing = '2027-02-08T12:30:00Z';
const window = { startsAt: morning, endsAt: closing };
const news: Draft = { title: 'News', content: { kind: 'NEWS', body: 'Community day' } };
const question = {
  questionId: 'topic', prompt: 'Choose a topic',
  choices: [{ choiceId: 'music', label: 'Music' }, { choiceId: 'art', label: 'Art' }],
};
const poll: Draft = { title: 'Vote', content: { kind: 'POLL', question } };
const offer: Draft = {
  title: 'Lunch', content: { kind: 'OFFER', terms: 'Until closing', sponsor: { kind: 'OUTLET', outletId: 'shop' } },
};
const listing: Draft = {
  title: 'Craft', content: {
    kind: 'LISTING', format: 'POP_UP', outletId: 'shop', locationId: 'atrium',
    locationLabel: 'Atrium', hours: [{ startsAt: noon, endsAt: closing }],
  },
};

function actor(role: string, resource = 'staff', extra: Partial<Authority> = {}): Authority {
  return {
    ...site, role, resource, principal: role + '-1', grantId: role + '-grant',
    grantVersion: 1, sessionId: 'session-1', permissions: [...rights], ...extra,
  };
}
const employee = actor('employee');
const editor = actor('content', 'marketing');
const owner = actor('outlet', 'shop');
const admin = actor('tenant-admin');

function setup(options: ContentOptions = {}) {
  let time = Date.parse(morning);
  const service = createService({
    now: () => time, referencesAllowed: () => true, publisherActive: () => true, ...options,
  });
  function call<K extends Action>(authority: Authority, operation: K, input: Input<K>, operationId: string = randomUUID()) {
    return service.dispatch({
      authority, domain: domain.name, operation, input, tenant: authority.tenant, campus: authority.campus,
      correlationId: randomUUID(), ...(domain.operations[operation].method === 'POST' ? { operationId } : {}),
    }) as Promise<Output<K>>;
  }
  function create(draft: Draft, authority = editor) {
    return call(authority, 'createPublication', { publicationKey: randomUUID(), draft });
  }
  async function publish(draft: Draft, authority = editor) {
    const { id } = await create(draft, authority);
    return call(authority, 'schedulePublication', { id, expectedVersion: 1, ...window });
  }
  return { call, create, publish, service, at: (when: string) => { time = Date.parse(when); } };
}

describe('PRD-41 · scoped publishing, replay, timers and invalidation', () => {
  it('recovers a lost acknowledgement once without leaking a receipt to another scope', async () => {
    const { call } = setup();
    const id = randomUUID();
    const lookup = { id, operation: 'createPublication' } as const;
    const input = { publicationKey: 'same', draft: news };
    expect(await call(editor, 'getContentOperation', lookup)).toEqual({ outcome: { status: 'MISSING' } });
    const [created, same, status] = await Promise.all([
      call(editor, 'createPublication', input, id),
      call(editor, 'createPublication', input, id),
      call(editor, 'getContentOperation', lookup),
    ]);
    expect(created).toEqual(same);
    expect(status).toEqual({ outcome: { status: 'COMMITTED', id: created.id, version: 1 } });
    const renewed = { ...editor, sessionId: 'renewed' };
    await expect(call(renewed, 'createPublication', input, id)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(await call(renewed, 'getContentOperation', lookup)).toEqual(status);
    await expect(call(editor, 'createPublication', { ...input, publicationKey: 'changed' }, id))
      .rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    await expect(call(editor, 'createPublication', input)).rejects.toMatchObject({ code: 'CONFLICT' });
    for (const change of [{ tenant: 'B' }, { campus: 'south' }, { principal: 'someone' },
      { resource: 'other' }, { grantId: 'different' }]) {
      const other = { ...editor, ...change };
      expect(await call(other, 'getContentOperation', lookup)).toEqual({ outcome: { status: 'MISSING' } });
      if (change.principal || change.grantId) {
        expect(await call(other, 'previewPublication', { id: created.id })).toMatchObject({ draft: news });
      } else {
        await expect(call(other, 'previewPublication', { id: created.id })).rejects.toMatchObject({ code: 'NOT_FOUND' });
      }
    }
    await expect(call({ ...editor, grantVersion: 2 }, 'getContentOperation', lookup)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const revoked = { ...editor, permissions: [domain.operations.getContentOperation.permission] };
    await expect(call(revoked, 'getContentOperation', lookup)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(call(revoked, 'createPublication', input, id)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(call(employee, 'createPublication', input)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const other = await call({ ...editor, tenant: 'B' }, 'createPublication', input, id);
    expect(other.id).not.toEqual(created.id);
    expect(await setup().call(editor, 'getContentOperation', lookup)).toEqual({ outcome: { status: 'MISSING' } });
  });

  it('keeps drafts private, rechecks scheduled authority and expires once even if startup missed the window', async () => {
    let active = false;
    const { create, call, service, at } = setup({
      publisherActive: p => active && p.grantId === editor.grantId && p.grantVersion === 1,
    });
    const { id } = await create(news);
    await expect(call(employee, 'getPublication', { id })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(await call(actor('site-admin', 'marketing'), 'previewPublication', { id })).toMatchObject({ state: 'DRAFT', draft: news });
    await expect(call(actor('site-admin', 'marketing'), 'revisePublication', { id, expectedVersion: 1, draft: news }))
      .rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(call(editor, 'schedulePublication', { id, expectedVersion: 1, startsAt: closing, endsAt: noon }))
      .rejects.toMatchObject({ code: 'INVALID_INPUT' });
    const scheduled = await call(editor, 'schedulePublication', { id, expectedVersion: 1, startsAt: noon, endsAt: closing });
    expect(scheduled).toMatchObject({ state: 'SCHEDULED', version: 2 });
    at(noon);
    service.runDue(site);
    expect((await call(employee, 'getHome', {})).items).toEqual([]);
    active = true;
    service.runDue(site);
    expect(await call(employee, 'getPublication', { id })).toMatchObject({ id, version: 3, ...news });
    at(closing);
    await expect(call(employee, 'getPublication', { id })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    service.runDue(site);
    expect(service.withdrawals(site)).toMatchObject([{
      type: 'content.withdrawn', tenantid: site.tenant, campusid: site.campus, subject: id, entityversion: 4,
      data: { publicationId: id },
    }]);
    expect(service.withdrawals({ ...site, campus: 'south' })).toHaveLength(0);
    expect(service.withdrawals(site)[0].data).toEqual({ publicationId: id });
    await expect(call(editor, 'revisePublication', { id, expectedVersion: 4, draft: news }))
      .rejects.toMatchObject({ code: 'EXPIRED' });
    const missed = setup();
    const late = await missed.create(news);
    await missed.call(editor, 'schedulePublication', { id: late.id, expectedVersion: 1, startsAt: noon, endsAt: closing });
    missed.at(closing);
    missed.service.runDue(site);
    expect(missed.service.withdrawals(site)[0].entityversion).toBe(3);
  });

  it('serialises a withdrawal against edits, invalidating detail and home in only the intended tenant', async () => {
    const { call, publish, service } = setup();
    const { id } = await publish(news);
    const other = await publish(news, { ...editor, tenant: 'tenant-B' });
    const before = await call(employee, 'getHome', {});
    expect(before.items.map(row => row.id)).toEqual([id]);
    for (const otherActor of [{ ...employee, tenant: 'tenant-B' }, { ...employee, campus: 'south' }]) {
      await expect(call(otherActor, 'getPublication', { id })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    }
    const key = randomUUID();
    const input = { id, expectedVersion: 2 };
    const race = await Promise.allSettled([
      call(editor, 'withdrawPublication', input, key),
      call(editor, 'revisePublication', { ...input, draft: { ...news, title: 'Late update' } }),
    ]);
    expect(race).toMatchObject([{ status: 'fulfilled' }, { status: 'rejected', reason: { code: 'VERSION_CONFLICT' } }]);
    expect(await call(editor, 'withdrawPublication', input, key)).toMatchObject({ state: 'WITHDRAWN', version: 3 });
    expect(service.withdrawals(site)).toHaveLength(1);
    const after = await call(employee, 'getHome', {});
    expect(after.snapshot).not.toEqual(before.snapshot);
    expect(after.items).toEqual([]);
    expect((await call({ ...employee, tenant: 'tenant-B' }, 'getHome', {})).items.map(row => row.id)).toEqual([other.id]);
    await expect(call(employee, 'getPublication', { id })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(call(editor, 'previewPublication', { id })).rejects.toMatchObject({ code: 'EXPIRED' });
  });

  it('withholds unverified items during an owner outage without blocking expiry or permitted news', async () => {
    let online = true;
    const unavailable = () => { throw new Error('source unavailable'); };
    const { create, publish, call, at, service } = setup({
      referencesAllowed: () => online || unavailable(), publisherActive: unavailable, activities: unavailable,
    });
    const scheduled = await create(news);
    await call(editor, 'schedulePublication', { id: scheduled.id, expectedVersion: 1, startsAt: noon, endsAt: closing });
    await expect(call({ ...editor, permissions: [domain.operations.revisePublication.permission] },
      'revisePublication', { id: scheduled.id, expectedVersion: 2, draft: news }))
      .rejects.toMatchObject({ code: 'FORBIDDEN' });
    const expiring = await create(offer);
    await call(editor, 'schedulePublication', { id: expiring.id, expectedVersion: 1, startsAt: morning, endsAt: noon });
    await publish(offer);
    const safe = await publish(news);
    online = false;
    at(noon);
    expect(service.runDue(site)).toEqual({ blocked: [scheduled.id] });
    expect(service.withdrawals(site)).toMatchObject([{ subject: expiring.id }]);
    expect((await call(employee, 'getHome', {})).items.map(r => r.id)).toEqual([safe.id]);
    await expect(create(offer)).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    await expect(call(editor, 'getSurveyResults', { id: safe.id })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(call(editor, 'schedulePublication', { id: safe.id, expectedVersion: 2, ...window }))
      .rejects.toMatchObject({ code: 'CONFLICT' });
    at(closing);
    expect(service.runDue(site).blocked).toEqual([]);
  });

  it('rejects cursors on a scope switch or revision and bounds each page to twenty publications', async () => {
    const { publish, call } = setup();
    for (let i = 0; i < 21; i++) await publish({ ...news, title: 'Item ' + i });
    const first = await call(employee, 'getHome', {});
    const cursor = first.nextCursor;
    expect(first.items).toHaveLength(20);
    expect(cursor).toBeTruthy();
    const second = await call(employee, 'getHome', { cursor });
    expect(second.snapshot).toEqual(first.snapshot);
    expect(new Set([...first.items, ...second.items].map(row => row.id)).size).toBe(21);
    expect(second.nextCursor).toBeUndefined();
    await expect(call({ ...employee, sessionId: 'other' }, 'getHome', { cursor }))
      .rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
    await call(editor, 'revisePublication', {
      id: first.items[0].id, draft: { ...news, title: 'Correction' }, expectedVersion: 2,
    });
    await expect(call(employee, 'getHome', { cursor })).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
  });
});

describe('PRD-16, PRD-17, PRD-18 · listings, owner offers and home', () => {
  it('keeps outlet writes and listing reads within scope and honours hours and paid placement rights', async () => {
    let approved = true;
    const { publish, create, call, at } = setup({ referencesAllowed: () => approved });
    const other = actor('outlet', 'shop-B');
    const { id } = await publish(offer, owner);
    await expect(create(offer, other)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(create(news, owner)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(call(other, 'withdrawPublication', { id, expectedVersion: 2 })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(call(other, 'previewPublication', { id })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    const sponsor = { kind: 'BRAND', brandId: 'brand-1' } as const;
    await publish({ title: 'Brand', content: { kind: 'OFFER', sponsor, terms: 'While open' } });
    const ad = await publish({ title: 'Paid', content: {
      kind: 'PAID_PLACEMENT', campaignId: 'ad-1', sponsor, creative: { assetId: 'asset-1', alt: 'Campaign image' },
    } });
    expect((await call(employee, 'getHome', {})).items.at(-1)?.id).toBe(ad.id);
    expect((await call(admin, 'listActiveOffers', {})).items).toHaveLength(2);
    expect((await call(employee, 'listActiveOffers', { outletId: 'shop' })).items.map(d => d.id)).toEqual([id]);
    const shop = await publish(listing);
    expect((await call(owner, 'listRetailListings', {})).items).toMatchObject([{ id: shop.id, openNow: false }]);
    expect((await call(other, 'listRetailListings', {})).items).toEqual([]);
    await expect(call(admin, 'getPublication', { id: shop.id })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    at(noon);
    expect((await call(actor('site-admin'), 'listRetailListings', {})).items[0].openNow).toBe(true);
    approved = false;
    expect((await call(employee, 'listActiveOffers', {})).items).toHaveLength(0);
    await expect(create(offer)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    approved = true;
    at(closing);
    expect((await call(employee, 'listActiveOffers', {})).items).toEqual([]);
  });

  it('only returns permitted activities for the current employee, with IST shortcuts after live actions', async () => {
    const { at, call } = setup({ activities: () => [
      { ...site, principal: employee.principal, kind: 'VIEW_BOOKING', referenceId: 'court' },
      { ...site, principal: employee.principal, kind: 'TRACK_ORDER', referenceId: 'meal' },
      { ...site, campus: 'south', principal: employee.principal, kind: 'VIEW_BOOKING', referenceId: 'other' },
      { ...site, principal: 'other', kind: 'TRACK_ORDER', referenceId: 'private' },
    ] });
    const actor = { ...employee, permissions: [...rights, 'bookings.getBooking', 'food-ordering.getFoodOrder',
      'food-ordering.listCampusOutlets', 'bookings.listBookingSlots'] };
    expect((await call(actor, 'getHome', {})).actions.map(a => a.kind)).toEqual(['VIEW_BOOKING', 'TRACK_ORDER', 'BOOK_AMENITY']);
    at(noon);
    expect((await call(actor, 'getHome', {})).actions.map(a => a.kind)).toEqual([
      'VIEW_BOOKING', 'TRACK_ORDER', 'ORDER_FOOD', 'BOOK_AMENITY',
    ]);
    expect((await call(employee, 'getHome', {})).actions).toEqual([]);
    await expect(call(owner, 'getHome', {})).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('rejects unverified references, overlapping opening hours and scheduled execution without a grant resolver', async () => {
    const { call, create } = setup({ referencesAllowed: undefined, publisherActive: undefined });
    await expect(create(offer)).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    const { id } = await create(news);
    await expect(call(editor, 'schedulePublication', { id, expectedVersion: 1, startsAt: noon, endsAt: closing }))
      .rejects.toMatchObject({ code: 'UNAVAILABLE' });
    if (listing.content.kind !== 'LISTING') throw new Error('listing fixture');
    await expect(create({ ...listing, content: { ...listing.content, hours: [window, window] } }))
      .rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(create({ title: 'Bad alt', content: {
      kind: 'BANNER', creative: { assetId: 'x', alt: '  ' },
    } })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  });
});

describe('PRD-28 · consent, publication versions and unique responses', () => {
  it('withdraws access to private gallery assets even if the publication is still live', async () => {
    let consent = true;
    const { publish, call } = setup({ referencesAllowed: (reader, _, intent) =>
      intent === 'PUBLISH' || (reader.tenant === site.tenant && consent) });
    const { id } = await publish({ title: 'Event gallery', content: {
      kind: 'GALLERY', eventId: 'event', photos: [{ assetId: 'asset', alt: 'Paper flowers' }],
    } });
    expect(await call(employee, 'getPublication', { id })).toMatchObject({ content: { kind: 'GALLERY' } });
    consent = false;
    expect((await call(employee, 'getHome', {})).items).toEqual([]);
    await expect(call(employee, 'getPublication', { id })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(call(editor, 'previewPublication', { id })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect((await call(editor, 'withdrawPublication', { id, expectedVersion: 2 })).state).toBe('WITHDRAWN');
  });

  it('counts one verified vote during a race, freezes questions and never returns voter identities', async () => {
    const { call, publish } = setup();
    const { id } = await publish(poll);
    const input = { id, expectedVersion: 2, answers: [{ questionId: 'topic', choiceId: 'music' }] };
    const key = randomUUID();
    const race = await Promise.allSettled([
      call(employee, 'submitSurveyResponse', input, key), call(employee, 'submitSurveyResponse', input),
    ]);
    expect(race).toMatchObject([{ status: 'fulfilled' }, { status: 'rejected', reason: { code: 'CONFLICT' } }]);
    const replay = await call(employee, 'submitSurveyResponse', input, key);
    expect(race[0]).toMatchObject({ value: replay });
    await expect(call({ ...employee, tenant: 'B' }, 'submitSurveyResponse', input))
      .rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(call(employee, 'submitSurveyResponse', { ...input, expectedVersion: 1 }))
      .rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
    await expect(call(employee, 'getSurveyResults', { id })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(call(editor, 'revisePublication', { id, expectedVersion: 2, draft: {
      title: 'Edit', content: { kind: 'POLL', question: { ...question, prompt: 'Different topic' } },
    } })).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(await call(editor, 'getSurveyResults', { id })).toEqual({
      id, version: 2, responses: 1, counts: [
        { questionId: 'topic', choiceId: 'music', count: 1 },
        { questionId: 'topic', choiceId: 'art', count: 0 },
      ],
    });
    const withdrawal = call(editor, 'withdrawPublication', { id, expectedVersion: 2 });
    const lateVote = call({ ...employee, principal: 'late-voter' }, 'submitSurveyResponse', input);
    expect(await Promise.allSettled([withdrawal, lateVote])).toMatchObject([
      { status: 'fulfilled' }, { status: 'rejected', reason: { code: 'NOT_FOUND' } },
    ]);
    expect((await call(editor, 'getSurveyResults', { id })).responses).toBe(1);
  });

  it('requires exactly one valid choice for each distinct survey question', async () => {
    const { publish, create, call } = setup();
    const second = { ...question, questionId: 'evening' };
    await expect(create({ title: 'Repeat', content: { kind: 'SURVEY', questions: [question, question] } }))
      .rejects.toMatchObject({ code: 'INVALID_INPUT' });
    const { id } = await publish({ title: 'Survey', content: { kind: 'SURVEY', questions: [question, second] } });
    const first = { questionId: 'topic', choiceId: 'art' };
    for (const answers of [[first], [first, first], [first, { questionId: 'evening', choiceId: 'unknown' }]]) {
      await expect(call(employee, 'submitSurveyResponse', { id, expectedVersion: 2, answers }))
        .rejects.toMatchObject({ code: 'INVALID_INPUT' });
    }
    await call(employee, 'submitSurveyResponse', { id, expectedVersion: 2, answers: [first, { ...first, questionId: 'evening' }] });
    expect((await call(editor, 'getSurveyResults', { id })).responses).toBe(1);
  });
});

describe('PRD-29 · source evidence and scoped rating aggregates', () => {
  const input = { kind: 'SERVICE', evidenceId: 'request-A', score: 5 } as const;
  const query = { kind: 'SERVICE', id: 'request-A' } as const;
  const tech = actor('facilities', 'team-A', { shiftId: 'shift-A' });
  const lobby = actor('lobby-manager', 'tower-A', { shiftId: 'shift-B' });

  it('verifies closed request and current assignment before revealing a score to Facilities or the lobby', async () => {
    let status = 'IN_PROGRESS';
    let tower = 'tower-A';
    const { call } = setup({
      evidence: (_, kind, evidenceId) => ({ ...site, kind, evidenceId, subjectId: evidenceId, requester: admin.principal, status }),
      target: (_, kind, id) => ({ ...site, kind, id, recipient: 'team-A', lobbyTower: tower }),
    });
    await expect(call(employee, 'submitRating', input)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(call(admin, 'submitRating', input)).rejects.toMatchObject({ code: 'CONFLICT' });
    status = 'CLOSED';
    const key = randomUUID();
    const race = await Promise.allSettled([
      call(admin, 'submitRating', input, key), call(admin, 'submitRating', input),
    ]);
    expect(race).toMatchObject([{ status: 'fulfilled' }, { status: 'rejected', reason: { code: 'CONFLICT' } }]);
    const receipt = await call(admin, 'submitRating', input, key);
    expect(await call(admin, 'getContentOperation', { id: key, operation: 'submitRating' }))
      .toEqual({ outcome: { status: 'COMMITTED', ...receipt } });
    for (const recipient of [tech, lobby]) {
      expect(await call(recipient, 'getRatingSummary', query)).toEqual({ ...query, count: 1, scoreSum: 5 });
    }
    for (const outsider of [owner, { ...lobby, shiftId: undefined }, employee]) {
      await expect(call(outsider, 'getRatingSummary', query)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    }
    tower = 'tower-B';
    await expect(call(lobby, 'getRatingSummary', query)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(await call({ ...lobby, resource: tower }, 'getRatingSummary', query)).toMatchObject({ count: 0 });
    await expect(call({ ...tech, campus: 'other' }, 'getRatingSummary', query)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it.each([
    ['OUTLET', 'shop', 'COLLECTED', owner],
    ['OUTLET', 'shop', 'DELIVERED', owner],
    ['EVENT', 'event-1', 'ADMITTED', actor('organiser', 'organiser-1')],
  ] as const)('accepts %s proof for %s only when %s and rejects a foreign partner', async (kind, id, status, recipient) => {
    const { call } = setup({
      evidence: (_, k, evidenceId) => ({
        ...site, kind: k, evidenceId, subjectId: id, requester: employee.principal, status,
      }),
      target: (_, k, subjectId) => ({ ...site, kind: k, id: subjectId, recipient: recipient.resource }),
    });
    await expect(call(admin, 'submitRating', { ...input, kind })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(call({ ...employee, tenant: 'other' }, 'submitRating', { ...input, kind }))
      .rejects.toMatchObject({ code: 'NOT_FOUND' });
    await call(employee, 'submitRating', { kind, evidenceId: 'proof-1', score: 5 });
    await call(employee, 'submitRating', { kind, evidenceId: 'proof-2', score: 3 });
    expect(await call(recipient, 'getRatingSummary', { kind, id })).toEqual({ kind, id, count: 2, scoreSum: 8 });
    await expect(call({ ...recipient, resource: 'other' }, 'getRatingSummary', { kind, id }))
      .rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('fails closed when the source is missing or the actor tries to self-assign a recipient', async () => {
    const { call } = setup();
    await expect(call(employee, 'submitRating', input)).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    await expect(call(tech, 'getRatingSummary', query)).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    const forged = { ...input, recipient: 'myself' };
    await expect(call(employee, 'submitRating', forged)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    const failed = setup({ evidence: () => { throw new Error('connection lost'); } });
    await expect(failed.call(employee, 'submitRating', input)).rejects.toMatchObject({ code: 'UNAVAILABLE' });
  });
});
