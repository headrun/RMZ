// Run against the local Customer Expo export. All requests, including images,
// are intercepted here. This fixture cannot submit to the pilot or a provider.
import { operations as ops, type OperationName } from '@rmz/contracts';
import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright';
import { campusTheme } from '../../../../../../packages/design-tokens/src/index.ts';
import { grants, projectEmployeeSession } from '../../../../runtime/grants.ts';

const host = 'https://customer.invalid';
const base = '/_pilot/customer';
const site = '.local/waves/headrun/site/customer';
const preview = process.env.COMMERCE_PREVIEW;
const iso = (hours = 0) => new Date(Date.now() + hours * 3_600_000).toISOString();
const outletId = 'outlet-a';
const items = [
  { sku: 'lunch', name: 'Garden thali', pricePaise: 20000, stock: 25 },
  { sku: 'wrap', name: 'Paneer tikka wrap', pricePaise: 14000, stock: 40 },
  { sku: 'coffee', name: 'Filter coffee', pricePaise: 6000, stock: 20 },
];

function content() {
  const window = { startsAt: iso(-2), endsAt: iso(72) };
  const poll = { ...ops.getHome.example.output.items[1], ...window, title: 'Choose our next courtyard session',
    content: { kind: 'POLL', question: { questionId: 'activity', prompt: 'Which activity would you join after work?',
      choices: [{ choiceId: 'music', label: 'Acoustic music' }, { choiceId: 'games', label: 'Board games' },
        { choiceId: 'garden', label: 'A gardening workshop' }] } } };
  const survey = { ...window, id: 'survey-1', version: 2, title: 'Shape your lunch break',
    content: { kind: 'SURVEY', questions: [
      { questionId: 'activity', prompt: 'Which activity would you enjoy at lunch?', choices: [
        { choiceId: 'walk', label: 'A guided walk' }, { choiceId: 'class', label: 'A short workshop' },
        { choiceId: 'quiet', label: 'A quiet reading break' },
      ] },
      { questionId: 'venue', prompt: 'Where should we host it?', choices: [
        { choiceId: 'courtyard', label: 'The courtyard' }, { choiceId: 'indoors', label: 'The indoor lounge' },
        { choiceId: 'garden', label: 'The roof garden' },
      ] },
    ] } };
  const notice = { ...window, version: 1, id: 'notice', title: 'Find your way around Tower A',
    content: { kind: 'ANNOUNCEMENT', body: 'Courtyard Café is on the ground floor.' } };
  const offer = { ...ops.listActiveOffers.example.output.items[0], ...window, title: 'Bring your own cup',
    content: { kind: 'OFFER', sponsor: { kind: 'OUTLET', outletId }, terms: 'One drink per visit.' } };
  const listing = { ...ops.listRetailListings.example.output.items[0], ...window, title: 'Courtyard Café',
    content: { kind: 'LISTING', outletId, format: 'RETAIL', locationId: 'tower-a',
      locationLabel: 'Tower A · Ground floor', hours: [window] } };
  const gallery = { ...window, version: 1, id: 'gallery', title: 'Courtyard preview',
    content: { kind: 'GALLERY', eventId: 'event-42', photos: [
      { assetId: 'pilot-event', alt: 'Courtyard stage' }, { assetId: 'pilot-campus', alt: 'Campus view' },
      { assetId: 'pilot-coffee', alt: 'Filter coffee' },
    ] } };
  return { notice, poll, survey, offer, listing, gallery };
}

test('Customer commerce pages use authorised records, readable controls and the shared theme at phone widths', {
  timeout: 180_000,
}, async t => {
  const manifest: { files: Record<string, unknown> } =
    JSON.parse(await readFile('.local/waves/headrun/manifests/customer.json', 'utf8'));
  const session = { portal: 'customer', sessionId: 'commerce-pilot', expiresAtMs: Date.now() + 600_000, mfaVerified: false };
  const authorities = grants(session).map(item => item.authority);
  const event = { ...ops.listCampusEvents.example.output.items[0], title: 'Courtyard Sessions',
    venueId: 'courtyard', pricePaise: 0, salesOpenAt: iso(-2), salesCloseAt: iso(42), startsAt: iso(44), endsAt: iso(45),
    admissionOpensAt: iso(43), admissionClosesAt: iso(44) };
  const paid = { ...event, id: 'event-paid', pricePaise: 15000, title: 'Courtyard jazz' };
  const slots = ['COURT', 'MEETING_ROOM', 'GYM', 'CLASS', 'LOCKER'].map((kind, index) => ({
    ...ops.getBookingSlot.example.output, kind, slotId: 'slot-' + index,
    label: ['Badminton court', 'Jacaranda · 6 seats', 'Fitness studio', 'Morning yoga', 'Locker L12'][index],
    resourceId: ['court-a', 'room-a', 'gym-a', 'studio-a', 'locker-l12'][index],
    startsAt: iso(8), endsAt: iso(kind === 'LOCKER' ? 9.5 : 9), pricePaise: [20000, 0, 0, 10000, 0][index],
  }));
  const otherRoom = { ...slots[1], slotId: 'room-b-slot', resourceId: 'room-b', label: 'Gulmohar · 10 seats · Screen · Step-free' };
  const baseTime = Date.UTC(new Date().getUTCFullYear() + 1, 0, 10, 12, 30);
  const showers = [0, 15, 30].flatMap(offset => ['Step-free shower', 'Standard shower'].map((label, index) => ({
    ...ops.getBookingSlot.example.output, slotId: 'shower-' + index + '-' + offset, kind: 'SHOWER', label,
    resourceId: 'shower-' + index, startsAt: new Date(baseTime + offset * 60_000).toISOString(),
    endsAt: new Date(baseTime + (offset + 15) * 60_000).toISOString(), pricePaise: 0,
  })));
  const delivered = { ...ops.listMyFoodOrders.example.output.items[0], outletId, orderId: 'previous-order',
    fulfilment: 'DESK', status: 'DELIVERED', createdAt: iso(-24), grossPaise: 21000 };
  const deliveredAt = iso(-23.75);
  const createdAt = iso(-0.25);
  const cancelled = { ...ops.cancelBooking.example.output, ...showers[0], bookingId: 'cancelled-shower' };
  const shower = { ...ops.cancelBooking.example.output, bookingId: cancelled.bookingId, kind: cancelled.kind,
    label: cancelled.label, startsAt: cancelled.startsAt, endsAt: cancelled.endsAt, pricePaise: 0, recovery: 'NONE_DUE' };
  const remaining = ['GYM', 'LOCKER'].map((kind, index) => ({
    ...ops.confirmBooking.example.output, kind, label: index === 0 ? 'Fitness studio' : 'Locker L12',
    bookingId: 'confirmed-' + index, startsAt: new Date(baseTime - 3_600_000).toISOString(),
    endsAt: new Date(baseTime + index * 1_800_000).toISOString(),
  }));
  const legacy = { ...ops.listMyBookings.example.output.items[1], label: 'Magnolia · Tower A',
    bookingId: 'HR-MAG-202701-12', slotId: 'legacy-magnolia-202701', resourceId: 'legacy-magnolia',
    verifiedAt: iso(-2), startsAt: iso(72), endsAt: iso(73) };
  let legacyReads = 0;
  const map = ops.listWayfindingLocations.example.output;
  const cafe = { ...map.locations[0], id: 'cafe-a', label: 'Courtyard café', kind: 'OUTLET' };
  const { listing, offer, poll, survey, notice, gallery } = content();
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' });
  page.setDefaultTimeout(12_000);
  const errors: string[] = [];
  const commands: OperationName[] = [];
  let funded = false;
  const committed = new Map<string, { op: OperationName; grant: string }>();
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', async route => {
    const req = route.request();
    const { origin, pathname, searchParams } = new URL(req.url());
    const invalid = () => { errors.push(pathname); return route.abort(); };
    if (origin !== host) return invalid();
    if (pathname === '/customer' || pathname === '/customer/') return route.fulfill({ path: join(site, 'index.html') });
    if (pathname === '/favicon.ico') return route.fulfill({ status: 204 });
    const name = pathname.slice('/customer/'.length);
    if (pathname.startsWith('/customer/') && Object.hasOwn(manifest.files, name)) return route.fulfill({ path: join(site, name) });
    const csrf = 'only-a-test';
    if (pathname === base + '/context') return route.fulfill({ headers: { 'x-csrf-token': csrf },
      json: { ...session, authorities, expiresAt: new Date(session.expiresAtMs).toISOString() } });
    const headers = req.headers();
    const actor = authorities.find(item => item.grantId === headers['x-rmz-grant-id']);
    if (!actor || headers['x-rmz-session-id'] !== session.sessionId) return invalid();
    if (pathname === base + '/outcome') {
      const id = searchParams.get('id');
      const operation = searchParams.get('operation');
      const found = id && committed.get(id);
      if (!found || found.op !== operation || found.grant !== actor.grantId) return invalid();
      committed.delete(id);
      return route.fulfill({ json: { id, operation, status: 'CONFIRMED' } });
    }
    if (headers['x-tenant-id'] !== actor.tenant ||
      headers['x-campus-id'] !== actor.campus) return invalid();
    function answer(op: OperationName, value: unknown) {
      const definition = ops[op];
      if (!actor?.permissions.includes(definition.permission) || definition.method !== req.method()) return invalid();
      if (req.method() === 'POST') {
        if (!headers['idempotency-key'] || headers['x-csrf-token'] !== csrf) return invalid();
        commands.push(op);
        committed.set(headers['idempotency-key'], { op, grant: actor.grantId });
      }
      return route.fulfill({ headers: { 'x-correlation-id': headers['x-correlation-id'] }, json: definition.output.parse(value) });
    }
    const path = pathname.slice(base.length);
    switch (path) {
      case ops.getIdentitySession.path: return answer('getIdentitySession', projectEmployeeSession(session, actor));
      case ops.getHome.path: return answer('getHome', { snapshot: 'pilot', refreshAt: iso(1), items: [poll, notice, survey, gallery], actions: [] });
      case ops.getConsentChoices.path: return answer('getConsentChoices', { choices: [] });
      case ops.listParkingSessions.path: return answer('listParkingSessions', { sessions: [] });
      case ops.listCampusAlerts.path: return answer('listCampusAlerts', { alerts: [] });
      case ops.listIncidentAlerts.path: return answer('listIncidentAlerts', { alerts: [] });
      case ops.listMyFoodOrders.path: return answer('listMyFoodOrders', { items: [delivered] });
      case ops.getFoodOrder.path.replace('{id}', delivered.orderId):
        return answer('getFoodOrder', { ...delivered, lines: [{ sku: 'lunch', pricePaise: 21000, quantity: 1 }] });
      case ops.getDeliveryProgress.path.replace('{id}', delivered.orderId):
        return answer('getDeliveryProgress', { ...ops.getDeliveryProgress.example.output, state: 'DELIVERED', updatedAt: deliveredAt });
      case ops.listMyBookings.path: return answer('listMyBookings', { items: [shower, ...remaining, legacy] });
      case ops.getBooking.path.replace('{id}', legacy.bookingId):
        legacyReads++;
        return answer('getBooking', { booking: legacy });
      case ops.getBooking.path.replace('{id}', shower.bookingId): return answer('getBooking', { booking: shower });
      case ops.listMyEventRegistrations.path: return answer('listMyEventRegistrations', { items: [] });
      case ops.listExpectedVisitors.path: return answer('listExpectedVisitors', { visits: [] });
      case ops.listCampusEvents.path: return answer('listCampusEvents', { items: [event, paid] });
      case ops.listBookingSlots.path: return answer('listBookingSlots', { items: [...slots, otherRoom, ...showers] });
      case ops.listWayfindingLocations.path:
        return answer('listWayfindingLocations', { ...map, locations: [...map.locations, cafe] });
      case ops.listCampusOutlets.path: return answer('listCampusOutlets', { items: [{ outletId, name: 'Courtyard Café', version: 1, open: true }] });
      case ops.listDeliveryDestinations.path:
        return answer('listDeliveryDestinations', { destinations: [{ destinationId: 'desk-a', label: 'Tower A · Desk A' }], nextCursor: null });
      case ops.getOutletMenu.path.replace('{id}', outletId):
        return answer('getOutletMenu', { outletId, version: 1, asOf: iso(), items });
      case ops.quoteFoodCart.path.replace('{id}', outletId):
        return answer('quoteFoodCart', { ...ops.quoteFoodCart.example.output, menuVersion: 1, outletId, expiresAt: iso(1) });
      case ops.placeFoodOrder.path:
        if (req.postDataJSON().checkout !== 'SELECT_METHOD') return invalid();
        return answer('placeFoodOrder', { ...ops.placeFoodOrder.example.output, outletId, createdAt });
      case ops.listMyPaymentActivity.path:
        return actor.resource === outletId ? answer('listMyPaymentActivity', { items: [] }) : invalid();
      case ops.getPaymentBenefits.path:
        if (actor.resource !== outletId || searchParams.get('sourceId') !== 'meal-42' ||
          searchParams.get('sourceType') !== 'FOOD') return invalid();
        return answer('getPaymentBenefits', { availablePoints: 0, vouchers: [
          { ...ops.getPaymentBenefits.example.output.vouchers[0], resourceId: outletId, validFrom: iso(-1), expiresAt: iso(1) },
        ] });
      case ops.getFoodOrder.path.replace('{id}', 'meal-42'):
        return answer('getFoodOrder', { ...ops.getFoodOrder.example.output, outletId, createdAt,
          ...(!funded && { status: 'AWAITING_FUNDING', version: 1 }) });
      case ops.getFoodPickupCode.path.replace('{id}', 'meal-42'):
        return answer('getFoodPickupCode', { ...ops.getFoodPickupCode.example.output, outletId, expiresAt: iso(1) });
      case ops.listRetailListings.path: return answer('listRetailListings', { items: [listing] });
      case ops.listActiveOffers.path: return answer('listActiveOffers', { items: [offer] });
      case ops.getPublication.path.replace('{id}', gallery.id): return answer('getPublication', gallery);
      case ops.getPublication.path.replace('{id}', survey.id): return answer('getPublication', survey);
      case ops.getPublication.path.replace('{id}', poll.id): return answer('getPublication', poll);
      case ops.getPublication.path.replace('{id}', offer.id): return answer('getPublication', offer);
      case ops.submitSurveyResponse.path.replace('{id}', poll.id): return answer('submitSurveyResponse', ops.submitSurveyResponse.example.output);
      default: return invalid();
    }
  });
  const button = (name: string | RegExp) => page.getByRole('button', { name, exact: true });
  const back = () => button('Back').click();
  const dialog = page.getByRole('dialog');
  if (preview) await mkdir(preview, { recursive: true });
  async function check(name: string) {
    await dialog.waitFor();
    await dialog.getByRole('button', { name: 'Open campus pass' }).waitFor();
    await dialog.getByRole('button', { name: 'Send test SOS' }).waitFor();
    const overflow = await dialog.evaluate(node => [...node.querySelectorAll<HTMLElement>('[role="button"],[role="radio"],[role="heading"]')]
      .filter(child => child.getBoundingClientRect().width > 0 && (child.getBoundingClientRect().left < -1 ||
        child.getBoundingClientRect().right > innerWidth + 1)).map(child => child.innerText));
    assert.deepEqual(overflow, [], name + ' has off-screen content');
    if (preview) await page.screenshot({ path: join(preview, name + '.png') });
  }
  try {
    await page.goto(host + '/customer');
    await button('Food').click();
    await button(/View menu for/).waitFor();
    await button('Reorder').waitFor();
    await check('food');
    await button('Reorder').click();
    await button('Review order · ₹200').waitFor();
    assert.equal(await page.getByText('Filter coffee').count(), 0);
    assert.deepEqual(commands, []);
    await check('reorder');
    await back();
    await button(/View order ·/).click();
    await page.getByText('Ready for handoff').waitFor();
    await page.getByText('Delivery completed').waitFor();
    await check('progress');
    await dialog.getByRole('radio', { name: '4 stars' }).click();
    await dialog.getByLabel('Add a comment (optional)').fill('Warm lunch');
    await check('rating');
    await back();
    await button(/View menu for/).click();
    await button('Add one Garden thali').click();
    await check('menu');
    const review = button(/Review order/);
    assert.equal(await review.evaluate((element, ink) => {
      const probe = document.createElement('span');
      probe.style.backgroundColor = ink;
      return getComputedStyle(element).backgroundColor === probe.style.backgroundColor;
    }, campusTheme.colors.ink), true);
    await review.click();
    await dialog.getByRole('radio', { name: /Desk delivery/ }).waitFor();
    await check('checkout');
    await button(/Simulate order/).click();
    await button('Choose payment and benefits').click();
    await dialog.getByRole('radio', { name: /20% off/ }).click();
    await dialog.getByText('₹160', { exact: true }).waitFor();
    await check('benefit-preview');
    assert.deepEqual(commands, ['quoteFoodCart', 'placeFoodOrder']);
    // Simulate the service reporting a new order state on the next authoritative
    // read. Previewing a voucher must not start an attempt or claim success.
    funded = true;
    await button('Back to order').click();
    await button('Show pickup code').click();
    await page.getByText('002156').waitFor();
    await check('pickup');
    await button('Get help').waitFor();
    await button('Directions to outlet').click();
    await button('To, Courtyard café').waitFor();
    await check('directions');
    await back();
    await button('Show pickup code').waitFor();
    assert.equal(await page.getByText('002156').count(), 0);
    await back();
    await back();
    await button('Book').click();
    await button(/Review booking for Badminton/).waitFor();
    await check('courts');
    await button('Rooms').click();
    await dialog.getByRole('checkbox', { name: 'Step-free' }).click();
    await button(/Review booking for Gulmohar/).waitFor();
    assert.equal(await button(/Review booking for Jacaranda/).count(), 0);
    await check('rooms');
    await button('Classes').click();
    await check('wellness');
    await button('Showers').click();
    await button('18:15').click();
    await dialog.getByRole('radio', { name: 'Standard shower' }).click();
    await dialog.getByRole('radio', { name: 'Step-free shower' }).click();
    await button('Review 18:15 – 18:30').waitFor();
    await check('showers');
    await button('Lockers').click();
    await button(/Review booking for Locker/).waitFor();
    await page.getByText('Standard', { exact: true }).waitFor();
    await check('locker');
    await button('Courts').click();
    await button(/Review booking for Badminton/).click();
    await check('reserve');
    await back();
    await button(/^My bookings,/).click();
    await button(/View booking · Step-free shower/).click();
    await page.getByText('Still confirmed').waitFor();
    await check('remaining');
    await back();
    await button(/View booking · Magnolia/).click();
    await button('View in previous booking system').click();
    await dialog.getByText('Original reference').waitFor();
    assert.equal(legacyReads, 2);
    await dialog.getByText(legacy.bookingId, { exact: true }).waitFor();
    await button('Ask for help with this booking').waitFor();
    assert.equal(await button('Cancel booking').count(), 0);
    await check('legacy');
    await back();
    await button('View in previous booking system').waitFor();
    await back();
    await back();
    await back();
    await page.getByRole('tab', { name: 'Campus' }).click();
    await button('Events & community').click();
    await button(/^Events,/).click();
    await button(/Review registration for Courtyard Sessions/).waitFor();
    await check('events');
    await button(/Review registration for Courtyard jazz/).click();
    await button('Hold ticket · ₹150').waitFor();
    await check('paid-ticket');
    await back();
    await button(/Review registration for Courtyard Sessions/).click();
    await check('ticket');
    await back();
    await back();
    await button(/^Community,/).click();
    await button(/Open poll/).waitFor();
    await check('community');
    await button('Read more · Courtyard preview').click();
    await button('View photo 3, Filter coffee').click();
    await page.getByText('Photo 3 of 3').waitFor();
    await check('gallery');
    await back();
    await button(/Take survey/).click();
    await dialog.getByRole('radio', { name: 'A guided walk' }).click();
    await button('Next question').click();
    await dialog.getByRole('radio', { name: 'The indoor lounge' }).click();
    await check('survey');
    await page.keyboard.press('Escape');
    await dialog.getByRole('radio', { name: 'A guided walk', checked: true }).waitFor();
    await button('Leave survey').click();
    await check('discard');
    await button('Continue survey').click();
    await button('Next question').click();
    await dialog.getByRole('radio', { name: 'The indoor lounge', checked: true }).waitFor();
    await button('Leave survey').click();
    await button('Discard answers').click();
    assert.deepEqual(commands, ['quoteFoodCart', 'placeFoodOrder']);
    await button(/Open poll/).click();
    await dialog.getByRole('radio', { name: 'Board games' }).click();
    await check('vote');
    await button('Submit vote').click();
    await page.getByText('Vote recorded').waitFor();
    await back();
    await back();
    await button('Food & shops').click();
    await button(/^Shops & offers,/).click();
    await button(/View offer/).waitFor();
    await check('retail');
    await page.setViewportSize({ width: 320, height: 660 });
    await button('Pop-ups').click();
    await page.getByText('No pop-ups today').waitFor();
    await check('empty');
    await button('Offers').click();
    await button(/View offer/).click();
    await page.getByText('One drink per visit.').waitFor();
    await check('offer');
    assert.deepEqual(commands, ['quoteFoodCart', 'placeFoodOrder', 'submitSurveyResponse']);
    assert.deepEqual(errors, []);
  } catch (error) {
    t.diagnostic(JSON.stringify({ commands, errors, page: (await page.locator('body').innerText()).slice(0, 550) }));
    throw error;
  }
});
