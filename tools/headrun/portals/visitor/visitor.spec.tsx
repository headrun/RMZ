// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { URL as NodeURL } from 'node:url';
import { operations, type Authority, type OperationName } from '@rmz/contracts';
import { campusTheme } from '@rmz/design-tokens';
import { create } from 'qrcode';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { createApiClient, type ApiRequest, type ApiTransport } from '../../../../packages/api-clients/src';
import type { BrowserJournal } from '../../../../packages/api-clients/src/browser-journal';
import { logoutPilot, openPilotSession, type PilotSession } from '../../client';
import { parseContext } from '../../client/context';
import VisitorPortal from '../visitor';

vi.mock('../../client', () => ({ openPilotSession: vi.fn(), logoutPilot: vi.fn() }));

let node: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  node = document.createElement('div');
  document.body.append(node);
  root = createRoot(node);
});
afterEach(async () => {
  await act(async () => root.unmount());
  node.remove();
  history.replaceState(null, '', '/visitor');
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

const mount = () => act(async () => root.render(<VisitorPortal />));
async function see(text: string) {
  const deadline = Date.now() + 2_000;
  while (!node.textContent?.includes(text) && Date.now() < deadline) {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)); });
  }
  expect(node.textContent).toContain(text);
}
function button(label: string) {
  const result = [...node.querySelectorAll('button')].find(element =>
    !element.closest('[hidden]') && (element.getAttribute('aria-label') ?? element.textContent) === label);
  if (!result) throw new Error('Missing action ' + label);
  return result;
}
const click = (label: string) => act(async () => button(label).click());
const until = Date.now() + 600_000;
const itinerary = {
  ...operations.getVisitorItinerary.example.output, startsAt: new Date(Date.now() - 60_000).toISOString(),
  endsAt: new Date(until).toISOString(), meetingPlaceId: 'room-6b',
};
const pass = {
  ...operations.issueCampusCredential.example.output, presentationRef: 'opaque-pilot-proof',
  expiresAt: new Date(until).toISOString(),
};
const invitation: NonNullable<PilotSession['visitor']> = {
  visitId: itinerary.id, memberId: itinerary.memberId, version: itinerary.version, invitationId: 'invite-1',
  entitlementId: itinerary.entitlementId, towerId: 'tower-b', grantId: 'member-grant', parentGrantId: 'member-grant',
  towerGrantId: 'tower-grant', grantActive: true, sessionActive: true, sessionExpiresAtMs: until,
  grantStartsAtMs: 1, grantEndsAtMs: until, staffedContact: 'Pilots only', campusLabel: 'Test campus',
  destinationLabel: 'Sixth floor suite', services: ['FOOD'], outletIds: ['cafe-a'],
  eligibilityVersion: 1, eligibilityExpiresAtMs: until, matchedItemId: 'item-1',
  route: operations.getIndoorRoute.example.input,
};

const rights = (...keys: OperationName[]) => keys.map(key => operations[key].permission);
const member: Authority = {
  principal: 'pilot-visitor', role: 'visitor', tenant: 'headrun', campus: 'headrun-pilot',
  resource: invitation.memberId, sessionId: 'session1', grantId: invitation.grantId, grantVersion: 1,
  permissions: rights('getVisitorItinerary', 'getOutletMenu', 'issueCampusCredential', 'createIncident', 'getIncident'),
};
const tower: Authority = {
  ...member, grantId: invitation.towerGrantId, resource: invitation.towerId, permissions: rights('getIndoorRoute',
    'listWayfindingLocations', 'getWorkplaceOperation', 'reportWorkplaceItem', 'getItemClaim', 'createItemClaim'),
};
function journal() {
  return {
    portal: { reserve: vi.fn(), acknowledge: vi.fn(), review: vi.fn() },
    reserve: vi.fn(), acknowledge: vi.fn(), pending: vi.fn(async () => undefined),
    review: vi.fn(), partner: vi.fn(), close: vi.fn(),
  } satisfies BrowserJournal;
}
function reply({ path }: ApiRequest) {
  if (path.includes('/itinerary?')) return itinerary;
  if (path.includes('/routes?')) return operations.getIndoorRoute.example.output;
  if (path.includes('/locations?')) return operations.listWayfindingLocations.example.output;
  if (path.endsWith('/menu')) return operations.getOutletMenu.example.output;
  if (path.endsWith('/passes/credentials')) return pass;
  if (path.endsWith('/incidents')) return operations.createIncident.example.output;
  if (path.endsWith('/incidents/sos1')) return operations.getIncident.example.output;
  if (path.endsWith('/items')) return { ...operations.reportWorkplaceItem.example.output, kind: 'LOST' };
  throw new Error('Unexpected visitor request');
}

function pilot(overrides: Partial<PilotSession> = {}, respond: (request: ApiRequest) => unknown = reply) {
  const stop = new AbortController();
  const primary = journal();
  const building = journal();
  const requests: { actor: Authority; request: ApiRequest }[] = [];
  const createClient = vi.fn((actor: Authority) => {
    const transport: ApiTransport = async request => {
      requests.push({ actor, request });
      return { status: 200, headers: { 'x-correlation-id': request.headers['x-correlation-id'] }, body: await respond(request) };
    };
    return createApiClient({ authority: actor, transport });
  });
  const session: PilotSession = {
    portal: 'visitor', sessionId: member.sessionId, signal: stop.signal, authorities: [tower, member],
    mfaVerified: false, expiresAt: new Date(until).toISOString(), visitor: invitation,
    createClient, close: () => stop.abort(), tenant: vi.fn(), logout: vi.fn(), revalidate: vi.fn(async () => true),
    journal: async authority => authority.grantId === member.grantId ? primary :
      authority.grantId === tower.grantId ? building : journal(),
    ...overrides,
  };
  vi.mocked(openPilotSession).mockResolvedValue(session);
  return { session, primary, building, requests, createClient };
}

it('keeps the exported landing page neutral and opens no proof or browser session during render', () => {
  const html = renderToStaticMarkup(<VisitorPortal />);
  expect(html).toContain('Checking your session');
  expect(html).not.toMatch(/Sixth floor|opaque-pilot-proof|member-grant|preview|Campus pass/);
  expect(openPilotSession).not.toHaveBeenCalled();
});

it('renders a square, high-contrast pilot pass with enlarged text and forced colours', async () => {
  pilot();
  await mount();
  await see('Sixth floor suite');
  await click('Campus pass');
  await see('For the Headrun pilot reader only');
  // Use the actual synthetic session markup. jsdom cannot resolve the CSS variables in SVG paints.
  const markup = node.innerHTML;
  await act(async () => root.render(null));
  const css = ['packages/web-ui/src/styles.css', 'apps/web/visitor/app/visitor.css']
    .map(path => readFileSync(new NodeURL('../../../../' + path, import.meta.url), 'utf8')).join('\n');
  const { chromium } = await import('playwright');
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 320, height: 844 }, reducedMotion: 'reduce' });
    await page.setContent(`<!doctype html><html lang="en"><style>${css}</style><body>${markup}</body></html>`);
    for (const forcedColors of ['none', 'active'] as const) {
      await page.emulateMedia({ forcedColors });
      const result = await page.getByRole('img', { name: /Headrun test reader/ }).evaluate((svg, colors) => {
        document.documentElement.style.fontSize = '200%';
        const box = svg.getBoundingClientRect();
        const probe = document.createElement('span');
        probe.style.forcedColorAdjust = 'none';
        document.body.append(probe);
        function matches(selector: string, color: string) {
          probe.style.color = color;
          return getComputedStyle(svg.querySelector(selector)!).fill === getComputedStyle(probe).color;
        }
        const pass = {
          ink: matches('path', colors.ink), paper: matches('rect', colors.white),
          square: box.width > 0 && box.width === box.height,
          fits: document.documentElement.scrollWidth <= window.innerWidth && box.left >= 0 && box.right <= window.innerWidth,
        };
        probe.remove();
        return pass;
      }, campusTheme.colors);
      expect(result).toEqual({ ink: true, paper: true, square: true, fits: true });
    }
  } finally {
    await browser.close();
  }
}, 30_000);

it('uses only the assigned visitor and tower despite forged link parameters, with one-tap pass and SOS', async () => {
  history.replaceState(null, '', '/visitor?visitId=another&memberId=other&outletId=unapproved');
  const { primary, building, requests } = pilot();
  await mount();
  await see('Sixth floor suite');
  expect(node.textContent).toContain('SOS runs a drill. It cannot summon emergency help.');
  expect(node.textContent).not.toMatch(/Use the outlet code for pickup|Show your campus pass if the reader needs it/);
  expect(openPilotSession).toHaveBeenCalledWith('visitor', expect.any(AbortSignal));
  expect(requests[0].actor).toBe(member);
  expect(requests[0].request.path).toBe('/api/v1/visits/visit-1/itinerary?memberId=member-a');
  expect(requests.some(({ request }) => request.method === 'POST')).toBe(false);
  await click('Campus pass');
  await see('For the Headrun pilot reader only');
  expect(node.textContent).not.toContain('Use this pass at parking');
  const qr = node.querySelector('svg[role="img"]');
  expect(qr?.getAttribute('aria-label')).toContain('Headrun test reader');
  const { size, data } = create(pass.presentationRef).modules;
  expect(qr?.getAttribute('viewBox')).toBe(`-4 -4 ${size + 8} ${size + 8}`);
  expect(qr?.querySelector('rect')?.getAttribute('fill')).toBe('var(--rmz-qr-paper)');
  expect(qr?.querySelector('path')?.getAttribute('fill')).toBe('var(--rmz-qr-ink)');
  const cells = new Uint8Array(data.length);
  for (const [, x, y] of qr!.querySelector('path')!.getAttribute('d')!.matchAll(/M(\d+) (\d+)h1v1h-1z/g)) {
    cells[Number(y) * size + Number(x)] = 1;
  }
  expect(cells).toEqual(data);
  expect(node.innerHTML).not.toContain(pass.presentationRef);
  expect(localStorage.length + sessionStorage.length).toBe(0);
  await click('Close pass');
  expect(node.querySelector('svg[role="img"]')).toBeNull();
  expect(document.activeElement).toBe(button('Campus pass'));
  await click('Get directions');
  await see('Room 6B is on the left');
  expect(requests.find(row => row.request.path.includes('/routes?'))?.actor).toBe(tower);
  await click('Parking');
  await see('Parking is unavailable for this test visit');
  await click('Food');
  await see('Lunch');
  expect(requests.find(row => row.request.path.endsWith('/menu'))?.actor).toBe(member);
  expect(node.textContent).not.toContain('Review pickup');
  await click('SOS');
  await see('Waiting for a responder');
  expect(requests.filter(row => row.request.method === 'POST').map(row => row.request.path))
    .toEqual(['/api/v1/passes/credentials', '/api/v1/incidents']);
  expect(primary.reserve).not.toHaveBeenCalled();
  expect(building.reserve).not.toHaveBeenCalled();
});

it('withholds a pass until the current itinerary and alert reads finish under that member grant', async () => {
  let finish!: () => void;
  const inFlight = new Promise<void>(resolve => { finish = resolve; });
  let reads = 0;
  const { requests } = pilot({ authorities: [tower, {
    ...member, permissions: member.permissions.concat(rights('listCampusAlerts')),
  }] }, async request => {
    if (request.path.endsWith('/campus-alerts')) {
      if (++reads > 1) await inFlight;
      return { alerts: [] };
    }
    return reply(request);
  });
  await mount();
  await see('Sixth floor suite');
  await click('Campus pass');
  expect(reads).toBe(2);
  expect(node.querySelectorAll('svg[role="img"]').length).toBe(0);
  await act(async () => finish());
  await see('For the Headrun pilot reader only');
  expect(reads).toBe(2);
  expect(requests.filter(({ request }) => request.path.includes('/itinerary?'))).toHaveLength(2);
  expect(requests.filter(({ request }) => request.path.endsWith('/credentials'))).toHaveLength(1);
});

it.each([true, false])('checks the active guest writer on arrival ticks (schedule pinned: %s)', async pinned => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  try {
    const guestId = 'guest-017';
    const { session, requests } = pilot({
      visitor: { ...invitation, guestId, state: 'EXPECTED', grantStartsAtMs: Date.parse(itinerary.startsAt),
        route: { ...operations.getIndoorRoute.example.input, toLocationId: pinned ? itinerary.meetingPlaceId : 'other' } },
      authorities: [{ ...member, principal: guestId }, { ...tower, principal: guestId }],
    });
    await mount();
    await see('Waiting for reception check-in');
    const reads = () => requests.filter(({ request }) => request.path.includes('/itinerary?')).length;
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(session.revalidate).toHaveBeenCalledTimes(1);
    expect(reads()).toBe(pinned ? 1 : 2);
    // Even a pinned schedule needs a fresh itinerary before a reader can use a pass.
    await click('Campus pass');
    await see('For the Headrun pilot reader only');
    expect(reads()).toBe(pinned ? 2 : 3);
    vi.mocked(session.revalidate).mockImplementation(async () => { session.close(); return false; });
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    await see('workspace is locked');
    expect(reads()).toBe(pinned ? 2 : 3);
    expect(node.textContent).not.toMatch(/Campus pass|Sixth floor suite/);
  } finally { vi.useRealTimers(); }
});

it('retires an active SOS poll before it can reuse a checked-out visitor grant', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  try {
    const { session, requests } = pilot();
    await mount();
    await see('Sixth floor suite');
    await click('SOS');
    await see('Waiting for a responder');
    vi.mocked(session.revalidate).mockImplementation(async () => { session.close(); return false; });
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(requests.filter(({ request }) => request.path.endsWith('/incidents/sos1'))).toHaveLength(1);
    await see('workspace is locked');
    expect(node.textContent).not.toMatch(/Waiting for a responder|Campus pass/);
  } finally { vi.useRealTimers(); }
});

it('reserves only an opaque tower reference for a lost item, then retires both grants on sign-out', async () => {
  const { primary, building, requests, createClient } = pilot();
  vi.mocked(logoutPilot).mockRejectedValueOnce(new Error('interrupted sign-out'));
  await mount();
  await see('Sixth floor suite');
  await click('Help');
  await see('Claim a matched item');
  await see('Room 6B');
  node.querySelector<HTMLSelectElement>('select[name="locationId"]')!.value = 'room-6b';
  node.querySelector<HTMLInputElement>('[name="category"]')!.value = 'Bag';
  node.querySelector<HTMLInputElement>('[name="description"]')!.value = 'Synthetic bag';
  await click('Send report');
  await see('Report recorded');
  const submission = requests.find(row => row.request.path.endsWith('/items'))!;
  expect(submission.actor).toBe(tower);
  const id = submission.request.headers['idempotency-key'];
  expect(building.reserve).toHaveBeenCalledExactlyOnceWith(id, 'reportWorkplaceItem');
  expect(building.acknowledge).toHaveBeenCalledExactlyOnceWith(id, 'CONFIRMED');
  expect(primary.reserve).not.toHaveBeenCalled();
  await click('Sign out');
  await see('Sign-out is unconfirmed');
  expect(logoutPilot).toHaveBeenCalledWith('visitor', member.sessionId);
  expect(primary.close).toHaveBeenCalledOnce();
  expect(building.close).toHaveBeenCalledOnce();
  expect(createClient.mock.results[0].value.matches(member)).toBe(false);
  expect(createClient.mock.results[1].value.matches(tower)).toBe(false);
  expect(node.textContent).not.toMatch(/Sixth floor|Campus pass|Report recorded/);
});

it.each([
  { visitor: undefined }, { visitor: { ...invitation, grantActive: false } },
  { visitor: { ...invitation, grantEndsAtMs: 1 } }, { visitor: { ...invitation, parentGrantId: 'other' } },
  { authorities: [member] }, { authorities: [{ ...member, campus: 'elsewhere' }, tower] },
  { authorities: [member, { ...tower, principal: 'other' }] },
  { authorities: [member, { ...tower, permissions: rights('getVisitorItinerary') }] },
])('withholds details for missing, expired or mismatched visit grants %#', async overrides => {
  const { requests } = pilot(overrides);
  await mount();
  await see('No active invitation');
  expect(node.textContent).not.toMatch(/Sixth floor|Campus pass/);
  expect(requests).toHaveLength(0);
});

it('fails closed for lost-item submissions if encrypted journals cannot open', async () => {
  const { requests } = pilot({ journal: async () => { throw new Error('storage denied'); } });
  await mount();
  await see('Secure storage is unavailable');
  await see('Sixth floor suite');
  await click('Help');
  await see('We can’t safely submit');
  expect(node.querySelector('form')).toBeNull();
  expect(requests.some(row => row.request.method === 'POST')).toBe(false);
});

it('discards late journal callbacks when the tab is retired during setup', async () => {
  let finish!: (journal: BrowserJournal) => void;
  const late = new Promise<BrowserJournal>(resolve => { finish = resolve; });
  const store = journal();
  const { requests, session } = pilot({ journal: () => late });
  await mount();
  await see('Checking your invitation');
  await act(async () => session.close());
  await see('workspace is locked');
  await act(async () => finish(store));
  expect(store.close).toHaveBeenCalled();
  expect(requests).toHaveLength(0);
  expect(node.textContent).not.toContain('Campus pass');
});

const finance = rights('getPaymentIntent', 'getPaymentMethods', 'startPaymentAttempt', 'getFinanceOperation');
const guest: Authority = { ...member, permissions: [...member.permissions, ...finance, ...rights(
  'getFoodOrder', 'getFoodPickupCode', 'quoteFoodCart', 'placeFoodOrder', 'getFoodOperation',
  'createPaymentIntent', 'getParkingSession', 'getMobilityOperation', 'getValetPin', 'requestValetReturn',
)] };
const arrived: NonNullable<PilotSession['visitor']> = {
  ...invitation, state: 'ARRIVED', services: ['FOOD', 'FOOD_PAYMENT', 'PARKING', 'PARKING_PAYMENT'],
};
const visitSession = { visitor: arrived, authorities: [tower, guest] };
const order = operations.getFoodOrder.example.output;
const funding = {
  ...operations.createPaymentIntent.example.output, sourceId: order.orderId, discountPaise: 0,
  cashDuePaise: order.grossPaise, grossPaise: order.grossPaise,
};
const parking = { ...operations.getParkingSession.example.output,
  payer: 'VISITOR', state: 'EXIT_REQUESTED', settlement: {
    obligationId: 'due-1', state: 'REQUESTED', cashPaise: 5000, feePaise: 5000, benefitPaise: 0,
  } };
const valet = { ...operations.requestValetReturn.example.output, service: {
  mode: 'VALET', custody: { state: 'REQUESTED', readyAt: new Date(Date.now() - 5_000).toISOString() },
} };
const expiresAt = new Date(until).toISOString();

it('keeps the menu read-only before reception and opens fresh grants after check-in without submitting a scan', async () => {
  const original = pilot({ visitor: { ...arrived, state: 'EXPECTED' }, authorities: [tower, guest] });
  await mount();
  await see('Waiting for reception check-in');
  await click('Food');
  await see('Browse the menu now');
  expect(node.textContent).not.toContain('Review pickup');
  await click('Visit');
  await click('Campus pass');
  await see('For the Headrun pilot reader only');
  const next = pilot({ visitor: { ...arrived, version: 2 }, authorities: [
    { ...tower, grantVersion: 2 }, { ...guest, grantVersion: 2 },
  ] }, request => request.path.includes('/itinerary?') ? { ...itinerary, version: 2 } : reply(request));
  await click('Refresh visit');
  await see('Checked in');
  expect(original.session.signal.aborted).toBe(true);
  expect(openPilotSession).toHaveBeenLastCalledWith('visitor', expect.any(AbortSignal), guest.sessionId);
  expect(node.querySelector('svg[role="img"]')).toBeNull();
  await click('Food');
  await see('Review pickup');
  expect([...original.requests, ...next.requests].filter(({ request }) => request.method === 'POST')
    .map(({ request }) => request.path)).toEqual(['/api/v1/passes/credentials']);
});

it('keeps a guest pickup on the original order and verifies payment before offering an uncached code', async () => {
  let payment = 'OPEN';
  const { requests, primary } = pilot(visitSession, request => {
    const { path } = request;
    if (path.endsWith('/carts')) return { ...operations.quoteFoodCart.example.output, expiresAt };
    if (path.endsWith('/orders')) return operations.placeFoodOrder.example.output;
    if (path.endsWith('/meal-42')) return payment === 'COMMITTED' ? order : { ...order, status: 'AWAITING_FUNDING', version: 1 };
    if (path.endsWith('/payment-intents')) return funding;
    if (path.endsWith('/methods')) return operations.getPaymentMethods.example.output;
    if (path.endsWith('/attempts')) {
      payment = 'PENDING';
      return { ...operations.startPaymentAttempt.example.output, flow: 'REDIRECT',
        attempt: { attemptId: 'test-upi', amountPaise: funding.cashDuePaise, status: 'PENDING', method: 'UPI' } };
    }
    if (path.endsWith('/ob-8')) return { ...funding, status: payment, version: payment === 'OPEN' ? 1 : 2,
      ...(payment === 'COMMITTED' && { receiptId: 'pilot-receipt' }) };
    if (path.endsWith('/pickup-code')) return { ...operations.getFoodPickupCode.example.output, expiresAt };
    return reply(request);
  });
  await mount();
  await see('Checked in');
  await click('Food');
  await see('Review pickup');
  await click('Add one Lunch');
  await click('Review pickup');
  await see('Place pickup order');
  await click('Place pickup order');
  await see('Review payment methods');
  await click('Review payment methods');
  await see('No money moves');
  await click('Pay by UPI');
  await see('Waiting for payment confirmation');
  expect(node.textContent).not.toMatch(/Pay by|Test payment confirmed|pilot-receipt|002156/);
  payment = 'COMMITTED';
  await click('Check payment status');
  await see('Receipt pilot-receipt');
  await click('Refresh pickup');
  await see('Show pickup code');
  expect(requests.find(({ request }) => request.path.endsWith('/pickup-code'))).toBeUndefined();
  await click('Show pickup code');
  await see('002156');
  await click('Parking');
  expect(node.innerHTML).not.toContain('002156');
  await click('Food');
  expect(node.innerHTML).not.toContain('002156');
  expect(localStorage.length + sessionStorage.length).toEqual(0);
  expect(node.innerHTML).not.toContain('checkout-8');
  const submissions = requests.filter(({ request }) => request.method === 'POST');
  expect(submissions.every(({ actor }) => actor === guest)).toBe(true);
  expect(submissions.map(({ request }) => request.path)).toEqual([
    '/api/v1/outlets/cafe-a/carts', '/api/v1/orders', '/api/v1/payment-intents', '/api/v1/payment-intents/ob-8/attempts',
  ]);
  expect(JSON.parse(submissions[1].request.body!)).toMatchObject({ fulfilment: { mode: 'PICKUP' }, checkout: 'SELECT_METHOD' });
  expect(JSON.parse(submissions[2].request.body!)).toEqual({ sourceType: 'FOOD', sourceId: order.orderId });
  expect(primary.acknowledge).toHaveBeenCalledTimes(4);
});

it('restores only writer-selected pickups after reopening and never reveals a code for a different outlet', async () => {
  history.replaceState(null, '', '/visitor?orderId=other');
  const { requests } = pilot({ ...visitSession, visitor: { ...arrived, orderIds: [order.orderId] } }, request => {
    if (request.path.endsWith('/meal-42')) return order;
    if (request.path.endsWith('/pickup-code')) return { ...operations.getFoodPickupCode.example.output, expiresAt, outletId: 'other' };
    return reply(request);
  });
  await mount();
  await see('Checked in');
  await click('Food');
  await see('Show pickup code');
  await click('Show pickup code');
  await see('couldn’t verify the pickup code');
  expect(node.innerHTML).not.toContain('002156');
  expect(requests.every(({ request }) => request.method === 'GET' && !request.path.includes('other'))).toBe(true);
});

it.each([
  { method: 'CARD', version: 3, reads: 2 },
  { method: 'UPI', version: 3, reads: 2 },
  { method: 'CARD', version: 4, reads: 3 },
])('funds a linked ticket using only the ticket grant and the original obligation ($method, v$version)',
async ({ method, version, reads }) => {
  const payer: Authority = { ...guest, resource: parking.id, grantVersion: parking.version,
    grantId: 'parking-payer', permissions: finance };
  const attempt = { attemptId: 'ticket-payment', amountPaise: 5000, method };
  let captured = false;
  const { requests } = pilot({
    visitor: { ...arrived, parkingId: parking.id, parkingPayer: {
      grantId: payer.grantId, parentGrantId: guest.grantId, parkingVersion: parking.version,
      resourceId: parking.id, obligationId: parking.settlement.obligationId,
    } }, authorities: [guest, tower, payer],
  }, request => {
    const { path } = request;
    if (path.endsWith('/park-1')) return parking;
    if (path.endsWith('/due-1')) return { ...funding, sourceType: 'PARKING', sourceId: parking.id,
      obligationId: 'due-1', cashDuePaise: 5000, grossPaise: 5000, status: captured ? 'CONFIRMED' : 'OPEN',
      ...(captured && { receiptId: 'parking-receipt', version, latestAttempt: { ...attempt, status: 'CAPTURED' } }) };
    if (path.endsWith('/methods')) return operations.getPaymentMethods.example.output;
    if (path.endsWith('/attempts')) {
      captured = true;
      return { ...operations.startPaymentAttempt.example.output, obligationId: 'due-1',
        attempt: { ...attempt, status: 'PENDING' } };
    }
    return reply(request);
  });
  await mount();
  await see('Checked in');
  await click('Parking');
  const label = method === 'CARD' ? 'Pay by card' : 'Pay by UPI';
  await see(label);
  await click(label);
  await see('Receipt parking-receipt');
  expect(requests.filter(({ request }) => request.path.endsWith('/park-1'))).toHaveLength(2);
  expect(requests.filter(({ request }) => request.path.endsWith('/due-1'))).toHaveLength(reads);
  expect(requests.filter(({ request }) => request.path.endsWith('/methods'))).toHaveLength(1);
  expect(requests.filter(({ request }) => request.path.includes('/payment-intents'))
    .every(({ actor, request }) => actor === payer && request.path.includes('/payment-intents/due-1'))).toBe(true);
  expect(requests.filter(({ request }) => request.method === 'POST')).toHaveLength(1);
  expect(node.textContent).not.toContain('Pay by');
});

type Remaining = NonNullable<PilotSession['outstandingVisitor']>[number];
function remaining(kind: Remaining['kind'], resourceId: string, version: number): Remaining {
  return {
    grantId: 'restricted-' + resourceId, visitId: invitation.visitId, memberId: invitation.memberId,
    invitationId: invitation.invitationId, towerId: invitation.towerId, entitlementId: invitation.entitlementId,
    grantActive: true, sessionActive: true, grantStartsAtMs: 1, grantEndsAtMs: until, sessionExpiresAtMs: until,
    resourceId, kind, version, ...(kind === 'CLAIM' && { towerGrantId: 'claim-tower' }),
  };
}
const pickup = remaining('ORDER', order.orderId, order.version);
const handback = remaining('RETURN', valet.id, valet.version);
const openClaim = remaining('CLAIM', 'claim-1', 1);
const balance = remaining('PARKING_PAYMENT', parking.id, parking.version);

function checkedOut(items: Remaining[], options: Partial<PilotSession> = {}, payable = false) {
  let paid = false;
  const methods = { ORDER: rights('getFoodOrder'), RETURN: rights('getParkingSession', 'getValetPin'),
    CLAIM: [], PARKING_PAYMENT: rights('getParkingSession').concat(finance) };
  const authorities = items.flatMap(row => [{
    ...member, grantId: row.grantId, resource: row.resourceId, grantVersion: row.version,
    permissions: rights('getOutstandingVisitService').concat(methods[row.kind]),
  }, ...(row.towerGrantId ? [{
    ...tower, grantId: row.towerGrantId, grantVersion: row.version, permissions: rights('getItemClaim'),
  }] : [])]);
  return pilot({ ...parseContext('visitor', { authorities, portal: 'visitor', expiresAt, sessionId: member.sessionId,
    outstandingVisitor: items }), ...options }, request => {
    const path = request.path;
    if (path.includes('/outstanding-service?')) {
      const match = items.find(item => path.includes('resourceId=' + item.resourceId) && path.includes('kind=' + item.kind));
      if (!match) throw new Error('Unverified resource');
      return { kind: match.kind, resourceId: match.resourceId, version: match.version, expiresAt };
    }
    if (path.endsWith('/meal-42')) return order;
    if (path.endsWith('/park-2')) return valet;
    if (path.endsWith('/park-1')) return parking;
    if (path.endsWith('/claim-1')) return operations.getItemClaim.example.output;
    if (path.endsWith('/pin')) return { ...operations.getValetPin.example.output, expiresAt };
    if (payable) {
      const attempt = { attemptId: 'post-checkout', method: 'CARD', amountPaise: 5000 };
      if (path.endsWith('/methods')) return operations.getPaymentMethods.example.output;
      if (path.endsWith('/attempts')) {
        paid = true;
        return { ...operations.startPaymentAttempt.example.output, obligationId: 'due-1',
          attempt: { ...attempt, status: 'PENDING' } };
      }
      if (path.endsWith('/due-1')) return { ...funding, sourceType: 'PARKING', sourceId: parking.id,
        obligationId: 'due-1', cashDuePaise: 5000, grossPaise: 5000, status: paid ? 'CONFIRMED' : 'OPEN',
        ...(paid && { version: 3, receiptId: 'final-payment', latestAttempt: { ...attempt, status: 'CAPTURED' } }) };
    }
    if (path.endsWith('/due-1')) return { ...funding, sourceType: 'PARKING', sourceId: parking.id,
      obligationId: 'due-1', cashDuePaise: 5000, grossPaise: 5000, status: 'PENDING' };
    throw new Error('Unexpected service request');
  });
}

it.each([false, true])('retires settled parking after checkout and preserves another open service (%s)', async withClaim => {
  const { requests, session, createClient } = checkedOut(withClaim ? [balance, openClaim] : [balance], {}, true);
  await mount();
  await see('Unfinished services');
  await click('Open parking payment');
  await see('Pay by card');
  await click('Pay by card');
  await see('Parking payment confirmed.');
  expect(node.textContent).not.toMatch(/Pay by card|Open parking payment|Campus pass/);
  expect(requests.filter(({ request }) => request.path.endsWith('/due-1'))).toHaveLength(2);
  expect(requests.filter(({ request }) => request.method === 'POST')).toHaveLength(1);
  expect(createClient.mock.results[0].value.matches(session.authorities[0])).toBe(false);
  expect(session.signal.aborted).toBe(!withClaim);
  if (withClaim) {
    await click('Open lost item claim');
    await see('Waiting for reception to review your claim');
  }
});

it('removes pass and unfinished forms on checkout, revalidates only the selected service and retires it on switch', async () => {
  const before = pilot(visitSession);
  await mount();
  await see('Checked in');
  await click('Food');
  await see('Review pickup');
  await click('Add one Lunch');
  await click('Campus pass');
  await see('For the Headrun pilot reader only');
  const after = checkedOut([pickup, handback, openClaim, balance]);
  await act(async () => { window.dispatchEvent(new Event('rmz-visitor-refresh')); });
  await see('Unfinished services');
  expect(before.session.signal.aborted).toBe(true);
  expect(before.primary.close).toHaveBeenCalledOnce();
  expect(before.building.close).toHaveBeenCalledOnce();
  expect(node.innerHTML).not.toMatch(/role="img"|Campus pass|Sixth floor|Lunch|Directions|Review pickup|SOS|Privacy/);
  expect(after.createClient).not.toHaveBeenCalled();
  await click('Open pickup');
  await see('Ready for pickup');
  expect(node.textContent).not.toMatch(/Show pickup code|Review payment|Pay by|Add one|SOS/);
  expect(after.requests.map(({ actor }) => actor.resource)).toEqual([pickup.resourceId, pickup.resourceId]);
  await click('Close service');
  expect(document.activeElement).toBe(button('Open pickup'));
  expect(after.createClient.mock.results[0].value.matches(after.session.authorities[0])).toBe(false);
  await click('Open vehicle return');
  await see('Show valet PIN');
  await click('Show valet PIN');
  await see('012345');
  expect(after.requests.filter(({ request }) => request.path.endsWith('/pin'))[0].actor.resource).toBe(valet.id);
  expect(node.textContent).not.toMatch(/Request vehicle return|Payer|Fee|Receipt/);
  await click('Close service');
  expect(node.innerHTML).not.toContain('012345');
  await click('Open lost item claim');
  await see('Waiting for reception to review your claim');
  expect(after.requests.find(({ request }) => request.path.endsWith('/claim-1'))?.actor.grantId).toBe(openClaim.towerGrantId);
  expect(node.textContent).not.toMatch(/Submit claim|Send report/);
  await click('Close service');
  await click('Open parking payment');
  await see('Waiting for payment confirmation');
  expect(node.textContent).not.toMatch(/Pay by|Request vehicle return|Show valet PIN/);
  expect(after.requests.every(({ request }) => request.method === 'GET')).toBe(true);
  expect(after.session.revalidate).toHaveBeenCalledTimes(4);
});

it('refuses a selected service if the browser login no longer owns the grant', async () => {
  const { requests, createClient } = checkedOut([pickup], { revalidate: async () => false });
  await mount();
  await see('Unfinished services');
  await click('Open pickup');
  await see('No active invitation');
  expect(requests).toHaveLength(0);
  expect(createClient).not.toHaveBeenCalled();
});

it('routes from a selected public landmark to a different floor without exposing a restricted destination', async () => {
  const meeting = operations.getIndoorRoute.example.output;
  const room = meeting.steps.at(-1)!.location;
  const origin = { ...room, kind: 'LANDMARK', id: 'cafe-b', label: 'Public café', floorId: 'ground' };
  const { requests } = pilot(visitSession, request => {
    const { path } = request;
    if (path.includes('/locations?')) return { mapVersion: meeting.mapVersion,
      locations: [room, origin, { ...origin, id: 'private', label: 'Private desk', buildingId: 'tower-c' }], nextCursor: null };
    if (path.includes('/routes?') && path.includes('fromLocationId=cafe-b'))
      return { ...meeting, steps: [{ location: origin, instruction: 'Start at the public café.' }, ...meeting.steps.slice(1)] };
    return reply(request);
  });
  await mount();
  await see('Checked in');
  await click('Directions');
  await see('Public café');
  expect(node.innerHTML).not.toContain('Private desk');
  node.querySelector<HTMLSelectElement>('select[name="from"]')!.value = 'cafe-b';
  await click('Show route');
  await see('Start at the public café');
  const routed = requests.at(-1)!;
  expect(routed.actor).toBe(tower);
  expect(routed.request.path).toMatch(/fromLocationId=cafe-b.*stepFree=true.*toLocationId=room-6b/);
  expect(requests.every(({ request }) => request.method === 'GET')).toBe(true);
});

it('opens a linked group member only under that same guest’s tower and pass grants', async () => {
  const guestId = 'guest-017';
  const owner = { ...member, principal: guestId };
  const child = { ...tower, principal: guestId };
  const { requests } = pilot({ visitor: { ...invitation, guestId }, authorities: [owner, child] });
  await mount();
  await see('Sixth floor suite');
  await click('Campus pass');
  await see('For the Headrun pilot reader only');
  expect(requests.every(request => request.actor === owner)).toBe(true);
  await act(async () => root.render(null));
  const mismatched = pilot({ visitor: { ...invitation, guestId }, authorities: [owner, tower] });
  await mount();
  await see('No active invitation was verified');
  expect(mismatched.requests).toHaveLength(0);
});

it('shows the attendant reference only for a linked guest with active parking access', async () => {
  const memberId = 'd517dbe3-29f4-4047-84f2-445125c92e6d';
  const guestId = 'guest-021';
  const authority = { ...guest, resource: memberId, principal: guestId };
  pilot({ visitor: { ...arrived, guestId, memberId }, authorities: [authority, { ...tower, principal: guestId }] },
    request => request.path.includes('/itinerary?') ? { ...itinerary, memberId } : reply(request));
  await mount();
  await see('Checked in');
  await click('Parking');
  await see('vehicle-guest-md517dbe329f4404784f2445125c92e6d');
  expect(node.textContent).not.toContain('vehicle-guest-late');
});
