// Run after the customer Expo export. Chromium intercepts every request locally.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { operations, type OperationName, type Output } from '@rmz/contracts';
import { chromium } from 'playwright';
import { expect } from 'playwright/test';
import { campusTheme } from '../../../../../packages/design-tokens/src/campus_theme.ts';
import { grants, projectEmployeeSession } from '../../../runtime/grants.ts';

const root = '.local/waves/headrun/site/customer';
const host = 'https://customer.invalid';
const route = '/_pilot/customer';
const path = (name: keyof typeof operations) => route + operations[name].path;
const iso = (delta = 0) => new Date(Date.now() + delta).toISOString();

test('customer export checks grants, opens services, recovers and masks the active employee', { timeout: 180_000 }, async t => {
  const manifest: { files: Record<string, unknown> } =
    JSON.parse(await readFile('.local/waves/headrun/manifests/customer.json', 'utf8'));
  const session = {
    sessionId: 'session-customer', portal: 'customer', expiresAtMs: Date.now() + 600_000, mfaVerified: false,
  };
  const authorities = grants(session).map(row => row.authority);
  const context = { ...session, authorities, expiresAt: new Date(session.expiresAtMs).toISOString() };
  const incident = { ...operations.createIncident.example.output, openedAt: iso() };
  let interrupted: string | undefined;
  let loseAlert = false;
  let location: Output<'getIncident'>['location'];
  let drill = false;
  let acknowledgedAt: string | undefined;
  let review: Output<'requestAccessReview'> | undefined;
  let reviewOperation: string | undefined;
  let reviewLookups = 0;
  function decideReview(state: 'APPROVED' | 'REJECTED') {
    assert.ok(review && review.state === 'PENDING');
    review = { ...review, state, version: review.version + 1, decidedAt: iso() };
  }
  const broadcast = { ...operations.listCampusAlerts.example.output.alerts[0], issuedAt: iso(-5_000), expiresAt: iso(180_000) };
  const credentialTypes: string[] = [];
  const seen = new Set<string>();
  const inbox = [
    { id: 'safety-note', target: 'INCIDENT', targetId: incident.incidentId, topic: 'SAFETY', title: 'Test alert update' },
    { id: 'news-note', target: 'NOTICE', targetId: 'news', topic: 'COMMUNITY', title: 'Tower A news' },
  ];
  let choice: Output<'getConsentChoices'>['choices'][number] = {
    purposeId: 'indoor-location', title: 'Indoor location', text: 'Guide you between buildings.',
    noticeVersion: 1, decision: 'UNANSWERED', version: 0,
  };
  const settings: Output<'getNotificationPreferences'> = {
    version: 1, settings: [
      { topic: 'ORDERS', channel: 'EMAIL', enabled: false, locked: false },
      { topic: 'SAFETY', channel: 'IN_APP', enabled: true, locked: true },
    ],
  };
  const paymentResources = new Set<string>();
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' });
  page.setDefaultTimeout(15_000);
  const errors: string[] = [];
  const calls: OperationName[] = [];
  let signedOut = false;
  let guest = false;
  let meal = false;
  let empty = false;
  const event = { ...operations.listCampusEvents.example.output.items[0], startsAt: iso(3_600_000),
    endsAt: iso(7_200_000), title: 'Campus open house' };
  const slot = { ...operations.listBookingSlots.example.output.items[0], startsAt: iso(10_800_000), endsAt: iso(14_400_000) };
  const visit = { ...operations.listExpectedVisitors.example.output.visits[0], startsAt: iso(600_000),
    endsAt: iso(7_800_000), groupLabel: 'Design workshop', meetingPlaceId: 'lobby-a' };
  const booking = { ...operations.confirmBooking.example.output, startsAt: iso(3_600_000), endsAt: iso(7_200_000) };
  const order = { ...operations.placeFoodOrder.example.output, outletId: 'outlet-a', createdAt: iso(), status: 'PREPARING' };
  const parking = operations.getParkingSession.output.parse(operations.getParkingSession.example.output);
  assert.equal(parking.payer, 'EMPLOYEE');
  assert.equal(parking.settlement.state, 'SETTLED');
  let showParking = false;
  let receiptReads = 0;
  let showValet = false;
  let readyAt: string | undefined;
  let entries = false;
  const valet = { ...operations.requestValetReturn.example.output, payer: 'EMPLOYEE', enteredAt: iso(-3_600_000),
    service: { mode: 'VALET', custody: { state: 'REQUESTED', requestedAt: iso() } } };
  const valetSnapshot = () => ({ ...valet, service: { ...valet.service, custody: { ...valet.service.custody, readyAt } } });
  let rejected = false;
  let invalidGrant: Partial<(typeof authorities)[number]> | undefined;
  const pending = new Map<string, { operation: OperationName; grantId: string }>();
  const navigation = await page.context().newCDPSession(page);
  await navigation.send('Page.enable');
  navigation.on('Page.frameRequestedNavigation', ({ url }) => {
    if (url.startsWith('tel:')) errors.push('Unexpected dialler navigation');
  });
  page.on('pageerror', error => { errors.push(error.message); });
  await page.route('**/*', async routing => {
    const request = routing.request();
    const { origin, pathname, searchParams } = new URL(request.url());
    const fail = async () => { errors.push('Unexpected request ' + pathname); await routing.abort(); };
    if (origin !== host) return fail();
    const headers = request.headers();
    if (pathname === '/customer' || pathname === '/customer/') {
      return signedOut ? routing.fulfill({ contentType: 'text/html', body: '<p>Signed out</p>' }) :
        routing.fulfill({ path: join(root, 'index.html') });
    }
    const asset = pathname.slice('/customer/'.length);
    if (pathname.startsWith('/customer/') && Object.hasOwn(manifest.files, asset)) {
      return routing.fulfill({ path: join(root, asset) });
    }
    if (pathname === '/favicon.ico') return routing.fulfill({ status: 204 });
    if (pathname === route + '/context') {
      const shown = invalidGrant ? authorities.map((grant, index) => index === 1 ? { ...grant, ...invalidGrant } : grant)
        : rejected ? authorities.slice(1) : authorities;
      return routing.fulfill({ json: { ...context, authorities: shown },
        headers: { 'x-csrf-token': 'synthetic-customer' } });
    }
    if (headers['x-rmz-session-id'] !== session.sessionId) return fail();
    if (pathname === '/_auth/customer/logout' && request.method() === 'POST') {
      signedOut = true;
      return routing.fulfill({ json: { ok: true } });
    }
    const actor = authorities.find(candidate => candidate.grantId === headers['x-rmz-grant-id']);
    if (!actor) return fail();
    if (pathname === route + '/outcome') {
      const id = searchParams.get('id');
      const operation = searchParams.get('operation');
      if (!id || pending.get(id)?.operation !== operation || pending.get(id)?.grantId !== actor.grantId) return fail();
      pending.delete(id);
      return routing.fulfill({ json: { id, operation, status: 'CONFIRMED' } });
    }
    const answer = (operation: keyof typeof operations, json: unknown, loseResponse = false) => {
      if (!actor.permissions.includes(operations[operation].permission) ||
        request.method() !== operations[operation].method || headers['x-tenant-id'] !== actor.tenant ||
        headers['x-campus-id'] !== actor.campus || !headers['x-correlation-id'] ||
        (request.method() === 'POST' && (!headers['idempotency-key'] || headers['x-csrf-token'] !== 'synthetic-customer'))) {
        return fail();
      }
      calls.push(operation);
      if (['markNotificationsRead', 'acknowledgeCampusAlert', 'setConsentChoice', 'updateNotificationPreferences',
        'requestIdentityPrivacy', 'requestAccessReview'].includes(operation)) {
        pending.set(headers['idempotency-key'], { operation, grantId: actor.grantId });
      }
      if (loseResponse) return routing.abort();
      return routing.fulfill({ json, headers: { 'x-correlation-id': headers['x-correlation-id'] } });
    };
    switch (pathname) {
      case path('getIdentitySession'): return answer('getIdentitySession', projectEmployeeSession(session, actor));
      case path('getMyAccessReview'):
        if (actor.resource !== 'employment-headrun' || searchParams.size) return fail();
        return answer('getMyAccessReview', { review });
      case path('requestAccessReview'): {
        if (actor.resource !== 'employment-headrun' || review?.state === 'PENDING' ||
          !operations.requestAccessReview.input.safeParse(request.postDataJSON()).success) return fail();
        const first = !review;
        reviewOperation = headers['idempotency-key'];
        review = { caseId: first ? 'review-one' : 'review-two', requestedAt: iso(), state: 'PENDING', version: 1 };
        return answer('requestAccessReview', review, first);
      }
      case path('getIdentityOperation').replace('{id}', reviewOperation ?? 'missing'):
        if (!reviewOperation || !review || actor.resource !== 'employment-headrun' ||
          pending.get(reviewOperation)?.grantId !== actor.grantId) return fail();
        return answer('getIdentityOperation', ++reviewLookups === 1 ?
          { operationId: reviewOperation, state: 'PENDING', version: 1 } :
          { operationId: reviewOperation, state: 'COMMITTED', resultRef: review.caseId, version: 1 });
      case path('getConsentChoices'): return answer('getConsentChoices', { choices: [choice] });
      case path('requestIdentityPrivacy'):
        if (request.postDataJSON().request.kind !== 'ACCESS') return fail();
        return answer('requestIdentityPrivacy', operations.requestIdentityPrivacy.example.output);
      case path('getIdentityPrivacy').replace('{id}', 'privacy-a'):
        return answer('getIdentityPrivacy', operations.getIdentityPrivacy.example.output);
      case path('setConsentChoice').replace('{id}', choice.purposeId): {
        const input = operations.setConsentChoice.input.parse({ id: choice.purposeId, ...request.postDataJSON() });
        if (input.expectedVersion !== choice.version || input.noticeVersion !== choice.noticeVersion) return fail();
        const receipt = { purposeId: input.id, decision: input.decision, noticeVersion: input.noticeVersion,
          version: choice.version + 1, recordedAt: iso() };
        choice = { ...choice, ...receipt };
        return answer('setConsentChoice', receipt);
      }
      case path('getNotificationPreferences'): {
        if (request.method() === 'GET') return answer('getNotificationPreferences', settings);
        const { expectedVersion, changes } = operations.updateNotificationPreferences.input.parse(request.postDataJSON());
        if (expectedVersion !== settings.version || changes.length !== 1 ||
          changes[0].channel !== 'EMAIL' || changes[0].topic !== 'ORDERS') return fail();
        settings.version++;
        settings.settings[0].enabled = changes[0].enabled;
        return answer('updateNotificationPreferences', settings);
      }
      case path('listActivityNotifications'):
        return answer('listActivityNotifications', { items: inbox.map(item => ({
          ...item, recordedAt: iso(-5_000), read: seen.has(item.id),
        })) });
      case path('markNotificationsRead'): {
        const input = operations.markNotificationsRead.input.parse(request.postDataJSON());
        if (input.ids.some(id => !inbox.some(row => row.id === id))) return fail();
        for (const id of input.ids) seen.add(id);
        return answer('markNotificationsRead', input);
      }
      case path('listMyPaymentActivity'):
        paymentResources.add(actor.resource);
        return answer('listMyPaymentActivity', { items: [], rewards: { availablePoints: 85, paisePerPoint: 100, vouchers: [] } });
      case path('getHome'): return answer('getHome', {
        snapshot: 'home', refreshAt: iso(60_000), actions: [], items: [{
          id: 'news', version: 1, startsAt: iso(-60_000), endsAt: iso(60_000),
          title: 'Welcome to Tower A', content: { kind: 'NEWS', body: 'Pilot campus' },
        }],
      });
      case path('issueCampusCredential'): {
        const { medium } = operations.issueCampusCredential.input.parse(request.postDataJSON());
        credentialTypes.push(medium);
        return answer('issueCampusCredential', {
          ...operations.issueCampusCredential.example.output, medium, presentationRef: 'private-pilot-reference-' + calls.length,
          expiresAt: iso(3_500),
        });
      }
      case path('listIncidentAlerts'):
        if (request.method() === 'GET') return answer('listIncidentAlerts', { alerts: interrupted ? [incident] : [] });
        if (!loseAlert) return answer('createIncident', incident);
        loseAlert = false;
        interrupted = headers['idempotency-key'];
        calls.push('createIncident');
        return routing.abort();
      case path('getAccessOperationStatus').replace('{id}', interrupted ?? 'missing'):
        if (!interrupted) return fail();
        return answer('getAccessOperationStatus', { operationId: interrupted, status: 'COMMITTED',
          resultId: incident.incidentId, version: incident.version });
      case path('getIncident').replace('{id}', incident.incidentId):
        return answer('getIncident', { ...incident, location, history: [] });
      case path('updateIncidentLocation').replace('{id}', incident.incidentId): {
        const input = operations.updateIncidentLocation.input.parse({ ...request.postDataJSON(), id: incident.incidentId });
        if (input.expectedVersion !== incident.version || !interrupted) return fail();
        location = input.location;
        incident.version++;
        return answer('updateIncidentLocation', incident);
      }
      case path('listCampusAlerts'): return answer('listCampusAlerts', {
        alerts: drill ? [{ ...broadcast, acknowledgedAt }] : [],
      });
      case path('acknowledgeCampusAlert').replace('{id}', broadcast.broadcastId):
        if (!drill || acknowledgedAt || request.postDataJSON().expectedVersion !== broadcast.version) return fail();
        acknowledgedAt = iso();
        return answer('acknowledgeCampusAlert', { id: broadcast.broadcastId, acknowledgedAt, version: broadcast.version });
      case path('listParkingSessions'): return answer('listParkingSessions', {
        sessions: showValet ? [valetSnapshot()] : showParking ? [parking] : [],
      });
      case path('getParkingAvailability'): return answer('getParkingAvailability', operations.getParkingAvailability.example.output);
      case path('listMobilityVehicles'): return answer('listMobilityVehicles', operations.listMobilityVehicles.example.output);
      case path('getParkingSession').replace('{id}', parking.id):
        receiptReads++;
        return answer('getParkingSession', parking);
      case path('getParkingSession').replace('{id}', valet.id): return answer('getParkingSession', valetSnapshot());
      case path('getValetPin').replace('{id}', valet.id):
        if (!readyAt || !showValet) return fail();
        return answer('getValetPin', { ...operations.getValetPin.example.output, id: valet.id, expiresAt: iso(60_000) });
      case path('listBookingSlots'): return answer('listBookingSlots', { items: empty ? [slot] : [] });
      case path('listMyBookings'): return answer('listMyBookings', { items: empty ? [] : [booking] });
      case path('listMyFoodOrders'): return answer('listMyFoodOrders', { items: meal ? [order] : [] });
      case path('listMyEventRegistrations'): return answer('listMyEventRegistrations', { items: [] });
      case path('listMyCampusEntries'): {
        if (!entries) return answer('listMyCampusEntries', { entries: [] });
        const older = searchParams.get('cursor') === 'earlier';
        return answer('listMyCampusEntries', { entries: [{
          ...operations.listMyCampusEntries.example.output.entries[0], readerId: 'gate-a',
          passageId: older ? 'second' : 'first', direction: older ? 'IN' : 'OUT', occurredAt: iso(older ? -5000 : -1000),
        }], nextCursor: older ? undefined : 'earlier' });
      }
      case path('listCampusOutlets'): return answer('listCampusOutlets', { items: [] });
      case path('listParcels'): return answer('listParcels', { parcels: [] });
      case path('listWayfindingLocations'):
        return answer('listWayfindingLocations', operations.listWayfindingLocations.example.output);
      case path('getIndoorRoute'): {
        const [lobby, room] = operations.listWayfindingLocations.example.output.locations;
        return answer('getIndoorRoute', { mapVersion: 4, steps: [
          { location: room, instruction: 'Follow the lift signs to reception.' },
          { location: lobby, instruction: 'You have arrived.' },
        ] });
      }
      case path('listShuttleTimetables'): return answer('listShuttleTimetables', { timetables: [], nextCursor: null });
      case path('listCampusEvents'): return answer('listCampusEvents', { items: empty ? [event] : [] });
      case path('listRetailListings'): return answer('listRetailListings', { items: [] });
      case path('listActiveOffers'): return answer('listActiveOffers', { items: [] });
      case path('reviewVisitRoster'): return answer('reviewVisitRoster', { issues: [] });
      case path('createVisit'):
        if (request.method() === 'GET') return answer('listExpectedVisitors', { visits: empty ? [] : [visit] });
        guest = true;
        pending.set(headers['idempotency-key'], { operation: 'createVisit', grantId: actor.grantId });
        calls.push('createVisit');
        // Lost acknowledgement after commit. The browser must not repeat this submission.
        return routing.abort();
      default: return fail();
    }
  });

  const button = (name: string | RegExp) => page.getByRole('button', { name, exact: true });
  const tab = (name: string) => page.getByRole('tab', { name, exact: true });
  const dialog = page.getByRole('dialog');
  const close = async () => {
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached' });
  };
  const noOverflow = async () => assert.deepEqual(await page.evaluate(() => {
    const visible = [...document.querySelectorAll<HTMLElement>('[role="button"],[role="heading"],[role="tab"],input')]
      .filter(node => node.getClientRects().length);
    return visible.filter(node => node.getBoundingClientRect().left < -1 ||
      node.getBoundingClientRect().right > innerWidth + 1).map(node => node.innerText || node.tagName);
  }), []);
  const preview = async (name: string) => {
    const destination = process.env.CUSTOMER_SYNTHETIC_PREVIEW;
    if (destination) await page.screenshot({ path: destination.replace(/\.png$/, name ? '-' + name + '.png' : '.png') });
  };
  const practiceCall = async (desk: 'reception' | 'security', prompt: string, script: RegExp, capture?: string) => {
    const trigger = button('Test call to ' + desk);
    const writes = () => calls.filter(name => operations[name].method === 'POST').length;
    const before = writes();
    await expect(button('Call ' + desk)).toHaveCount(0);
    await trigger.click();
    await page.getByText(/Practice only. No call is placed/).waitFor();
    await button(prompt).click();
    await page.getByText(script).waitFor();
    await noOverflow();
    if (capture) await preview(capture);
    await button('Try another prompt').click();
    await button(prompt).waitFor();
    await button('End test call').click();
    await page.getByText('Test call ended. Nobody was contacted.').first().waitFor();
    await expect(trigger).toBeFocused();
    await expect(page.locator('a[href^="tel:"]')).toHaveCount(0);
    assert.equal(writes(), before);
  };
  const rgb = (color: string) => 'rgb(' + color.slice(1).match(/../g)?.map(value => parseInt(value, 16)).join(', ') + ')';
  try {
    await page.goto(host + '/customer');
    await page.getByText('Welcome to Tower A', { exact: true }).waitFor();
    await noOverflow();
    await page.getByText('Design workshop', { exact: true }).waitFor();
    await page.getByText(booking.label, { exact: true }).waitFor();
    await page.getByTestId('customer-campus-photo').waitFor();
    await expect(tab('Today')).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByText('Campus pass', { exact: true })).toHaveCSS('color', rgb(campusTheme.colors.onInk));
    await expect(page.getByText('Up next', { exact: true })).toHaveCSS('color', rgb(campusTheme.colors.ink));
    await expect(page.getByText('Up next', { exact: true })).toHaveCSS('font-size', campusTheme.type.heading.fontSize + 'px');
    await expect(page.getByText('RMZ', { exact: true })).toHaveCSS('color', rgb(campusTheme.colors.ink));
    await preview('');
    await button('Review privacy choices').click();
    await button('Indoor location, No choice yet · Notice 1').waitFor();
    await preview('privacy');
    await button('Indoor location, No choice yet · Notice 1').click();
    await dialog.getByText('Guide you between buildings.').waitFor();
    await button('Accept').click();
    await dialog.getByText('Choice saved', { exact: true }).waitFor();
    await button('Back to choices').click();
    await button('Indoor location, Accepted · Notice 1').waitFor();
    await close();
    await expect(button('Review privacy choices')).toHaveCount(0);
    assert.equal(calls.filter(name => name === 'setConsentChoice').length, 1);
    await button('Show pass').click();
    const symbol = page.getByTestId('campus-pass-qr').locator('path');
    await symbol.waitFor();
    const original = await symbol.getAttribute('d');
    assert.ok(original);
    assert.doesNotMatch(await page.locator('body').innerText(), /private-pilot-reference/);
    await page.waitForResponse(response => response.url().endsWith(path('issueCampusCredential')));
    await expect(symbol).toHaveAttribute('d', /^M.+L/);
    await expect(symbol).not.toHaveAttribute('d', original);
    await preview('pass');
    await button('Directions to reception').click();
    await button('To, East lobby').waitFor();
    assert.equal(await page.getByTestId('campus-pass-qr').count(), 0);
    await button('Back').click();
    await symbol.waitFor();
    await button('Other pass formats').click();
    await dialog.getByText(/Simulation only/).waitFor();
    for (const [label, medium] of [['NFC', 'NFC'], ['Apple Wallet', 'APPLE_WALLET'], ['Google Wallet', 'GOOGLE_WALLET']]) {
      await button('Test ' + label).click();
      await dialog.getByText(new RegExp(label + ' · Test reference issued')).waitFor();
      assert.equal(credentialTypes.at(-1), medium);
      assert.equal(await page.getByTestId('campus-pass-qr').count(), 0);
      assert.doesNotMatch(await page.locator('body').innerText(), /private-pilot-reference/);
    }
    await preview('formats');
    await button('Use rotating QR').click();
    await symbol.waitFor();
    assert.equal(credentialTypes.at(-1), 'ROTATING_QR');
    await button('Access history').click();
    await dialog.getByText(/No passages recorded/).waitFor();
    assert.equal(await page.getByTestId('campus-pass-qr').count(), 0);
    await button('Back').click();
    await symbol.waitFor();
    await close();
    assert.equal(await page.getByTestId('campus-pass-qr').count(), 0);
    assert.equal(await button('Show pass').evaluate(node => node === document.activeElement), true);

    await button('Send test SOS').click();
    await page.getByText('Waiting for acknowledgement').waitFor();
    await preview('sos');
    await practiceCall('security', 'Share a landmark', /ground floor by the lifts/, 'security-call');
    await page.getByLabel('Pilot landmark', { exact: true }).fill('Sample lobby');
    await button('Open pilot help desk').click();
    await dialog.getByText(/Contact the lobby/).waitFor();
    await button('Back').click();
    await expect(page.getByLabel('Pilot landmark', { exact: true })).toHaveValue('Sample lobby');
    await button('Open campus pass').click();
    await symbol.waitFor();
    await page.keyboard.press('Escape');
    await expect(page.getByLabel('Pilot landmark', { exact: true })).toHaveValue('Sample lobby');
    await close();
    assert.equal(calls.filter(name => name === 'createIncident').length, 1);
    for (const [label, operation] of [['Map', 'listWayfindingLocations'], ['Book', 'listBookingSlots'],
      ['Food', 'listCampusOutlets']] as const) {
      await Promise.all([page.waitForResponse(response => response.url().split('?')[0].endsWith(path(operation))),
        button(label).click()]);
      await close();
    }
    await button('Invite').click();
    await button('Import CSV').click();
    const [chooser] = await Promise.all([page.waitForEvent('filechooser'), button('Upload CSV file').click()]);
    await chooser.setFiles({ name: 'sample.csv', mimeType: 'text/csv',
      buffer: Buffer.from('email,channel\nguest-001@example.invalid,Email') });
    await dialog.getByText('1 guest ready', { exact: true }).waitFor();
    await noOverflow();
    await preview('csv');
    await button('Cancel import').click();
    assert.equal(calls.includes('reviewVisitRoster'), false);
    assert.equal(calls.includes('createVisit'), false);
    await button('Review invitation').click();
    await button('Create invitation').click();
    await page.getByText(/Confirmation is pending/).waitFor();
    await close();
    assert.equal(guest, true);
    await page.reload();
    await tab('Activity').click();
    await page.getByText('Design workshop', { exact: true }).waitFor();
    await preview('activity');
    await button(/Design workshop/).click();
    await dialog.getByText('Design workshop', { exact: true }).waitFor();
    await button('Directions to reception').click();
    await button('To, East lobby').waitFor();
    await button('Back').click();
    await dialog.getByText('Design workshop', { exact: true }).waitFor();
    await close();
    await tab('Past').click();
    await page.getByText('No past activity', { exact: true }).waitFor();
    await tab('Upcoming').click();
    await button('Check pending requests').click();
    await page.getByText(/server has recorded an outcome/).waitFor();
    assert.equal(pending.size, 0);
    assert.equal(calls.filter(operation => operation === 'createVisit').length, 1);
    // Simulate a second session's lost SOS response. Preparing a location must not
    // submit anything until an authoritative lookup returns the original incident.
    loseAlert = true;
    await button('Send test SOS').click();
    await dialog.getByText('Test SOS unconfirmed').waitFor();
    await preview('sos-unconfirmed');
    await page.getByLabel('Pilot landmark', { exact: true }).fill('Sample lobby');
    await page.getByLabel('Floor (optional)').fill('L2');
    await practiceCall('security', 'My alert is unconfirmed', /I can’t confirm my alert/);
    await expect(page.getByLabel('Floor (optional)')).toHaveValue('L2');
    assert.equal(calls.includes('updateIncidentLocation'), false);
    await button('Check alert').click();
    await dialog.getByText('Waiting for acknowledgement').waitFor();
    await expect(page.getByLabel('Pilot landmark', { exact: true })).toHaveValue('Sample lobby');
    assert.equal(calls.filter(name => name === 'getAccessOperationStatus').length, 1);
    assert.equal(calls.filter(name => name === 'createIncident').length, 2);
    await button('Update landmark').click();
    await dialog.getByText('Pilot location updated.').waitFor();
    await dialog.getByText('Sample lobby · L2').waitFor();
    await close();
    await button('Test SOS status').click();
    await button(/^Waiting for acknowledgement,/).click();
    await dialog.getByText('Sample lobby · L2').waitFor();
    await button('Back').click();
    await dialog.getByText('Open test alerts').waitFor();
    await close();
    assert.equal(calls.filter(name => name === 'createIncident').length, 2);
    empty = true;
    await tab('Today').click();
    await button(/Campus open house, .*Campus event/).waitFor();
    await button(/Available to book/).waitFor();
    await preview('new-employee');
    await tab('Activity').click();
    await page.getByText('Your schedule is open', { exact: true }).waitFor();
    assert.equal(await page.getByText('Campus open house', { exact: true }).count(), 0);
    empty = false;
    meal = true;
    await tab('Today').click();
    await button('Track order').waitFor();
    await page.getByText('Being prepared', { exact: true }).waitFor();
    await preview('lunch');
    meal = false;
    showValet = true;
    await button('Refresh today').click();
    await button(/^Valet return requested, .*Pilot estimate/).waitFor();
    readyAt = iso();
    await button(/^Car is ready,/).click();
    await button('Show return PIN').waitFor();
    await preview('valet');
    assert.equal(calls.includes('getValetPin'), false);
    await button('Show return PIN').click();
    await button('Hide return PIN').waitFor();
    await button('Open campus pass').click();
    await symbol.waitFor();
    await expect(page.getByText(operations.getValetPin.example.output.pin, { exact: true })).toHaveCount(0);
    await button('Close campus pass').click();
    await button('Show return PIN').waitFor();
    assert.equal(calls.filter(name => name === 'getValetPin').length, 1);
    showValet = false;
    await button('Back').click();
    await dialog.getByText('No parking sessions yet').waitFor();
    await close();
    await tab('Campus').click();
    await page.getByTestId('customer-map-photo').waitFor();
    await preview('campus');
    await button('Travel & parking').click();
    await Promise.all([page.waitForResponse(response => response.url().split('?')[0].endsWith(path('listParkingSessions'))),
      button(/^Parking & EV,/).click()]);
    await dialog.getByText('No parking sessions yet').waitFor();
    assert.equal(await button('View receipt').count(), 0);
    showParking = true;
    await button('Refresh parking').click();
    await button('View receipt').click();
    await dialog.getByText('Settled', { exact: true }).waitFor();
    await preview('receipt');
    assert.equal(receiptReads, 1);
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      button('Download receipt').click(),
    ]);
    assert.equal(await download.failure(), null);
    assert.equal(download.suggestedFilename(), 'parking-receipt.txt');
    assert.ok(download.url().startsWith('blob:' + host + '/'));
    const receipt = await readFile(await download.path(), 'utf8');
    // Check the actual bytes independently of the app's receipt formatter.
    // An exact six-line allowlist catches unlabelled personal fields as well.
    assert.doesNotMatch(receipt, /plate|vehicle|employee|payer|name|email|@|phone|contact|address|principal|session|CAMPUS_PASS|park-1|due-1|bay-1|B1/i);
    const lines = receipt.split('\n');
    assert.deepEqual(lines.slice(0, 2), ['Parking receipt', 'receipt-1']);
    assert.match(lines[2], /^Entry  5 Jan · 8:40\sam IST$/i);
    assert.deepEqual(lines.slice(3), ['Fee  ₹50', 'Benefit  ₹10', 'Total paid  ₹40']);
    await download.delete();
    await button('Done').click();
    await button('Refresh parking').waitFor();
    await close();
    await page.setViewportSize({ width: 320, height: 610 });
    await noOverflow();
    const find = page.getByLabel('Find a place or service', { exact: true });
    for (const [link, copy] of [
      ['Directions', /Choose a landmark/],
      ['Shuttles', /No upcoming departures/],
      ['Parcels', /No parcels yet/],
      ['Repairs', /Use sample details only/],
      ['Help desk', /Contact the lobby/],
      ['Lost & found', /Use sample details only/],
      ['Events', /No upcoming events/],
      ['Community', /Welcome to Tower A/],
      ['Shops & offers', /No shops to show/],
      ['Notifications', /No active alerts/],
    ] as const) {
      await find.fill(link);
      await button(new RegExp('^' + link + ',')).click();
      await dialog.getByText(copy).waitFor();
      await noOverflow();
      await close();
    }
    await button('Clear search').click();
    drill = true;
    await button('Notifications').click();
    await button('Acknowledge drill').waitFor();
    await preview('drill');
    await button(/^Test alert update,/).click();
    await dialog.getByText('Sample lobby · L2').waitFor();
    await button('Back').click();
    await expect(button(/^Test alert update,.* · Read$/)).toHaveCount(1);
    assert.equal(calls.filter(name => name === 'createIncident').length, 2);
    await button('Mark all as read').click();
    await button('Unread').click();
    await dialog.getByText('You’re all caught up.').waitFor();
    assert.equal(acknowledgedAt, undefined);
    assert.equal(seen.size, 2);
    await button('Acknowledge drill').click();
    await dialog.getByText(/^Drill acknowledged/).waitFor();
    await button('Refresh alerts').click();
    await dialog.getByText(/^Drill acknowledged/).waitFor();
    assert.equal(calls.filter(name => name === 'acknowledgeCampusAlert').length, 1);
    await button('Alert settings').click();
    await button('Safety, Required').click();
    await expect(page.getByRole('switch', { name: 'Safety, In app' })).toBeDisabled();
    await button('All topics').click();
    await button(/^Order updates,/).click();
    await page.getByRole('switch', { name: 'Order updates, Email' }).click();
    await button('Save changes').click();
    await dialog.getByText('Alert settings saved').waitFor();
    await preview('settings');
    await button('All topics').click();
    await button('Order updates, Email').waitFor();
    await button('Back').click();
    await dialog.getByText(/^Drill acknowledged/).waitFor();
    await noOverflow();
    await close();
    drill = false;
    await button('Open campus pass').click();
    await page.getByTestId('campus-pass-qr').waitFor();
    await page.context().setOffline(true);
    await page.getByText(/You’re offline/).waitFor();
    await page.getByText('For entry help, visit reception.').waitFor();
    await button('Try again').click();
    await page.getByText(/Still offline/).waitFor();
    await page.getByText(/no verified reception number/).waitFor();
    assert.equal(await page.locator('a[href^="tel:"]').count(), 0);
    await preview('offline');
    await page.setViewportSize({ width: 320, height: 610 });
    await practiceCall('reception', 'My pass is offline', /Where can I go for an in-person identity check/, 'reception-call');
    await practiceCall('security', 'Share a landmark', /ground floor by the lifts/);
    await button('Test call to reception').click();
    assert.equal(await page.getByTestId('employee-display').count(), 0);
    assert.doesNotMatch(await page.locator('body').innerText(), /Design workshop|Pilot visitor|Tower A|private-pilot-reference/);
    assert.equal(await page.getByTestId('campus-pass-qr').count(), 0);
    rejected = true;
    await page.context().setOffline(false);
    await page.getByText(/session is locked/).waitFor();
    await expect(page.getByText('What would you say?')).toHaveCount(0);
    await expect(button('Request employer review')).toHaveCount(0);
    await page.getByText('For entry help, visit reception.').waitFor();
    assert.equal(await page.getByTestId('employee-display').count(), 0);
    assert.doesNotMatch(await page.locator('body').innerText(), /Design workshop|Pilot visitor|Tower A|private-pilot-reference/);
    assert.equal(await tab('Today').count(), 0);
    rejected = false;
    for (const invalid of [
      { principal: 'other-employee' }, { tenant: 'other-tenant' }, { campus: 'other-campus' },
      { role: 'guard' }, { resource: 'other-tower' }, { sessionId: 'other-session' },
    ] as const) {
      invalidGrant = invalid;
      await page.reload();
      await page.getByText(/session is locked|couldn’t verify your employee session/).waitFor();
      assert.equal(await page.getByTestId('employee-display').count(), 0);
      assert.equal(await page.getByTestId('campus-pass-qr').count(), 0);
      assert.doesNotMatch(await page.locator('body').innerText(), /Design workshop|Sample lobby|private-pilot-reference/);
    }
    invalidGrant = undefined;
    rejected = true;
    await page.reload();
    await page.getByText(/session is locked/).waitFor();
    rejected = false;
    await page.setViewportSize({ width: 1200, height: 800 });
    await button('Check access').click();
    await tab('Me').click();
    await page.getByText('Eligible to request a pilot QR').waitFor();
    await button(/^Upcoming visit,/).waitFor();
    await preview('profile');
    await button(/^Access review,/).click();
    await dialog.getByText('Employee access active').waitFor();
    await dialog.getByText('Verification level 2').waitFor();
    await dialog.getByText('No employer review requested.').waitFor();
    await preview('membership');
    const checks = calls.filter(name => name === 'getIdentitySession').length;
    await button('Check status').click();
    await expect.poll(() => calls.filter(name => name === 'getIdentitySession').length).toBe(checks + 1);
    await dialog.getByText('Employee access active').waitFor();
    await button('Contact the help desk').waitFor();
    await button('Request employer review').click();
    await dialog.getByText('Review request unconfirmed').waitFor();
    await button('Check original request').click();
    await expect.poll(() => reviewLookups).toBe(1);
    await button('Check original request').waitFor();
    await expect(button('Request employer review')).toHaveCount(0);
    assert.equal(pending.size, 1);
    // Rebuild the opaque reference under fresh authority. Checking the case
    // after a restart must never submit a replacement or change pass rights.
    await page.reload();
    await tab('Me').click();
    await button(/^Access review,/).click();
    await button('Check original request').click();
    await dialog.getByText('Waiting for administrator review').waitFor();
    await dialog.getByText('Reference review-one').waitFor();
    assert.equal(pending.size, 0);
    assert.equal(reviewLookups, 2);
    assert.equal(calls.filter(name => name === 'requestAccessReview').length, 1);
    await expect(button('Request another review')).toHaveCount(0);
    await preview('review-pending');
    decideReview('REJECTED');
    await button('Refresh review').click();
    await dialog.getByText('Review declined').waitFor();
    await dialog.getByText('Employee access active').waitFor();
    await button('Request another review').click();
    await dialog.getByText('Reference review-two').waitFor();
    await dialog.getByText('Waiting for administrator review').waitFor();
    decideReview('APPROVED');
    await button('Refresh review').click();
    await dialog.getByText('Review approved').waitFor();
    await dialog.getByText('Verification level 2').waitFor();
    assert.equal(calls.filter(name => name === 'requestAccessReview').length, 2);
    await noOverflow();
    await close();
    await button('Payments & refunds').click();
    await expect(dialog.getByText('No payments yet.')).toHaveCount(4);
    await preview('payment-history');
    assert.deepEqual([...paymentResources].sort(), ['employment-headrun', 'outlet-a', 'parking-a', 'tower-a']);
    await button('Benefits & rewards').click();
    await dialog.getByText('85 points').waitFor();
    await preview('benefits');
    await button('Back').click();
    await button('Refresh payments').waitFor();
    await close();
    entries = true;
    await button('Access history').click();
    await dialog.getByText('Gate · Exit').waitFor();
    await button('Older passages').click();
    await dialog.getByText('Gate · Entry').waitFor();
    await preview('access-history');
    await button('Newer passages').click();
    await dialog.getByText('Gate · Exit').waitFor();
    await close();
    await button(/^Directions to reception,/).click();
    await button('To, East lobby').waitFor();
    await button('Get directions').click();
    await button('Start directions').click();
    await dialog.getByText('Step 1 of 2').waitFor();
    await button('Next').click();
    await dialog.getByText('End of route.').waitFor();
    await button('End directions').click();
    await button('Back').click();
    await button('To, East lobby').waitFor();
    await close();
    await button('Privacy & data').click();
    await button('Your pilot data').click();
    await dialog.getByText('Campus access', { exact: true }).waitFor();
    await button('Back to privacy').click();
    await button('Indoor location, Accepted · Notice 1').click();
    await button('Withdraw consent').click();
    await button('Keep current choice').click();
    assert.equal(calls.filter(name => name === 'setConsentChoice').length, 1);
    await button('Withdraw consent').click();
    await button('Confirm withdrawal').click();
    await dialog.getByText('Choice saved').waitFor();
    await button('Back to choices').click();
    await button('Indoor location, Withdrawn · Notice 1').waitFor();
    await button('Request my data').click();
    await button('Submit access request').click();
    await dialog.getByText('privacy-a', { exact: true }).waitFor();
    await button('Back to privacy').click();
    await close();
    await button('Privacy & data').click();
    await button('Data access, Reference privacy-a').click();
    await dialog.getByText('Completed', { exact: true }).waitFor();
    await button('Back to privacy').click();
    await close();
    assert.equal(calls.filter(name => name === 'requestIdentityPrivacy').length, 1);
    await page.setViewportSize({ width: 390, height: 844 });
    await button('Accessibility').click();
    await dialog.getByText(/Reduced motion is on/).waitFor();
    const switches = ['Larger text', 'High contrast', 'Reduce motion', 'Reduce transparency'] as const;
    for (const name of switches) {
      const setting = page.getByRole('switch', { name, exact: true });
      await expect(setting).toHaveAttribute('aria-checked', 'false');
      await setting.click();
      await expect(setting).toHaveAttribute('aria-checked', 'true');
    }
    await page.getByRole('radio', { name: '130%' }).click();
    await preview('accessibility');
    await button('Save changes').click();
    await dialog.getByText('Saved for this session.').waitFor();
    const display = page.getByTestId('employee-display');
    await expect(display).toHaveCSS('zoom', '1.3');
    await expect(display).toHaveCSS('filter', 'contrast(1.25)');
    await close();
    await tab('Today').click();
    await page.getByText(booking.label, { exact: false }).waitFor();
    assert.equal(await page.getByTestId('customer-campus-photo').count(), 0);
    await noOverflow();
    await preview('large');
    await page.setViewportSize({ width: 320, height: 610 });
    await noOverflow();
    await button('Show pass').click();
    await symbol.waitFor();
    await noOverflow();
    await close();
    await tab('Me').click();
    await button('Accessibility').click();
    await button('Reset display settings').click();
    await expect(display).toHaveCSS('zoom', '1');
    await expect(display).toHaveCSS('filter', 'none');
    await dialog.getByText(/Reduced motion is on/).waitFor();
    await close();
    await noOverflow();
    await button('Accessibility').click();
    await page.getByRole('switch', { name: 'Larger text' }).click();
    await button('Save changes').click();
    await expect(display).toHaveCSS('zoom', '1.15');
    await page.reload();
    await tab('Today').waitFor();
    await expect(display).toHaveCSS('zoom', '1');
    await tab('Me').click();
    await button('Privacy & data').click();
    await button('Check a request').waitFor();
    await expect(button('Data access, Reference privacy-a')).toHaveCount(0);
    await close();
    await button('Sign out').click();
    await page.getByText('Signed out').waitFor();
    assert.equal(signedOut, true);
    assert.equal(pending.size, 0);
    assert.deepEqual(errors, []);
  } catch (error) {
    const view = (await page.locator('body').innerText()).replace(/\b\d{6}\b/g, '[code]').slice(0, 800);
    t.diagnostic(JSON.stringify({ errors, calls, view }));
    throw error;
  }
});
