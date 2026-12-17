// @vitest-environment jsdom

import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApiClient, type ApiRequest, type ApiTransport } from '@rmz/api-clients';
import type { BrowserJournalPort, PendingReference } from '@rmz/api-clients/src/browser-journal';
import { operations, type Authority, type OperationName } from '@rmz/contracts';
import { createBootstrapSession } from '@rmz/query-hooks';
import { webTheme } from '@rmz/web-ui';
import Page from '../app/page';
import VisitPage from '../app/visit/page';
import Outlet from '../app/outlet/page';
import Layout from '../app/layout';
import PreviewPage from '../app/preview/page';
import { bindVisitor, InvitationExchange, VisitorClient } from '../src/connected';
import { Preview } from '../src/preview';
import { Parking } from '../src/services';
import { Visit as VisitScreen } from '../src/visit';

let root: Root;
let node: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  node = document.createElement('div');
  document.body.append(node);
  root = createRoot(node);
});
afterEach(async () => {
  await act(async () => root.unmount());
  node.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

async function show(content: ReactNode) {
  await act(async () => root.render(content));
}
function find(name: string) {
  return [...node.querySelectorAll('button')].find(button =>
    !button.closest('[hidden]') && (button.getAttribute('aria-label') ?? button.textContent) === name);
}
async function until(check: () => boolean) {
  for (let i = 0; i < 200 && !check(); i++) {
    await act(async () => new Promise(resolve => setTimeout(resolve, 5)));
  }
  expect(check(), node.textContent || 'blank').toBe(true);
}
async function click(name: string) {
  await until(() => !!find(name) && !find(name)?.disabled);
  await act(async () => find(name)?.click());
}
const see = (text: string) => until(() => !!node.textContent?.includes(text));
const future = '2099-10-07T00:00:00Z';
const richPass = { ...operations.issueCampusCredential.example.output, expiresAt: future };
const itinerary = { ...operations.getVisitorItinerary.example.output, endsAt: future };
const access = {
  kind: 'VISIT' as const, version: itinerary.version, visitId: itinerary.id, memberId: itinerary.memberId,
  sessionActive: true, grantActive: true, sessionExpiresAtMs: Date.parse(future),
  grantStartsAtMs: 1, grantEndsAtMs: Date.parse(future),
  invitationId: 'invite-a', towerId: 'tower-b', entitlementId: itinerary.entitlementId,
};
const commerce = {
  eligibilityVersion: 4, eligibilityExpiresAtMs: Date.parse(future),
  services: ['FOOD', 'FOOD_PAYMENT', 'PARKING'], outletIds: ['cafe-a'],
} as const;
const rights = (...names: OperationName[]) => names.map(name => operations[name].permission);
const finance = rights('getPaymentIntent', 'getPaymentMethods', 'startPaymentAttempt', 'getFinanceOperation');
const parking = rights('getOutstandingVisitService', 'getParkingSession').concat(finance);
const grant: Authority = {
  principal: 'guest-1', role: 'visitor', tenant: 't1', campus: 'c1',
  resource: itinerary.memberId, sessionId: 'session', grantId: 'grant', grantVersion: 1,
  permissions: rights('getVisitorItinerary', 'listCampusAlerts', 'issueCampusCredential', 'createIncident', 'getIncident',
    'getAccessOperationStatus', 'updateIncidentLocation', 'getIdentitySession', 'issueVisitorHandoff', 'getConsentChoices',
    'setConsentChoice', 'requestIdentityPrivacy', 'getIdentityPrivacy', 'getIdentityOperation', 'getParkingSession',
    'requestValetReturn', 'getMobilityOperation', 'getOutletMenu', 'quoteFoodCart', 'placeFoodOrder', 'getFoodOrder', 'getFoodOperation',
    'createPaymentIntent').concat(finance),
};
const visit = {
  id: itinerary.id, memberId: itinerary.memberId, campusLabel: 'Synthetic campus', destinationLabel: 'Blue room',
  staffedContact: 'East desk', outletId: 'cafe-a', parkingId: 'park-1',
  route: { fromLocationId: 'lobby-a', toLocationId: 'room-b6', stepFree: true, mapVersion: 4 },
  present: () => <span>Protected display</span>,
};
type Handle = (request: ApiRequest) => unknown;
function testTransport(handle: Handle): ApiTransport {
  return async request => ({
    status: 200, headers: { 'x-correlation-id': request.headers['x-correlation-id'] }, body: await handle(request),
  });
}
function testJournal(): BrowserJournalPort {
  let ref: PendingReference | undefined;
  return {
    async reserve(id, operation) {
      if (ref) throw new Error();
      ref = { id, operation, state: 'UNCONFIRMED', createdAt: Date.now(), expiresAt: Date.parse(future) };
    },
    async acknowledge(id) {
      if (id !== ref?.id) throw new Error();
      ref = undefined;
    },
    async pending() { return ref; },
    async review() { return 'PENDING'; },
  };
}
function tower(handle: Handle, root = grant, claimId?: string) {
  const authority = { ...root, resource: access.towerId, grantId: 'child',
    permissions: claimId ? rights('getItemClaim') : rights('getIndoorRoute', 'reportWorkplaceItem',
      'listWayfindingLocations', 'getItemClaim', 'createItemClaim', 'getWorkplaceOperation') };
  return {
    ...access, kind: claimId ? 'CLAIM_TOWER' as const : 'VISIT_TOWER' as const, parentGrantId: root.grantId, claimId,
    authority, api: createApiClient({ authority, transport: testTransport(handle) }), journal: testJournal(),
    memberId: visit.memberId, visitId: visit.id,
  };
}

type Visit = NonNullable<Parameters<typeof bindVisitor>[2]['visit']>;
function active(handle: Handle, context: Visit = visit, actor = grant, checkout?: () => Promise<void>, journal = testJournal()) {
  const api = createApiClient({ authority: actor, transport: testTransport(handle) });
  return bindVisitor(api, actor, { ...access, ...commerce,
    memberId: context.memberId, visitId: context.id, visit: context,
    workplace: { ...tower(handle, actor), memberId: context.memberId, visitId: context.id } }, checkout, journal);
}
function basic({ path }: ApiRequest) {
  if (path.includes('/locations')) return operations.listWayfindingLocations.example.output;
  if (path.includes('/itinerary')) return itinerary;
  if (path.includes('campus-alerts')) return { alerts: [] };
  throw new Error('Unexpected operation');
}
function limited(handle: Handle, kind: 'ORDER' | 'PARKING_PAYMENT' | 'CLAIM' | 'RETURN' = 'ORDER', resource = 'meal-42') {
  const actor = { ...grant, resource, permissions: kind === 'ORDER' ? rights('getOutstandingVisitService', 'getFoodOrder')
    : kind === 'CLAIM' ? rights('getOutstandingVisitService')
      : kind === 'RETURN' ? rights('getOutstandingVisitService', 'getParkingSession') : parking };
  const api = createApiClient({ authority: actor, transport: testTransport(handle) });
  const version = kind === 'ORDER' ? operations.getFoodOrder.example.output.version
    : kind === 'RETURN' ? operations.requestValetReturn.example.output.version : 1;
  return bindVisitor(api, actor, { ...access, kind, version, ...(kind === 'CLAIM' ? { claimId: resource } : { resourceId: resource }),
    workplace: kind === 'CLAIM' ? tower(handle, actor, resource) : undefined,
    remaining: { kind, id: visit.id, memberId: visit.memberId, resourceId: actor.resource },
  });
}

it.each([
  ['2026-12-15T18:30:00Z', '2026-12-16T18:30:00Z', 'Wed, 16 Dec · 12:00 am – Thu, 17 Dec · 12:00 am IST'],
  ['2026-12-16T18:15:00Z', '2026-12-16T19:00:00Z', 'Wed, 16 Dec · 11:45 pm – Thu, 17 Dec · 12:30 am IST'],
  ['2026-12-16T19:00:00Z', '2026-12-17T03:15:00Z', 'Thu, 17 Dec · 12:30 am – 8:45 am IST'],
])('shows the end date only when the visit crosses a campus midnight: %s to %s', (startsAt, endsAt, expected) => {
  const html = renderToStaticMarkup(<VisitScreen itinerary={{ ...itinerary, startsAt, endsAt }} campus="Test"
    destination="Lobby" pass={null} sos={null} sendSOS={() => {}} sosActive={false}
    screens={{ Directions: null, Parking: null, Food: null, Privacy: null, Help: null }} />);
  expect(html.replace(/\s+/g, ' ')).toContain(expected);
});

describe('Invitation privacy', () => {
  it('keeps the initial GET neutral and production preview inaccessible', () => {
    vi.stubEnv('NODE_ENV', 'production');
    const html = renderToStaticMarkup(<Layout><Page /></Layout>);
    expect(html).toContain('Open your personal invitation');
    expect(html).toContain(webTheme['--rmz-canvas']);
    expect(renderToStaticMarkup(<VisitPage />)).toContain('Open your personal invitation');
    expect(html).not.toMatch(/Garden Square|synthetic|member-a|preview|Blue room/);
    expect(renderToStaticMarkup(<Outlet />)).toContain('original invitation');
    expect(() => PreviewPage()).toThrow();
    expect(renderToStaticMarkup(<Preview />)).not.toContain('Open invitation');
    vi.stubEnv('NODE_ENV', 'development');
    expect(renderToStaticMarkup(<Page />)).toContain('href="/preview"');
    expect(renderToStaticMarkup(<PreviewPage />)).toContain('Synthetic preview');
  });

  it('exchanges the invitation only on a deliberate action, once and without echoing proof', async () => {
    const proof = 'a'.repeat(43);
    const calls: ApiRequest[] = [];
    const bootstrap = createBootstrapSession('t1', 'c1', createApiClient({ bootstrap: grantScope(),
      transport: testTransport(request => {
        calls.push(request);
        return operations.verifySignIn.example.output;
      }) }));
    const onVerified = vi.fn();
    const exchange = { bootstrap, onVerified, takeProof: () => ({ kind: 'VISITOR' as const, invitationId: 'invite-a', proof }) };
    expect(renderToStaticMarkup(<InvitationExchange exchange={exchange} />)).not.toContain(proof);
    await show(<InvitationExchange exchange={exchange} />);
    expect(calls).toHaveLength(0);
    await act(async () => {
      const submit = find('Open invitation')!;
      submit.click();
      submit.click();
    });
    await until(() => onVerified.mock.calls.length === 1);
    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe('POST');
    expect(calls[0].path).not.toContain(proof);
    expect(JSON.parse(calls[0].body!).proof.kind).toBe('VISITOR');
    expect(node.innerHTML).not.toContain(proof);
    expect(localStorage.length + sessionStorage.length).toBe(0);
  });

  it('denies a missing or already consumed link without looking up a visit', async () => {
    const handle = vi.fn();
    const bootstrap = createBootstrapSession('t1', 'c1', createApiClient({
      bootstrap: grantScope(), transport: testTransport(handle),
    }));
    await show(<InvitationExchange exchange={{ bootstrap, onVerified: vi.fn(), takeProof: () => undefined }} />);
    await click('Open invitation');
    expect(node.textContent).toContain('fresh link');
    expect(handle).not.toHaveBeenCalled();
    await act(async () => bootstrap.close());
  });
});

function grantScope() {
  return { tenant: grant.tenant, campus: grant.campus };
}

describe('W-06 and W-07 preview', () => {
  it('shows a non-scannable pass, restores focus and sends an SOS without a location prompt', async () => {
    await show(<Preview />);
    await click('Open invitation');
    await click('Campus pass');
    expect(node.textContent).toContain('cannot open a gate');
    expect(node.querySelector('canvas')).toBeNull();
    await click('Close pass');
    expect(document.activeElement).toBe(find('Campus pass'));
    await click('Get directions');
    expect(node.textContent).toContain('accessible lift');
    await click('Privacy');
    await click('Withdraw Campus news');
    await click('Allow Visit surveys');
    expect(node.textContent).toContain('Withdrawn');
    expect(find('Withdraw Visit surveys')).toBeTruthy();
    await click('Help');
    node.querySelector<HTMLInputElement>('[name="category"]')!.value = 'Test bag';
    node.querySelector<HTMLInputElement>('[name="description"]')!.value = 'Plain fabric';
    await click('Send report');
    expect(node.textContent).toContain('Sample report recorded');
    await click('SOS');
    expect(node.textContent).toContain('No alert was sent');
    node.querySelector('input')!.value = 'Lift B';
    await click('Share landmark');
    expect(node.textContent).toContain('Landmark added');
    await click('SOS status');
    expect(node.querySelectorAll('form')).toHaveLength(1);
  });

  it('uses one guest session for food, isolates the two remaining links and closes both independently', async () => {
    await show(<Preview />);
    await click('Open invitation');
    await click('Food');
    expect(find('Review pickup')?.disabled).toBe(true);
    expect(node.textContent).toContain('Sold out');
    await click('Add one Paneer rice bowl');
    await click('Add one Fresh lime soda');
    await click('Review pickup');
    expect(node.textContent).toContain('₹250');
    await click('Edit basket');
    await click('Remove one Fresh lime soda');
    await click('Review pickup');
    await click('Place pickup order');
    await click('Pay by UPI');
    expect(find('Pay by card')).toBeUndefined();
    await click('Check payment status');
    expect(node.textContent).toContain('don’t pay again');
    await click('Parking');
    await click('Pay by card');
    expect(node.textContent).toContain('Release authorised');
    expect(find('Pay by UPI')).toBeUndefined();
    await click('Simulate reception checkout');
    expect(node.textContent).not.toMatch(/Garden Square|Room 6B|Campus pass|Privacy|SOS|bowl|E-18/);
    await click('Open pickup link');
    expect(node.textContent).not.toContain('parking');
    await click('Check outlet status');
    await click('Refresh pickup');
    expect(node.textContent).toContain('SMS or WhatsApp');
    await click('Simulate outlet collection');
    expect(find('Open pickup link')).toBeUndefined();
    await click('Open parking payment link');
    await click('Close service');
    await click('Open parking payment link');
    await click('Check parking payment');
    expect(node.textContent).toContain('No remaining services');
    await click('End preview');
    expect(find('Open invitation')).toBeTruthy();
  });

  it('keeps a host-paid fee separate from vehicle release and requests a valet return', async () => {
    const retrieve = vi.fn();
    const record = operations.getParkingSession.output.parse(operations.getParkingSession.example.output);
    await show(<Parking record={{ ...record, state: 'PARKED', payer: 'HOST', service: { mode: 'VALET', custody: { state: 'PARKED' } } }}
      retrieve={retrieve} />);
    expect(node.textContent).toContain('Your host manages');
    await click('Request vehicle return');
    expect(retrieve).toHaveBeenCalledWith({ id: record.id, expectedVersion: record.version });
    expect(find('Pay by UPI')).toBeUndefined();
  });
});

describe('Connected visitor isolation', () => {
  it.each(['principal', 'tenant', 'campus', 'role', 'resource', 'sessionId', 'grantId', 'grantVersion'] as const)(
    'rejects a mismatched %s before a request', key => {
      const handle = vi.fn();
      const api = createApiClient({ authority: grant, transport: testTransport(handle) });
      const wrong = { ...grant, [key]: key === 'grantVersion' ? 2 : 'other' };
      expect(bindVisitor(api, wrong, { ...access, visit })).toBeUndefined();
      expect(handle).not.toHaveBeenCalled();
      api.close();
    });
  it('discards later arrivals from the prior member and hides protected UI offline', async () => {
    let reply!: (record: unknown) => void;
    const later = new Promise(resolve => { reply = resolve; });
    const first = active(() => later)!;
    await show(<VisitorClient binding={first} />);
    expect(node.textContent).not.toContain(visit.destinationLabel);
    await act(async () => first.session.close());
    const second = active(req => req.path.includes('itinerary') ? { ...itinerary, memberId: 'm2' } : basic(req),
      { ...visit, memberId: 'm2', destinationLabel: 'Violet room' }, { ...grant, principal: 'guest-2', resource: 'm2' })!;
    await show(<VisitorClient binding={second} />);
    await see('Violet room');
    await act(async () => reply(itinerary));
    expect(node.textContent).not.toContain('Blue room');
    await act(async () => { window.dispatchEvent(new Event('offline')); window.dispatchEvent(new Event('online')); });
    expect(node.textContent).not.toContain('Violet room');
    expect(find('Campus pass')).toBeUndefined();
    expect(() => second.session.guard).toThrow();
  });
  it.each([ { ...itinerary, memberId: 'other' }, { ...itinerary, endsAt: '2021-01-01T00:00:00Z' } ])(
    'discards a mismatched or expired itinerary', async record => {
      const binding = active(() => record)!;
      await show(<VisitorClient binding={binding} />);
      await see('reception');
      await until(() => !!node.querySelector('[data-state="denied"]'));
      expect(node.textContent).not.toContain('Blue room');
      await act(async () => binding.session.close());
    });
  it('does not read order details for a different post-checkout resource', async () => {
    const calls: string[] = [];
    const binding = limited(req => {
      calls.push(req.path);
      return { kind: 'ORDER', resourceId: 'other', expiresAt: future, version: 1 };
    })!;
    await show(<VisitorClient binding={binding} />);
    await see('This service is unavailable');
    expect(calls).toHaveLength(1);
    expect(node.textContent).not.toContain('Campus pass');
    await act(async () => binding.session.close());
  });
  it('looks up only the authorised pickup, without entry, card payment, code or delivery controls', async () => {
    const binding = limited(req => req.path.includes('outstanding-service')
      ? { kind: 'ORDER', resourceId: 'meal-42', expiresAt: future, version: operations.getFoodOrder.example.output.version }
      : operations.getFoodOrder.example.output)!;
    await show(<VisitorClient binding={binding} />);
    await see('Ready for pickup');
    expect(node.textContent).not.toMatch(/Campus pass|Pay by|Review pickup|Desk delivery|002156/);
    await act(async () => binding.session.close());
  });
  it('rechecks personal service data and maps a new desk claim to its current state', async () => {
    const binding = limited(req => req.path.includes('outstanding-service')
      ? { kind: 'CLAIM', resourceId: 'claim-1', expiresAt: future, version: 1 }
      : operations.getItemClaim.example.output, 'CLAIM', 'claim-1')!;
    await show(<VisitorClient binding={binding} />);
    await see('review your claim');
    await click('Refresh claim');
    expect(node.textContent).not.toContain('stitching');
    await act(async () => binding.session.close());
  });
  it('uses one credential and a no-location SOS, then sends a manual landmark', async () => {
    const posts: ApiRequest[] = [];
    const binding = active(req => {
      const { path } = req;
      if (req.method === 'POST') posts.push(req);
      if (path.endsWith('/credentials')) return richPass;
      if (path.endsWith('/incidents')) return operations.createIncident.example.output;
      if (path.endsWith('/location')) return operations.updateIncidentLocation.example.output;
      if (path.includes('/incidents/')) return operations.getIncident.example.output;
      if (path.includes('/routes')) {
        const route = operations.getIndoorRoute.output.parse(operations.getIndoorRoute.example.output);
        route.steps[route.steps.length - 1].location.id = 'room-b6';
        return route;
      }
      if (path.endsWith('/consents')) return operations.getConsentChoices.example.output;
      if (path.includes('/consents/')) return operations.setConsentChoice.example.output;
      if (path.includes('/parking/')) return { ...operations.getParkingSession.example.output, payer: 'VISITOR' };
      return basic(req);
    })!;
    await show(<VisitorClient binding={binding} />);
    await click('Get directions');
    await see('Room 6B');
    await click('Campus pass');
    await see('Protected display');
    expect(node.innerHTML).not.toContain('demoRef1');
    await click('SOS');
    await until(() => !!node.querySelector('input'));
    expect(JSON.parse(posts[1].body!)).not.toHaveProperty('location');
    node.querySelector('input')!.value = 'Ground level';
    await click('Share landmark');
    await see('Landmark shared');
    expect(JSON.parse(posts[2].body!).location.landmark).toBe('Ground level');
    expect(new Set(posts.map(post => post.headers['idempotency-key'])).size).toBe(3);
    await click('Privacy');
    await click('Withdraw Campus updates');
    await see('choice was saved');
    await click('Parking');
    await see('Receipt receipt-1');
    await act(async () => binding.session.close());
  });
  it('retires a visit on expiry and clears the pass and stale actions', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const endsAt = new Date(Date.now() + 30_000).toISOString();
    const binding = active(req => req.path.includes('/itinerary')
      ? { ...itinerary, endsAt }
      : req.path.endsWith('/credentials') ? richPass : basic(req))!;
    await show(<VisitorClient binding={binding} />);
    await act(async () => vi.advanceTimersByTimeAsync(10));
    await act(async () => find('Campus pass')!.click());
    await act(async () => vi.advanceTimersByTimeAsync(10));
    expect(node.textContent).toContain('Protected display');
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(node.querySelector('[data-state="denied"]')).toBeTruthy();
    expect(node.textContent).not.toMatch(/Blue room|Protected display|Campus pass/);
    expect(() => binding.session.guard).toThrow();
  });
  it('never hands expired presentation material to the pass display', async () => {
    const present = vi.fn(() => <span>Must remain hidden</span>);
    const binding = active(req => req.path.endsWith('/credentials')
      ? { ...richPass, expiresAt: '2020-01-01T00:00:00Z' } : basic(req), { ...visit, present })!;
    await show(<VisitorClient binding={binding} />);
    await click('Campus pass');
    await see('Access expired');
    expect(present).not.toHaveBeenCalled();
    expect(node.innerHTML).not.toContain(richPass.presentationRef);
    await act(async () => binding.session.close());
  });
  it('keeps a lost SOS reply on its original operation and shows staffed help while waiting', async () => {
    let key = '';
    const lookups: string[] = [];
    const binding = active(req => {
      if (req.path.endsWith('/incidents')) {
        key = req.headers['idempotency-key'];
        throw new Error();
      }
      if (req.path.includes('/access-operations/')) {
        lookups.push(req.path);
        return { operationId: key, status: 'PENDING', version: 1 };
      }
      return basic(req);
    })!;
    await show(<VisitorClient binding={binding} />);
    await click('SOS');
    await until(() => lookups.length === 1);
    expect(lookups[0].endsWith(key)).toBe(true);
    expect(node.textContent).toContain('East desk');
    expect(node.textContent).toContain('Response unconfirmed');
    expect(find('SOS')).toBeUndefined();
    await act(async () => binding.session.close());
  });
  it('submits a lost item only in the current visit and keeps the report text out of the receipt', async () => {
    const binding = active(req => req.path.endsWith('/items')
      ? { ...operations.reportWorkplaceItem.example.output, kind: 'LOST', category: 'Test bag' } : basic(req))!;
    await show(<VisitorClient binding={binding} />);
    await click('Help');
    await see('Room 6B');
    const select = node.querySelector('select')!;
    expect(select.labels![0].textContent).toContain('Where did you last see');
    expect(select.textContent).not.toContain('East lobby');
    select.value = 'room-6b';
    node.querySelector<HTMLInputElement>('[name="category"]')!.value = 'Test bag';
    node.querySelector<HTMLInputElement>('[name="description"]')!.value = 'Private marker';
    await click('Send report');
    await see('Report recorded');
    expect(node.innerHTML).not.toContain('Private marker');
    await act(async () => binding.session.close());
  });
  it('hands one-use proof only to the trusted transfer adapter and keeps it out of the page', async () => {
    const transfer = vi.fn(async () => {});
    const context = { ...visit, transfer };
    const handoff = { ...operations.issueVisitorHandoff.example.output, expiresAt: future };
    const binding = active(req => {
      if (req.path.endsWith('/auth/session')) return { ...operations.getIdentitySession.example.output,
        sessionId: grant.sessionId, uid: grant.principal, grants: [], expiresAt: future };
      if (req.path.endsWith('/handoff')) return handoff;
      return basic(req);
    }, context)!;
    await show(<VisitorClient binding={binding} />);
    await click('Help');
    await click('Start one-time transfer');
    await see('Complete the one-time transfer');
    expect(transfer).toHaveBeenCalledExactlyOnceWith(handoff);
    expect(node.innerHTML).not.toContain(handoff.proof);
    expect(find('Start one-time transfer')).toBeUndefined();
    await act(async () => binding.session.close());
  });
});

describe('Connected checkout', () => {
  const intent = {
    ...operations.createPaymentIntent.example.output, sourceId: 'meal-42', grossPaise: 20000,
    discountPaise: 0, cashDuePaise: 20000, status: 'OPEN',
  };
  const attempt = { method: 'CARD', amountPaise: 20000, status: 'PENDING', attemptId: 'original' };
  const order = { ...operations.getFoodOrder.example.output, status: 'AWAITING_FUNDING' };
  const ticket = { ...operations.getParkingSession.example.output, payer: 'VISITOR',
    settlement: { ...operations.getParkingSession.example.output.settlement, state: 'REQUESTED', receiptId: undefined,
      feePaise: 4000, cashPaise: 4000, benefitPaise: 0 } };
  const methods = { version: 1, methods: [{ method: 'CARD', flow: 'HOSTED' }, { method: 'UPI', flow: 'REDIRECT' }] };
  const attemptReply = { attempt, obligationId: 'ob-8', flow: 'HOSTED', checkoutHandle: 'private-handle', version: 2 };

  function cafe(req: ApiRequest) {
    const { path } = req;
    if (path.endsWith('/menu')) return operations.getOutletMenu.example.output;
    if (path.endsWith('/carts')) return { ...operations.quoteFoodCart.example.output, expiresAt: future };
    if (path.endsWith('/orders')) return operations.placeFoodOrder.example.output;
    if (path.endsWith('/meal-42')) return order;
    if (path.endsWith('/payment-intents')) return intent;
    if (path.endsWith('/methods')) return methods;
    return basic(req);
  }
  async function prepareOrder() {
    await click('Food');
    await click('Add one Lunch');
    await click('Review pickup');
    await click('Place pickup order');
  }

  it('checks payment with the writer after browser return, never with the return itself', async () => {
    let state = 'OPEN';
    const checkout = vi.fn(async () => { state = 'CONFIRMED'; });
    const posts: ApiRequest[] = [];
    const binding = active(req => {
      if (req.method === 'POST') posts.push(req);
      if (req.path.endsWith('/ob-8')) return { ...intent, status: state, version: state === 'OPEN' ? 1 : 2 };
      if (req.path.endsWith('/attempts')) return attemptReply;
      return cafe(req);
    }, visit, grant, checkout)!;
    await show(<VisitorClient binding={binding} />);
    await prepareOrder();
    await click('Review payment methods');
    await click('Pay by card');
    await see('Payment confirmed');
    expect(checkout).toHaveBeenCalledExactlyOnceWith(attemptReply);
    expect(node.innerHTML).not.toContain('private-handle');
    expect(posts.filter(post => post.path.endsWith('/attempts'))).toHaveLength(1);
    expect(JSON.parse(posts[1].body!).fulfilment).toEqual({ mode: 'PICKUP' });
    expect(find('Pay by UPI')).toBeUndefined();
    await act(async () => binding.session.close());
  });

  it('looks up a lost food submission by original key and cannot submit twice', async () => {
    let key = '';
    const ids: string[] = [];
    const binding = active(req => {
      if (req.path.endsWith('/orders')) {
        key = req.headers['idempotency-key'];
        throw new Error();
      }
      if (req.path.includes('/food-operations/')) {
        ids.push(req.path.split('/').at(-1)!);
        return { ...operations.getFoodOperation.example.output, operationId: key, resourceId: 'meal-42' };
      }
      return cafe(req);
    }, visit, grant, async () => {})!;
    await show(<VisitorClient binding={binding} />);
    await prepareOrder();
    await see('Your pickup');
    expect(ids).toEqual([key]);
    expect(find('Place pickup order')).toBeUndefined();
    await act(async () => binding.session.close());
  });

  it('rechecks the outstanding parking link, pays the original obligation and locks on uncertainty', async () => {
    let key = '';
    const calls: string[] = [];
    const { receiptId: priorReceipt, ...due } = ticket.settlement;
    expect(priorReceipt).toBeUndefined();
    const actor = { ...grant, permissions: parking, resource: 'park-1' };
    const api = createApiClient({ authority: actor, transport: testTransport(req => {
      calls.push(req.path);
      if (req.path.includes('outstanding-service')) return { kind: 'PARKING_PAYMENT', resourceId: 'park-1', version: ticket.version, expiresAt: future };
      if (req.path.includes('/parking/')) return { ...ticket, settlement: due };
      if (req.path.endsWith('/due-1')) return { ...intent, sourceType: 'PARKING',
        obligationId: 'due-1', sourceId: 'park-1', cashDuePaise: 4000, grossPaise: 4000, benefitPaise: 0 };
      if (req.path.endsWith('/methods')) return methods;
      if (req.path.endsWith('/due-1/attempts')) {
        key = req.headers['idempotency-key'];
        throw new Error();
      }
      if (req.path.includes('/finance/operations/')) return { status: 'PENDING' };
      throw new Error();
    }) });
    const binding = bindVisitor(api, actor, { ...access, version: ticket.version, kind: 'PARKING_PAYMENT', resourceId: actor.resource, remaining: { kind: 'PARKING_PAYMENT', resourceId: 'park-1',
      id: itinerary.id, memberId: itinerary.memberId } }, async () => {}, testJournal())!;
    await show(<VisitorClient binding={binding} />);
    await click('Pay by UPI');
    await until(() => !!key && calls.some(path => path.endsWith(key)));
    expect(node.textContent).toContain('Do not pay again');
    expect(calls.filter(path => path.includes('outstanding-service'))).toHaveLength(2);
    expect(calls.filter(path => path.endsWith('/attempts'))).toHaveLength(1);
    expect(find('Pay by card')).toBeUndefined();
    await act(async () => binding.session.close());
  });
  it('withholds payment if the named right changes between display and submission', async () => {
    const actor = { ...grant, permissions: parking, resource: 'park-1' };
    let reads = 0;
    const writes: string[] = [];
    const api = createApiClient({ authority: actor, transport: testTransport(req => {
      if (req.method === 'POST') writes.push(req.path);
      if (req.path.includes('outstanding-service')) return { kind: 'PARKING_PAYMENT',
        resourceId: ++reads === 1 ? 'park-1' : 'park-2', version: ticket.version, expiresAt: future };
      if (req.path.includes('/parking/')) return { ...ticket, settlement: {
        state: 'REQUESTED', obligationId: 'due-1', feePaise: 4000, cashPaise: 4000, benefitPaise: 0,
      } };
      if (req.path.endsWith('/due-1')) return { ...intent, sourceType: 'PARKING',
        obligationId: 'due-1', sourceId: 'park-1', cashDuePaise: 4000, grossPaise: 4000, benefitPaise: 0 };
      if (req.path.endsWith('/methods')) return methods;
      throw new Error();
    }) });
    const binding = bindVisitor(api, actor, { ...access, version: ticket.version, kind: 'PARKING_PAYMENT', resourceId: actor.resource, remaining: { kind: 'PARKING_PAYMENT', resourceId: 'park-1',
      id: itinerary.id, memberId: itinerary.memberId } }, async () => {}, testJournal())!;
    await show(<VisitorClient binding={binding} />);
    await click('Pay by card');
    await see('This service is unavailable');
    expect(writes).toEqual([]);
    expect(find('Pay by UPI')).toBeUndefined();
    await act(async () => binding.session.close());
  });
});

describe('Visitor grant boundaries', () => {
  it.each([
    { invitationId: 'other-invitation' }, { entitlementId: 'another-pass' }, { towerId: 'other-tower' },
    { memberId: 'other-member' }, { visitId: 'other-visit' }, { parentGrantId: 'other-parent' },
    { claimId: 'claim-1' }, { grantActive: false }, { sessionActive: false }, { sessionExpiresAtMs: 1 },
    { grantStartsAtMs: Date.parse(future) },
  ])('rejects a tower outside the exact live invitation %o', mismatch => {
    const handle = vi.fn();
    const api = createApiClient({ authority: grant, transport: testTransport(handle) });
    const workplace = { ...tower(handle), ...mismatch };
    expect(bindVisitor(api, grant, { ...access, visit, workplace })).toBeUndefined();
    expect(handle).not.toHaveBeenCalled();
    workplace.api.close();
    api.close();
  });

  it.each(['principal', 'campus', 'tenant', 'role', 'sessionId', 'resource'] as const)(
    'does not mix an otherwise valid tower client with another %s', key => {
      const handle = vi.fn();
      const api = createApiClient({ authority: grant, transport: testTransport(handle) });
      const child = tower(handle);
      const authority = { ...child.authority, [key]: key === 'role' ? 'employee' : 'other' };
      child.api.close();
      const workplace = { ...child, authority, api: createApiClient({ authority, transport: testTransport(handle) }) };
      expect(bindVisitor(api, grant, { ...access, visit, workplace })).toBeUndefined();
      expect(handle).not.toHaveBeenCalled();
      api.close();
      workplace.api.close();
    });

  it('permits no extra actions on an itinerary-only grant, including help, alerts, payments and pass', async () => {
    const actor = { ...grant, permissions: rights('getVisitorItinerary') };
    const handle = vi.fn(basic);
    const api = createApiClient({ authority: actor, transport: testTransport(handle) });
    const binding = bindVisitor(api, actor, { ...access, visit })!;
    await show(<VisitorClient binding={binding} />);
    await click('Campus pass');
    expect(node.textContent).toContain('Pass display unavailable');
    await click('SOS');
    expect(node.textContent).toContain('Contact campus security');
    for (const screen of ['Get directions', 'Parking', 'Food', 'Privacy', 'Help']) await click(screen);
    expect(handle).toHaveBeenCalledTimes(1);
    expect(find('Submit claim')).toBeUndefined();
    expect(find('Send report')).toBeUndefined();
    expect(find('Request data access')).toBeUndefined();
    await act(async () => binding.session.close());
  });

  it('requires fresh restricted grants after checkout and allows only that one claim', async () => {
    const actor = { ...grant, resource: 'claim-1', permissions: rights('getOutstandingVisitService') };
    const calls: string[] = [];
    const handle = (req: ApiRequest) => {
      calls.push(req.path);
      return req.path.includes('outstanding-service')
        ? { kind: 'CLAIM', resourceId: 'claim-1', version: 1, expiresAt: future } : operations.getItemClaim.example.output;
    };
    const api = createApiClient({ authority: actor, transport: testTransport(handle) });
    const workplace = tower(handle, actor, actor.resource);
    const remaining = { kind: 'CLAIM' as const, id: visit.id, memberId: visit.memberId, resourceId: actor.resource };
    expect(bindVisitor(api, actor, { ...access, kind: 'CLAIM', claimId: actor.resource, remaining, workplace: { ...workplace, claimId: 'claim-2' } })).toBeUndefined();
    expect(bindVisitor(api, actor, { ...access, kind: 'CLAIM', claimId: actor.resource, remaining, workplace: { ...workplace, kind: 'VISIT_TOWER' } })).toBeUndefined();
    const broad = { ...actor, permissions: rights('getOutstandingVisitService', 'issueCampusCredential') };
    const otherApi = createApiClient({ authority: broad, transport: testTransport(handle) });
    expect(bindVisitor(otherApi, broad, { ...access, kind: 'CLAIM', claimId: actor.resource, remaining, workplace })).toBeUndefined();
    otherApi.close();
    expect(calls).toHaveLength(0);
    const binding = bindVisitor(api, actor, { ...access, kind: 'CLAIM', claimId: actor.resource, remaining, workplace })!;
    await show(<VisitorClient binding={binding} />);
    await see('review your claim');
    expect(calls).toHaveLength(2);
    expect(node.textContent).not.toMatch(/Campus pass|Send report|Submit claim|Privacy|Directions|SOS|Parking|Food|stitching/);
    await act(async () => binding.session.close());
    expect(() => binding.workplace!.session.guard).toThrow();
  });

  it('disables protected writes when the trusted journal or presenter is unavailable', async () => {
    const handle = vi.fn((req: ApiRequest) => req.path.endsWith('/consents')
      ? operations.getConsentChoices.example.output : basic(req));
    const api = createApiClient({ authority: grant, transport: testTransport(handle) });
    const binding = bindVisitor(api, grant, { ...access, visit: { ...visit, present: undefined },
      workplace: { ...tower(handle), journal: undefined } })!;
    await show(<VisitorClient binding={binding} />);
    await click('Campus pass');
    await see('Pass display unavailable');
    await click('Privacy');
    await see('Campus updates');
    expect(find('Withdraw Campus updates')?.disabled).toBe(true);
    expect(find('Request erasure')).toBeUndefined();
    await click('Help');
    expect(find('Send report')).toBeUndefined();
    expect(handle.mock.calls.some(([req]) => req.method !== 'GET')).toBe(false);
    await act(async () => binding.session.close());
  });
});

describe('Privacy and desk support', () => {
  function privacyBase(req: ApiRequest) {
    if (req.path.endsWith('/consents')) return operations.getConsentChoices.example.output;
    return basic(req);
  }

  it('confirms erasure explicitly, suppresses duplicates and refreshes the exact access and erasure requests', async () => {
    const posts: string[] = [];
    let completed = false;
    const binding = active(req => {
      if (req.path.endsWith('/privacy/requests')) {
        const kind = JSON.parse(req.body!).request.kind;
        posts.push(kind);
        return { ...operations.requestIdentityPrivacy.example.output, requestId: kind };
      }
      if (req.path.includes('/privacy/requests/')) return {
        ...(completed ? operations.getIdentityPrivacy : operations.requestIdentityPrivacy).example.output,
        requestId: req.path.split('/').at(-1),
      };
      return privacyBase(req);
    })!;
    await show(<VisitorClient binding={binding} />);
    await click('Privacy');
    await click('Request erasure');
    await click('Cancel');
    expect(posts).toHaveLength(0);
    await act(async () => {
      const button = find('Request data access')!;
      button.click();
      button.click();
    });
    await see('Awaiting 2 acknowledgements');
    expect(posts).toEqual(['ACCESS']);
    completed = true;
    await click('Refresh data access status');
    await see('Request completed');
    await click('Request erasure');
    await click('Confirm erasure request');
    await see('Refresh data erasure status');
    expect(posts).toEqual(['ACCESS', 'ERASURE']);
    expect(node.innerHTML).not.toContain('receipt-a');
    await act(async () => binding.session.close());
  });

  it('recovers a lost privacy response by the original opaque reference and rejects an unrelated status', async () => {
    let key = '';
    let lookup = '';
    let committed = false;
    const journal = testJournal();
    const reserve = vi.spyOn(journal, 'reserve');
    const binding = active(req => {
      if (req.path.endsWith('/privacy/requests')) {
        key = req.headers['idempotency-key'];
        throw new Error();
      }
      if (req.path.includes('/identity/operations/')) {
        lookup = req.path.split('/').at(-1)!;
        return { operationId: committed ? key : 'another-operation', state: 'COMMITTED', resultRef: 'privacy-a', version: 1 };
      }
      if (req.path.endsWith('/privacy-a')) return operations.getIdentityPrivacy.example.output;
      return privacyBase(req);
    }, visit, grant, undefined, journal)!;
    await show(<VisitorClient binding={binding} />);
    await click('Privacy');
    await click('Request data access');
    await see('Submission unconfirmed');
    await until(() => !!lookup);
    expect(lookup).toBe(key);
    expect(node.textContent).not.toContain('Request completed');
    expect(find('Request data access')).toBeUndefined();
    committed = true;
    await click('Check submission');
    await see('Request completed');
    expect(reserve).toHaveBeenCalledExactlyOnceWith(key, 'requestIdentityPrivacy');
    expect(node.innerHTML).not.toContain(key);
    await click('Check previous request');
    expect((await journal.pending())?.id).toBe(key);
    await act(async () => binding.session.close());
  });

  it('blocks a fresh mutation while an earlier journal entry awaits a trusted review', async () => {
    const journal = testJournal();
    await journal.reserve(crypto.randomUUID(), 'requestIdentityPrivacy');
    const handle = vi.fn(privacyBase);
    const binding = active(handle, visit, grant, undefined, journal)!;
    await show(<VisitorClient binding={binding} />);
    await see('previous request needs checking');
    await click('Privacy');
    await click('Request data access');
    await see('can’t safely submit');
    expect(handle.mock.calls.some(([req]) => req.method === 'POST')).toBe(false);
    await act(async () => binding.session.close());
  });

  it('cannot submit after a delayed reservation and a session lock', async () => {
    let finish!: () => void;
    const journal = testJournal();
    const reserve = vi.spyOn(journal, 'reserve').mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const handle = vi.fn(privacyBase);
    const binding = active(handle, visit, grant, undefined, journal)!;
    await show(<VisitorClient binding={binding} />);
    await click('Privacy');
    await click('Request data access');
    expect(reserve).toHaveBeenCalledOnce();
    await act(async () => window.dispatchEvent(new Event('pagehide')));
    await act(async () => finish());
    expect(handle.mock.calls.some(([req]) => req.method === 'POST')).toBe(false);
    expect(node.textContent).not.toContain('Blue room');
  });

  it.each([false, true])('reads the matching claim after a submission with lost reply %s', async lost => {
    const submitted = operations.createItemClaim.example.output;
    const match = { itemId: submitted.itemId, evidenceRef: 'desk-proof' };
    const posts: ApiRequest[] = [];
    let operation = '';
    const binding = active(req => {
      if (req.path.endsWith('/claims')) {
        posts.push(req);
        if (lost) throw new Error();
        return submitted;
      }
      if (req.path.includes('/workplace-operations/')) {
        operation = req.path.split('/').at(-1)!;
        return { result: { state: 'COMMITTED', recordId: submitted.id, version: submitted.version } };
      }
      if (req.path.endsWith('/claims/' + submitted.id)) return operations.getItemClaim.example.output;
      return basic(req);
    }, { ...visit, match })!;
    await show(<VisitorClient binding={binding} />);
    await click('Help');
    const field = node.querySelector<HTMLInputElement>('[name="ownership"]')!;
    expect(field.labels?.[0].textContent).toContain('identify your item');
    field.value = 'Private mark';
    await click('Submit claim');
    await see('review your claim');
    await click('Refresh claim');
    expect(posts).toHaveLength(1);
    expect(JSON.parse(posts[0].body!)).toEqual({ ...match, ownership: 'Private mark' });
    if (lost) expect(operation).toBe(posts[0].headers['idempotency-key']);
    expect(node.innerHTML).not.toMatch(/Private mark|desk-proof|stitching|Submit claim/);
    await act(async () => binding.session.close());
  });

  it('paginates approved locations, preserves the form and recovers a lost report without resending', async () => {
    const posts: ApiRequest[] = [];
    const binding = active(req => {
      if (req.path.includes('/locations')) {
        expect(req.path).toContain('buildingId=tower-b');
        const second = req.path.includes('cursor=next');
        return { mapVersion: 4, nextCursor: second ? null : 'next',
          locations: [{ ...operations.listWayfindingLocations.example.output.locations[1],
            id: second ? 'lift' : 'room', label: second ? 'Lift' : 'Room' }] };
      }
      if (req.path.endsWith('/items')) { posts.push(req); throw new Error(); }
      if (req.path.includes('/workplace-operations/')) {
        expect(req.path.endsWith(posts[0].headers['idempotency-key'])).toBe(true);
        return { result: { state: 'COMMITTED', recordId: 'report-a', version: 1 } };
      }
      return basic(req);
    })!;
    await show(<VisitorClient binding={binding} />);
    await click('Help');
    node.querySelector<HTMLInputElement>('[name="category"]')!.value = 'Bag';
    node.querySelector<HTMLInputElement>('[name="description"]')!.value = 'Brown';
    await click('More locations');
    await see('Lift');
    await click('Previous locations');
    await click('More locations');
    await see('Lift');
    node.querySelector('select')!.value = 'lift';
    await click('Send report');
    await see('Report recorded');
    expect(posts).toHaveLength(1);
    expect(JSON.parse(posts[0].body!)).toMatchObject({ locationId: 'lift', category: 'Bag', description: 'Brown', kind: 'LOST' });
    expect(find('Send report')).toBeUndefined();
    await act(async () => binding.session.close());
  });
});

describe('Rotating guest pass', () => {
  async function advance(ms: number) { await act(async () => vi.advanceTimersByTimeAsync(ms)); }
  async function open(binding: NonNullable<ReturnType<typeof bindVisitor>>) {
    await show(<VisitorClient binding={binding} />);
    await advance(10);
    await act(async () => find('Campus pass')!.click());
    await advance(10);
  }
  const timed = (n: number) => ({ ...richPass, credentialId: 'credential-' + n, presentationRef: 'sensitive-' + n,
    expiresAt: new Date(Date.now() + 500).toISOString() });

  it('rechecks the itinerary before rotation, replaces expired material and stops on Escape', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const issues: ApiRequest[] = [];
    const trace: string[] = [];
    const journal = testJournal();
    const reserve = vi.spyOn(journal, 'reserve');
    const binding = active(req => {
      if (req.path.endsWith('/credentials')) {
        issues.push(req);
        trace.push('issue');
        return timed(issues.length);
      }
      if (req.path.includes('itinerary')) trace.push('visit');
      return basic(req);
    }, { ...visit, present: credential => <span>{credential.credentialId}</span> }, grant, undefined, journal)!;
    await open(binding);
    expect(node.textContent).toContain('credential-1');
    trace.length = 0;
    await advance(510);
    expect(trace.slice(0, 2)).toEqual(['visit', 'issue']);
    expect(node.textContent).toContain('credential-2');
    expect(node.textContent).not.toMatch(/sensitive-|credential-1/);
    expect(issues).toHaveLength(2);
    expect(JSON.parse(issues[0].body!).issuanceId).not.toEqual(JSON.parse(issues[1].body!).issuanceId);
    expect(reserve).not.toHaveBeenCalled();
    await act(async () => { find('Close pass')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
    expect(document.activeElement).toBe(find('Campus pass'));
    await advance(1500);
    expect(issues).toHaveLength(2);
    expect(node.textContent).not.toContain('credential-2');
    await act(async () => binding.session.close());
  });

  it('clears the expired pass without another issue if the visit is no longer eligible', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    let checkedOut = false;
    let count = 0;
    const binding = active(req => {
      if (req.path.endsWith('/credentials')) return timed(++count);
      if (req.path.includes('itinerary') && checkedOut) throw new Error();
      return basic(req);
    })!;
    await open(binding);
    expect(node.textContent).toContain('Protected display');
    checkedOut = true;
    await advance(1000);
    expect(node.textContent).not.toMatch(/Blue room|Protected display|Campus pass/);
    expect(count).toBe(1);
    expect(() => binding.session.guard).toThrow();
  });

  it('rejects a late renewal after page lock and never redisplays the expired credential', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    let finish!: (v: unknown) => void;
    let count = 0;
    const binding = active(req => {
      if (req.path.endsWith('/credentials')) return ++count === 1 ? timed(1) : new Promise(resolve => { finish = resolve; });
      return basic(req);
    })!;
    await open(binding);
    await advance(510);
    expect(count).toBe(2);
    expect(node.textContent).not.toContain('Protected display');
    await act(async () => { window.dispatchEvent(new Event('offline')); window.dispatchEvent(new Event('online')); });
    await act(async () => finish(timed(2)));
    await advance(1500);
    expect(count).toBe(2);
    expect(node.textContent).not.toMatch(/Blue room|Protected display|Campus pass/);
    expect(() => binding.workplace!.session.guard).toThrow();
  });

  it('stops after an ambiguous issue without automatic retry', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    let count = 0;
    const binding = active(req => {
      if (req.path.endsWith('/credentials')) { count++; throw new Error(); }
      return basic(req);
    })!;
    await open(binding);
    await advance(3000);
    expect(node.textContent).toContain('Pass unconfirmed');
    expect(count).toBe(1);
    await act(async () => binding.session.close());
  });

  it('closes both scopes when the grant expires before the itinerary or pass', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const handle = (req: ApiRequest) => req.path.endsWith('/credentials') ? richPass : basic(req);
    const api = createApiClient({ authority: grant, transport: testTransport(handle) });
    const binding = bindVisitor(api, grant, { ...access, visit, workplace: tower(handle), grantEndsAtMs: Date.now() + 250 })!;
    await open(binding);
    expect(node.textContent).toContain('Protected display');
    await advance(300);
    expect(node.textContent).not.toMatch(/Blue room|Protected display|Campus pass/);
    expect(() => binding.session.guard).toThrow();
    expect(() => binding.workplace!.session.guard).toThrow();
  });
});

describe('Owner-issued visitor services', () => {
  const ticket = {
    ...operations.getParkingSession.example.output, payer: 'VISITOR', state: 'EXIT_REQUESTED',
    settlement: { obligationId: 'due-1', state: 'UNPAID', feePaise: 4000, cashPaise: 4000, benefitPaise: 0 },
  };
  const valet = operations.requestValetReturn.example.output;
  const parkingPolicy = {
    ...access, eligibilityExpiresAtMs: commerce.eligibilityExpiresAtMs,
    eligibilityVersion: commerce.eligibilityVersion, services: ['PARKING'] as const,
  };
  const parkingOwner = { ...grant, permissions: rights('getVisitorItinerary', 'getParkingSession', 'requestValetReturn',
    'getMobilityOperation') };
  const checkout = async () => {};
  const create = (authority: Authority, handle: Handle) =>
    createApiClient({ authority, transport: testTransport(handle) });
  const browsing = { ...grant, permissions: rights('getVisitorItinerary', 'getOutletMenu') };
  const menuOnly = { ...commerce, services: ['FOOD'] as const, visit: { ...visit, menuOnly: true } };

  it('allows explicit menu browsing with no payment, journal, basket or order rights', async () => {
    const calls: ApiRequest[] = [];
    const api = create(browsing, request => {
      calls.push(request);
      if (!request.path.includes('/menu')) return basic(request);
      const menu = operations.getOutletMenu.example.output;
      return request.path.includes('cursor=more') ? { ...menu,
        items: [{ ...menu.items[0], name: 'Coffee', stock: 0 }] } : { ...menu, nextCursor: 'more' };
    });
    const binding = bindVisitor(api, browsing, { ...access, ...menuOnly })!;
    await show(<VisitorClient binding={binding} />);
    await click('Food');
    await see('Lunch');
    expect(node.textContent).toContain('₹200');
    expect(node.textContent).toContain('Ordering and payment are unavailable');
    expect(node.textContent).not.toContain('Your basket');
    expect(find('Add one Lunch')).toBeUndefined();
    expect(find('Review pickup')).toBeUndefined();
    await click('More items');
    await see('Coffee');
    await see('Sold out');
    await click('Previous items');
    await see('Lunch');
    await click('Refresh menu');
    expect(calls.every(request => request.method === 'GET' && /itinerary|menu/.test(request.path))).toBe(true);
    await act(async () => binding.session.close());
  });

  it.each(['expired', 'other outlet', 'other service', 'no permission', 'different response'] as const)(
    'denies a read-only menu with %s', async reason => {
      const actor = reason === 'no permission' ? { ...browsing, permissions: rights('getVisitorItinerary') } : browsing;
      const reads = vi.fn(() => ({ ...operations.getOutletMenu.example.output, outletId: 'other' }));
      const api = create(actor, request => request.path.includes('/menu') ? reads() : basic(request));
      const binding = bindVisitor(api, actor, { ...access, ...menuOnly,
        ...(reason === 'expired' && { eligibilityExpiresAtMs: 1 }),
        ...(reason === 'other outlet' && { outletIds: ['other'] }),
        ...(reason === 'other service' && { services: ['PARKING'] as const }),
      })!;
      await show(<VisitorClient binding={binding} />);
      await click('Food');
      await see('This service isn’t available');
      expect(reads).toHaveBeenCalledTimes(reason === 'different response' ? 1 : 0);
      expect(node.textContent).not.toContain('Lunch');
      await act(async () => binding.session.close());
    });

  function payer(handle: Handle) {
    const authority = { ...grant, resource: ticket.id, grantId: 'parking-payer',
      grantVersion: ticket.version, permissions: finance };
    return {
      ...parkingPolicy, api: create(authority, handle), authority, parentGrantId: grant.grantId,
      resourceId: ticket.id, obligationId: ticket.settlement.obligationId, parkingVersion: ticket.version,
      kind: 'VISIT_PARKING_PAYMENT' as const, services: ['PARKING_PAYMENT'] as const, journal: testJournal(),
    };
  }

  it.each([
    { ...commerce, eligibilityVersion: 0 }, { ...commerce, eligibilityExpiresAtMs: 1 },
    { ...commerce, services: [] }, { ...commerce, services: ['FOOD', 'FOOD_PAYMENT'], outletIds: ['other'] },
    { ...commerce, services: ['FOOD'] },
  ] as const)('never derives commerce from a link or unrelated permissions %o', async service => {
    const calls: string[] = [];
    const api = create(grant, req => { calls.push(req.path); return basic(req); });
    const binding = bindVisitor(api, grant, { ...access, ...service, visit }, checkout, testJournal())!;
    await show(<VisitorClient binding={binding} />);
    await click('Food');
    await click('Parking');
    expect(calls.some(path => /outlets|parking|payment/.test(path))).toBe(false);
    expect(find('Campus pass')).toBeTruthy();
    await act(async () => binding.session.close());
  });

  it('does not use member-level food payment permissions to fund parking', async () => {
    const calls: string[] = [];
    const binding = active(req => {
      calls.push(req.path);
      return req.path.includes('/parking/') ? ticket : basic(req);
    }, visit, grant, checkout)!;
    await show(<VisitorClient binding={binding} />);
    await click('Parking');
    await see('This service isn’t available');
    expect(calls.some(path => path.includes('payment-intents'))).toBe(false);
    await act(async () => binding.session.close());
  });

  it.each([
    { parentGrantId: 'other' }, { memberId: 'other' }, { visitId: 'other' }, { entitlementId: 'other' },
    { invitationId: 'other' }, { towerId: 'other' }, { resourceId: 'another-ticket' },
    { eligibilityVersion: 5 }, { parkingVersion: 8 }, { obligationId: '' }, { services: [] },
  ] as const)('rejects a mismatched active parking grant %o before contacting a service', drift => {
    const handle = vi.fn();
    const api = create(parkingOwner, handle);
    const parkingPayer = { ...payer(handle), ...drift };
    expect(bindVisitor(api, parkingOwner, { ...parkingPolicy, visit, parkingPayer })).toBeUndefined();
    expect(handle).not.toHaveBeenCalled();
    api.close();
    parkingPayer.api.close();
  });

  it.each([{ version: ticket.version + 1 }, { settlement: { ...ticket.settlement, obligationId: 'different' } }])(
    'withholds finance when parking details changed %o', async drift => {
      const payment = vi.fn();
      const api = create(parkingOwner, req => req.path.includes('/parking/') ? { ...ticket, ...drift } : basic(req));
      const binding = bindVisitor(api, parkingOwner, { ...parkingPolicy, visit, parkingPayer: payer(payment) }, checkout, testJournal())!;
      await show(<VisitorClient binding={binding} />);
      await click('Parking');
      await see('This service isn’t available');
      expect(payment).not.toHaveBeenCalled();
      await act(async () => binding.session.close());
    });

  it.each([false, true])('uses the active ticket payer and checks the owning record again before paying, changed %s', async changed => {
    const memberCalls: string[] = [];
    const paymentCalls: ApiRequest[] = [];
    let reads = 0;
    let paid = false;
    const api = create(parkingOwner, req => {
      memberCalls.push(req.path);
      if (!req.path.includes('/parking/')) return basic(req);
      reads++;
      return changed && reads > 1 ? { ...ticket, version: ticket.version + 1 } : ticket;
    });
    const parkingPayer = payer(req => {
      paymentCalls.push(req);
      if (req.path.endsWith('/due-1')) return { ...operations.createPaymentIntent.example.output,
        obligationId: 'due-1', sourceType: 'PARKING', sourceId: ticket.id,
        grossPaise: 4000, discountPaise: 0, benefitPaise: 0, cashDuePaise: 4000,
        status: paid ? 'CONFIRMED' : 'OPEN', version: paid ? 2 : 1 };
      if (req.path.endsWith('/methods')) return operations.getPaymentMethods.example.output;
      if (req.path.endsWith('/attempts')) return {
        obligationId: 'due-1', flow: 'HOSTED', checkoutHandle: 'private', version: 2,
        attempt: { attemptId: 'attempt-a', status: 'PENDING', method: 'CARD', amountPaise: 4000 },
      };
      throw new Error();
    });
    const reserve = vi.spyOn(parkingPayer.journal, 'reserve');
    const memberJournal = testJournal();
    const memberReserve = vi.spyOn(memberJournal, 'reserve');
    const binding = bindVisitor(api, parkingOwner, { ...parkingPolicy, visit, parkingPayer },
      async () => { paid = true; }, memberJournal)!;
    await show(<VisitorClient binding={binding} />);
    await click('Parking');
    await until(() => !!find('Pay by card'));
    expect(find('Pay by meal card')).toBeUndefined();
    await click('Pay by card');
    await see(changed ? 'This service isn’t available' : 'Payment confirmed');
    expect(reads).toBe(2);
    expect(paymentCalls.filter(req => req.method === 'POST')).toHaveLength(changed ? 0 : 1);
    expect(paymentCalls.every(req => req.path.includes('payment-intents/due-1'))).toBe(true);
    expect(memberCalls.every(path => !path.includes('payment-intents'))).toBe(true);
    expect(memberReserve).not.toHaveBeenCalled();
    expect(reserve).toHaveBeenCalledTimes(changed ? 0 : 1);
    expect(node.innerHTML).not.toContain('private');
    await act(async () => binding.session.close());
    expect(() => binding.payer!.session.guard).toThrow();
  });

  it('recovers a lost active valet request using its operation ID and the same ticket', async () => {
    const effects: string[] = [];
    let lookup = '';
    const api = create(parkingOwner, req => {
      if (req.path.endsWith('/retrieval')) {
        effects.push(req.headers['idempotency-key']);
        throw new Error();
      }
      if (req.path.includes('mobility/operations/')) {
        lookup = req.path.split('/').at(-1)!;
        return { id: lookup, result: { state: 'COMMITTED', entityId: valet.id, version: valet.version } };
      }
      if (req.path.includes('parking/sessions/')) return effects.length ? valet : {
        ...valet, version: 1, service: { mode: 'VALET', custody: { state: 'PARKED' } },
      };
      return basic(req);
    });
    const binding = bindVisitor(api, parkingOwner, { ...parkingPolicy, visit: { ...visit, parkingId: valet.id } },
      undefined, testJournal())!;
    await show(<VisitorClient binding={binding} />);
    await click('Parking');
    await click('Request vehicle return');
    await see('The valet received your request');
    expect(effects).toEqual([lookup]);
    expect(find('Request vehicle return')).toBeUndefined();
    await act(async () => binding.session.close());
  });

  it.each(['PARKED', 'REQUESTED', 'RETURNED'])('limits RETURN to an existing request, state %s', async state => {
    const paths: string[] = [];
    const binding = limited(req => {
      paths.push(req.path);
      if (req.path.includes('outstanding-service')) return { kind: 'RETURN', resourceId: valet.id, version: valet.version, expiresAt: future };
      return { ...valet, service: { mode: 'VALET', custody: { state } }, settlement: ticket.settlement };
    }, 'RETURN', valet.id)!;
    await show(<VisitorClient binding={binding} />);
    await see(state === 'REQUESTED' ? 'Give the valet your PIN' : 'service is no longer available');
    expect(paths).toHaveLength(2);
    expect(node.textContent).not.toMatch(/Campus pass|Request vehicle return|Pay by|Payer|Fee|Receipt|Send report/);
    await act(async () => binding.session.close());
  });

  it.each([
    { version: 99 }, { reviewOpen: true }, { status: 'AWAITING_FUNDING' }, { status: 'COLLECTED' },
  ])('shows only a funded and current pickup after checkout %o', async mismatch => {
    const order = operations.getFoodOrder.example.output;
    const binding = limited(req => req.path.includes('outstanding-service')
      ? { kind: 'ORDER', resourceId: order.orderId, version: order.version, expiresAt: future }
      : { ...order, ...mismatch })!;
    await show(<VisitorClient binding={binding} />);
    await see('pickup is no longer available');
    expect(node.textContent).not.toMatch(/SMS or WhatsApp|Review payment|Your pickup/);
    await act(async () => binding.session.close());
  });

  it.each(['ORDER', 'PARKING_PAYMENT', 'RETURN'] as const)('rejects wrong %s scope and stale owner proof', async kind => {
    const resource = kind === 'ORDER' ? 'meal-42' : ticket.id;
    const permissions = kind === 'PARKING_PAYMENT' ? parking :
      rights('getOutstandingVisitService', kind === 'ORDER' ? 'getFoodOrder' : 'getParkingSession');
    const actor = { ...grant, resource, permissions };
    const handle = vi.fn(() => ({ kind, resourceId: resource, version: 2, expiresAt: future }));
    const api = create(actor, handle);
    const remaining = { kind, id: itinerary.id, memberId: itinerary.memberId, resourceId: resource };
    const record = { ...access, kind, resourceId: resource, remaining };
    expect(bindVisitor(api, actor, { ...record, kind: 'CLAIM' })).toBeUndefined();
    expect(bindVisitor(api, actor, { ...record, memberId: 'other-member' })).toBeUndefined();
    expect(bindVisitor(api, actor, { ...record, visitId: 'other-visit' })).toBeUndefined();
    expect(bindVisitor(api, actor, { ...record, resourceId: 'other-resource' })).toBeUndefined();
    expect(bindVisitor(api, actor, { ...record, workplace: tower(basic) })).toBeUndefined();
    expect(handle).not.toHaveBeenCalled();
    const binding = bindVisitor(api, actor, record)!;
    remaining.resourceId = 'changed-after-binding';
    await show(<VisitorClient binding={binding} />);
    await see('This service is unavailable');
    expect(handle).toHaveBeenCalledTimes(1);
    expect(node.textContent).not.toContain('Campus pass');
    await act(async () => binding.session.close());
  });
});

describe('Private visitor handovers', () => {
  const owner: Authority = { ...grant, permissions: grant.permissions.concat(rights('getValetPin', 'getFoodPickupCode')) };
  const requested = operations.requestValetReturn.example.output;
  const ready = { ...requested, version: 3, service: { mode: 'VALET',
    custody: { state: 'REQUESTED', readyAt: new Date(Date.now() - 1000).toISOString() } } };
  const parkingVisit = { ...visit, parkingId: requested.id };
  const pin = { ...operations.getValetPin.example.output, expiresAt: future };

  it('shows no PIN before attendant readiness and discards a late reveal after leaving parking', async () => {
    let finish!: (value: unknown) => void;
    const pending = new Promise(resolve => { finish = resolve; });
    const requests: ApiRequest[] = [];
    let allowed = false;
    const binding = active(req => {
      requests.push(req);
      if (req.path.endsWith('/park-2')) return allowed ? ready : requested;
      if (req.path.endsWith('/pin')) return pending;
      return basic(req);
    }, parkingVisit, owner)!;
    await show(<VisitorClient binding={binding} />);
    await click('Parking');
    await see('Wait for the attendant');
    expect(find('Show valet PIN')).toBeUndefined();
    expect(requests.some(req => req.path.endsWith('/pin'))).toBe(false);
    allowed = true;
    await act(async () => { await binding.session.invalidate('getParkingSession'); });
    await click('Show valet PIN');
    await until(() => requests.some(req => req.path.endsWith('/pin')));
    await click('Visit');
    expect(requests.find(req => req.path.endsWith('/pin'))?.signal.aborted).toBe(true);
    await act(async () => finish(pin));
    await click('Parking');
    expect(node.innerHTML).not.toContain(pin.pin);
    expect(localStorage.length + sessionStorage.length).toBe(0);
    await act(async () => binding.session.close());
  });

  it.each([{ id: 'other-ticket' }, { expiresAt: '2000-01-01T01:00:00Z' }])(
    'keeps an expired or unrelated PIN off the screen %o', async drift => {
      const binding = active(req => {
        if (req.path.endsWith('/park-2')) return ready;
        if (req.path.endsWith('/pin')) return { ...pin, ...drift };
        return basic(req);
      }, parkingVisit, owner)!;
      await show(<VisitorClient binding={binding} />);
      await click('Parking');
      await click('Show valet PIN');
      await see('couldn’t verify the valet PIN');
      expect(node.innerHTML).not.toContain(pin.pin);
      await act(async () => binding.session.close());
    });

  it('removes a pickup code on writer expiry and on Escape, issuing a new uncached read only on request', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const requests: ApiRequest[] = [];
    const binding = active(req => {
      if (req.path.endsWith('/meal-42')) return operations.getFoodOrder.example.output;
      if (req.path.endsWith('/pickup-code')) {
        requests.push(req);
        return { ...operations.getFoodPickupCode.example.output, expiresAt: new Date(Date.now() + 400).toISOString() };
      }
      return basic(req);
    }, { ...visit, orderIds: ['meal-42'] }, owner)!;
    const tick = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));
    await show(<VisitorClient binding={binding} />);
    await tick(20);
    await act(async () => find('Food')!.click());
    await tick(20);
    await act(async () => find('Show pickup code')!.click());
    await tick(20);
    expect(node.textContent).toContain('002156');
    await tick(450);
    expect(node.innerHTML).not.toContain('002156');
    expect(requests).toHaveLength(1);
    await act(async () => find('Show pickup code')!.click());
    await tick(20);
    await act(async () => {
      find('Hide pickup code')!.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Escape' }));
    });
    expect(node.innerHTML).not.toContain('002156');
    expect(requests).toHaveLength(2);
    expect(requests.every(req => !req.headers['if-none-match'] && !req.body && req.method === 'GET')).toBe(true);
    await act(async () => binding.session.close());
  });
});
