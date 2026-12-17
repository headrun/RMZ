// @vitest-environment jsdom
import { createApiClient, type ApiTransport } from '@rmz/api-clients';
import { operations, type Authority, type OperationName } from '@rmz/contracts';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Page from '../app/page';
import PreviewPage from '../app/preview/page';
import Layout from '../app/layout';
import { PartnerPortal, bindPartner } from '../src/connected';
import { Roster } from '../src/events';
import { OrderBoard, Sales } from '../src/orders';
import { PartnerPreview } from '../src/sample-workspace';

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
});
const render = (content: ReactNode) => act(async () => root.render(content));
function button(name: string) {
  const item = Array.from(container.querySelectorAll('button')).find(element => element.textContent === name);
  if (!item) throw new Error('Unavailable action ' + name);
  return item;
}
const click = (name: string) => act(async () => button(name).click());
async function choose(label: string, value: string) {
  const target = Array.from(container.querySelectorAll('label')).find(node => node.textContent?.startsWith(label))?.querySelector('select');
  if (!target) throw new Error('Missing choice ' + label);
  await act(async () => {
    target.value = value;
    target.dispatchEvent(new Event('change', { bubbles: true }));
  });
}
const text = () => container.textContent ?? '';
async function waitForText(marker: string) {
  const deadline = Date.now() + 3000;
  while (!text().includes(marker) && Date.now() < deadline) {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  }
  expect(text()).toContain(marker);
}
const grant = (role: string, resource: string, permissions: OperationName[]): Authority => ({
  principal: 'operator-A', role, tenant: 'T1', campus: 'C1', resource, sessionId: 'session-a', grantId: 'grant-a',
  grantVersion: 2, shiftId: 'shift-a', permissions: permissions.map(key => operations[key].permission),
});
function binding(auth: Authority, transport: ApiTransport, name = 'Assigned partner') {
  return bindPartner({ grant: auth, api: createApiClient({ authority: auth, transport }), name, campus: 'Campus' });
}
const orders = operations.listOutletOrders.example.output;

describe('W-23 · outlet', () => {
  it('keeps the default server response closed with no preview or tenant data', () => {
    const html = renderToStaticMarkup(<Page />);
    expect(html).toContain('verified partner session');
    expect(html).not.toMatch(/Cedar|Courtyard|preview|meal-42|Assigned partner/);
    expect(renderToStaticMarkup(<PartnerPreview />)).toMatch(/Synthetic preview/);
  });

  it('only serves the sample workspace in development', async () => {
    await expect(PreviewPage()).rejects.toThrow(/404/);
    try {
      vi.stubEnv('NODE_ENV', 'development');
      const page = await PreviewPage();
      const html = renderToStaticMarkup(<Layout>{page}</Layout>);
      expect(html).toContain('lang="en-IN"');
      expect(html).toContain('Synthetic preview');
      expect(renderToStaticMarkup(<Page />)).toContain('href="/preview"');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('filters POS status and separates owner actions from counter staff', async () => {
    await render(<PartnerPreview />);
    expect(text()).toContain('Out of stock');
    expect(text()).toContain('B-108');
    await choose('Show orders', 'review');
    expect(text()).toContain('B-106');
    expect(text()).not.toContain('B-108');
    await click('Sales & payouts');
    expect(text()).toContain('₹14,250');
    expect(text()).toContain('18 ratings');
    expect(text()).toContain('On hold');
    await choose('Preview assignment', 'staff');
    expect(text()).not.toMatch(/On hold|Sales & payouts|Offers|₹14,250|Confirm pickup/);
    expect(text()).toContain('B-108');
  });

  it('previews, edits, schedules and withdraws an offer', async () => {
    await render(<PartnerPreview />);
    await click('Offers');
    await click('Preview offer');
    expect(document.activeElement?.textContent).toContain('One bowl per order');
    await click('Edit offer');
    await act(async () => { await new Promise(requestAnimationFrame); });
    expect(document.activeElement).toBe(button('Preview offer'));
    await click('Preview offer');
    await click('Schedule offer');
    expect(text()).toContain('Offer scheduled.');
    await click('Withdraw offer');
    expect(text()).toContain('Offer withdrawn.');
    await click('Start another offer');
    expect(button('Preview offer').disabled).toBe(false);
  });

  it('discards foreign outlet orders, reports and stale roster responses', () => {
    const invalid = renderToStaticMarkup(<>
      <OrderBoard outlet="another-outlet" orders={operations.listOutletOrders.output.parse(orders)} />
      <Sales eventId="foreign-event" report={operations.getScopedReport.output.parse(operations.getScopedReport.example.output)} />
      <Roster eventId="foreign-event" sales={operations.getOrganiserEventSales.output.parse(operations.getOrganiserEventSales.example.output)} />
    </>);
    expect(invalid).not.toMatch(/meal-42|reg-42|₹/);
    expect(invalid).toContain('Outlet changed');
    expect(invalid).toContain('different event');
  });
});

describe('W-24 · organiser and door', () => {
  it('publishes a free event with an empty roster and requires confirmation to cancel', async () => {
    await render(<PartnerPreview />);
    await choose('Preview assignment', 'organiser');
    expect(text()).toMatch(/Seat-03 · Cancelled/);
    expect(text()).not.toMatch(/Read campus pass|B-108/);
    await click('Create event');
    await click('Publish event');
    expect(text()).toContain('A morning of ceramics published.');
    expect(text()).toContain('Free entry');
    expect(text()).toContain('No bookings yet');
    await click('Cancel event');
    await click('Keep event');
    expect(text()).not.toContain('Doors are closed.');
    await click('Cancel event');
    await click('Confirm cancellation');
    expect(text()).toContain('Doors are closed.');
    await click('Settlements');
    expect(text()).toContain('2 days after the event');
  });

  it('keeps the door assignment separate and announces each reader result', async () => {
    await render(<PartnerPreview />);
    await choose('Preview assignment', 'scanner');
    expect(text()).toContain('North entrance');
    expect(text()).not.toMatch(/Sales & payouts|Seat-01|Gross sales|₹|Create event/);
    await click('Read campus pass');
    expect(text()).toContain('One entry confirmed.');
    await choose('Sample reader result', 'duplicate');
    await click('Read campus pass');
    expect(text()).toContain('Duplicate.');
    await choose('Sample reader result', 'deny');
    await click('Read campus pass');
    expect(text()).toContain('Access denied.');
    expect(text()).not.toMatch(/One entry confirmed|Duplicate/);
  });
});

describe('authenticated browser scope', () => {
  it('rejects every mismatched grant dimension before rendering or calling a provider', () => {
    const auth = grant('outlet', 'cafe-a', ['listOutletOrders']);
    const transport = vi.fn<ApiTransport>();
    const api = createApiClient({ authority: auth, transport });
    for (const patch of [{ principal: 'b' }, { tenant: 'T2' }, { campus: 'C2' }, { role: 'organiser' }, { resource: 'other' },
      { grantVersion: 3 }, { permissions: [operations.getPartnerPayouts.permission] }]) {
      expect(bindPartner({ grant: { ...auth, ...patch }, api, name: 'foreign', campus: 'C1' })).toBeUndefined();
    }
    expect(binding(grant('employee', 'cafe-a', ['listOutletOrders']), transport)).toBeUndefined();
    expect(transport).not.toHaveBeenCalled();
    api.close();
  });

  it('uses shared hooks, hides ungranted owner actions, locks offline and drops the old request', async () => {
    const auth = grant('outlet', 'cafe-a', ['listOutletOrders']);
    const transport = vi.fn<ApiTransport>(async req => ({
      status: 200, headers: { 'x-correlation-id': req.headers['x-correlation-id'] }, body: orders,
    }));
    const first = binding(auth, transport);
    await render(<PartnerPortal partner={first} />);
    await waitForText('meal-42');
    expect(transport.mock.calls[0][0].path).toBe('/api/v1/outlets/cafe-a/orders');
    expect(text()).toContain('meal-42');
    expect(text()).not.toMatch(/Payouts|Offers|Settlements/);
    await act(async () => {
      window.dispatchEvent(new Event('offline'));
      // Restored network must never reopen the closed assignment.
      window.dispatchEvent(new Event('online'));
    });
    expect(text()).toContain('verified partner session');
    expect(text()).not.toMatch(/Assigned partner|meal-42/);
    expect(first?.active()).toBe(false);
  });

  it('isolates simultaneous SSR front pages, and a delayed old result after an outlet switch', async () => {
    let release!: () => void;
    const deferred = new Promise<void>(resolve => { release = resolve; });
    const first = binding(grant('outlet', 'cafe-a', ['listOutletOrders']), async req => {
      await deferred;
      return { status: 200, headers: { 'x-correlation-id': req.headers['x-correlation-id'] }, body: orders };
    }, 'First partner')!;
    const other = binding({ ...grant('outlet', 'second', ['listOutletOrders']), tenant: 'T2', campus: 'C2' },
      async req => ({ status: 200, headers: { 'x-correlation-id': req.headers['x-correlation-id'] }, body: { items: [] } }), 'Second partner')!;
    expect(renderToStaticMarkup(<PartnerPortal partner={first} />)).not.toMatch(/Second partner|meal-42/);
    expect(renderToStaticMarkup(<PartnerPortal partner={other} />)).not.toMatch(/First partner|meal-42/);
    await render(<PartnerPortal partner={first} />);
    await render(<PartnerPortal partner={other} />);
    expect(first.active()).toBe(false);
    await act(async () => { release(); });
    await waitForText('No matching orders');
    expect(text()).toContain('Second partner');
    expect(text()).toContain('No matching orders');
    expect(text()).not.toMatch(/First partner|meal-42/);
    await act(async () => other.session.close());
  });

  it('resolves a lost reader reply by operation ID without a second validation', async () => {
    const auth = grant('organiser', 'festival', ['validateEventTicket', 'getEventOperation']);
    const calls: string[] = [];
    let operationId = '';
    const api = createApiClient({ authority: auth, transport: async request => {
      calls.push(request.path);
      if (request.method === 'POST') {
        operationId = request.headers['idempotency-key'];
        throw new Error('Uncertain');
      }
      return { status: 200, headers: { 'x-correlation-id': request.headers['x-correlation-id'] },
        body: { id: operationId, outcome: { status: 'SCANNED', eventId: 'event-42', decision: 'ADMITTED', version: 3 } } };
    } });
    const journal = { reserve: vi.fn(async () => {}), resolve: vi.fn(async () => {}) };
    const event = operations.listCampusEvents.output.parse(operations.listCampusEvents.example.output).items[0];
    const partner = bindPartner({ grant: auth, api, name: 'Garden', campus: 'Campus', journal,
      reader: { event, door: { id: 'door-a', label: 'North door' }, read: async () => 'presentation-x' } })!;
    await render(<PartnerPortal partner={partner} />);
    await click('Read campus pass');
    expect(text()).toContain('Confirmation is missing');
    expect(text()).not.toContain('Read campus pass');
    await click('Check original status');
    await waitForText('Earlier admission confirmed');
    expect(calls).toEqual(['/api/v1/tickets/validate', '/api/v1/event-operations/' + operationId + '?operation=validateEventTicket']);
    expect(text()).toContain('Earlier admission confirmed');
    expect(journal.reserve).toHaveBeenCalledTimes(1);
    expect(journal.resolve).toHaveBeenCalledTimes(1);
    await act(async () => partner.session.close());
  });
});

describe('contract-backed partner flows', () => {
  it('shows only the assigned outlet listing, runner progress, current report and settlement', async () => {
    const auth = grant('outlet', 'outlet-2', ['listOutletOrders', 'getDeliveryProgress', 'listRetailListings',
      'getScopedReport', 'getRatingSummary', 'getPartnerTerms', 'getPartnerPayouts']);
    const partner = binding(auth, async req => {
      const url = new URL(req.path, 'https://local.invalid');
      const records: Record<string, unknown> = {
        '/api/v1/outlets/outlet-2/orders': { items: [{ ...orders.items[0], outletId: 'outlet-2', fulfilment: 'DESK' }] },
        '/api/v1/retail-listings': { items: [{ ...operations.listRetailListings.example.output.items[0], openNow: false }] },
        '/api/v1/orders/meal-42/delivery': operations.getDeliveryProgress.example.output,
        '/api/v1/reports/OUTLET_DAILY': { ...operations.getScopedReport.example.output, day: url.searchParams.get('day') },
        '/api/v1/ratings/outlet-2/summary': { kind: 'OUTLET', id: 'outlet-2', count: 10, scoreSum: 44 },
        '/api/v1/finance/partners/outlet-2/terms': {
          ...operations.getPartnerTerms.example.output, partnerKind: 'OUTLET', partnerId: 'outlet-2',
        },
        '/api/v1/finance/partners/outlet-2/payouts': operations.getPartnerPayouts.example.output,
      };
      return { status: 200, headers: { 'x-correlation-id': req.headers['x-correlation-id'] }, body: records[url.pathname] };
    })!;
    await render(<PartnerPortal partner={partner} />);
    await waitForText('Delivery · Picked up');
    expect(text()).toContain('IST Delivery · Picked up');
    await waitForText('Atrium, stall 3 · Closed');
    expect(text()).toContain('9:00 am IST to 5 Jan 2027, 6:00 pm IST');
    await click('Sales');
    await waitForText('4.4 out of 5');
    expect(text()).toContain('₹1,000');
    await click('Payouts');
    await waitForText('₹34,700');
    expect(text()).toContain('On hold');
    expect(text()).not.toContain('Offers');
    await act(async () => partner.session.close());
  });

  it('matches a server offer preview to its outlet, then schedules and withdraws with the returned version', async () => {
    const auth = grant('outlet', 'shop', ['createPublication', 'previewPublication', 'schedulePublication',
      'withdrawPublication', 'getContentOperation']);
    const attempts: { path: string; input?: { expectedVersion?: number } }[] = [];
    let draft: unknown;
    const api = createApiClient({ authority: auth, transport: async req => {
      const input = req.body && JSON.parse(req.body);
      attempts.push({ path: req.path, input });
      if (input?.draft) draft = input.draft;
      const response: Record<string, unknown> = {
        '/api/v1/publications': { id: 'deal', version: 1, state: 'DRAFT' },
        '/api/v1/publications/deal/preview': { id: 'deal', version: 1, state: 'DRAFT', draft, schedule: null },
        '/api/v1/publications/deal/schedule': { id: 'deal', version: 2, state: 'SCHEDULED' },
        '/api/v1/publications/deal/withdraw': { id: 'deal', version: 3, state: 'WITHDRAWN' },
      };
      return { status: 200, headers: { 'x-correlation-id': req.headers['x-correlation-id'] }, body: response[req.path] };
    } });
    const journal = { reserve: vi.fn(async () => {}), resolve: vi.fn(async () => {}) };
    const partner = bindPartner({ grant: auth, api, name: 'Food Court', campus: 'North', journal })!;
    await render(<PartnerPortal partner={partner} />);
    for (const [name, value] of Object.entries({ title: 'Cold brew', terms: 'One per order', start: '2027-02-04T08:00', end: '2027-02-04T11:00' })) {
      container.querySelector<HTMLInputElement>('input[name="' + name + '"]')!.value = value;
    }
    await click('Preview offer');
    expect(attempts).toHaveLength(0);
    await click('Schedule offer');
    await waitForText('Offer scheduled.');
    await click('Withdraw offer');
    await waitForText('Offer withdrawn.');
    expect(attempts.map(row => row.input?.expectedVersion)).toEqual([undefined, undefined, 1, 2]);
    expect(journal.reserve).toHaveBeenCalledTimes(3);
    expect(journal.resolve).toHaveBeenCalledTimes(3);
    await act(async () => partner.session.close());
  });

  it('rechecks a confirmed offer draft after a preview failure without creating it again', async () => {
    const auth = grant('outlet', 'shop', ['createPublication', 'previewPublication', 'schedulePublication', 'getContentOperation']);
    const journal = journalFor();
    let draft: unknown;
    let unavailable = true;
    const { partner, transport } = assigned(auth, (url, request) => {
      if (url.pathname === '/api/v1/publications') {
        if (draft) throw new Error('Duplicate draft');
        draft = JSON.parse(request.body!).draft;
        return { id: 'first', version: 1, state: 'DRAFT' };
      }
      if (url.pathname.endsWith('/preview')) {
        if (unavailable) throw new Error('Unavailable');
        return { id: 'first', version: 1, state: 'DRAFT', draft, schedule: null };
      }
      return { id: 'first', version: 2, state: 'LIVE' };
    }, { journal });
    await render(<PartnerPortal partner={partner} />);
    for (const [name, value] of Object.entries({ title: 'Tea', terms: 'One per customer', start: '2027-02-04T08:00', end: '2027-02-04T11:00' })) {
      container.querySelector<HTMLInputElement>('input[name="' + name + '"]')!.value = value;
    }
    await click('Preview offer');
    await click('Schedule offer');
    await waitForText('Reference');
    expect(journal.resolve).toHaveBeenCalledTimes(1);
    unavailable = false;
    await click('Schedule offer');
    const posts = transport.mock.calls.filter(([request]) => request.method === 'POST');
    expect(posts.map(([request]) => request.path)).toEqual(['/api/v1/publications', '/api/v1/publications/first/schedule']);
    await waitForText('Offer is live.');
    expect(journal.resolve).toHaveBeenCalledTimes(2);
  });

  it('reads event bookings, scoped sales and terms without granting scanner access', async () => {
    const auth = grant('organiser', 'organiser-8', ['listCampusEvents', 'getOrganiserEventSales',
      'getOrganiserTerms', 'getPartnerPayouts', 'getScopedReport']);
    const partner = binding(auth, async req => {
      const url = new URL(req.path, 'https://local.invalid');
      const records: Record<string, unknown> = {
        '/api/v1/events': operations.listCampusEvents.example.output,
        '/api/v1/events/event-42/sales': operations.getOrganiserEventSales.example.output,
        '/api/v1/reports/ORGANISER_SALES': { ...operations.getScopedReport.example.output, day: url.searchParams.get('day'),
          result: { type: 'ORGANISER_SALES', eventId: url.searchParams.get('itemId'), bookings: 1,
            salesPaise: 20000, refundsPaise: 0, admissions: 1, settlements: [] } },
        '/api/v1/event-organiser/terms': operations.getOrganiserTerms.example.output,
        '/api/v1/finance/partners/organiser-8/payouts': operations.getPartnerPayouts.example.output,
      };
      return { status: 200, headers: { 'x-correlation-id': req.headers['x-correlation-id'] }, body: records[url.pathname] };
    })!;
    await render(<PartnerPortal partner={partner} />);
    await waitForText('reg-42');
    await waitForText('Business day');
    expect(text()).toContain('Terms v3');
    expect(text()).not.toMatch(/Read campus pass|Create event|Cancel event/);
    await click('Payouts');
    await waitForText('2 days after the event');
    await waitForText('₹34,700');
    await act(async () => partner.session.close());
  });
});

type BindOptions = Parameters<typeof bindPartner>[0];
const journalFor = (pending?: NonNullable<BindOptions['journal']>['pending']) => ({
  pending, reserve: vi.fn(async () => {}), resolve: vi.fn(async () => {}),
});
function assigned(auth: Authority, read: (url: URL, request: Parameters<ApiTransport>[0]) => unknown,
  options: Partial<Pick<BindOptions, 'reader' | 'venues' | 'journal' | 'scanner' | 'pilot'>> = {}) {
  const transport = vi.fn<ApiTransport>(async req => ({
    status: 200, headers: { 'x-correlation-id': req.headers['x-correlation-id'] },
    body: await read(new URL(req.path, 'https://local.invalid'), req),
  }));
  const partner = bindPartner({ grant: auth, api: createApiClient({ authority: auth, transport }), ...options,
    name: 'Current partner', campus: 'Garden' })!;
  return { partner, transport };
}
const exampleEvent = operations.listCampusEvents.output.parse(operations.listCampusEvents.example.output).items[0];
const eventDoor = { id: 'door-a', label: 'Main entrance' };
const daily = operations.getScopedReport.example.output;
const reportFor = (url: URL) => ({ ...daily, day: url.searchParams.get('day') });
const exportGrant: OperationName[] = ['getScopedReport', 'getReportExport', 'requestReportExport', 'claimReportDownload', 'downloadReportExport'];
const expiresAt = () => new Date(Date.now() + 120000).toISOString();

describe('A09 · scoped pages and independent permissions', () => {
  it('keeps orders, listing and POS stock cursors separate, restores previous pages and suppresses foreign rows', async () => {
    const auth = grant('outlet', 'cafe-a', ['listOutletOrders', 'getOutletStock', 'listRetailListings']);
    const { partner, transport } = assigned(auth, url => {
      const cursor = url.searchParams.get('cursor');
      if (url.pathname.endsWith('/orders')) {
        return cursor ? { items: [{ ...orders.items[0], orderId: 'order-next' }] } : { ...orders, nextCursor: 'orders-more' };
      }
      if (url.pathname.endsWith('/stock')) {
        const stock = operations.getOutletStock.example.output;
        return cursor ? { ...stock, items: [{ ...stock.items[0], name: 'Soup', stock: 0 }] } : { ...stock, nextCursor: 'stock-more' };
      }
      const listing = operations.listRetailListings.example.output.items[0];
      return cursor ? { items: [{ ...listing, content: { ...listing.content, outletId: 'cafe-a' } }] } :
        { items: [listing], nextCursor: 'listing-more' };
    });
    const page = async (label: string, button: string) => {
      const nav = container.querySelector('nav[aria-label="' + label + ' pages"]')!;
      const item = Array.from(nav.querySelectorAll('button')).find(b => b.textContent === button)!;
      await act(async () => item.click());
    };
    await render(<PartnerPortal partner={partner} />);
    await waitForText('Stock at');
    await waitForText('Check the next page');
    expect(text()).not.toContain('Atrium, stall 3');
    await page('Opening hours', 'Next page');
    await waitForText('Atrium, stall 3');
    await page('Stock', 'Next page');
    await waitForText('Out of stock');
    await page('Stock', 'Previous page');
    await waitForText('2 available');
    await page('Orders', 'Next page');
    await waitForText('order-next');
    expect(text()).not.toContain('meal-42');
    await page('Orders', 'Previous page');
    await waitForText('meal-42');
    const paths = transport.mock.calls.map(([req]) => req.path);
    expect(paths).toContain('/api/v1/outlets/cafe-a/stock?cursor=stock-more');
    expect(paths).toContain('/api/v1/outlets/cafe-a/orders?cursor=orders-more');
    expect(paths).toContain('/api/v1/retail-listings?cursor=listing-more');
    expect(paths.some(path => path.includes('/menu'))).toBe(false);
  });

  it('requires an active shift and verified outlet for stock and rejects an employee menu permission', async () => {
    const auth = grant('outlet', 'other', ['getOutletStock', 'getOutletMenu']);
    const wrong = assigned(auth, () => operations.getOutletStock.example.output);
    await render(<PartnerPortal partner={wrong.partner} />);
    await waitForText('Stock belongs to a different outlet');
    expect(text()).not.toMatch(/Lunch|₹/);
    const idle = assigned({ ...auth, shiftId: undefined }, () => operations.getOutletStock.example.output);
    await render(<PartnerPortal partner={idle.partner} />);
    expect(text()).toContain('verified partner session');
    expect(idle.transport).not.toHaveBeenCalled();
  });

  it('displays aggregate benefits only for an exact outlet, day, version and as-of match', async () => {
    const auth = grant('outlet', 'cafe-a', ['getScopedReport', 'getOutletBenefits']);
    const benefits = { ...operations.getOutletBenefits.example.output, asOf: daily.asOf, version: daily.version };
    for (const patch of [{ outletId: 'other' }, { day: '2020-01-01' }, { version: 2 }, { asOf: '2020-01-01T00:00:00Z' }, {}]) {
      const { partner, transport } = assigned(auth, url => url.pathname.endsWith('/benefits') ?
        { ...benefits, day: url.searchParams.get('day'), ...patch } : reportFor(url));
      await render(<PartnerPortal partner={partner} />);
      if (Object.keys(patch).length) {
        await waitForText('benefit totals do not match');
        expect(text()).not.toContain('Voucher redemptions');
      } else {
        await waitForText('Voucher redemptions');
        expect(text()).toContain('Points redeemed');
        expect(text()).toContain('₹50');
      }
      expect(transport.mock.calls[1][0].path).toMatch(/outlets\/cafe-a\/benefits\?.*snapshotVersion=7/);
      expect(text()).not.toContain('Export daily report');
    }
  });

  it('waits for a refreshed Sales snapshot before reading the new benefit totals', async () => {
    const auth = grant('outlet', 'cafe-a', ['getScopedReport', 'getOutletBenefits', 'getPartnerPayouts']);
    let version = daily.version;
    const pins: number[] = [];
    const { partner } = assigned(auth, url => {
      if (url.pathname.endsWith('/payouts')) return operations.getPartnerPayouts.example.output;
      if (url.pathname.endsWith('/benefits')) {
        pins.push(Number(url.searchParams.get('snapshotVersion')));
        return { ...operations.getOutletBenefits.example.output, asOf: daily.asOf, version, day: url.searchParams.get('day') };
      }
      return { ...reportFor(url), version };
    });
    await render(<PartnerPortal partner={partner} />);
    await waitForText('Points redeemed');
    expect(pins).toEqual([daily.version]);
    await click('Payouts');
    await waitForText('₹34,700');
    version += 1;
    await click('Sales');
    await waitForText('Points redeemed');
    expect(pins).toEqual([daily.version, version]);
    await act(async () => partner.session.close());
  });

  it('stops on an expired payout cursor and offers a way back to the first page', async () => {
    const auth = grant('organiser', 'organiser-8', ['getPartnerPayouts']);
    const { partner } = assigned(auth, url => {
      const cursor = url.searchParams.get('cursor');
      if (cursor === 'old') throw new Error('Cursor expired');
      return { ...operations.getPartnerPayouts.example.output, nextCursor: cursor ? 'old' : 'more' };
    });
    await render(<PartnerPortal partner={partner} />);
    await waitForText('Next page');
    expect(text()).not.toMatch(/Effective terms|Admissions/);
    await click('Next page');
    await waitForText('Payouts · Page 2');
    await click('Next page');
    await waitForText('Could not load');
    expect(text()).not.toContain('₹34,700');
    await click('First page');
    await waitForText('Payouts · Page 1');
  });
});

describe('A09 · export custody', () => {
  it('pins the current report, claims the returned revision and downloads only on demand', async () => {
    const journal = journalFor();
    let exportId = '';
    const { partner, transport } = assigned(grant('outlet', 'cafe-a', exportGrant), (url, req) => {
      if (url.pathname.endsWith('OUTLET_DAILY')) return reportFor(url);
      if (url.pathname === '/api/v1/exports') {
        exportId = JSON.parse(req.body!).exportId;
        return { ...operations.requestReportExport.example.output, exportId };
      }
      if (url.pathname.endsWith('/download')) return { ...operations.claimReportDownload.example.output, exportId, expiresAt: expiresAt() };
      if (url.pathname.includes('/downloads/')) return { ...operations.downloadReportExport.example.output, exportId };
      return { ...operations.getReportExport.example.output, exportId, state: { status: 'READY', expiresAt: expiresAt() } };
    }, { journal });
    const make = vi.fn(() => 'blob:local');
    const revoke = vi.fn();
    const save = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    vi.stubGlobal('URL', class extends URL {
      static override createObjectURL = make;
      static override revokeObjectURL = revoke;
    });
    try {
      await render(<PartnerPortal partner={partner} />);
      await waitForText('Export daily report');
      await click('Export daily report');
      await waitForText('Queued');
      const request = transport.mock.calls.find(([req]) => req.path === '/api/v1/exports')![0];
      expect(JSON.parse(request.body!)).toEqual({ type: 'OUTLET_DAILY', day: expect.any(String), exportId, snapshotVersion: daily.version });
      expect(request.headers['idempotency-key']).toBe(exportId);
      expect(journal.reserve).toHaveBeenCalledWith({ id: exportId, operation: 'requestReportExport' });
      expect(journal.resolve).not.toHaveBeenCalled();
      await click('Check export status');
      await waitForText('Claim CSV');
      await click('Claim CSV');
      await waitForText('Download CSV');
      const claim = transport.mock.calls.find(([req]) => req.path.endsWith('/download'))![0];
      expect(claim.path).toBe('/api/v1/exports/' + exportId + '/download');
      expect(JSON.parse(claim.body!)).toEqual({ expectedVersion: 3 });
      expect(make).not.toHaveBeenCalled();
      await click('Download CSV');
      await waitForText('CSV sent to your browser.');
      expect(save).toHaveBeenCalledTimes(1);
      expect(make).toHaveBeenCalledTimes(1);
      expect(revoke).toHaveBeenCalledWith('blob:local');
      expect(text()).not.toMatch(/Download CSV|download_demo_01|salesPaise/);
      await click('Return to reports');
      await waitForText('Business day');
      expect(journal.resolve).toHaveBeenCalledWith({ id: exportId, operation: 'requestReportExport' });
    } finally {
      save.mockRestore();
    }
  });

  it('keeps an organiser export bound to its event and reconciles lost request, claim and file replies without replay', async () => {
    const journal = journalFor();
    let exportId = '';
    let stage = 0;
    const { partner, transport } = assigned(grant('organiser', 'organiser-8', [...exportGrant, 'listCampusEvents']), (url, req) => {
      if (url.pathname === '/api/v1/events') return operations.listCampusEvents.example.output;
      if (url.pathname.endsWith('ORGANISER_SALES')) return { ...reportFor(url), result: {
        type: 'ORGANISER_SALES', eventId: exampleEvent.id, bookings: 1, admissions: 0, salesPaise: 20000, refundsPaise: 0, settlements: [],
      } };
      if (req.method === 'POST' || url.pathname.includes('/downloads/')) {
        if (!stage) exportId = JSON.parse(req.body!).exportId;
        stage++;
        throw new Error('Lost after commit');
      }
      const state = stage === 1 ? { status: 'READY', expiresAt: expiresAt() } :
        stage === 2 ? { status: 'CLAIMED', downloadId: 'restricted', expiresAt: expiresAt() } :
          { status: 'ACCESSED', accessedAt: daily.asOf };
      return { exportId, state, version: stage + 2, snapshotVersion: daily.version };
    }, { journal });
    await render(<PartnerPortal partner={partner} />);
    await waitForText('Export daily report');
    await click('Export daily report');
    await waitForText('Check export status');
    const request = transport.mock.calls.find(([req]) => req.path === '/api/v1/exports')![0];
    expect(JSON.parse(request.body!)).toMatchObject({ type: 'ORGANISER_SALES', itemId: exampleEvent.id });
    for (const label of ['Claim CSV', 'Download CSV']) {
      await click('Check export status');
      await waitForText(label);
      await click(label);
      await waitForText('Check the original export');
      expect(text()).not.toContain(label);
    }
    await click('Check export status');
    await waitForText('already accessed');
    expect(stage).toBe(3);
    expect(text()).not.toMatch(/restricted|CSV sent|Download CSV/);
    await click('Return to reports');
    expect(journal.resolve).toHaveBeenCalledTimes(1);
  });

  it('refuses wrong exports and expired claims after restarting on the same assignment', async () => {
    const journal = journalFor({ operation: 'requestReportExport', id: 'saved' });
    let foreign = true;
    const { partner, transport } = assigned(grant('outlet', 'cafe-a', exportGrant), () => ({
      ...operations.getReportExport.example.output, exportId: foreign ? 'other' : 'saved',
      state: { status: 'CLAIMED', downloadId: 'secret', expiresAt: '2020-02-01T00:00:00Z' },
    }), { journal });
    await render(<PartnerPortal partner={partner} />);
    await click('Check export status');
    await waitForText('Reference export');
    foreign = false;
    await click('Check export status');
    await waitForText('Export expired');
    expect(text()).not.toMatch(/secret|Download CSV|Claim CSV/);
    expect(transport.mock.calls.every(([req]) => req.path === '/api/v1/exports/saved' && req.method === 'GET')).toBe(true);
  });

  it('withholds exports for delayed, foreign or partially granted reports', async () => {
    for (const mode of ['partial', 'delayed', 'foreign']) {
      const auth = grant('outlet', 'cafe-a', mode === 'partial' ? exportGrant.slice(0, -1) : exportGrant);
      const { partner } = assigned(auth, url => mode === 'partial' ? reportFor(url) : mode === 'delayed' ?
        { ...reportFor(url), freshness: 'DELAYED' } : { ...reportFor(url), day: '2020-01-01' }, { journal: journalFor() });
      await render(<PartnerPortal partner={partner} />);
      await waitForText(mode === 'foreign' ? 'does not match' : 'Business day');
      expect(text()).not.toContain('Export daily report');
    }
  });

  it('retires a delayed one-time file when the browser changes assignment', async () => {
    const journal = journalFor({ operation: 'requestReportExport', id: 'old-export' });
    const wait = Promise.withResolvers<unknown>();
    const { partner } = assigned(grant('outlet', 'cafe-a', exportGrant), url => url.pathname.includes('/downloads/') ? wait.promise : ({
      ...operations.getReportExport.example.output, exportId: 'old-export',
      state: { status: 'CLAIMED', downloadId: 'restricted', expiresAt: expiresAt() },
    }), { journal });
    const next = assigned(grant('outlet', 'cafe-b', ['getScopedReport']), reportFor);
    const save = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    try {
      await render(<PartnerPortal partner={partner} />);
      await click('Check export status');
      await waitForText('Download CSV');
      await click('Download CSV');
      await render(<PartnerPortal partner={next.partner} />);
      await act(async () => wait.resolve({ ...operations.downloadReportExport.example.output, exportId: 'old-export' }));
      await waitForText('Business day');
      expect(partner.active()).toBe(false);
      expect(journal.resolve).not.toHaveBeenCalled();
      expect(save).not.toHaveBeenCalled();
      expect(text()).not.toMatch(/CSV|old-export/);
    } finally {
      save.mockRestore();
    }
  });
});

describe('A09 · approved event actions and stale reader protection', () => {
  const permissions: OperationName[] = ['listCampusEvents', 'createCampusEvent', 'cancelCampusEvent', 'getEventOperation'];
  const venues = [{ id: 'hall-7', label: 'Hall', doors: [eventDoor, { id: 'door-b', label: 'Side entrance' }] }];

  it('publishes a paid event with selected doors and cancels the matching revision through the SDK', async () => {
    const journal = journalFor();
    let listing = { ...exampleEvent };
    const { partner, transport } = assigned(grant('organiser', 'org', permissions), (url, req) => {
      if (req.method === 'GET') return { items: listing.id === exampleEvent.id ? [listing] : [exampleEvent, listing] };
      if (url.pathname.endsWith('/cancel')) {
        listing = { ...listing, version: listing.version + 1, state: 'CANCELLED' };
      } else {
        const { eventRef: _ref, ...body } = JSON.parse(req.body!);
        listing = { ...body, id: 'created', version: 1, state: 'PUBLISHED' };
      }
      return listing;
    }, { venues, journal });
    await render(<PartnerPortal partner={partner} />);
    await waitForText('Cancel event');
    await click('Create event');
    for (const [name, value] of Object.entries({ title: 'Morning class', capacity: '75', price: '420.55',
      salesOpenAt: '2027-01-10T09:00', salesCloseAt: '2027-01-11T09:00', startsAt: '2027-01-11T10:00',
      endsAt: '2027-01-11T11:00', admissionOpensAt: '2027-01-11T09:30', admissionClosesAt: '2027-01-11T10:30',
    })) container.querySelector<HTMLInputElement>('input[name="' + name + '"]')!.value = value;
    const doors = container.querySelectorAll<HTMLInputElement>('input[name="door"]');
    await act(async () => { doors.forEach(door => door.click()); });
    await click('Publish event');
    expect(text()).toContain('Choose at least one approved entrance');
    expect(journal.reserve).not.toHaveBeenCalled();
    await act(async () => doors[1].click());
    await click('Publish event');
    await waitForText('Morning class published.');
    await waitForText('₹420.55');
    expect(container.querySelector('select')?.value).toBe('created');
    await waitForText('Cancel event');
    await click('Cancel event');
    await click('Confirm cancellation');
    await waitForText('Doors are closed');
    const writes = transport.mock.calls.map(([req]) => req).filter(req => req.method === 'POST');
    expect(writes).toHaveLength(2);
    expect(JSON.parse(writes[0].body!)).toMatchObject({ venueId: 'hall-7', doorIds: ['door-b'], pricePaise: 42055,
      capacity: 75, startsAt: '2027-01-11T04:30:00.000Z' });
    expect(writes[1].path).toBe('/api/v1/events/created/cancel');
    expect(JSON.parse(writes[1].body!)).toEqual({ expectedVersion: 1 });
    expect(journal.resolve).toHaveBeenCalledTimes(2);
  });

  it('discards confirmation when the selected revision changes and isolates event and roster pagination', async () => {
    let version = 1;
    const { partner } = assigned(grant('organiser', 'org', [...permissions, 'getOrganiserEventSales']), url => {
      const cursor = url.searchParams.get('cursor');
      if (url.pathname.endsWith('/sales')) {
        const example = operations.getOrganiserEventSales.example.output;
        return { ...example, eventId: url.pathname.split('/').at(-2),
          items: [{ ...example.items[0], registrationId: cursor ? 'second-registration' : 'first-registration' }],
          nextCursor: cursor ? undefined : 'roster-more' };
      }
      return cursor ? { items: [{ ...exampleEvent, id: 'other-show', title: 'Other show' }] } :
        { items: [{ ...exampleEvent, version }], nextCursor: 'event-more' };
    }, { journal: journalFor() });
    await render(<PartnerPortal partner={partner} />);
    await waitForText('first-registration');
    await click('Cancel event');
    expect(text()).toContain('Confirm cancellation');
    version = 2;
    await click('Refresh events');
    await waitForText('Cancel event');
    expect(text()).not.toContain('Confirm cancellation');
    await act(async () => container.querySelector<HTMLButtonElement>('nav[aria-label="Bookings pages"] button')!.click());
    await waitForText('second-registration');
    await act(async () => container.querySelector<HTMLButtonElement>('nav[aria-label="Events pages"] button')!.click());
    await waitForText('Other show');
    await waitForText('first-registration');
    expect(text()).not.toContain('second-registration');
  });

  it('uses the alternative reader on the same door and rejects an unrelated original decision', async () => {
    const read = vi.fn(async () => 'primary');
    const alternative = vi.fn(async () => 'accessible');
    const journal = journalFor();
    let id = '';
    const { partner, transport } = assigned(grant('organiser', 'org', ['validateEventTicket', 'getEventOperation']), (_, req) => {
      if (req.method === 'POST') {
        id = req.headers['idempotency-key'];
        return { ...operations.validateEventTicket.example.output, eventId: 'other-event' };
      }
      return { id, outcome: { status: 'SCANNED', eventId: 'other-event', decision: 'ADMITTED', version: 2 } };
    }, { reader: { event: exampleEvent, door: eventDoor, read, alternative }, journal });
    await render(<PartnerPortal partner={partner} />);
    await choose('Pass reader', 'alternative');
    await click('Read campus pass');
    await waitForText('Confirmation is missing');
    await click('Check original status');
    await waitForText('No matching door decision');
    expect(read).not.toHaveBeenCalled();
    expect(alternative).toHaveBeenCalledTimes(1);
    expect(JSON.parse(transport.mock.calls[0][0].body!)).toMatchObject({ eventId: exampleEvent.id, doorId: eventDoor.id, presentationRef: 'accessible' });
    expect(journal.resolve).not.toHaveBeenCalled();
    expect(text()).not.toMatch(/Earlier admission confirmed|Read campus pass/);
  });

  it('never dispatches a read or command that finishes preparation after assignment replacement', async () => {
    for (const stage of ['reader', 'journal']) {
      const wait = Promise.withResolvers<void>();
      const reader = { event: exampleEvent, door: eventDoor, read: async () => {
        if (stage === 'reader') await wait.promise;
        return 'opaque';
      } };
      const journal = { ...journalFor(), reserve: vi.fn(async () => { if (stage === 'journal') await wait.promise; }) };
      const { partner, transport } = assigned(grant('organiser', 'org', ['validateEventTicket', 'getEventOperation']), () => ({}), { reader, journal });
      await render(<PartnerPortal partner={partner} />);
      await click('Read campus pass');
      await render(<PartnerPortal />);
      await act(async () => wait.resolve());
      expect(journal.reserve).toHaveBeenCalledTimes(stage === 'reader' ? 0 : 1);
      expect(journal.resolve).not.toHaveBeenCalled();
      expect(transport).not.toHaveBeenCalled();
      expect(partner.active()).toBe(false);
    }
  });
});

describe('A09 · pilot POS and handover', () => {
  const pilot = { ticketPricePaise: 15_000 };
  const counter = grant('outlet', 'cafe-a', ['listOutletOrders', 'redeemFoodPickup', 'getFoodOperation']);
  const codeField = () => container.querySelector<HTMLInputElement>('input[name="pickupCode"]')!;

  it('limits redemption to verified, ready pickup orders and discards unsaved codes on filter, revision and assignment changes', async () => {
    let version = 5;
    const mixed = () => ({ items: [
      { ...orders.items[0], version },
      { ...orders.items[0], orderId: 'desk', fulfilment: 'DESK' },
      { ...orders.items[0], orderId: 'review', reviewOpen: true },
      { ...orders.items[0], orderId: 'waiting', status: 'POS_PENDING' },
      { ...orders.items[0], orderId: 'done', status: 'COLLECTED' },
    ] });
    for (const options of [{ pilot }, { journal: journalFor() }]) {
      const { partner } = assigned(counter, mixed, options);
      await render(<PartnerPortal partner={partner} />);
      await waitForText('meal-42');
      expect(text()).not.toContain('Verify pickup');
    }
    const journal = journalFor();
    const { partner, transport } = assigned(counter, mixed, { journal, pilot });
    await render(<PartnerPortal partner={partner} />);
    await waitForText('Verify pickup');
    expect(text().match(/Verify pickup/g)).toHaveLength(1);
    const trigger = button('Verify pickup');
    expect(trigger.getAttribute('aria-label')).toContain('meal-42');
    await click('Verify pickup');
    expect(document.activeElement).toBe(codeField());
    expect(codeField().type).toBe('password');
    codeField().value = '123';
    await click('Confirm pickup');
    expect(journal.reserve).not.toHaveBeenCalled();
    codeField().value = '001230';
    await click('Cancel');
    expect(document.activeElement).toBe(trigger);
    expect(codeField()).toBeNull();
    await click('Verify pickup');
    codeField().value = '012345';
    await choose('Show orders', 'desk');
    expect(codeField()).toBeNull();
    expect(text()).not.toMatch(/meal-42|Verify pickup/);
    await choose('Show orders', 'pickup');
    await click('Verify pickup');
    expect(codeField().value).toBe('');
    codeField().value = '012345';
    version++;
    await click('Refresh orders');
    await waitForText('Verify pickup');
    expect(codeField()).toBeNull();
    await click('Verify pickup');
    codeField().value = '012345';
    await render(<PartnerPortal />);
    expect(codeField()).toBeNull();
    expect(transport.mock.calls.every(([request]) => request.method === 'GET')).toBe(true);
    expect(journal.reserve).not.toHaveBeenCalled();
  });

  it('submits a six-digit code once, with the matching order revision, clears the input and waits for an acknowledged receipt', async () => {
    const journal = journalFor();
    const receipt = Promise.withResolvers<void>();
    const { partner, transport } = assigned(counter, async (_, request) => {
      if (request.method === 'GET') return orders;
      await receipt.promise;
      return operations.redeemFoodPickup.example.output;
    }, { journal, pilot });
    await render(<PartnerPortal partner={partner} />);
    await waitForText('Verify pickup');
    await click('Verify pickup');
    codeField().value = '000135';
    const submit = button('Confirm pickup');
    await act(async () => { submit.click(); submit.click(); });
    expect(submit.disabled).toBe(true);
    expect(codeField().value).toBe('');
    expect(text()).not.toContain('Pickup confirmed');
    const writes = transport.mock.calls.filter(([request]) => request.method === 'POST');
    expect(writes).toHaveLength(1);
    const request = writes[0][0];
    expect(request.path).toBe('/api/v1/orders/meal-42/pickup');
    expect(JSON.parse(request.body!)).toEqual({ expectedVersion: 5, code: '000135' });
    const reference = { operation: 'redeemFoodPickup', id: request.headers['idempotency-key'] };
    expect(journal.reserve.mock.calls).toEqual([[reference]]);
    expect(journal.resolve).not.toHaveBeenCalled();
    await act(async () => receipt.resolve());
    await waitForText('Pickup confirmed for meal-42');
    expect(journal.resolve.mock.calls).toEqual([[reference]]);
    expect(text()).not.toMatch(/Verify pickup|Confirm pickup|000135/);
    expect(codeField()).toBeNull();
  });

  it('requires a matching terminal refusal before the operator can enter a fresh code', async () => {
    const acknowledgeRefusal = vi.fn(async () => true);
    const journal = { ...journalFor(), acknowledgeRefusal };
    const { partner, transport } = assigned(counter, () => orders, { journal, pilot });
    await render(<PartnerPortal partner={partner} />);
    await waitForText('Verify pickup');
    await click('Verify pickup');
    transport.mockImplementationOnce(async req => ({
      status: 403, headers: { 'x-correlation-id': req.headers['x-correlation-id'] },
      body: { code: 'FORBIDDEN', message: 'private detail', correlationId: req.headers['x-correlation-id'], retry: 'NEVER' },
    }));
    codeField().value = '000000';
    await click('Confirm pickup');
    await waitForText('Keep the order at the counter');
    expect(acknowledgeRefusal.mock.calls).toEqual(journal.reserve.mock.calls);
    expect(journal.resolve).not.toHaveBeenCalled();
    expect(text()).not.toMatch(/Pickup confirmed|private detail|000000/);
    expect(codeField().value).toBe('');
    expect(document.activeElement).toBe(codeField());
    expect(codeField().disabled).toBe(false);
  });

  it('holds a mismatched receipt and resolves only the original operation and order, without replay', async () => {
    const journal = journalFor();
    let checks = 0;
    const { partner, transport } = assigned(counter, (url, request) => {
      if (request.method === 'POST') return { ...operations.redeemFoodPickup.example.output, orderId: 'wrong' };
      if (url.pathname.startsWith('/api/v1/food-operations/')) {
        checks++;
        return { outcome: checks === 1 ? 'REVIEW' : 'COMMITTED', resourceId: checks === 2 ? 'other' : 'meal-42',
          operationId: url.pathname.split('/').at(-1), version: 6 };
      }
      return orders;
    }, { journal, pilot });
    await render(<PartnerPortal partner={partner} />);
    await waitForText('Verify pickup');
    await click('Verify pickup');
    codeField().value = '026834';
    await click('Confirm pickup');
    await waitForText('Do not enter another code');
    expect(text()).not.toMatch(/Pickup confirmed|Verify pickup|026834/);
    for (let n = 0; n < 2; n++) {
      await click('Check original status');
      await waitForText('No matching collection receipt');
      expect(journal.resolve).not.toHaveBeenCalled();
    }
    await click('Check original status');
    await waitForText('Collection already recorded for meal-42');
    expect(journal.resolve.mock.calls).toEqual(journal.reserve.mock.calls);
    expect(transport.mock.calls.filter(([req]) => req.method === 'POST')).toHaveLength(1);
    const key = transport.mock.calls[1][0].headers['idempotency-key'];
    expect(transport.mock.calls.filter(([req]) => req.path === '/api/v1/food-operations/' + key)).toHaveLength(3);
  });

  it('verifies a recorded rejection on restart without disclosing an order or replaying the code', async () => {
    const pending = { operation: 'redeemFoodPickup', id: crypto.randomUUID() } as const;
    const journal = { ...journalFor(pending), acknowledgeRefusal: vi.fn(async () => true) };
    const { partner, transport } = assigned(counter, () => orders, { journal, pilot });
    await render(<PartnerPortal partner={partner} />);
    expect(text()).not.toContain('meal-42');
    await click('Check original status');
    await waitForText('The earlier request was rejected');
    expect(journal.acknowledgeRefusal).toHaveBeenCalledWith(pending);
    expect(journal.resolve).not.toHaveBeenCalled();
    expect(transport.mock.calls.every(([req]) => req.method === 'GET')).toBe(true);
  });
});

describe('A09 · assigned event entrance', () => {
  const actor = grant('organiser', 'festival', ['listCampusEvents', 'validateEventTicket', 'getEventOperation']);
  const scanner = { venueId: exampleEvent.venueId, door: eventDoor, read: async (_signal: AbortSignal) => 'opaque-qr' };
  const entry = () => ({ ...exampleEvent, admissionOpensAt: new Date(Date.now() - 1_000).toISOString(),
    admissionClosesAt: new Date(Date.now() + 60_000).toISOString() });

  it('selects an open, assigned entrance, checks one server decision and blocks closed and cancelled events', async () => {
    const journal = journalFor();
    const event = entry();
    const events = { items: [
      { ...event, title: 'Other venue', id: 'other', venueId: 'foreign' },
      { ...event, title: 'Unapproved door', id: 'side', doorIds: ['door-z'] },
      { ...event, title: 'Next week', id: 'future', admissionOpensAt: new Date(Date.now() + 10_000).toISOString() },
      { ...event, title: 'Cancelled', id: 'cancelled', state: 'CANCELLED' },
      event,
    ] };
    const read = vi.fn(scanner.read);
    let attempts = 0;
    const { partner, transport } = assigned(actor, (url, request) => {
      if (request.method === 'GET') return events;
      return { ...operations.validateEventTicket.example.output, decision: ++attempts === 1 ? 'ADMITTED' : 'DUPLICATE' };
    }, { scanner: { ...scanner, read }, journal });
    await render(<PartnerPortal partner={partner} />);
    await click('Admissions');
    await waitForText('Read campus pass');
    expect(text()).not.toMatch(/Other venue|Unapproved door/);
    expect(container.querySelector('input')).toBeNull();
    await click('Read campus pass');
    await waitForText('One entry confirmed');
    await click('Read campus pass');
    await waitForText('Duplicate.');
    expect(text()).not.toContain('One entry confirmed');
    const writes = transport.mock.calls.filter(([request]) => request.method === 'POST');
    expect(writes).toHaveLength(2);
    expect(JSON.parse(writes[0][0].body!)).toEqual({ presentationRef: 'opaque-qr', doorId: eventDoor.id,
      eventId: event.id, expectedVersion: event.version });
    expect(journal.reserve.mock.calls).toEqual(journal.resolve.mock.calls);
    expect(JSON.stringify(journal.reserve.mock.calls)).not.toContain('opaque-qr');
    await choose('Event at this entrance', 'cancelled');
    expect(text()).toContain('Event cancelled');
    expect(text()).not.toMatch(/Read campus pass|Duplicate/);
    await choose('Event at this entrance', 'future');
    expect(text()).toContain('Admission is closed');
    expect(text()).not.toContain('Read campus pass');
    await click('Refresh entrance');
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('aborts a pending reader and forgets its decision when the selected door event changes', async () => {
    const delayed = Promise.withResolvers<string>();
    const read = vi.fn((_signal: AbortSignal) => delayed.promise);
    const journal = journalFor();
    const active = entry();
    const { partner, transport } = assigned(actor, () => ({ items: [active, { ...active, id: 'event-2', title: 'Second' }] }),
      { journal, scanner: { ...scanner, read } });
    await render(<PartnerPortal partner={partner} />);
    await click('Admissions');
    await waitForText('Read campus pass');
    await click('Read campus pass');
    await choose('Event at this entrance', 'event-2');
    expect(read.mock.calls[0][0].aborted).toBe(true);
    await act(async () => delayed.resolve('stale-ref'));
    expect(journal.reserve).not.toHaveBeenCalled();
    expect(transport.mock.calls.every(([req]) => req.method === 'GET')).toBe(true);
    expect(text()).not.toMatch(/Admitted|Duplicate|stale-ref/);
  });

  it('uses the original reference after restart and requires the assigned venue and door on a fresh page', async () => {
    const ref = { operation: 'validateEventTicket', id: crypto.randomUUID() } as const;
    const journal = journalFor(ref);
    const read = vi.fn(scanner.read);
    const event = entry();
    let doorIds = ['door-x'];
    const { partner, transport } = assigned(actor, url => {
      if (url.pathname === '/api/v1/events') return url.searchParams.has('cursor')
        ? { items: [{ ...event, doorIds }] } : { items: [], nextCursor: 'next' };
      return { id: ref.id, outcome: { status: 'SCANNED', eventId: event.id, decision: 'ADMITTED', version: 4 } };
    }, { journal, scanner: { ...scanner, read } });
    await render(<PartnerPortal partner={partner} />);
    await click('Check original status');
    await waitForText('No matching door decision');
    expect(journal.resolve).not.toHaveBeenCalled();
    doorIds = ['door-a'];
    await click('Check original status');
    await waitForText('Earlier admission confirmed');
    expect(journal.resolve).toHaveBeenCalledWith(ref);
    expect(transport.mock.calls.every(([req]) => req.method === 'GET')).toBe(true);
    expect(read).not.toHaveBeenCalled();
    expect(journal.reserve).not.toHaveBeenCalled();
  });

  it('keeps event scores and booking-day totals separate from the operational booking roster', async () => {
    const event = entry();
    const grantWithReports = grant('organiser', 'festival', ['listCampusEvents', 'getRatingSummary', 'getScopedReport', 'getOrganiserEventSales']);
    let ratingId = event.id;
    const { partner, transport } = assigned(grantWithReports, url => {
      if (url.pathname === '/api/v1/events') return { items: [event] };
      if (url.pathname.endsWith('/sales')) return operations.getOrganiserEventSales.example.output;
      if (url.pathname.endsWith('/summary')) return { id: ratingId, kind: 'EVENT', count: 2, scoreSum: 9 };
      return { ...reportFor(url), result: { type: 'ORGANISER_SALES', eventId: event.id,
        bookings: 0, admissions: 0, salesPaise: 0, refundsPaise: 0, settlements: [] } };
    }, { pilot: { ticketPricePaise: 15_000 } });
    await render(<PartnerPortal partner={partner} />);
    await waitForText('Event rating');
    await waitForText('1 of 80');
    expect(text()).toContain('Bookings made on the selected date');
    expect(text()).not.toContain('Sample daily snapshot.');
    expect(text()).toContain('4.5 out of 5');
    expect(transport.mock.calls.some(([req]) => req.path === '/api/v1/ratings/event-42/summary?kind=EVENT')).toBe(true);
    ratingId = 'wrong';
    await click('Refresh report');
    await waitForText('ratings do not match');
    expect(text()).not.toContain('4.5 out of 5');
  });
});
