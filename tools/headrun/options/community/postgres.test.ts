import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { operations, type Authority, type Input, type OperationName, type Output } from '@rmz/contracts';
import { instantiate } from '../../../../packages/platform-runtime/src/registry.ts';
import type { Service } from '../../../../packages/service-runtime/src/index.ts';
import { withDatabase, withDatabases } from '../../../../tests/postgres/harness.ts';
import type { FixtureContext } from '../../runtime/types.ts';
import { communityOptions, seedCommunity } from '../community.ts';
import { seedBulletin } from './content.ts';
import { dayMs, ist, organiser, outlet, seedActor, seedVerifier, site } from './scope.ts';
import * as simulated from './simulated.ts';

const content = 'content-and-community';
const eventId = randomUUID();
const paidEventId = randomUUID();
const activeEventId = randomUUID();
function user(role: string, resource: string, ...rights: OperationName[]): Authority {
  return {
    ...site, role, resource, principal: 'pilot-' + role, sessionId: randomUUID(),
    grantId: randomUUID(), grantVersion: 1, permissions: rights.map(name => operations[name].permission),
  };
}
const employee = user('employee', 'employment-headrun', 'getHome', 'getPublication', 'listRetailListings',
  'listActiveOffers', 'submitSurveyResponse', 'getContentOperation', 'submitRating', 'bindNotificationDevice',
  'recordClientInteraction', 'listBookingSlots', 'getNotificationPreferences', 'updateNotificationPreferences',
  'listActivityNotifications', 'markNotificationsRead', 'getNotificationOperation');
const exportsAllowed = ['requestReportExport', 'getReportExport', 'claimReportDownload', 'downloadReportExport'] as const;
const publisher = user('content', site.tenant, 'previewPublication', 'createPublication', 'schedulePublication', 'revisePublication',
  'withdrawPublication', 'getSurveyResults', 'getScopedReport', ...exportsAllowed);
const cafe = user('outlet', outlet, 'getScopedReport', 'getOutletBenefits', 'getRatingSummary', 'listRetailListings',
  'requestReportExport');
const team = user('tenant-admin', site.tenant, 'getScopedReport', ...exportsAllowed);
const security = user('supervisor', 'gate-a', 'getScopedReport', ...exportsAllowed);
const finance = user('finance', site.campus, 'getScopedReport', ...exportsAllowed);
const host = user('organiser', organiser, 'getScopedReport', 'getRatingSummary', ...exportsAllowed);
const facilities = { ...user('facilities', 'tower-a', 'getRatingSummary'), shiftId: 'shift-1' };
const tenant = user('tenant-admin', 'tower-a', 'submitRating', 'getContentOperation');
// Both credentials are valid in their own scope. The same employee cannot
// read or submit the pilot survey under either assignment.
const outside = [{ ...employee, tenant: 'other-tenant' }, { ...employee, campus: 'other-campus' }];
const valid = [employee, publisher, cafe, team, security, finance, host, facilities, tenant, ...outside];
const context: FixtureContext = {
  current: actor => valid.some(person => isDeepStrictEqual(person, actor)),
  assigned: (actor, permission) => valid.some(person => person.tenant === actor.tenant &&
    person.campus === actor.campus && person.principal === actor.principal &&
    person.resource === actor.resource && person.grantId === actor.grantId && person.role === actor.role &&
    person.shiftId === actor.shiftId && person.grantVersion === actor.grantVersion &&
    (!permission || person.permissions.includes(permission))),
};
const verify = (actor: Authority, permission: string) => context.current(actor) && context.assigned(actor, permission);

// Only the owning services' parsed projections enter these adapters. The
// runtime suite covers the delegated client and its authorisation boundary.
function projectionFixture() {
  const order = operations.getFoodOrder.output.parse({ ...operations.getFoodOrder.example.output, outletId: outlet });
  const registration = operations.getEventRegistration.output.parse({
    ...operations.getEventRegistration.example.output, eventId: activeEventId, state: 'CONFIRMED',
  });
  const repair = operations.getServiceRequest.output.parse({
    ...operations.getServiceRequest.example.output, towerId: 'tower-a', state: 'CLOSED',
  });
  const visit = operations.listExpectedVisitors.example.output.visits[0];
  let posts: Service;
  const read: FixtureContext['readForMember'] = async <K extends OperationName>(
    actor: Authority, resource: string, operation: K, input: Input<K>,
  ) => {
    assert.ok(context.current(actor));
    const lookup = 'id' in input ? input.id : undefined;
    const data: Partial<Record<OperationName, [string, unknown]>> = {
      getFoodOrder: [outlet, lookup === order.orderId ? order : undefined],
      getEventRegistration: [employee.resource, lookup === registration.id ? registration : undefined],
      getServiceRequest: ['tower-a', lookup === repair.id && actor.role !== 'tenant-admin' ? repair : undefined],
      listIncidentAlerts: [employee.resource, operations.listIncidentAlerts.example.output],
      listMyFoodOrders: [outlet, { items: [{ ...operations.listMyFoodOrders.example.output.items[0], outletId: outlet }] }],
      listExpectedVisitors: ['tower-a', { visits: [{ ...visit, hostId: actor.principal, arrivalCount: 1 }] }],
      listParcels: ['desk-a', operations.listParcels.example.output],
      listMyBookings: ['tower-a', operations.listMyBookings.example.output],
      listServiceRequests: ['tower-a', {
        requests: [{ ...operations.listServiceRequests.example.output.requests[0], towerId: 'tower-a' }], nextCursor: null,
      }],
      listMyEventRegistrations: [employee.resource, { items: [registration] }],
      getHome: [employee.resource, operation === 'getHome' ? await call(posts, employee, 'getHome', {}) : undefined],
    };
    const item = data[operation];
    assert.ok(item && item[0] === resource);
    if (!item[1]) return;
    return operations[operation].output.parse(item[1]) as Output<K>;
  };
  return { order, registration, repair, read, bind(service: Service) { posts = service; } };
}

async function call<K extends OperationName>(service: Service, actor: Authority, operation: K, input: Input<K>,
  operationId: string = randomUUID()) {
  const meta = operations[operation];
  const output = await service.dispatch({
    tenant: actor.tenant, campus: actor.campus, authority: actor, operation, input,
    domain: meta.permission.split('.')[0], operationId, correlationId: randomUUID(),
  });
  return meta.output.parse(output) as Output<K>;
}

test('Headrun owner checks reject unknown evidence and foreign or stale grants', () => {
  const options = communityOptions(context);
  const posts = options[content];
  assert.equal(posts.publisherActive(publisher), true);
  assert.equal(posts.publisherActive({ ...publisher, grantVersion: 2 }), false);
  const draft: Input<'createPublication'>['draft'] = {
    title: 'Offer', content: { kind: 'OFFER', sponsor: { kind: 'OUTLET', outletId: outlet }, terms: 'Pilot' },
  };
  assert.equal(posts.referencesAllowed(publisher, draft, 'PUBLISH'), true);
  assert.equal(posts.referencesAllowed(employee, draft, 'PUBLISH'), false);
  assert.equal(posts.referencesAllowed({ ...employee, campus: 'other' }, draft, 'READ'), false);
  assert.equal(posts.referencesAllowed(employee, { ...draft, content: {
    kind: 'OFFER', sponsor: { kind: 'OUTLET', outletId: 'other' }, terms: 'Outside',
  } }, 'READ'), false);
  assert.equal(posts.evidence(site, 'OUTLET', 'not-an-order'), undefined);
  assert.equal(posts.target(site, 'EVENT', eventId), undefined);
  assert.equal(posts.target({ ...site, tenant: 'other' }, 'OUTLET', outlet), undefined);
  assert.equal(options.notifications.active(employee, 'bindNotificationDevice'), true);
  assert.equal(options.notifications.active(employee, 'queueNotification'), false);
  assert.equal(options.notifications.active({ ...employee, sessionId: 'old' }, 'bindNotificationDevice'), false);
});

for (const state of ['original', 'edited', 'withdrawn'] as const) {
  test('Pilot café cold upgrade at 03:43 IST · ' + state + ' weekly listing', async () => {
    await withDatabase(content, async (pool, restart) => {
      // Keep the fixture in the SQL server's current week. Simulate an overnight read on Wednesday.
      const today = new Date(Date.now() + ist);
      today.setUTCHours(0, 0, 0, 0);
      const monday = today.getTime() - ((today.getUTCDay() + 6) % 7) * dayMs - ist;
      const overnight = monday + 2 * dayMs + (3 * 60 + 43) * 60_000;
      const at = (offset: number) => new Date(monday + offset).toISOString();
      const week = { startsAt: at(0), endsAt: at(7 * dayMs) };
      const key = randomBytes(32);
      const options = { ...communityOptions(context)[content], now: () => overnight };
      const original = seedActor('content', site.tenant, operations.createPublication.permission,
        operations.schedulePublication.permission);
      const old = await instantiate(content, {
        ...options, referencesAllowed: (actor, draft, intent) => actor.principal === original.principal &&
          intent === 'PUBLISH' && draft.content.kind === 'LISTING' && draft.content.outletId === outlet,
      }, { pool, key, verify: seedVerifier(original) });
      const publicationKey = 'headrun-community-v1-' + at(ist).slice(0, 10) + '-listing';
      const draft: Input<'createPublication'>['draft'] = {
        title: 'Courtyard Café', content: { kind: 'LISTING', outletId: outlet, format: 'RETAIL',
          locationId: 'tower-a', locationLabel: 'Tower A · Ground floor',
          hours: Array.from({ length: 7 }, (_, day) => ({
            startsAt: at(day * dayMs + 8 * 3_600_000), endsAt: at(day * dayMs + 20 * 3_600_000),
          })),
        },
      };
      const created = await call(old, original, 'createPublication', { publicationKey, draft }, publicationKey + '-create');
      const { id, version } = await call(old, original, 'schedulePublication', {
        id: created.id, expectedVersion: created.version, ...week,
      }, publicationKey + '-schedule');
      const before = await instantiate(content, options, { pool, key, verify });
      assert.equal((await call(before, cafe, 'listRetailListings', {})).items[0].openNow, false);
      if (state === 'edited') await call(before, publisher, 'revisePublication', {
        id, expectedVersion: version, draft: { ...draft, title: 'Edited hours' },
      });
      if (state === 'withdrawn') await call(before, publisher, 'withdrawPublication', { id, expectedVersion: version });

      for (let boot = 0; boot < 2; boot++) {
        const storage = { pool: await restart(), key };
        await seedBulletin(options, storage, overnight);
        const reopened = await instantiate(content, options, { ...storage, verify });
        const listing = await call(reopened, cafe, 'listRetailListings', {});
        assert.deepEqual(await call(reopened, employee, 'listRetailListings', {}), listing);
        assert.equal(listing.items.length, state === 'withdrawn' ? 0 : 1);
        if (state === 'withdrawn') continue;
        const [item] = listing.items;
        assert.equal(item.id, id);
        assert.equal(item.version, version + 1);
        assert.equal(item.openNow, state === 'original');
        if (state === 'original') assert.deepEqual(item.content.hours, [week]);
        else assert.equal(item.title, 'Edited hours');
      }
    });
  });
}

test('Private SQL pilot seeds survive restart, preserve scope and never reopen a withdrawn poll', async () => {
  await withDatabases([content, 'reporting', 'notifications'], async db => {
    const sources = projectionFixture();
    const fixture: FixtureContext = { ...context, readForMember: sources.read };
    const keys = { [content]: randomBytes(32), reporting: randomBytes(32), notifications: randomBytes(32) };
    async function open() {
      const options = communityOptions(fixture, simulated);
      const stores = {
        [content]: { pool: db[content].pool, key: keys[content] },
        reporting: { pool: db.reporting.pool, key: keys.reporting },
        notifications: { pool: db.notifications.pool, key: keys.notifications },
      };
      const { publicationId } = await seedCommunity(options, stores, eventId, paidEventId, activeEventId);
      const posts = await instantiate(content, options[content], { ...stores[content], verify });
      sources.bind(posts);
      return {
        publicationId, options, stores,
        posts,
        reports: await instantiate('reporting', options.reporting, { ...stores.reporting, verify }),
        notices: await instantiate('notifications', options.notifications, { ...stores.notifications, verify }),
      };
    }
    const { posts, reports, notices, publicationId: id, options, stores } = await open();
    const home = await call(posts, employee, 'getHome', {});
    assert.deepEqual(home.items.map(item => item.content.kind).sort(),
      ['ANNOUNCEMENT', 'GALLERY', 'LISTING', 'OFFER', 'POLL', 'SURVEY']);
    const gallery = home.items.find(row => row.content.kind === 'GALLERY');
    assert.ok(gallery && gallery.content.kind === 'GALLERY');
    assert.equal(gallery.content.eventId, activeEventId);
    assert.deepEqual(gallery.content.photos.map(photo => photo.assetId), ['pilot-campus', 'pilot-event', 'pilot-coffee']);
    const foreign = { title: gallery.title, content: { ...gallery.content, eventId: 'outside' } };
    await assert.rejects(call(posts, publisher, 'createPublication', { publicationKey: randomUUID(), draft: foreign }),
      { code: 'INVALID_INPUT' });
    const unapproved = { title: gallery.title, content: { ...gallery.content, photos: [{ assetId: 'private', alt: 'Private' }] } };
    await assert.rejects(call(posts, publisher, 'createPublication', { publicationKey: randomUUID(), draft: unapproved }),
      { code: 'INVALID_INPUT' });
    assert.deepEqual(home.actions, [{ kind: 'BOOK_AMENITY' }]);
    const poll = await call(posts, employee, 'getPublication', { id });
    assert.equal(poll.content.kind, 'POLL');
    const { questionId, choices } = poll.content.question;
    const answer = { id, expectedVersion: poll.version, answers: [{ questionId, choiceId: choices[0].choiceId }] };
    const key = randomUUID();
    const receipt = await call(posts, employee, 'submitSurveyResponse', answer, key);
    assert.deepEqual(await call(posts, employee, 'submitSurveyResponse', answer, key), receipt);
    await assert.rejects(call(posts, employee, 'submitSurveyResponse', answer), { code: 'CONFLICT' });

    const entry = home.items.find(item => item.content.kind === 'SURVEY');
    assert.ok(entry);
    const survey = await call(posts, employee, 'getPublication', { id: entry.id });
    assert.equal(survey.content.kind, 'SURVEY');
    assert.equal(survey.content.questions.length, 2);
    const answers = survey.content.questions.map((question, i) => ({
      questionId: question.questionId, choiceId: question.choices[i].choiceId,
    }));
    const submission = { id: survey.id, expectedVersion: survey.version, answers };
    for (const actor of outside) {
      await assert.rejects(call(posts, actor, 'getPublication', { id: survey.id }), { code: 'NOT_FOUND' });
      await assert.rejects(call(posts, actor, 'submitSurveyResponse', submission), { code: 'NOT_FOUND' });
    }
    await assert.rejects(call(posts, employee, 'submitSurveyResponse', { ...submission, answers: answers.slice(0, 1) }),
      { code: 'INVALID_INPUT' });
    const surveyKey = randomUUID();
    const surveyReceipt = await call(posts, employee, 'submitSurveyResponse', submission, surveyKey);
    await assert.rejects(call(posts, employee, 'submitSurveyResponse', submission), { code: 'CONFLICT' });
    await assert.rejects(call(posts, employee, 'getSurveyResults', { id: survey.id }), { code: 'FORBIDDEN' });
    const listing = await call(posts, employee, 'listRetailListings', {});
    assert.equal(listing.items[0].content.outletId, outlet);
    const [{ startsAt, endsAt, content: shop, openNow }] = listing.items;
    assert.equal(openNow, true);
    assert.deepEqual(shop.hours, [{ startsAt, endsAt }]);
    assert.equal(Date.parse(endsAt) - Date.parse(startsAt), 7 * dayMs);
    assert.deepEqual(await call(posts, cafe, 'listRetailListings', {}), listing);
    assert.equal((await call(posts, employee, 'listActiveOffers', { outletId: outlet })).items.length, 1);
    assert.deepEqual(await call(posts, employee, 'listActiveOffers', { outletId: 'other' }), { items: [] });
    await assert.rejects(call(posts, employee, 'submitRating', { kind: 'OUTLET', evidenceId: 'unknown', score: 5 }),
      { code: 'NOT_FOUND' });
    assert.equal((await call(posts, host, 'getRatingSummary', { kind: 'EVENT', id: eventId })).count, 0);
    const meal = { kind: 'OUTLET', evidenceId: sources.order.orderId, score: 5, comment: 'More cutlery please' } as const;
    const show = { kind: 'EVENT', evidenceId: sources.registration.id, score: 3 } as const;
    const repair = { kind: 'SERVICE', evidenceId: sources.repair.id, score: 4 } as const;
    for (const rating of [meal, show]) {
      await assert.rejects(call(posts, employee, 'submitRating', rating), { code: 'CONFLICT' });
    }
    sources.order.status = 'COLLECTED';
    sources.order.reviewOpen = true;
    await assert.rejects(call(posts, employee, 'submitRating', meal), { code: 'NOT_FOUND' });
    sources.order.reviewOpen = false;
    sources.registration.state = 'ADMITTED';
    const mealKey = randomUUID();
    const mealReceipt = await call(posts, employee, 'submitRating', meal, mealKey);
    await assert.rejects(call(posts, employee, 'submitRating', meal), { code: 'CONFLICT' });
    await assert.rejects(call(posts, tenant, 'submitRating', repair), { code: 'NOT_FOUND' });
    await call(posts, employee, 'submitRating', repair);
    await call(posts, employee, 'submitRating', show);
    assert.equal((await call(posts, facilities, 'getRatingSummary', { kind: 'SERVICE', id: repair.evidenceId })).scoreSum, 4);
    assert.equal((await call(posts, host, 'getRatingSummary', { kind: 'EVENT', id: activeEventId })).scoreSum, 3);
    const inbox = await call(notices, employee, 'listActivityNotifications', {});
    assert.deepEqual([...new Set(inbox.items.map(item => item.target))].sort(),
      ['BOOKING', 'EVENT', 'INCIDENT', 'NOTICE', 'ORDER', 'PARCEL', 'REPAIR', 'VISIT']);
    const postNotice = inbox.items.find(item => item.targetId === id);
    assert.ok(postNotice && !postNotice.read);
    const mark = randomUUID();
    const read = { ids: [postNotice.id] };
    await call(notices, employee, 'markNotificationsRead', read, mark);
    await call(notices, employee, 'updateNotificationPreferences', {
      expectedVersion: 1, changes: [{ topic: 'VISITS', channel: 'IN_APP', enabled: false }],
    });
    assert.ok(!(await call(notices, employee, 'listActivityNotifications', {})).items.some(item => item.topic === 'VISITS'));
    await assert.rejects(call(posts, host, 'getRatingSummary', { kind: 'EVENT', id: 'other' }), { code: 'NOT_FOUND' });
    await assert.rejects(call(notices, employee, 'bindNotificationDevice', {
      platform: 'IOS', app: 'employee', registrationRef: 'unverified', bindingId: randomUUID(),
    }), { code: 'FORBIDDEN' });
    await assert.rejects(call(reports, employee, 'recordClientInteraction', {
      client: 'employee', release: '1.0', catalogueId: 'home', eventId: randomUUID(),
      occurredAt: new Date().toISOString(), outcome: 'VIEWED',
    }), { code: 'FORBIDDEN' });

    const now = Date.now();
    const date = (offset = 0) => new Date(now + ist - offset * dayMs).toISOString().slice(0, 10);
    const day = date();
    for (let i = 0; i < 7; i++) {
      const usage = await call(reports, team, 'getScopedReport', { type: 'TENANT_USAGE', day: date(i) });
      assert.equal(usage.freshness, 'CURRENT');
      assert.equal(usage.day, date(i));
    }
    await assert.rejects(call(reports, team, 'getScopedReport', { type: 'TENANT_USAGE', day: date(7) }),
      { code: 'UNAVAILABLE' });
    for (const [actor, selection] of [
      [security, { type: 'SECURITY_DAILY', day }],
      [finance, { type: 'FINANCE_DAILY', day }],
      [publisher, { type: 'CONTENT_ENGAGEMENT', day, itemId: id }],
      [host, { type: 'ORGANISER_SALES', day, itemId: eventId }],
      [host, { type: 'ORGANISER_SALES', day, itemId: paidEventId }],
      [host, { type: 'ORGANISER_SALES', day, itemId: activeEventId }],
    ] as const) {
      const report = await call(reports, actor, 'getScopedReport', selection);
      assert.equal(report.result.type, selection.type);
      await assert.rejects(call(reports, team, 'getScopedReport', selection), { code: 'FORBIDDEN' });
      const exportId = randomUUID();
      await call(reports, actor, 'requestReportExport', { ...selection, snapshotVersion: report.version, exportId });
      const job = await call(reports, actor, 'getReportExport', { exportId });
      assert.equal(job.state.status, 'READY');
      await assert.rejects(call(reports, team, 'getReportExport', { exportId }), { code: 'NOT_FOUND' });
      const claim = await call(reports, actor, 'claimReportDownload', { exportId, expectedVersion: job.version });
      const download = { exportId, downloadId: claim.downloadId };
      const file = await call(reports, actor, 'downloadReportExport', download);
      assert.ok(file.csv.startsWith('day,') && file.csv.includes(day));
      await assert.rejects(call(reports, actor, 'downloadReportExport', download), { code: 'EXPIRED' });
    }
    await assert.rejects(call(reports, host, 'getScopedReport', {
      type: 'ORGANISER_SALES', day, itemId: 'other',
    }), { code: 'FORBIDDEN' });
    const selection = { type: 'OUTLET_DAILY', day } as const;
    const daily = await call(reports, cafe, 'getScopedReport', selection);
    const benefits = await call(reports, cafe, 'getOutletBenefits', { id: outlet, day, snapshotVersion: daily.version });
    assert.equal(benefits.asOf, daily.asOf);
    assert.equal(benefits.discountPaise, 2000);
    assert.equal(benefits.voucherRedemptions, 1);
    await assert.rejects(call(reports, cafe, 'getOutletBenefits', { id: outlet, day, snapshotVersion: daily.version + 1 }),
      { code: 'VERSION_CONFLICT' });
    await assert.rejects(call(reports, cafe, 'requestReportExport', {
      ...selection, snapshotVersion: daily.version, exportId: randomUUID(),
    }), { code: 'FORBIDDEN' });
    const query = { ...site, role: cafe.role, resource: outlet, ...selection, maximumBytesBilled: 1024 };
    const source = options.reporting.bigQuery;
    assert.equal(await source.read({ ...query, resource: 'foreign' }), null);
    assert.equal(await source.read({ ...query, campus: 'foreign' }), null);
    assert.equal(await source.read({ ...query, tenant: 'foreign' }), null);
    assert.equal(await source.read({ ...query, maximumBytesBilled: 1 }), null);
    const stale = await instantiate('reporting', {
      ...options.reporting, now: () => now + 7 * dayMs,
    }, { ...stores.reporting, verify });
    assert.equal((await call(stale, cafe, 'getScopedReport', selection)).freshness, 'DELAYED');
    await assert.rejects(call(stale, cafe, 'getOutletBenefits', { id: outlet, day, snapshotVersion: daily.version }),
      { code: 'CONFLICT' });
    await call(posts, publisher, 'withdrawPublication', { id, expectedVersion: poll.version });
    // Model a crash after queue commit. Only the owner can resume processing.
    const paused = await instantiate('reporting', { ...options.reporting, wakeExport: async () => { throw new Error(); } },
      { ...stores.reporting, verify });
    const exportId = randomUUID();
    const usage = await call(reports, team, 'getScopedReport', { type: 'TENANT_USAGE', day });
    await call(paused, team, 'requestReportExport', { type: 'TENANT_USAGE', day, exportId, snapshotVersion: usage.version });
    for (const database of Object.values(db)) await database.restart();
    const reopened = await open();
    assert.deepEqual(await call(reopened.posts, employee, 'submitRating', meal, mealKey), mealReceipt);
    assert.deepEqual(await call(reopened.posts, cafe, 'getRatingSummary', { kind: 'OUTLET', id: outlet }),
      { kind: 'OUTLET', id: outlet, count: 1, scoreSum: 5 });
    sources.order.reviewOpen = true;
    await assert.rejects(call(reopened.posts, employee, 'submitRating', meal, mealKey), { code: 'NOT_FOUND' });
    const refreshed = await call(reopened.notices, employee, 'listActivityNotifications', {});
    assert.ok(!refreshed.items.some(item => item.targetId === id || item.topic === 'VISITS'));
    await assert.rejects(call(reopened.notices, employee, 'markNotificationsRead', read, mark), { code: 'NOT_FOUND' });
    assert.equal((await call(reopened.reports, team, 'getReportExport', { exportId })).state.status, 'QUEUED');
    assert.equal((await call(reopened.reports, team, 'getReportExport', { exportId })).state.status, 'READY');
    const next = await call(reopened.posts, employee, 'getHome', {});
    assert.deepEqual(next.items, home.items.filter(item => item.id !== id));
    assert.equal(reopened.publicationId, id);
    assert.deepEqual(await call(reopened.posts, employee, 'submitSurveyResponse', submission, surveyKey), surveyReceipt);
    assert.deepEqual(await call(reopened.posts, employee, 'getContentOperation', {
      id: surveyKey, operation: 'submitSurveyResponse',
    }), { outcome: { status: 'COMMITTED', ...surveyReceipt } });
    const results = await call(reopened.posts, publisher, 'getSurveyResults', { id: survey.id });
    assert.equal(results.responses, 1);
    assert.deepEqual(results.counts.filter(row => row.count > 0), answers.map(row => ({ ...row, count: 1 })));
    assert.deepEqual(await call(reopened.posts, employee, 'getContentOperation', {
      id: key, operation: 'submitSurveyResponse',
    }), { outcome: { status: 'COMMITTED', ...receipt } });
    assert.equal((await call(reopened.posts, publisher, 'getSurveyResults', { id })).responses, 1);
    assert.equal((await call(reopened.reports, cafe, 'getScopedReport', selection)).freshness, 'CURRENT');
  });
});
