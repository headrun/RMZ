// @vitest-environment jsdom
import { operations, type Authority, type OperationName } from '@rmz/contracts';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { ApiError, createApiClient, type ApiClient, type ApiTransport } from '../../../../packages/api-clients/src';
import type { BrowserJournal } from '../../../../packages/api-clients/src/browser-journal';
import { logoutPilot, openPilotSession, type PilotSession } from '../../client';
import Partner from '../partner';

vi.mock('../../client', () => ({ openPilotSession: vi.fn(), logoutPilot: vi.fn() }));

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

const text = () => container.textContent ?? '';
const render = () => act(async () => root.render(<Partner />));
async function see(content: string) {
  const deadline = Date.now() + 2000;
  while (!text().includes(content) && Date.now() < deadline) {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 1)); });
  }
  expect(text()).toContain(content);
}
function button(label: string) {
  const action = [...container.querySelectorAll('button')].find(item => item.textContent === label);
  if (!action) throw new Error('Missing action ' + label);
  return action;
}
const click = (label: string) => act(async () => button(label).click());
const field = (name: string) => container.querySelector<HTMLInputElement>('input[name="' + name + '"]')!;

function grant(role: 'outlet' | 'organiser', operationsAllowed: OperationName[]): Authority {
  return {
    principal: 'pilot-' + role, tenant: 'headrun', campus: 'headrun-pilot', sessionId: 'session-1', role,
    grantId: 'pilot-' + role + '-' + role + '-a', grantVersion: 1, resource: role + '-a', shiftId: 'shift-' + role,
    permissions: operationsAllowed.map(key => operations[key].permission),
  };
}
const outlet = grant('outlet', ['listOutletOrders', 'createPublication', 'previewPublication', 'schedulePublication', 'getContentOperation']);
const organiser = grant('organiser', ['listCampusEvents', 'createCampusEvent', 'getEventOperation']);
function staff(actor: Authority): Authority {
  const assignment = (actor.role === 'outlet' ? 'a' : 'b').repeat(64);
  return { ...actor, principal: crypto.randomUUID(), grantVersion: 3,
    grantId: 'staff-' + assignment, shiftId: 'staff-shift-' + assignment };
}
type Adapter = Awaited<ReturnType<BrowserJournal['partner']>>;
function store(pending?: Adapter['pending']) {
  const reserve = vi.fn<Adapter['reserve']>(async () => {});
  const resolve = vi.fn<Adapter['resolve']>(async () => {});
  const journal = {
    portal: { reserve: vi.fn(), acknowledge: vi.fn(), review: vi.fn() },
    reserve: vi.fn(), acknowledge: vi.fn(), pending: vi.fn(), review: vi.fn(),
    partner: vi.fn(async () => ({ reserve, resolve, pending })), close: vi.fn(),
  } satisfies BrowserJournal;
  return { journal, reserve, resolve };
}

function pilot(authorities = [organiser, outlet]) {
  const controller = new AbortController();
  const transport = vi.fn<ApiTransport>(async request => {
    const headers = { 'x-correlation-id': request.headers['x-correlation-id'] };
    if (request.path === '/api/v1/outlets/outlet-a/orders') {
      const order = { ...operations.listOutletOrders.example.output.items[0], outletId: 'outlet-a' };
      return { status: 200, headers, body: { items: [order] } };
    }
    if (request.path === '/api/v1/events') {
      if (!request.body) return { status: 200, headers, body: { items: [] } };
      const { eventRef: _reference, ...input } = JSON.parse(request.body);
      return { status: 200, headers, body: { ...input, id: 'event-1', version: 1, state: 'PUBLISHED' } };
    }
    throw new Error('Unexpected operation');
  });
  const session = {
    authorities, sessionId: 'session-1', portal: 'partner', mfaVerified: false,
    expiresAt: new Date(Date.now() + 300_000).toISOString(), signal: controller.signal,
    createClient: vi.fn((authority: Authority) => createApiClient({ authority, transport })),
    tenant: vi.fn(), revalidate: vi.fn(async () => true), close: vi.fn(() => controller.abort()),
    logout: vi.fn(async () => controller.abort()),
    journal: vi.fn(async (actor: Authority, api: ApiClient): Promise<BrowserJournal> => {
      if (!api.matches(actor)) throw new Error();
      return store().journal;
    }),
  } satisfies PilotSession;
  vi.mocked(openPilotSession).mockResolvedValue(session);
  return { session, transport };
}

it('keeps grants, workspace labels and previews out of the server response', () => {
  const page = renderToStaticMarkup(<Partner />);
  expect(page).not.toMatch(/Courtyard|outlet-a|organiser-a|preview|meal-42|Create event/i);
  expect(openPilotSession).not.toHaveBeenCalled();
});

it('retires a named outlet on revocation and opens only the fresh organiser assignment', async () => {
  const cashier = staff(outlet);
  const { session } = pilot([cashier]);
  const first = store();
  session.journal.mockResolvedValue(first.journal);
  await render();
  await see('meal-42');
  await click('Offers');
  field('title').value = 'Unsaved offer';
  expect(session.createClient).toHaveBeenCalledExactlyOnceWith(cashier);
  expect(container.querySelector('nav[aria-label="Partner assignment"]')).toBeNull();
  expect(text()).not.toMatch(/Create event|Admissions|Payouts|Verify pickup/);
  await act(async () => session.close());
  await see('Your workspace is locked');
  expect(first.journal.close).toHaveBeenCalled();
  expect(session.createClient.mock.results[0].value.matches(cashier)).toBe(false);
  expect(field('title')).toBeNull();
  const host = staff(organiser);
  const { session: fresh } = pilot([host]);
  await act(async () => { window.dispatchEvent(new Event('online')); });
  await see('Create event');
  expect(fresh.createClient).toHaveBeenCalledExactlyOnceWith(host);
  expect(container.querySelector('nav[aria-label="Partner assignment"]')).toBeNull();
  expect(text()).not.toMatch(/Orders|Offers|Courtyard Café|Admissions/);
  await click('Create event');
  expect(field('title').value).toBe('');
});

it('never opens a named client after the active assignment check fails', async () => {
  const { session, transport } = pilot([staff(outlet)]);
  session.revalidate.mockResolvedValue(false);
  await render();
  await see('couldn’t verify this assignment');
  expect(session.createClient).not.toHaveBeenCalled();
  expect(session.journal).not.toHaveBeenCalled();
  expect(transport).not.toHaveBeenCalled();
});

it('rejects a named assignment that expires during the session check', async () => {
  const { session } = pilot([staff(organiser)]);
  session.revalidate.mockImplementationOnce(async () => {
    session.expiresAt = new Date(0).toISOString();
    return true;
  });
  await render();
  await see('couldn’t verify this assignment');
  expect(session.createClient).not.toHaveBeenCalled();
  expect(session.journal).not.toHaveBeenCalled();
});

it('keeps the named outlet’s business day, benefits and effective terms scoped, and reports access loss', async () => {
  const owner = staff(grant('outlet', ['getScopedReport', 'getOutletBenefits', 'getPartnerTerms', 'getPartnerPayouts']));
  const { transport } = pilot([owner]);
  let denied = false;
  transport.mockImplementation(async request => {
    const url = new URL(request.path, 'https://local.invalid');
    const correlationId = request.headers['x-correlation-id'];
    const headers = { 'x-correlation-id': correlationId };
    const day = url.searchParams.get('day');
    const report = { ...operations.getScopedReport.example.output, day };
    if (url.pathname === '/api/v1/reports/OUTLET_DAILY') {
      if (denied) return { status: 403, headers, body: { code: 'FORBIDDEN', message: 'Denied', retry: 'NEVER', correlationId } };
      return { status: 200, headers, body: report };
    }
    if (url.pathname === '/api/v1/reports/outlets/outlet-a/benefits' && url.searchParams.get('snapshotVersion') === String(report.version)) {
      return { status: 200, headers, body: { ...operations.getOutletBenefits.example.output,
        outletId: owner.resource, asOf: report.asOf, version: report.version, day } };
    }
    if (url.pathname === '/api/v1/finance/partners/outlet-a/terms') {
      return { status: 200, headers, body: { ...operations.getPartnerTerms.example.output, partnerId: owner.resource,
        partnerKind: 'OUTLET', dueBasis: 'FULFILMENT' } };
    }
    if (url.pathname === '/api/v1/finance/partners/outlet-a/payouts') {
      return { status: 200, headers, body: operations.getPartnerPayouts.example.output };
    }
    throw new Error('Unexpected operation');
  });
  await render();
  await see('Voucher redemptions');
  expect(text()).toContain('Accepted orders placed on the selected date in IST');
  expect(text()).toContain('₹1,000');
  expect(text()).not.toMatch(/Sample|Export daily report|Offers|Create event/);
  denied = true;
  await click('Refresh report');
  await see('Check this assignment with your campus administrator');
  expect(text()).not.toMatch(/₹1,000|Voucher redemptions|No daily report/);
  await click('Payouts');
  await see('days after fulfilment');
  await see('₹34,700');
  expect(transport.mock.calls.every(([request]) => request.method === 'GET')).toBe(true);
});

it('opens only the current grant, closes its journal on switch and clears unsubmitted offers', async () => {
  const { session } = pilot();
  const first = store();
  session.journal.mockResolvedValueOnce(first.journal);
  await render();
  await see('meal-42');
  expect(session.createClient).toHaveBeenCalledWith(outlet);
  expect(text()).not.toMatch(/Create event|Payouts|Confirm pickup/);
  await click('Offers');
  field('title').value = 'Private draft';
  const switcher = button('Event organiser');
  switcher.focus();
  await click('Event organiser');
  await see('No events on this assignment');
  expect(document.activeElement).toBe(switcher);
  expect(switcher.getAttribute('aria-pressed')).toBe('true');
  expect(session.createClient.mock.results[0].value.matches(outlet)).toBe(false);
  expect(first.journal.close).toHaveBeenCalled();
  expect(text()).not.toMatch(/meal-42|Private draft|Courtyard Café|Admissions/);
  await click('Outlet');
  await see('meal-42');
  await click('Offers');
  expect(field('title').value).toBe('');
  expect(session.createClient.mock.calls.map(([grant]) => grant.role)).toEqual(['outlet', 'organiser', 'outlet']);
});

it('publishes only a free event at the approved venue and journals just its opaque reference', async () => {
  const { session, transport } = pilot([organiser]);
  const { journal, reserve, resolve } = store();
  session.journal.mockResolvedValue(journal);
  await render();
  await see('No events on this assignment');
  expect(container.querySelector('nav[aria-label="Partner assignment"]')).toBeNull();
  await click('Create event');
  expect(text()).toContain('free events only');
  expect(field('price')).toBeNull();
  const injectedPrice = document.createElement('input');
  injectedPrice.name = 'price';
  injectedPrice.value = '700';
  container.querySelector('form')!.append(injectedPrice);
  for (const [name, value] of Object.entries({
    title: 'Campus walk', capacity: '501', salesOpenAt: '2027-02-01T08:00', salesCloseAt: '2027-02-02T08:00',
    admissionOpensAt: '2027-02-02T08:30', admissionClosesAt: '2027-02-02T09:30',
    startsAt: '2027-02-02T09:00', endsAt: '2027-02-02T10:00',
  })) field(name).value = value;
  expect(field('capacity').max).toBe('500');
  expect(field('capacity').validity.rangeOverflow).toBe(true);
  field('capacity').removeAttribute('max');
  await click('Publish event');
  expect(text()).toContain('This venue allows up to 500 people.');
  expect(reserve).not.toHaveBeenCalled();
  field('capacity').value = '500';
  await click('Publish event');
  await see('Campus walk published.');
  const writes = transport.mock.calls.map(([request]) => request).filter(request => request.method === 'POST');
  expect(writes).toHaveLength(1);
  expect(JSON.parse(writes[0].body!)).toMatchObject({ capacity: 500, pricePaise: 0, venueId: 'courtyard', doorIds: ['door-a'] });
  const reference = { operation: 'createCampusEvent', id: writes[0].headers['idempotency-key'] };
  expect(reserve.mock.calls).toEqual([[reference]]);
  expect(resolve.mock.calls).toEqual([[reference]]);
});

it('checks the original operation on return without reissuing a command', async () => {
  const { session, transport } = pilot([organiser]);
  const ref = { operation: 'createCampusEvent', id: crypto.randomUUID() } as const;
  const restored = store(ref);
  session.journal.mockResolvedValue(restored.journal);
  transport.mockImplementationOnce(async request => ({
    status: 200, headers: { 'x-correlation-id': request.headers['x-correlation-id'] },
    body: { id: ref.id, outcome: { status: 'COMMITTED', resourceId: 'event-1', version: 1 } },
  }));
  await render();
  await see('Confirmation is missing');
  expect(text()).not.toContain('Create event');
  expect(transport).not.toHaveBeenCalled();
  await click('Check original status');
  await see('The earlier change was recorded');
  expect(transport.mock.calls[0][0].path).toBe('/api/v1/event-operations/' + ref.id + '?operation=createCampusEvent');
  expect(transport.mock.calls.every(([request]) => request.method === 'GET')).toBe(true);
  expect(restored.resolve).toHaveBeenCalledWith(ref);
  expect(restored.reserve).not.toHaveBeenCalled();
});

it('discards delayed setup and reconnects under fresh authority with no old workspace', async () => {
  const { session, transport } = pilot();
  let finish!: (journal: BrowserJournal) => void;
  const delayed = new Promise<BrowserJournal>(resolve => { finish = resolve; });
  const incoming = store();
  const outgoing = store();
  session.journal.mockReturnValueOnce(delayed).mockResolvedValueOnce(incoming.journal);
  await render();
  await see('Checking your assignment');
  await click('Event organiser');
  await see('No events on this assignment');
  await act(async () => finish(outgoing.journal));
  expect(outgoing.journal.close).toHaveBeenCalled();
  expect(outgoing.journal.partner).not.toHaveBeenCalled();
  expect(transport.mock.calls.map(([request]) => request.path)).toEqual(['/api/v1/events']);
  await act(async () => { window.dispatchEvent(new Event('offline')); });
  expect(incoming.journal.close).toHaveBeenCalled();
  expect(text()).not.toMatch(/Campus events|Create event|meal-42/);
  const { session: next } = pilot([outlet]);
  await act(async () => { window.dispatchEvent(new Event('online')); });
  await see('meal-42');
  expect(next.createClient).toHaveBeenCalledWith(outlet);
  expect(text()).not.toMatch(/Campus events|Create event|Event organiser/);
});

it('clears the active session even if the server cannot confirm logout', async () => {
  const { session } = pilot([organiser]);
  vi.mocked(logoutPilot).mockRejectedValueOnce(new Error('Offline'));
  await render();
  await see('Create event');
  await click('Sign out');
  await see('Sign-out is unconfirmed');
  expect(logoutPilot).toHaveBeenCalledWith('partner', session.sessionId);
  expect(session.signal.aborted).toBe(true);
  expect(text()).not.toMatch(/Campus events|Create event|Event organiser/);
});

it('blocks unrecoverable or unavailable storage and reopens only after a fresh check', async () => {
  const { session, transport } = pilot([outlet]);
  const expired = store();
  expired.journal.partner.mockRejectedValueOnce(new ApiError('UNKNOWN_OUTCOME', 'journal'));
  session.journal.mockResolvedValueOnce(expired.journal).mockRejectedValueOnce(new Error('private detail'));
  await render();
  await see('needs review');
  await click('Check again');
  await see('secure storage');
  expect(text()).not.toMatch(/private detail|Offers/);
  expect(transport).not.toHaveBeenCalled();
  await click('Check again');
  await see('meal-42');
});

it.each([
  [{ ...outlet, resource: 'other' }], [{ ...organiser, campus: 'other' }], [{ ...outlet, sessionId: 'old' }],
  [{ ...organiser, tenant: 'other' }], [outlet, { ...outlet, grantId: 'ambiguous' }],
  [{ ...outlet, principal: 'pilot-organiser' }], [{ ...organiser, shiftId: 'shift-outlet' }],
  [{ ...organiser, grantId: 'unrecognised' }], [{ ...organiser, permissions: [] }],
  [staff(outlet), organiser], [staff(outlet), staff(organiser)],
  [{ ...staff(outlet), grantVersion: 0 }], [{ ...staff(organiser), shiftId: undefined }],
  [{ ...staff(organiser), principal: 'pilot-organiser' }], [{ ...staff(outlet), principal: 'someone' }],
  [{ ...staff(outlet), shiftId: staff(organiser).shiftId }], [{ ...staff(organiser), grantId: 'staff-b' }],
  [{ ...staff(organiser), role: 'outlet' }], [{ ...staff(outlet), resource: 'outlet-b' }],
  [{ ...staff(outlet), tenant: 'other' }], [{ ...staff(organiser), campus: 'other' }],
  [{ ...staff(organiser), sessionId: 'old' }],
])('denies unknown or ambiguous assignments before opening a client', async (...actors) => {
  const { session } = pilot(actors);
  await render();
  expect(text()).toContain('No verified partner assignment');
  expect(session.createClient).not.toHaveBeenCalled();
  expect(session.journal).not.toHaveBeenCalled();
});

it('offers only free or approved test credit pricing to the organiser with effective terms', async () => {
  const paid = staff(grant('organiser', ['listCampusEvents', 'getOrganiserTerms', 'createCampusEvent', 'getEventOperation']));
  const { transport } = pilot([paid]);
  const send = transport.getMockImplementation()!;
  transport.mockImplementation(async request => {
    if (request.path !== '/api/v1/event-organiser/terms') return send(request);
    return { status: 200, headers: { 'x-correlation-id': request.headers['x-correlation-id'] },
      body: operations.getOrganiserTerms.example.output };
  });
  await render();
  await see('Effective terms');
  await click('Create event');
  expect(document.activeElement).toBe(field('title'));
  await click('Discard');
  expect(document.activeElement).toBe(button('Create event'));
  await click('Create event');
  expect(text()).toContain('Paid tickets use test credits');
  const price = [...container.querySelectorAll('label')].find(label => label.textContent?.startsWith('Ticket price'))!.querySelector('select')!;
  expect([...price.options].map(option => option.text)).toEqual(['Free entry', '₹150 · Test credits']);
  expect(price.value).toBe('free');
  await act(async () => {
    price.value = 'paid';
    price.dispatchEvent(new Event('change', { bubbles: true }));
  });
  for (const [name, value] of Object.entries({
    title: 'Courtyard class', capacity: '25', salesOpenAt: '2027-02-01T08:00', salesCloseAt: '2027-02-02T08:00',
    admissionOpensAt: '2027-02-02T08:30', admissionClosesAt: '2027-02-02T09:30',
    startsAt: '2027-02-02T09:00', endsAt: '2027-02-02T10:00',
  })) field(name).value = value;
  await click('Publish event');
  await see('Courtyard class published.');
  expect(document.activeElement).toBe(button('Create event'));
  const writes = transport.mock.calls.filter(([request]) => request.method === 'POST');
  expect(writes).toHaveLength(1);
  expect(JSON.parse(writes[0][0].body!)).toMatchObject({ pricePaise: 15_000, venueId: 'courtyard', doorIds: ['door-a'] });
});

it('accepts the customer code on the matching order and routes desk jobs to the runner with no redemption field', async () => {
  const cashier = staff(grant('outlet', ['listOutletOrders', 'getFoodOperation', 'redeemFoodPickup', 'getDeliveryProgress']));
  const { session, transport } = pilot([cashier]);
  const adapter = store();
  session.journal.mockResolvedValue(adapter.journal);
  const order = { ...operations.listOutletOrders.example.output.items[0], outletId: 'outlet-a' };
  const desk = { ...order, orderId: 'desk-meal', fulfilment: 'DESK' };
  let done = false;
  transport.mockImplementation(async request => {
    const headers = { 'x-correlation-id': request.headers['x-correlation-id'] };
    if (request.path === '/api/v1/orders/desk-meal/delivery') {
      return { status: 200, headers, body: operations.getDeliveryProgress.example.output };
    }
    if (request.path === '/api/v1/outlets/outlet-a/orders') {
      return { status: 200, headers, body: { items: [done ? { ...order, status: 'COLLECTED', version: 6 } : order, desk] } };
    }
    if (request.path !== '/api/v1/orders/meal-42/pickup') throw new Error();
    done = true;
    return { status: 200, headers, body: operations.redeemFoodPickup.example.output };
  });
  await render();
  await see('Delivery · Picked up');
  expect(text().match(/Verify pickup/g)).toHaveLength(1);
  await click('Verify pickup');
  field('pickupCode').value = '000321';
  await click('Confirm pickup');
  await see('Pickup confirmed for meal-42');
  await see('Collected');
  expect(document.activeElement?.getAttribute('data-state')).toBe('success');
  expect(text()).not.toMatch(/000321|Verify pickup/);
  const posted = transport.mock.calls.filter(([request]) => request.method === 'POST');
  expect(posted).toHaveLength(1);
  expect(JSON.parse(posted[0][0].body!)).toEqual({ code: '000321', expectedVersion: 5 });
  expect(adapter.reserve.mock.calls).toEqual([[{ operation: 'redeemFoodPickup', id: posted[0][0].headers['idempotency-key'] }]]);
  expect(adapter.resolve.mock.calls).toEqual(adapter.reserve.mock.calls);
});

it('decodes a single campus image locally and revalidates the assigned door before submitting a scan', async () => {
  const door = staff(grant('organiser', ['listCampusEvents', 'validateEventTicket', 'getEventOperation']));
  const { session, transport } = pilot([door]);
  const adapter = store();
  session.journal.mockResolvedValue(adapter.journal);
  const event = { ...operations.listCampusEvents.example.output.items[0], venueId: 'courtyard', doorIds: ['door-a'],
    admissionOpensAt: new Date(Date.now() - 60_000).toISOString(), admissionClosesAt: new Date(Date.now() + 60_000).toISOString() };
  transport.mockImplementation(async request => ({
    status: 200, headers: { 'x-correlation-id': request.headers['x-correlation-id'] },
    body: request.method === 'GET' ? { items: [event] } : operations.validateEventTicket.example.output,
  }));
  const close = vi.fn();
  vi.stubGlobal('createImageBitmap', async () => ({ width: 32, height: 32, close }));
  let rawValue = 'unrecognised';
  vi.stubGlobal('BarcodeDetector', class {
    async detect() { return [{ rawValue }]; }
  });
  const picker = vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(function (this: HTMLInputElement) {
    Object.defineProperty(this, 'files', { value: [new File(['sample'], 'image.png', { type: 'image/png' })] });
    this.dispatchEvent(new Event('change'));
  });
  try {
    await render();
    await see('Admissions');
    await click('Admissions');
    await see('Read campus pass');
    expect(container.querySelector('input')).toBeNull();
    await click('Read campus pass');
    await see('No pass submitted.');
    expect(adapter.reserve).not.toHaveBeenCalled();
    rawValue = 'pilot-' + crypto.randomUUID();
    await click('Read campus pass');
    await see('One entry confirmed.');
    expect(session.revalidate).toHaveBeenCalledTimes(2);
    expect(close).toHaveBeenCalledTimes(2);
    expect(text()).not.toContain(rawValue);
    const writes = transport.mock.calls.filter(([request]) => request.method === 'POST');
    expect(writes).toHaveLength(1);
    const [request] = writes[0];
    expect(request.path).toBe('/api/v1/tickets/validate');
    expect(JSON.parse(request.body!)).toEqual({ eventId: event.id, expectedVersion: event.version, doorId: 'door-a', presentationRef: rawValue });
    expect(adapter.reserve.mock.calls).toEqual([[{ operation: 'validateEventTicket', id: request.headers['idempotency-key'] }]]);
    expect(adapter.resolve.mock.calls).toEqual(adapter.reserve.mock.calls);
  } finally { picker.mockRestore(); }
});
