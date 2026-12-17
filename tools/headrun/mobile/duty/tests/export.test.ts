/// <reference path="../../../portals/visitor/qrcode.d.ts" />
// Run after tools/headrun/export/build.mjs. Exercise the actual Expo bundles
// with isolated synthetic responses, without an external network or profile.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { operations, type Authority, type OperationName } from '@rmz/contracts';
import { chromium, type Browser, type Page } from 'playwright';
import { create } from 'qrcode';
import { campusTheme } from '../../../../../packages/design-tokens/src/campus_theme';
import type { OperationalApp } from '../../../../../packages/mobile-auth-session/src/index';
import { hasRelief, roles, type BrowserRole } from '../adapter';

const site = '.local/waves/headrun/site';
const origin = 'https://pilot.invalid';
const grants: Record<BrowserRole, [string, ...OperationName[]]> = {
  runner: ['outlet-a', 'listDeliveryJobs'],
  guard: ['gate-a', 'listGateExceptions', 'getPatrolRound', 'recordPatrolCheckpoint', 'getAccessOperationStatus'],
  facilities: ['tower-a', 'listServiceRequests', 'getServiceRequest'],
  parking: ['parking-a', 'getParkingAvailability', 'identifyParkingVehicle'],
  valet: ['parking-a', 'getParkingAvailability', 'identifyParkingVehicle', 'listValetRequests'],
  reception: ['desk-a', 'listExpectedVisitors'],
  'lobby-manager': ['tower-a', 'listServiceRequests', 'listTowerBookings'],
};
const scenarios: [OperationalApp, BrowserRole, string, string, string, string?][] = [
  ['delivery-runner', 'runner', 'Sign in', 'No pickups waiting', 'Hand over shift'],
  ['facilities', 'facilities', 'Sign in for duty', 'No open repairs', 'Hand over'],
  ['front-office', 'reception', 'Sign in', 'No expected visitors today.', 'End shift'],
  ['front-office', 'lobby-manager', 'Sign in', 'No confirmed bookings.', 'End shift', 'Lobby manager'],
  ['parking-valet', 'parking', 'Verify duty', 'Fixed bays used', 'Lock & hand over'],
  ['parking-valet', 'valet', 'Verify duty', 'Fixed bays used', 'Lock & hand over', 'Valet'],
  ['security', 'guard', 'Sign in for shift', '1 entry today', 'Hand over'],
];
let browser: Browser;
before(async () => { browser = await chromium.launch({ headless: true }); });
after(async () => { await browser.close(); });

function grantFor(role: BrowserRole, sessionId: string, relief = false, extra: OperationName[] = []): Authority {
  const [resource, ...actions] = grants[role];
  const profile = role + (relief ? '-b' : '');
  return {
    role, tenant: 'headrun', campus: 'headrun-pilot', resource, sessionId,
    principal: 'pilot-' + profile, grantId: 'grant-' + profile, grantVersion: 1,
    permissions: [...actions, ...extra].map(operation => operations[operation].permission), shiftId: 'shift-' + profile,
  };
}

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const visible = (page: Page, label: string) => page.getByText(label, { exact: true }).first().waitFor();
const rgb = (hex: string) => 'rgb(' + hex.slice(1).match(/../g)!.map(pair => parseInt(pair, 16)).join(', ') + ')';

type Exercise = {
  relief?: boolean;
  permissions: OperationName[];
  serve(path: string, body?: unknown): unknown;
};
async function pilot(app: OperationalApp, role: BrowserRole, timed = false, exercise?: Exercise) {
  const narrow = role === 'valet' || role === 'lobby-manager';
  const context = await browser.newContext({
    serviceWorkers: 'block', reducedMotion: narrow ? 'reduce' : 'no-preference',
    viewport: narrow ? { width: 360, height: 740 } : { width: 1024, height: 820 },
  });
  const page = await context.newPage();
  if (timed) await page.clock.install();
  page.setDefaultTimeout(20_000);
  const state = {
    loggedOut: false, failLogout: false, wrongCampus: false, revoked: false, lastOperation: '',
    result: 'reply' as 'reply' | 'lost' | 'missing',
    lookups: 0, writes: 0, reads: 0, logouts: 0, sessionId: randomUUID(), errors: [] as string[],
  };
  const csrf = randomUUID();
  const expiresAt = new Date(Date.now() + 600_000).toISOString();
  page.on('pageerror', error => state.errors.push(error.message));
  await page.context().route('**/*', async route => {
    try {
      const request = route.request();
      const url = new URL(request.url());
      assert.equal(url.origin, origin);
      const path = url.pathname.replace(/\/$/, '');
      const headers = request.headers();
      if (request.method() === 'POST') assert.equal((await request.allHeaders()).origin, origin);
      if (path === '/' + app || path.startsWith('/' + app + '/')) {
        if (state.loggedOut && path === '/' + app) return route.fulfill({ contentType: 'text/html', body: 'Signed out' });
        const file = path === '/' + app ? 'index.html' : path.slice(app.length + 2);
        return route.fulfill({ path: join(site, app, file) });
      }
      if (path === '/_pilot/' + app + '/context') {
        const authorities = roles[app].flatMap(value => {
          const permissions = role === value ? exercise?.permissions : undefined;
          return (hasRelief(value) ? [false, true] : [false]).map(b =>
            grantFor(value, state.sessionId, b, permissions));
        });
        if (state.wrongCampus) authorities[0].campus = 'other-campus';
        return route.fulfill({ headers: { 'x-csrf-token': csrf }, json: {
          portal: app, sessionId: state.sessionId, authorities, expiresAt,
        } });
      }
      assert.equal(headers['x-rmz-session-id'], state.sessionId);
      if (path === '/_auth/' + app + '/logout') {
        state.logouts++;
        assert.equal(request.method(), 'POST');
        assert.deepEqual(request.postDataJSON(), {});
        if (state.failLogout) return route.fulfill({ status: 503 });
        state.loggedOut = true;
        return route.fulfill({ json: { ok: true } });
      }
      assert.equal(headers['x-rmz-grant-id'], 'grant-' + role + (exercise?.relief ? '-b' : ''));
      assert.equal(headers['x-tenant-id'], 'headrun');
      assert.equal(headers['x-campus-id'], 'headrun-pilot');
      assert.equal(headers.authorization, undefined);
      assert.ok(path.startsWith('/_pilot/' + app + '/api/v1/'));
      if (state.revoked) return route.fulfill({ status: 401 });
      const endpoint = path.slice(('/_pilot/' + app).length);
      const ok = (json: unknown) => route.fulfill({ json, headers: { 'x-correlation-id': headers['x-correlation-id'] } });
      if (request.method() === 'POST') {
        assert.equal(headers['x-csrf-token'], csrf);
        state.writes++;
        state.lastOperation = headers['idempotency-key'];
        assert.match(state.lastOperation, /^[\da-f-]{36}$/);
        const response = exercise?.serve(endpoint, request.postDataJSON());
        if (response !== undefined) return ok(response);
        if (endpoint === operations.identifyParkingVehicle.path) {
          assert.deepEqual(request.postDataJSON(), { proof: { method: 'PLATE', observationId: 'entry-c' } });
          return ok(operations.identifyParkingVehicle.example.output);
        }
        assert.equal(endpoint, operations.recordPatrolCheckpoint.path);
        assert.deepEqual(request.postDataJSON(), {
          roundId: 'patrol-a', checkpointId: 'north-a', proofId: 'pilot-north-a', expectedVersion: 1,
        });
        if (state.result !== 'reply') return route.abort('failed');
        return ok({ ...operations.recordPatrolCheckpoint.example.output, roundId: 'patrol-a' });
      }
      state.reads++;
      const response = exercise?.serve(endpoint);
      if (response !== undefined) return ok(response);
      switch (endpoint) {
        case operations.listDeliveryJobs.path: return ok({ items: [] });
        case operations.listServiceRequests.path: return ok({ requests: [], nextCursor: null });
        case operations.listExpectedVisitors.path: return ok({ visits: [] });
        case operations.listTowerBookings.path.replace('{id}', 'tower-a'): return ok({ items: [] });
        case operations.getParkingAvailability.path: return ok(operations.getParkingAvailability.example.output);
        case operations.listValetRequests.path: return ok({ requests: [] });
        case operations.listGateExceptions.path.replace('{id}', 'gate-a'): return ok(operations.listGateExceptions.example.output);
        case operations.getPatrolRound.path.replace('{id}', 'patrol-a'):
          return ok({ ...operations.getPatrolRound.example.output, roundId: 'patrol-a', remainingCheckpointIds: ['north-a'] });
        case operations.getAccessOperationStatus.path.replace('{id}', state.lastOperation):
          state.lookups++;
          if (state.result === 'missing') return ok({ operationId: state.lastOperation, status: 'REVIEW', version: 0 });
          return ok({ ...operations.getAccessOperationStatus.example.output, operationId: state.lastOperation, resultId: 'patrol-a' });
        default: throw new Error('Unexpected test endpoint ' + endpoint);
      }
    } catch (error) {
      state.errors.push(String(error));
      return route.abort();
    }
  });
  await page.goto(origin + '/' + app);
  return { page, state };
}

for (const [app, role, enter, ready, lock, choice] of scenarios) {
  test(app + ' binds the ' + role + ' grant and clears the desk on handover', async context => {
    const { page, state } = await pilot(app, role);
    context.after(async () => { await page.context().close(); assert.deepEqual(state.errors, []); });
    await page.getByText(/Headrun pilot/).waitFor();
    const pilotLabel = page.getByText('Headrun pilot', { exact: true }).first();
    assert.equal(await pilotLabel.evaluate(node => getComputedStyle(node).color), rgb(campusTheme.colors.ink));
    assert.equal(state.reads, 0);
    if (choice) {
      const selector = button(page, choice);
      await selector.press('Enter');
      const style = await selector.evaluate(node => {
        const face = getComputedStyle(node);
        const bounds = node.getBoundingClientRect();
        return { color: face.backgroundColor, height: parseFloat(face.minHeight),
          left: bounds.left, right: bounds.right, width: window.innerWidth };
      });
      assert.equal(style.color, rgb(campusTheme.actions.primary.face));
      assert.ok(style.height >= campusTheme.target.minimum);
      assert.ok(style.left >= 0 && style.right <= style.width,
        choice + ' extends outside the viewport ' + JSON.stringify(style));
    }
    await button(page, enter).click();
    await visible(page, ready);
    assert.ok(state.reads > 0);
    if (role === 'lobby-manager') {
      const original = page.viewportSize();
      assert.ok(original);
      const requests = page.getByText('No requests in this tower.', { exact: true });
      const bookings = page.getByText('No confirmed bookings.', { exact: true });
      await requests.waitFor();
      for (const viewport of [{ width: 667, height: 375 }, { width: 320, height: 568 }]) {
        await page.setViewportSize(viewport);
        await bookings.scrollIntoViewIfNeeded();
        const [first, second] = await Promise.all([requests.boundingBox(), bookings.boundingBox()]);
        const size = viewport.width + '×' + viewport.height;
        assert.ok(first && second, 'Both lobby sections must render at ' + size);
        assert.ok(second.y >= first.y + first.height, 'Bookings must follow service requests at ' + size);
        assert.ok(second.y >= 0 && second.y + second.height <= viewport.height &&
          second.x >= 0 && second.x + second.width <= viewport.width, 'Bookings must be fully in view at ' + size);
      }
      await page.setViewportSize(original);
    }
    if (role === 'parking' || role === 'valet') {
      await button(page, 'Read plate').click();
      assert.equal(await button(page, 'Entry').evaluate(node => getComputedStyle(node).backgroundColor),
        rgb(campusTheme.actions.primary.face));
      await button(page, 'Vehicle C').click();
      await visible(page, 'Vehicle ••42');
      assert.equal(state.writes, 1);
    }
    if (role === 'guard') {
      await visible(page, '1 stop remaining');
      await button(page, 'Verify stop north-a').click();
      await visible(page, 'Checkpoint recorded · Version 2');
      assert.equal(state.writes, 1);
    }
    if (role === 'runner') {
      state.failLogout = true;
      await page.evaluate(() => window.dispatchEvent(new Event('offline')));
      await button(page, 'Retry cleanup').waitFor();
      assert.equal(await page.getByText(ready).count(), 0);
      state.failLogout = false;
      await page.reload();
    } else await button(page, lock).click();
    await visible(page, 'Signed out');
    assert.equal(state.logouts, role === 'runner' ? 2 : 1);
  });
}

test('wrong campus never opens the runner queue', async context => {
  const { page, state } = await pilot('delivery-runner', 'runner');
  context.after(async () => { await page.context().close(); assert.deepEqual(state.errors, []); });
  state.wrongCampus = true;
  await button(page, 'Sign in').click();
  await visible(page, 'Session unavailable. Reload to sign in again.');
  assert.equal(state.reads, 0);
  assert.equal(await button(page, 'Hand over shift').count(), 0);
});

test('a second tab cannot take over the same browser installation', async context => {
  const { page, state } = await pilot('delivery-runner', 'runner');
  context.after(async () => { await page.context().close(); assert.deepEqual(state.errors, []); });
  await button(page, 'Sign in').waitFor();
  const duplicate = await page.context().newPage();
  await duplicate.goto(origin + '/delivery-runner');
  await duplicate.getByText(/desk is already open/).waitFor();
  assert.equal(await button(duplicate, 'Sign in').count(), 0);
  assert.equal(state.reads, 0);
});

test('a server-revoked assignment clears the active runner queue', async context => {
  const { page, state } = await pilot('delivery-runner', 'runner');
  context.after(async () => { await page.context().close(); assert.deepEqual(state.errors, []); });
  await button(page, 'Sign in').click();
  await visible(page, 'No pickups waiting');
  state.revoked = true;
  await button(page, 'Refresh queue').click();
  await visible(page, 'Signed out');
  assert.equal(state.logouts, 1);
  assert.equal(state.writes, 0);
});

test('an idle desk locks even while the server session is still valid', async context => {
  const { page, state } = await pilot('security', 'guard', true);
  context.after(async () => { await page.context().close(); assert.deepEqual(state.errors, []); });
  await button(page, 'Sign in for shift').click();
  await button(page, 'Verify stop north-a').waitFor();
  await page.clock.fastForward(301_000);
  await visible(page, 'Signed out');
  assert.equal(state.logouts, 1);
  assert.equal(state.writes, 0);
});

test('a disconnected checkpoint with no receipt stays blocked for review', async context => {
  const { page, state } = await pilot('security', 'guard');
  context.after(async () => { await page.context().close(); assert.deepEqual(state.errors, []); });
  state.result = 'missing';
  await button(page, 'Sign in for shift').click();
  await button(page, 'Verify stop north-a').click();
  await button(page, 'Refer to control room').click();
  await visible(page, 'Cannot confirm this submission. Contact the pilot administrator before repeating it.');
  assert.ok(await button(page, 'Verify stop north-a').isDisabled());
  await button(page, 'Check status').click();
  await button(page, 'Refer to control room').waitFor();
  assert.ok(state.lookups >= 2);
  assert.equal(state.writes, 1);
});

test('a lost checkpoint response survives operator cleanup and resolves without a second command', async context => {
  const { page, state } = await pilot('security', 'guard');
  context.after(async () => { await page.context().close(); assert.deepEqual(state.errors, []); });
  await button(page, 'Sign in for shift').click();
  state.result = 'lost';
  await button(page, 'Verify stop north-a').click();
  await button(page, 'Acknowledge result').waitFor();
  await button(page, 'Hand over').click();
  await visible(page, 'Signed out');
  const raw = await page.evaluate(() => new Promise<string[]>((resolve, reject) => {
    const open = indexedDB.open('rmz.command-recovery');
    open.onerror = reject;
    open.onsuccess = () => {
      const db = open.result;
      const read = db.transaction('pending').objectStore('pending').getAll();
      read.onerror = reject;
      read.onsuccess = () => {
        db.close();
        resolve(read.result.map(value => new TextDecoder().decode(value)));
      };
    };
  }));
  assert.equal(raw.length, 1);
  for (const key of ['pilot-guard', 'patrol-a', 'shift-guard', 'pilot-north-a', state.lastOperation]) {
    assert.ok(!raw[0].includes(key));
  }
  state.loggedOut = false;
  state.sessionId = randomUUID();
  await page.reload();
  await button(page, 'Sign in for shift').click();
  await button(page, 'Acknowledge result').click();
  await button(page, 'Acknowledge result').waitFor({ state: 'hidden' });
  assert.ok(state.lookups >= 2);
  assert.equal(state.writes, 1);
});

async function chooseQR(page: Page, action: string, code: string) {
  const { size, data } = create(code).modules;
  const pixels = await page.evaluate(({ size, data }) => {
    Object.defineProperty(window, 'BarcodeDetector', { configurable: true, value: undefined });
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = (size + 8) * 6;
    const context = canvas.getContext('2d')!;
    context.fillStyle = 'white';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.fillStyle = 'black';
    data.forEach((dark, i) => {
      if (dark) context.fillRect((4 + i % size) * 6, (4 + Math.floor(i / size)) * 6, 6, 6);
    });
    return canvas.toDataURL().split(',')[1];
  }, { size, data: Array.from(data) });
  const [picker] = await Promise.all([page.waitForEvent('filechooser'), button(page, action).click()]);
  await picker.setFiles({ name: 'sample.png', mimeType: 'image/png', buffer: Buffer.from(pixels, 'base64') });
}

test('an incoming receptionist accepts custody and needs a separate live employee image and collection code', async context => {
  const code = 'pilot-' + randomUUID();
  const reference = 'parcel-demo';
  let version = 2;
  const { page, state } = await pilot('front-office', 'reception', false, {
    relief: true,
    permissions: ['validateCampusPass', 'listParcels', 'collectParcel', 'acceptParcelHandover'],
    serve(path, body) {
      const parcel = { id: reference, locationId: 'desk-a', version, release: 'APPROVED',
        state: version === 4 ? 'COLLECTED' : 'HELD',
        custody: version === 2 ? { state: 'OFFERED', transferId: 'offer-a' }
          : { state: version === 4 ? 'RELEASED' : 'ACCEPTED' } };
      if (path === operations.listParcels.path) return {
        parcels: [{ ...parcel, mine: version === 3, awaitingMe: version === 2 }],
      };
      if (path.endsWith('/handover-acceptances')) {
        assert.deepEqual(body, { expectedVersion: 2, transferId: 'offer-a' });
        version++;
        return { ...parcel, version, custody: { state: 'ACCEPTED' } };
      }
      if (path === operations.validateCampusPass.path) {
        const input = operations.validateCampusPass.input.parse(body);
        assert.equal(input.readerId, 'desk-a');
        assert.equal(input.presentationRef, code);
        assert.match(input.scanId, /^parcel-parcel-demo-[a-f0-9-]{36}$/);
        return { purpose: 'RECEPTION', kind: 'EMPLOYEE', validationId: 'verified-recipient',
          version: 1, expiresAt: new Date(Date.now() + 30_000).toISOString() };
      }
      if (path.endsWith('/collections')) {
        assert.deepEqual(body, {
          recipientProofId: 'verified-recipient', pickupCode: '003311', locationId: 'desk-a', expectedVersion: 3,
        });
        version++;
        return { id: reference, version, collectionId: 'received', state: 'COLLECTED', collectedAt: new Date().toISOString() };
      }
    },
  });
  context.after(async () => { await page.context().close(); assert.deepEqual(state.errors, []); });
  await button(page, 'Reception B').click();
  await button(page, 'Sign in').click();
  await button(page, 'Parcels').click();
  await button(page, 'Accept custody').waitFor();
  assert.equal(await button(page, 'Collect').count(), 0);
  await button(page, 'Accept custody').click();
  await button(page, 'Collect').click();
  await page.getByLabel('Pickup code', { exact: true }).fill('003311');
  await chooseQR(page, 'Verify recipient and collect', 'not-a-pilot-code');
  await page.getByText(/Recipient not verified/).waitFor();
  assert.equal(state.writes, 1);
  assert.equal(await page.getByLabel('Pickup code', { exact: true }).inputValue(), '');
  await page.getByLabel('Pickup code', { exact: true }).fill('003311');
  await chooseQR(page, 'Verify recipient and collect', code);
  await visible(page, 'Collected');
  assert.equal(state.writes, 3);
  await button(page, 'End shift').click();
  await visible(page, 'Signed out');
});

test('reception checks in one selected visitor, confirms checkout and signals access changes without details', async context => {
  const code = 'pilot-' + randomUUID();
  const roster = operations.listExpectedVisitors.output.parse(operations.listExpectedVisitors.example.output);
  const visit = roster.visits[0];
  const member = visit.members[0];
  const { page, state } = await pilot('front-office', 'reception', false, {
    permissions: ['validateCampusPass', 'resolveVisitorScan', 'checkInVisitor', 'checkOutVisitor'],
    serve(path, body) {
      if (path === operations.listExpectedVisitors.path) return roster;
      if (path === operations.validateCampusPass.path) {
        const input = operations.validateCampusPass.input.parse(body);
        assert.equal(input.readerId, 'desk-a');
        assert.equal(input.presentationRef, code);
        return { validationId: 'scan-visitor', purpose: 'RECEPTION', kind: 'VISITOR',
          expiresAt: new Date(Date.now() + 30_000).toISOString(), version: 1 };
      }
      if (path.endsWith('/visitor-scans/scan-visitor')) return operations.resolveVisitorScan.example.output;
      if (path.endsWith('/' + visit.id + '/check-ins')) {
        assert.deepEqual(body, { memberId: member.memberId, validationId: 'scan-visitor', expectedVersion: 1 });
        visit.arrivalCount = 1;
        member.version = 2;
        member.state = 'ARRIVED';
        return operations.checkInVisitor.example.output;
      }
      if (path.endsWith('/' + visit.id + '/checkout')) {
        assert.deepEqual(body, { memberId: member.memberId, expectedVersion: 2 });
        member.version = 3;
        member.state = 'CHECKED_OUT';
        return operations.checkOutVisitor.example.output;
      }
    },
  });
  context.after(async () => { await page.context().close(); assert.deepEqual(state.errors, []); });
  const messages = await page.evaluateHandle(() => {
    const changes: unknown[] = [];
    const channel = new BroadcastChannel('rmz-visitor-access');
    channel.onmessage = event => changes.push(event.data);
    return { channel, changes };
  });
  await button(page, 'Sign in').click();
  await button(page, 'Scan for guest-a').waitFor();
  assert.equal(await button(page, 'Scan for guest-b').count(), 0);
  await chooseQR(page, 'Scan for guest-a', code);
  await visible(page, 'Checked in');
  await button(page, 'Check out guest-a').click();
  assert.equal(state.writes, 2);
  await button(page, 'Confirm checkout').click();
  await visible(page, 'Checked out');
  await visible(page, 'Awaiting approval');
  await page.waitForFunction(data => data.changes.length === 2, messages);
  assert.deepEqual(await messages.evaluate(({ channel, changes }) => {
    channel.close();
    return changes;
  }), ['refresh', 'refresh']);
  assert.equal(state.writes, 3);
});

test('a found item stays with the offering receptionist until a new duty accepts, verifies and records return', async context => {
  const item = operations.acceptItemCustody.output.parse(operations.acceptItemCustody.example.output);
  const claim = operations.createItemClaim.output.parse(operations.createItemClaim.example.output);
  for (const relief of [false, true]) {
    const { page, state } = await pilot('front-office', 'reception', false, {
      relief, permissions: ['listWorkplaceItems', 'listItemClaims', 'getWorkplaceItem', 'getItemClaim',
        'offerItemCustody', 'acceptItemCustody', 'reviewItemClaim', 'recordItemReturn'],
      serve(path, body) {
        if (path === operations.listWorkplaceItems.path) return {
          items: [{ ...item, mine: relief ? item.version === 4 : item.version <= 3, awaitingMe: relief && item.version === 3 }],
          nextCursor: null,
        };
        if (path === operations.listItemClaims.path) return { claims: [claim], nextCursor: null };
        if (path.endsWith('/' + item.id)) return { ...item, description: 'Blue carry bag', photoRef: 'pilot-item-photo' };
        if (path.endsWith('/' + claim.id)) return { ...claim, ownership: 'Yellow stitching inside the flap' };
        if (path.endsWith('/transfer')) {
          assert.equal(relief, false);
          assert.deepEqual(body, { expectedVersion: 2, recipientId: 'pilot-reception-b' });
          return Object.assign(item, { state: 'TRANSFER_PENDING', version: 3 });
        }
        if (path.endsWith('/accept')) {
          assert.equal(relief, true);
          assert.deepEqual(body, { expectedVersion: 3 });
          return Object.assign(item, { state: 'HELD', version: 4 });
        }
        if (path.endsWith('/review')) {
          assert.equal(item.version, 4);
          assert.deepEqual(body, { expectedVersion: 1, decision: 'VERIFY', decisionRef: 'pilot-verify-' + claim.id });
          return Object.assign(claim, { state: 'VERIFIED', version: 2 });
        }
        if (path.endsWith('/return')) {
          assert.deepEqual(body, { expectedVersion: 2, expectedItemVersion: 4, receiptRef: 'pilot-return-' + claim.id });
          Object.assign(item, { state: 'RETURNED', version: 5 });
          return Object.assign(claim, { state: 'RETURNED', version: 3 });
        }
      },
    });
    context.after(async () => { await page.context().close(); assert.deepEqual(state.errors, []); });
    if (relief) await button(page, 'Reception B').click();
    await button(page, 'Sign in').click();
    await button(page, 'Lost & found').click();
    await button(page, 'Items').click();
    await visible(page, relief ? 'Awaiting your acceptance' : 'In your custody');
    await button(page, 'View item ' + item.id).click();
    await visible(page, 'Item evidence · Simulated photo');
    if (!relief) {
      await button(page, 'Offer item to Officer B').click();
      assert.equal(state.writes, 0);
      await button(page, 'Send item handover').click();
      await visible(page, 'Handover offered. Wait for acceptance.');
      assert.equal(await button(page, 'Accept item custody').count(), 0);
    } else {
      await button(page, 'Accept item custody').click();
      await visible(page, 'Custody accepted. Keep the item at this desk.');
      await button(page, 'Back to lost & found').click();
      await button(page, 'Claims').click();
      await button(page, 'View claim ' + claim.id).click();
      await visible(page, 'Yellow stitching inside the flap');
      await button(page, 'Verify ownership').click();
      await button(page, 'Confirm · Verify ownership').click();
      await visible(page, 'Ownership verified. Record return separately.');
      assert.equal(state.writes, 2);
      await button(page, 'Record return').click();
      await button(page, 'Confirm · Record return').click();
      await visible(page, 'Return recorded. The claim is closed.');
    }
    assert.equal(state.writes, relief ? 3 : 1);
    await button(page, 'End shift').click();
    await visible(page, 'Signed out');
  }
});

test('a guard explicitly records a simulated crossing only after employee QR validation', async context => {
  const code = 'pilot-' + randomUUID();
  const { page, state } = await pilot('security', 'guard', false, {
    permissions: ['validateCampusPass', 'confirmCampusPassage'],
    serve(path, body) {
      if (path === operations.validateCampusPass.path) {
        const input = operations.validateCampusPass.input.parse(body);
        assert.equal(input.readerId, 'gate-a');
        assert.equal(input.presentationRef, code);
        return { validationId: 'validated', purpose: 'GATE', kind: 'EMPLOYEE',
          expiresAt: new Date(Date.now() + 30_000).toISOString(), version: 1 };
      }
      if (path.endsWith('/validated/passages')) {
        assert.deepEqual(body, { expectedVersion: 1, passageId: 'pilot-in-validated' });
        return { passageId: 'pilot-in-validated', readerId: 'gate-a', version: 1, purpose: 'GATE',
          occurredAt: new Date().toISOString(), direction: 'IN' };
      }
    },
  });
  context.after(async () => { await page.context().close(); assert.deepEqual(state.errors, []); });
  await button(page, 'Sign in for shift').click();
  await chooseQR(page, 'Scan campus pass', code);
  await visible(page, 'Employee pass verified');
  assert.equal(state.writes, 1);
  await button(page, 'Simulate entry').click();
  await page.getByText(/Simulated entry recorded/).waitFor();
  assert.equal(await button(page, 'Simulate exit').count(), 0);
  assert.equal(state.writes, 2);
});

test('a replacement runner sees the desk after accepting custody and completes the job once', async context => {
  let version = 1;
  const { page, state } = await pilot('delivery-runner', 'runner', false, {
    relief: true, permissions: ['getDeliveryDestination', 'acceptDeliveryTransfer', 'completeDelivery'],
    serve(path, body) {
      const job = { id: 'delivery-42', version, outletId: 'outlet-a' };
      if (path === operations.listDeliveryJobs.path) return { items: version === 3 ? [] : [
        version === 1 ? { ...job, state: 'TRANSFER_PENDING', action: 'ACCEPT_CUSTODY' }
          : { ...job, state: 'PICKED_UP', action: 'CONTINUE' },
      ] };
      if (path.endsWith('/destination')) {
        assert.ok(version >= 2);
        return { ...operations.getDeliveryDestination.example.output, ...job };
      }
      if (path.endsWith('/transfer/accept')) {
        assert.deepEqual(body, { expectedVersion: 1 });
        return { ...operations.acceptDeliveryTransfer.example.output, version: ++version };
      }
      if (path.endsWith('/delivered')) {
        assert.deepEqual(body, { expectedVersion: 2 });
        return { ...operations.completeDelivery.example.output, version: ++version };
      }
    },
  });
  context.after(async () => { await page.context().close(); assert.deepEqual(state.errors, []); });
  await button(page, 'Runner B').click();
  await button(page, 'Sign in').click();
  await button(page, 'Accept custody').waitFor();
  assert.equal(await page.getByText('Desk D-12').count(), 0);
  await button(page, 'Accept custody').click();
  await visible(page, 'Desk D-12');
  await button(page, 'Delivered').click();
  await visible(page, 'Delivery confirmed');
  assert.equal(state.writes, 2);
  await button(page, 'Hand over shift').click();
  await visible(page, 'Signed out');
});

test('a linked visitor exit needs a fresh lane reading and release keeps the original fee open', async context => {
  const vehicleId = 'vehicle-guest-late';
  const ticket = operations.openParkingSession.output.parse({
    ...operations.openParkingSession.example.output, payer: 'VISITOR', entryMethod: 'PLATE', vehicleId,
  });
  const proof = { method: 'PLATE', observationId: 'exit-guest-late-' + ticket.id };
  const { page, state } = await pilot('parking-valet', 'parking', false, {
    permissions: ['listParkingSessions', 'getParkingSession', 'requestParkingExit', 'releaseParking'],
    serve(path, body) {
      if (path === operations.listParkingSessions.path) return { sessions: [ticket] };
      if (path.endsWith('/sessions/' + ticket.id)) return ticket;
      if (path === operations.identifyParkingVehicle.path) {
        assert.deepEqual(body, { proof });
        return { ...operations.identifyParkingVehicle.example.output, vehicleId, activeSessionId: ticket.id };
      }
      if (path.endsWith('/' + ticket.id + '/exit')) {
        assert.deepEqual(body, { expectedVersion: 1, proof });
        ticket.state = 'EXIT_REQUESTED';
        ticket.version = 2;
        ticket.settlement = { state: 'PENDING', obligationId: ticket.settlement.obligationId,
          feePaise: 5000, benefitPaise: 0, cashPaise: 5000 };
        return ticket;
      }
      if (path.endsWith('/' + ticket.id + '/release')) {
        assert.deepEqual(body, { expectedVersion: 2, reason: 'PROVIDER_TIMEOUT' });
        ticket.state = 'EXITED';
        ticket.version = 4;
        ticket.exitedAt = new Date().toISOString();
        return { ...ticket, exitedAt: undefined, state: 'EXIT_AUTHORISED', version: 3 };
      }
    },
  });
  context.after(async () => { await page.context().close(); assert.deepEqual(state.errors, []); });
  await button(page, 'Verify duty').click();
  await button(page, 'View parking sessions').click();
  await button(page, 'View session ' + ticket.id).click();
  await visible(page, 'Use a fresh exit reading at the lane.');
  assert.equal(await button(page, 'Request exit and automatic fee').count(), 0);
  await button(page, 'Clear vehicle').click();
  await button(page, 'Read plate').click();
  await button(page, 'Exit').click();
  await button(page, 'Visitor · pay later').click();
  await button(page, 'Request exit and automatic fee').click();
  await visible(page, 'Payment pending. Do not collect again.');
  assert.ok(await button(page, 'Record exception and release').isDisabled());
  await button(page, 'Provider timeout').click();
  await button(page, 'Record exception and release').click();
  await visible(page, 'Departure verified · bay-1');
  await visible(page, 'Payment pending. Do not collect again.');
  await visible(page, 'Obligation ' + ticket.settlement.obligationId);
  assert.equal(state.writes, 3);
});

test('incoming valet must accept custody and report readiness before the PIN control is offered', async context => {
  const id = 'valet-bay';
  let version = 1;
  const now = new Date().toISOString();
  const { page, state } = await pilot('parking-valet', 'valet', false, {
    relief: true,
    permissions: ['getParkingSession', 'acceptValetCustody', 'markValetReady', 'returnValetVehicle'],
    serve(path, body) {
      if (path === operations.listValetRequests.path) return { requests: version > 3 ? [] : [{
        id, version, bayId: 'bay-b', task: version === 1 ? { kind: 'HANDOVER', handoverId: 'handover-b' }
          : { kind: 'RETRIEVAL', requestedAt: now },
      }] };
      if (!path.includes('/' + id)) return;
      if (path.endsWith('/acceptance')) {
        assert.deepEqual(body, { handoverId: 'handover-b', expectedVersion: 1 });
        version++;
      }
      if (path.endsWith('/ready')) {
        assert.deepEqual(body, { expectedVersion: 2 });
        version++;
      }
      if (path.endsWith('/return')) {
        assert.deepEqual(body, { expectedVersion: 3, pin: '123456' });
        version++;
      }
      return { ...operations.requestValetReturn.example.output, id, version, bayId: 'bay-b', service: {
        mode: 'VALET', custody: { state: version > 3 ? 'RETURNED' : 'REQUESTED', ...(version >= 3 && { readyAt: now }) },
      } };
    },
  });
  context.after(async () => { await page.context().close(); assert.deepEqual(state.errors, []); });
  await button(page, 'Valet B').click();
  await button(page, 'Verify duty').click();
  await button(page, 'Handover · bay-b').click();
  assert.equal(await page.getByLabel('Owner PIN', { exact: true }).count(), 0);
  await button(page, 'Accept custody').click();
  await visible(page, 'Custody accepted');
  await button(page, 'Back to requests').click();
  await button(page, 'Retrieve · bay-b').click();
  await button(page, 'Mark vehicle ready').waitFor();
  assert.equal(await page.getByLabel('Owner PIN', { exact: true }).count(), 0);
  await button(page, 'Mark vehicle ready').click();
  await page.getByLabel('Owner PIN', { exact: true }).fill('123456');
  await button(page, 'Verify PIN and return').click();
  await visible(page, 'Return confirmed');
  assert.equal(state.writes, 3);
});

test('a technician attaches approved sample evidence before one versioned repair closure', async context => {
  let closed = false;
  const id = 'repair-test';
  const { page, state } = await pilot('facilities', 'facilities', false, {
    permissions: ['closeRepair'],
    serve(path, body) {
      const job = { ...operations.updateRepairProgress.example.output, id, towerId: 'tower-a',
        state: closed ? 'CLOSED' : 'IN_PROGRESS', version: closed ? 4 : 3 };
      if (path === operations.listServiceRequests.path) return { requests: closed ? [] : [job], nextCursor: null };
      if (path === operations.getServiceRequest.path.replace('{id}', id)) return {
        ...job, assigneeId: 'pilot-facilities', progress: 'Checked lamp', details: 'Ceiling light',
        photoRef: 'pilot-request-photo', resolution: closed ? 'Replaced bulb' : null,
        ...(closed && { repairPhotoRef: 'pilot-repair-photo' }),
      };
      if (path.endsWith('/close')) {
        assert.deepEqual(body, {
          resolution: 'Replaced bulb', expectedVersion: 3, proofRef: 'pilot-repair-' + id, repairPhotoRef: 'pilot-repair-photo',
        });
        closed = true;
        return { ...job, state: 'CLOSED', version: 4 };
      }
    },
  });
  context.after(async () => { await page.context().close(); assert.deepEqual(state.errors, []); });
  await button(page, 'Sign in for duty').click();
  await page.getByRole('button', { name: /Open Light flickering/ }).click();
  await visible(page, 'Reported location · Simulated photo');
  await page.getByLabel('What did you fix?', { exact: true }).fill('Replaced bulb');
  assert.ok(await button(page, 'Close repair').isDisabled());
  await button(page, 'Attach repair proof').click();
  await visible(page, 'Repair evidence · Simulated photo');
  assert.equal(state.writes, 0);
  await button(page, 'Close repair').click();
  await visible(page, 'Repair closed');
  assert.equal(state.writes, 1);
});

for (const billing of ['PREPAID', 'METERED']) test(billing + ' EV reservations use the latest verified reading and settlement', async context => {
  const id = 'ev-test';
  const now = Date.now();
  const actions = ['START', 'INTERRUPT', 'RESUME', 'STOP'];
  let version = 1;
  const { page, state } = await pilot('parking-valet', 'parking', false, {
    permissions: ['listEvReservations', 'getEvReservation', 'reconcileEvSession'],
    serve(path, body) {
      if (path.endsWith('/reconciliation')) {
        assert.deepEqual(body, { expectedVersion: version, action: actions[version - 1] });
        version++;
      }
      const record = { ...operations.reconcileEvSession.example.output, id, version, vehicleId: 'vehicle-d', billing,
        ...(billing === 'METERED' && { settlement: version === 5
          ? { state: 'PENDING', obligationId: 'charge-meter', feePaise: 480, benefitPaise: 0, cashPaise: 480 }
          : { state: 'UNPRICED', obligationId: 'charge-meter' } }),
        slot: {
          id: 'slot-1', chargerId: 'charger-ac', version: 1, tariffId: 'tariff-ac', powerKw: 7.4,
          ...(billing === 'METERED' && { ratePaisePerKwh: 1200 }),
          connector: 'Type-2', startsAt: new Date(now - 60_000).toISOString(), endsAt: new Date(now + 600_000).toISOString(),
        },
        state: ['CONFIRMED', 'CHARGING', 'INTERRUPTED', 'CHARGING', 'COMPLETED'][version - 1],
        reading: version === 1 ? undefined : {
          providerSessionId: 'session-ac', meterId: 'meter-ac', startWh: 100, latestWh: version * 100,
          ...(billing === 'METERED' && { runningPaise: (version - 1) * 120 }),
          asOf: new Date().toISOString(),
        },
      };
      if (path === operations.listEvReservations.path) return { reservations: [record] };
      if (path.includes('/' + id)) return record;
    },
  });
  context.after(async () => { await page.context().close(); assert.deepEqual(state.errors, []); });
  await button(page, 'Verify duty').click();
  await button(page, 'Check EV charging').click();
  await button(page, 'View meter ev-test').click();
  if (billing === 'METERED') await visible(page, 'Metered · ₹12.00 per kWh');
  for (const label of ['Start charging', 'Interrupt charging', 'Resume charging', 'Stop charging']) {
    await button(page, label).click();
    if (billing === 'METERED' && label === 'Start charging') await visible(page, 'Meter charge so far ₹1.20 · Billed at stop');
  }
  await visible(page, 'vehicle-d · charger-ac · completed');
  await visible(page, 'Energy 0.400 kWh');
  if (billing === 'METERED') {
    await visible(page, 'Payment pending. Do not collect again.');
    await visible(page, 'Fee ₹4.80');
    assert.equal(await page.getByText(/Meter charge so far/).count(), 0);
  }
  assert.equal(state.writes, 4);
});
