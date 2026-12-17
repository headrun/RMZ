import { randomUUID } from 'node:crypto';
import { operations, type Authority, type Input } from '@rmz/contracts';
import type { Page } from 'playwright/test';
import { prepare } from '../../../packages/api-clients/src/wire.ts';
import { expect, test, type MultiActorWorld } from '../world.ts';
import { field, ist, pay } from '../m4-workplace-events-community/actions.ts';
import { act, button, click } from './actions.ts';

type PrivateRead = 'getOrganiserEventSales' | 'getPartnerPayouts' | 'getPartnerTerms' | 'getScopedReport';

// A separate tab shares the signed-in Partner cookies. Every deep link uses
// the same genuine A grant, without substituting a grant from the fixture.
async function deepLink<K extends PrivateRead>(world: MultiActorWorld, tab: Page, origin: string,
  actor: Authority, key: K, input: Input<K>, expected: 200 | 403) {
  const op = operations[key];
  expect(actor.permissions).toContain(op.permission);
  const wire = prepare(op, input, actor.tenant, actor.campus, randomUUID());
  const link = new URL('/_pilot/partner' + wire.path, origin);
  await tab.setExtraHTTPHeaders({ ...wire.headers, 'x-rmz-session-id': actor.sessionId,
    'x-rmz-grant-id': actor.grantId });
  if (expected === 403) world.expectHTTP(tab, expected, new RegExp('^' + link.pathname + '$'));
  const result = await tab.goto(link.href);
  expect(result?.status(), key).toBe(expected);
  const body = await result!.json();
  if (expected === 200) return op.output.parse(body);
  expect(body.code).toBe('FORBIDDEN');
  return body as unknown;
}

test('PRD-40 · Two paid organisers have separate booking rosters, settlement reports, terms and payout dates @desktop',
  async ({ world }) => {
    const { page: employee } = await world.login('customer');
    const { page: partner, ctx } = await world.login('partner');
    const actor = ctx.authorities.find(a => a.role === 'organiser' && a.resource === 'organiser-a');
    if (!actor?.shiftId) throw new Error('Missing assigned organiser duty');
    await click(partner, 'Event organiser');
    await click(partner, 'Create event');
    const title = 'Courtyard maker class';
    await field(partner, 'Event name').fill(title);
    await partner.getByLabel('Capacity').fill('15');
    await partner.getByLabel('Ticket price').selectOption('paid');
    for (const [label, minutes] of Object.entries({
      'Sales open': -10, 'Sales close': 20, 'Doors open': -5, 'Doors close': 30, 'Event starts': 10, 'Event ends': 60,
    })) await field(partner, label).fill(ist(minutes));
    const published = await act(partner, 'createCampusEvent', '', 'Publish event');
    expect(published).toMatchObject({ title, state: 'PUBLISHED', pricePaise: 15_000 });
    await expect(partner.getByText(title + ' published.', { exact: true })).toBeVisible();
    await employee.getByRole('tab', { name: 'Campus', exact: true }).click();
    await click(employee, 'Events & community');
    await click(employee, /^Events,/);
    await click(employee, 'Review registration for ' + title);
    const ticket = await act(employee, 'registerForEvent', '', 'Hold ticket · ₹150');
    expect(ticket.eventId).toBe(published.id);
    const obligation = await pay(employee, 'EVENT', ticket.id, 15_000);
    await expect(employee.getByText('Registration · Confirmed', { exact: true })).toBeVisible();

    const other = await world.organiser();
    expect(other.otherEventId).toBe(ticket.eventId);
    expect(other.payout).toMatchObject({ payablePaise: 15_600, heldPaise: 0, settledPaise: 0 });
    expect(other.shareBps).toBe(6500);
    const check = await world.db.inspect('events').query(
      `SELECT organiser_id, event_id, registration_id, obligation_id, state, funding FROM event_registrations
       WHERE tenant_id='headrun' AND campus_id='headrun-pilot' AND registration_id IN ($1,$2) ORDER BY organiser_id`,
      [ticket.id, other.registrationId]);
    expect(check.rows).toEqual([
      { organiser_id: 'organiser-a', event_id: ticket.eventId, registration_id: ticket.id,
        obligation_id: obligation, state: 'CONFIRMED', funding: 'CONFIRMED' },
      { organiser_id: other.id, event_id: other.event.id, registration_id: other.registrationId,
        obligation_id: other.payout.obligationId, state: 'CONFIRMED', funding: 'CONFIRMED' },
    ]);
    const markers = [other.id, other.event.title, other.event.id, other.registrationId, other.payout.payoutId,
      other.payout.obligationId, other.payout.termsId, other.payout.dueAt, other.payout.dueAt.slice(0, 10),
      '65% partner share', '₹156', '7 days after the event'];
    function isolated(value: unknown) {
      const content = JSON.stringify(value);
      for (const marker of markers) expect(content).not.toContain(marker);
    }

    // Reopen after the two sales so cached pre-sale totals cannot prove isolation.
    await partner.reload();
    const selector = partner.getByRole('combobox', { name: 'Event', exact: true });
    const [read, catalogue] = await Promise.all([
      partner.waitForResponse(r => {
        const url = new URL(r.url());
        return url.pathname.endsWith('/reports/ORGANISER_SALES') && url.searchParams.get('itemId') === ticket.eventId;
      }),
      act(partner, 'listCampusEvents', '', 'Event organiser').then(async events => {
        await selector.selectOption(ticket.eventId);
        return events;
      }),
    ]);
    expect(catalogue.nextCursor).toBeUndefined();
    expect(catalogue.items.map(event => event.id)).toContain(ticket.eventId);
    isolated(catalogue);
    expect(read.status()).toBe(200);
    const report = operations.getScopedReport.output.parse(await read.json());
    expect(report).toMatchObject({ freshness: 'CURRENT', result: { type: 'ORGANISER_SALES',
      eventId: ticket.eventId, salesPaise: 15_000, bookings: 1, settlements: [{ payoutPaise: 12_000 }] } });
    isolated(report);
    await expect(selector.getByRole('option', { name: other.event.title })).toHaveCount(0);
    await expect(partner.getByText(ticket.id + ' · Confirmed', { exact: true })).toBeVisible();
    await expect(partner.getByText(/80% partner share/)).toBeVisible();
    await expect(partner.getByText(/Payable ₹120 · Due/)).toBeVisible();
    await expect(partner.getByText('Event settlements', { exact: true })).toBeVisible();
    isolated(await partner.locator('body').textContent());
    const payouts = await act(partner, 'getPartnerPayouts', actor.resource, 'Payouts');
    expect(payouts.nextCursor).toBeUndefined();
    expect(payouts.items).toEqual([expect.objectContaining({ obligationId: obligation, payablePaise: 12_000 })]);
    isolated(payouts);
    await expect(partner.getByText('₹120', { exact: true })).toBeVisible();
    await expect(partner.getByText('2 days after the event', { exact: true })).toBeVisible();
    isolated(await partner.locator('body').textContent());

    const tab = await partner.context().newPage();
    const readAsA = <K extends PrivateRead>(key: K, input: Input<K>, status: 200 | 403) =>
      deepLink(world, tab, partner.url(), actor, key, input, status);
    const roster = await readAsA('getOrganiserEventSales', { id: ticket.eventId }, 200);
    expect(roster).toMatchObject({ bookedCount: 1, items: [{ registrationId: ticket.id, receipt: {
      obligationId: obligation, partnerPayablePaise: 12_000, payoutId: payouts.items[0].payoutId,
      dueAt: payouts.items[0].dueAt, terms: { partnerShareBps: 8000, delayDays: 2 } } }] });
    isolated(roster);
    isolated(await readAsA('getOrganiserEventSales', { id: other.event.id }, 403));
    isolated(await readAsA('getScopedReport', { type: 'ORGANISER_SALES', day: report.day, itemId: other.event.id }, 403));
    isolated(await readAsA('getPartnerTerms', { id: other.id, termsId: other.payout.termsId }, 403));
    isolated(await readAsA('getPartnerPayouts', { id: other.id }, 403));
    expect(await readAsA('getPartnerPayouts', { id: actor.resource }, 200)).toEqual(payouts);
    await tab.close();
    await expect(button(partner, 'Events')).toBeVisible();
  });
