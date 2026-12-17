import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { operations, type Output } from '@rmz/contracts';
import type { Page } from 'playwright/test';
import { expect, test, type MultiActorWorld } from '../world.ts';
import { button, click, perform, scan } from './invitation.ts';

test.use({ analytics: true });

type Snapshot = Output<'getScopedReport'>;
const selection = {
  TENANT_USAGE: ['tenant-admin', 'headrun'],
  OUTLET_DAILY: ['outlet', 'outlet-a'],
  ORGANISER_SALES: ['organiser', 'organiser-a'],
  SECURITY_DAILY: ['supervisor', 'gate-a'],
  FINANCE_DAILY: ['finance', 'headrun-pilot'],
} as const;

async function download(world: MultiActorWorld, page: Page, report: Snapshot) {
  const { type } = report.result;
  assert(type !== 'CONTENT_ENGAGEMENT');
  const tenant = type === 'TENANT_USAGE';
  const partner = type === 'OUTLET_DAILY' || type === 'ORGANISER_SALES';
  const begin = tenant ? 'Request usage CSV' : partner ? 'Export daily report' : 'Request CSV';
  const check = tenant || partner ? 'Check export status' : 'Check export';
  const save = partner ? 'Download CSV' : 'Download CSV once';
  const start = await perform(page, 'requestReportExport', () => click(page, begin));
  expect(start.snapshotVersion).toBe(report.version);
  await expect.poll(async () => {
    const job = await perform(page, 'getReportExport', () => click(page, check));
    expect(job).toMatchObject({ exportId: start.exportId, snapshotVersion: report.version });
    return job.state.status;
  }).toBe('READY');
  const claim = await perform(page, 'claimReportDownload', () => click(page, partner ? 'Claim CSV' : 'Claim download'));
  expect(claim.exportId).toBe(start.exportId);
  const [file, receipt] = await Promise.all([
    page.waitForEvent('download'),
    perform(page, 'downloadReportExport', () => click(page, save)),
  ]);
  expect(receipt.exportId).toBe(start.exportId);
  expect(receipt.version).toBeGreaterThan(claim.version);
  const csv = await readFile(await file.path(), 'utf8');
  await file.delete();
  expect(csv === receipt.csv).toBe(true);
  expect(csv).not.toMatch(/@|\b(?:principal|email|mobile|phone|employee|address|grantId|customerId|memberId|sessionId)\b/i);
  const [columns, data, end] = csv.split('\r\n');
  expect(end).toBe('');
  const fields = Object.entries(report.result).filter(([key]) => key !== 'type');
  expect(columns.split(',')).toEqual(['day', ...fields.map(([key]) => key)]);
  expect(data).toBe([report.day, ...fields.map(([, value]) => Array.isArray(value)
    ? '"' + JSON.stringify(value).replaceAll('"', '""') + '"' : value)].join(','));
  await expect(button(page, save)).toHaveCount(0);
  const result = await world.db.inspect('reporting').query(
    `SELECT audience_role,resource_id,report_type,status,object_ref IS NULL AS cleared,download_id IS NULL AS consumed
     FROM report_exports WHERE tenant_id='headrun' AND campus_id='headrun-pilot' AND export_id=$1`, [start.exportId]);
  const [role, resource] = selection[type];
  expect(result.rows).toEqual([{ audience_role: role, resource_id: resource, report_type: type,
    status: 'ACCESSED', cleared: true, consumed: true }]);
  return start.exportId;
}

test('Visitor arrival updates the tenant seven-day table, export and cross-role rejection @portrait', async ({ world }) => {
  const tenant = await world.tenant();
  await tenant.getByRole('link', { name: 'Company settings' }).click();
  const daily = tenant.getByRole('region', { name: 'Daily usage by date' });
  const day = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
  async function usage(label: string, arrivals: number) {
    const [response] = await Promise.all([
      tenant.waitForResponse(r => {
        const url = new URL(r.url());
        return url.pathname.endsWith('/reports/TENANT_USAGE') && url.searchParams.get('day') === day;
      }), click(tenant, label),
    ]);
    expect(response.status()).toBe(200);
    const snapshot = operations.getScopedReport.output.parse(await response.json());
    expect(snapshot).toMatchObject({ day, freshness: 'CURRENT', result: { type: 'TENANT_USAGE', visitorArrivals: arrivals } });
    await expect(daily.getByRole('row')).toHaveCount(8);
    await expect(daily.getByRole('row').filter({ hasText: day }).getByRole('cell').nth(2)).toHaveText(String(arrivals));
    await expect(daily.getByText(/Missing snapshot|Delayed/)).toHaveCount(0);
    return snapshot;
  }
  const before = await usage('View usage', 0);
  const { page: desk } = await world.login('front-office', { device: 'portrait' });
  const { page: guest, ctx } = await world.login('visitor');
  const arrival = await perform(desk, 'checkInVisitor', () => scan(guest, desk, 'Scan visitor pass'));
  expect(arrival.memberId).toBe(ctx.visitor?.memberId);
  const after = await usage('Refresh usage', 1);
  expect(after.version).toBeGreaterThan(before.version);
  await download(world, tenant, after);
  await expect(tenant.getByText(/Already accessed/)).toBeVisible();

  const { page: partner } = await world.login('partner');
  const outlet = await perform(partner, 'getScopedReport', () => click(partner, 'Sales'));
  expect(outlet.result.type).toBe('OUTLET_DAILY');
  const foreign = await download(world, partner, outlet);
  await tenant.getByLabel('Existing export reference').fill(foreign);
  const path = '/_pilot/tenant/api/v1/exports/' + foreign;
  world.expectHTTP(tenant, 404, new RegExp('^' + path + '$'));
  const [denied] = await Promise.all([
    tenant.waitForResponse(r => new URL(r.url()).pathname === path), click(tenant, 'Resume export'),
  ]);
  expect(denied.status()).toBe(404);
  await expect(tenant.getByText(/Resource not found/)).toBeVisible();
  await expect(button(tenant, 'Claim download')).toHaveCount(0);
  await expect(tenant.getByText(/salesPaise|outlet-a/)).toHaveCount(0);
  await world.verifyActions(['tenant', 'requestReportExport']);
});

test('Guard acknowledgement reaches the RMZ daily security report and single-use CSV @landscape', async ({ world }) => {
  const { page: guard } = await world.login('security', { device: 'landscape' });
  const { page: guest } = await world.login('visitor');
  const admin = await world.admin();
  await expect(guard.getByText('No active calls for this shift.')).toBeVisible();
  const request = await perform(guest, 'createIncident', () => click(guest, 'SOS'));
  await expect(guard.getByText('Incident ' + request.incidentId, { exact: true })).toBeVisible();
  const response = await perform(guard, 'acceptIncident', () => click(guard, 'Accept SOS'));
  expect(response.incidentId).toEqual(request.incidentId);
  const report = await perform(admin, 'getScopedReport', () =>
    admin.getByRole('combobox', { name: 'Workspace' }).selectOption({ label: 'Security overview' }));
  expect(report).toMatchObject({ freshness: 'CURRENT', result: { type: 'SECURITY_DAILY', incidents: 1, responses: 1 } });
  await expect(admin.getByText(/Incident count agrees with today/)).toBeVisible();
  await expect(admin.getByText('1 of 1', { exact: true }).first()).toBeVisible();
  await download(world, admin, report);
  await world.verifyActions(['admin', 'requestReportExport']);
});

test('Paid ticket appears only in its organiser report and finance total @desktop', async ({ world }) => {
  const { page: attendee } = await world.login('customer');
  const { page: partner } = await world.login('partner');
  const admin = await world.admin();
  const workspace = admin.getByRole('combobox', { name: 'Workspace' });
  const baseline = await perform(admin, 'getScopedReport', () => workspace.selectOption({ label: 'Daily reconciliation' }));
  assert(baseline.result.type === 'FINANCE_DAILY');
  await workspace.selectOption({ label: 'Security overview' });
  await expect(admin.getByRole('heading', { name: 'Daily security report' })).toBeVisible();
  const outlet = await perform(partner, 'getScopedReport', () => click(partner, 'Sales'));
  await attendee.getByRole('tab', { name: 'Campus', exact: true }).click();
  await click(attendee, 'Events & community');
  await click(attendee, /^Events,/);
  await click(attendee, 'Review registration for Courtyard Clay Workshop');
  const ticket = await perform(attendee, 'registerForEvent', () => click(attendee, 'Hold ticket · ₹150'));
  await click(attendee, 'Choose payment method');
  await click(attendee, 'Review payment');
  await attendee.getByRole('radio', { name: 'Credit or debit card' }).click();
  const payment = await perform(attendee, 'startPaymentAttempt', () => click(attendee, 'Simulate payment · ₹150'));
  expect(payment.attempt.amountPaise).toBe(15_000);
  await expect(attendee.getByText('Payment complete', { exact: true })).toBeVisible();
  await click(attendee, 'Back to registration');
  await expect(attendee.getByText('Registration · Confirmed', { exact: true })).toBeVisible();
  const select = partner.getByRole('combobox', { name: 'Event', exact: true });
  const [result] = await Promise.all([
    partner.waitForResponse(r => {
      const url = new URL(r.url());
      return url.pathname.endsWith('/reports/ORGANISER_SALES') && url.searchParams.get('itemId') === ticket.eventId;
    }),
    click(partner, 'Event organiser').then(() => select.selectOption(ticket.eventId)),
  ]);
  expect(result.status()).toBe(200);
  const sales = operations.getScopedReport.output.parse(await result.json());
  expect(sales).toMatchObject({ freshness: 'CURRENT', result: { type: 'ORGANISER_SALES', bookings: 1,
    salesPaise: 15_000, admissions: 0, settlements: [{ payoutPaise: 12_000 }], eventId: ticket.eventId } });
  await expect(partner.getByText('Event settlements')).toBeVisible();
  await expect(button(partner, 'Orders')).toHaveCount(0);
  await download(world, partner, sales);
  await click(partner, 'Outlet');
  await partner.reload();
  const unchanged = await perform(partner, 'getScopedReport', () => click(partner, 'Sales'));
  expect(unchanged.result).toEqual(outlet.result);
  await expect(partner.getByText(/Courtyard Clay Workshop|Event settlements/)).toHaveCount(0);
  const finance = await perform(admin, 'getScopedReport', () => workspace.selectOption({ label: 'Daily reconciliation' }));
  expect(finance).toMatchObject({ freshness: 'CURRENT', result: { type: 'FINANCE_DAILY',
    collectionsPaise: baseline.result.collectionsPaise + 15_000 } });
  await expect(admin.getByText(/Report and ledger figures agree/)).toBeVisible();
  await download(world, admin, finance);
});
