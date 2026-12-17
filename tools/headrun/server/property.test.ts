import assert from 'node:assert/strict';
import { test } from 'node:test';
import { operations, type Authority, type Output } from '@rmz/contracts';
import type { Page } from 'playwright';
import { withMemberBrowser } from './members-fixture.ts';

const button = (page: Page, name: string | RegExp) => page.getByRole('button', { name, exact: true });
const visible = (page: Page, text: string) => page.getByText(text, { exact: true }).waitFor();

async function openProperty(page: Page) {
  await page.bringToFront();
  await page.getByRole('tab', { name: 'Campus', exact: true }).click();
  await button(page, 'Help & support').click();
  await button(page, /^Lost & found,/).click();
}

async function reception(page: Page) {
  await page.bringToFront();
  await page.getByRole('combobox', { name: 'Workspace', exact: true }).selectOption({ label: 'Reception' });
  await page.getByRole('heading', { name: 'Lost property', exact: true }).waitFor();
}

type Action = 'reportWorkplaceItem' | 'acceptItemCustody' | 'createItemClaim' | 'reviewItemClaim' | 'recordItemReturn';

async function submit<K extends Action>(page: Page, grant: Authority, label: string, action: K, id = ''): Promise<Output<K>> {
  const op = operations[action];
  const portal = grant.role === 'employee' ? 'customer' : 'admin';
  const path = '/_pilot/' + portal + op.path.replace('{id}', encodeURIComponent(id));
  const [response] = await Promise.all([
    page.waitForResponse(r => r.request().method() === op.method && new URL(r.url()).pathname === path),
    button(page, label).click(),
  ]);
  assert.equal(response.status(), 200, action);
  assert(await response.request().headerValue('x-rmz-grant-id') === grant.grantId, action + ' used the wrong grant');
  const receipt = op.output.safeParse(await response.json());
  assert(receipt.success, action + ' returned an invalid receipt');
  return receipt.data as Output<K>;
}

test('Reception matches a member’s lost report, takes custody, verifies their claim and records one return',
  { timeout: 180_000 }, async () => {
    await withMemberBrowser({ port: 38206, slugs: ['customer', 'admin'] },
      async ({ admin, employee, context, db }) => {
        const site = await admin();
        const customer = await employee(site);
        const peer = await employee(site, 'property-peer@headrun.com');
        const member = await context(customer, 'customer');
        const other = await context(peer, 'customer');
        const staff = await context(site, 'admin');
        const tower = member.authorities.find(a => a.resource === 'tower-a');
        const claimant = member.authorities.find(a => a.resource === 'desk-a');
        const desk = staff.authorities.find(a => a.role === 'reception' && a.resource === 'desk-a');
        assert(member.member && tower && claimant && tower.principal === claimant.principal &&
          tower.principal !== 'pilot-employee' && tower.role === 'employee' && claimant.role === 'employee');
        assert(other.member && other.authorities.some(a => a.role === 'employee' && a.resource === 'desk-a' &&
          a.principal !== claimant.principal && a.sessionId !== claimant.sessionId));
        assert(staff.mfaVerified && desk?.shiftId && desk.principal !== claimant.principal);
        assert([tower, claimant, desk].every(a => a.tenant === 'headrun' && a.campus === 'headrun-pilot'));

        const category = 'Blue backpack';
        const details = 'Left under the lobby bench.';
        const description = 'Two red tags inside the back pocket.';
        const ownership = 'Both tags have a yellow star.';
        await openProperty(customer);
        await button(customer, 'Report type, I lost').click();
        await button(customer, 'Location, Choose a location').click();
        await button(customer, 'Choose location, Tower A lobby').click();
        await customer.getByLabel('Item', { exact: true }).fill(category);
        await customer.getByLabel('Details', { exact: true }).fill(details);
        const lost = await submit(customer, tower, 'Submit item report', 'reportWorkplaceItem');
        assert.deepEqual([lost.kind, lost.state, lost.category, lost.locationId], ['LOST', 'REPORTED', category, 'lobby-a']);
        await visible(customer, 'Lost item reported.');
        await button(customer, 'View report for ' + category).waitFor();

        await reception(site);
        await visible(site, lost.id + ' · ' + category + ' · Reported');
        await site.getByText('Record a found item', { exact: true }).click();
        const match = site.getByRole('combobox', { name: 'Match a lost report (optional)', exact: true });
        await match.selectOption({ label: category + ' · lobby-a · ' + lost.id });
        assert.equal(await match.inputValue(), lost.id);
        assert.equal(await site.getByText(details).count(), 0);
        await site.getByLabel('Item category', { exact: true }).fill(category);
        await site.getByLabel('Location reference', { exact: true }).fill('lobby-a');
        await site.getByLabel('Description', { exact: true }).fill(description);
        const found = await submit(site, desk, 'Report item', 'reportWorkplaceItem');
        assert(found.id !== lost.id && found.kind === 'FOUND' && found.state === 'REPORTED' && found.category === category);
        await visible(site, found.id + ' · Reported · Linked to lost report ' + lost.id);
        await customer.bringToFront();
        await button(customer, 'Found items').click();
        await visible(customer, 'No matching items here.');

        await site.bringToFront();
        const held = await submit(site, desk, 'Accept ' + found.id, 'acceptItemCustody', found.id);
        assert(held.id === found.id && held.state === 'HELD' && held.version === found.version + 1);
        await visible(site, found.id + ' · ' + category + ' · Held');
        await openProperty(peer);
        await button(peer, 'Found items').click();
        await visible(peer, 'No matching items here.');
        assert.equal(await button(peer, 'Claim ' + category).count(), 0);

        await customer.bringToFront();
        await button(customer, 'Refresh found items').click();
        await button(customer, 'Claim ' + category).click();
        const field = customer.getByLabel('How can we identify yours?', { exact: true });
        await field.waitFor();
        assert.equal(await customer.getByText(description).count(), 0);
        assert(await button(customer, 'Submit claim').isDisabled());
        await field.fill(ownership);
        const claim = await submit(customer, claimant, 'Submit claim', 'createItemClaim');
        assert(claim.itemId === found.id && claim.state === 'SUBMITTED');
        await visible(customer, 'Claim recorded · Submitted');
        await visible(customer, 'Item ' + found.id.slice(-8));
        await visible(customer, 'Reception will verify your claim before collection.');

        // Reopen the workspace to read the claim submitted in another browser session.
        await site.reload();
        await reception(site);
        const row = claim.id + ' · ' + found.id + ' · ';
        await visible(site, row + 'Submitted');
        await button(site, 'Inspect ' + claim.id).click();
        await visible(site, ownership + ' · Evidence not attached');
        assert.equal(await button(site, 'Confirm return').count(), 0);
        await site.getByLabel('Ownership check reference').fill('pilot-verify-' + claim.id);
        await site.getByRole('combobox', { name: 'Decision', exact: true }).selectOption({ label: 'Verify ownership' });
        const verified = await submit(site, desk, 'Record decision', 'reviewItemClaim', claim.id);
        assert(verified.id === claim.id && verified.itemId === found.id && verified.state === 'VERIFIED');
        await visible(site, row + 'Verified');
        await customer.bringToFront();
        await button(customer, 'Refresh reception claims').click();
        await visible(customer, 'Visit reception with identifying details to complete the handover.');

        await site.bringToFront();
        await site.getByLabel('Signed return receipt').fill('pilot-return-' + claim.id);
        const returned = await submit(site, desk, 'Confirm return', 'recordItemReturn', claim.id);
        assert(returned.id === claim.id && returned.itemId === found.id && returned.state === 'RETURNED');
        await visible(site, row + 'Returned');
        await visible(site, found.id + ' · ' + category + ' · Returned');
        assert.equal(await button(site, 'Confirm return').count(), 0);
        await customer.bringToFront();
        await button(customer, 'Refresh reception claims').click();
        await visible(customer, 'Returned');
        await visible(customer, 'Item ' + found.id.slice(-8));
        await button(customer, 'Found items').click();
        await visible(customer, 'No matching items here.');
        const awards = await db.inspect('workplace-services').query(`SELECT claim_id,
            returned_at IS NOT NULL AND receipt_digest IS NOT NULL AS returned
          FROM workplace_claim_awards WHERE tenant_id='headrun' AND campus_id='headrun-pilot'
            AND resource_id='desk-a' AND item_id=$1`, [found.id]);
        assert.deepEqual(awards.rows, [{ claim_id: claim.id, returned: true }]);
      });
  });
