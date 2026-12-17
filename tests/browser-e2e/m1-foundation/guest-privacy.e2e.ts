import { randomUUID } from 'node:crypto';
import { operations, type Authority } from '@rmz/contracts';
import type { Page } from 'playwright/test';
import { prepare } from '../../../packages/api-clients/src/wire.ts';
import { button, click, perform, redeem, scan } from '../m4-guest-analytics-ui-audit/invitation.ts';
import { expect, test, type MultiActorWorld } from '../world.ts';

test.use({ privacyGuest: true, members: false });

const purpose = 'indoor-location';
const notice = { purposeId: purpose, noticeVersion: 1 };

async function assertHistory(world: MultiActorWorld, versions: 1 | 2) {
  // Inspect counts only. The real guest UI verifies each version and decision.
  const { rows } = await world.db.inspect('identity-and-tenancy').query(`SELECT
    count(*) FILTER (WHERE collection='visitorInvitations')::int AS invitations,
    count(*) FILTER (WHERE collection='visitorProofs')::int AS issued,
    count(*) FILTER (WHERE collection='proofs')::int AS unspent,
    count(*) FILTER (WHERE collection='choiceHistory')::int AS versions,
    count(*) FILTER (WHERE collection='choices')::int AS choices,
    count(*) FILTER (WHERE collection='requests')::int AS withdrawals,
    count(*) FILTER (WHERE collection='audit')::int AS audited
    FROM rmz_records WHERE tenant_id='headrun' AND campus_id='headrun-pilot'`);
  expect(rows[0]).toMatchObject({ invitations: 1, issued: 1, unspent: 0, versions, choices: 1,
    withdrawals: versions === 2 ? 1 : 0 });
  expect(rows[0].audited).toBeGreaterThanOrEqual(versions);
}

// The previously valid cookie, CSRF token and grant must not outlive the visit.
// Use a new, correctly versioned command to distinguish revocation from a stale write.
async function priorGrant(page: Page, actor: Authority) {
  const origin = new URL(page.url()).origin;
  const base = origin + '/_pilot/visitor';
  const headers = { 'x-rmz-session-id': actor.sessionId, 'x-rmz-grant-id': actor.grantId };
  const binding = await page.request.get(base + '/context', { headers });
  expect(binding.status()).toBe(200);
  const csrf = binding.headers()['x-csrf-token'];
  expect(Boolean(csrf)).toBe(true);
  return async (version: 1 | 2, status: 401 | 403) => {
    const read = prepare(operations.getConsentChoices, {}, actor.tenant, actor.campus, randomUUID());
    const result = await page.request.get(base + read.path, { headers: { ...read.headers, ...headers } });
    expect(result.status()).toBe(status);
    expect(await result.text()).not.toContain(purpose);
    const write = prepare(operations.setConsentChoice, { id: purpose, expectedVersion: version,
      noticeVersion: 1, decision: version === 1 ? 'WITHDRAWN' : 'ACCEPTED',
    }, actor.tenant, actor.campus, randomUUID(), randomUUID());
    const denied = await page.request.post(base + write.path, {
      data: write.body, headers: { ...write.headers, ...headers, origin, 'x-csrf-token': csrf },
    });
    expect(denied.status()).toBe(status);
  };
}

async function accept(world: MultiActorWorld) {
  // Redeem this one-use assignment first, on a fresh S01 writer. No account,
  // session or authority is provided by the launcher or the browser.
  const link = await world.privacyInvitation();
  const { guest, itinerary } = await redeem(world, link);
  const ctx = await world.context(guest, 'visitor');
  const actor = ctx.authorities.find(a => a.resource === itinerary.memberId);
  if (!actor) throw new Error('Missing live visitor binding');
  expect(actor).toMatchObject({ tenant: 'headrun', campus: 'headrun-pilot', role: 'visitor',
    principal: 'guest-250', grantVersion: 1, sessionId: ctx.sessionId });
  expect(ctx.visitor).toMatchObject({ visitId: itinerary.id, memberId: itinerary.memberId,
    invitationId: itinerary.memberId, towerId: 'desk-a', grantId: actor.grantId, version: 1 });
  expect(ctx.authorities.flatMap(a => a.permissions.filter(p => p.startsWith('identity-and-tenancy.'))).sort())
    .toEqual([operations.getConsentChoices.permission, operations.getIdentityOperation.permission,
      operations.setConsentChoice.permission].sort());
  const denied = await priorGrant(guest, actor);
  const choices = await perform(guest, 'getConsentChoices', () => click(guest, 'Privacy'));
  expect(choices.choices).toContainEqual(expect.objectContaining({ ...notice, decision: 'UNANSWERED', version: 0 }));
  const accepted = await perform(guest, 'setConsentChoice', () => click(guest, 'Allow Indoor location'));
  expect(accepted).toMatchObject({ ...notice, decision: 'ACCEPTED', version: 1 });
  await expect(button(guest, 'Withdraw Indoor location')).toBeEnabled();
  await expect(button(guest, 'Allow Personalised offers')).toBeEnabled();
  await assertHistory(world, 1);
  return { guest, itinerary, denied, link };
}

test('PRD-04 · A one-use visitor accepts and withdraws before reception rotates the visit grant @phone',
  async ({ world }) => {
    const { guest, itinerary, denied, link } = await accept(world);
    const replay = await world.open('visitor', 'phone', link);
    world.expectHTTP(replay, 403, /^\/_pilot\/visitor\/redeem$/);
    await click(replay, 'Open my visit');
    await expect(replay.getByRole('alert')).toContainText('ask your host for a new link');
    await expect(button(replay, 'Campus pass')).toHaveCount(0);

    const withdrawn = await perform(guest, 'setConsentChoice', () => click(guest, 'Withdraw Indoor location'));
    expect(withdrawn).toMatchObject({ ...notice, decision: 'WITHDRAWN', version: 2 });
    await expect(guest.getByText('Withdrawn', { exact: true })).toBeVisible();
    await guest.reload();
    const saved = await perform(guest, 'getConsentChoices', () => click(guest, 'Privacy'));
    expect(saved.choices).toContainEqual(expect.objectContaining({ ...notice, decision: 'WITHDRAWN', version: 2 }));
    expect(saved.choices).toContainEqual(expect.objectContaining({ purposeId: 'personalised-offers',
      decision: 'UNANSWERED', version: 0 }));
    await assertHistory(world, 2);

    await click(guest, 'Visit');
    const { page: desk } = await world.login('front-office');
    const checkIn = await perform(desk, 'checkInVisitor', () => scan(guest, desk, 'Scan visitor pass'));
    expect(checkIn).toMatchObject({ id: itinerary.id, memberId: itinerary.memberId });
    await expect(guest.getByText(/Checked in/)).toBeVisible();
    // S05 now requires v2. S01 has no matching v2 session grant, so consent
    // controls retire at arrival. The ordinary checked-in visit stays usable.
    const arrived = await world.context(guest, 'visitor');
    expect(arrived.visitor?.version).toBe(2);
    expect(arrived.authorities.every(a => !a.permissions.includes(operations.setConsentChoice.permission))).toBe(true);
    await denied(2, 403);
    await click(guest, 'Privacy');
    await expect(guest.getByText(/Ask the pilot administrator about access, deletion or consent choices/)).toBeVisible();
    await click(guest, 'Visit');
    await click(desk, 'Check out guest-250');
    world.expectHTTP(guest, 403, /^\/_pilot\/visitor\/context$/);
    const checkedOut = await perform(desk, 'checkOutVisitor', () => click(desk, 'Confirm checkout'));
    expect(checkedOut).toMatchObject({ state: 'CHECKED_OUT', memberId: itinerary.memberId });
    await expect(guest.getByText(/Entry and visitor services are unavailable/)).toBeVisible();
    await denied(2, 401);
    await assertHistory(world, 2);
  });

test('PRD-04 · Tenant revocation immediately closes the invited guest’s live privacy session @desktop',
  async ({ world }) => {
    const { guest, itinerary, denied } = await accept(world);
    const { page: host } = await world.login('customer');
    await click(host, 'Review privacy choices');
    await expect(button(host, 'Indoor location, No choice yet · Notice 1')).toBeVisible();
    const tenant = await world.tenant();
    await tenant.getByRole('link', { name: 'Company settings' }).click();
    const roster = await perform(tenant, 'listExpectedVisitors', () => click(tenant, 'Review visitors'));
    expect(roster.visits.find(v => v.id === itinerary.id)?.members).toEqual([
      expect.objectContaining({ memberId: itinerary.memberId, state: 'EXPECTED' }),
    ]);
    const row = tenant.locator('.tenant-row').filter({ hasText: itinerary.memberId });
    world.expectHTTP(guest, 403, /^\/_pilot\/visitor\/context$/);
    const revoked = await perform(tenant, 'revokeVisitMember', () => row.getByRole('button', { name: 'Revoke' }).click());
    expect(revoked).toMatchObject({ memberId: itinerary.memberId, state: 'REVOKED' });
    await expect(row.getByText('revoked', { exact: true })).toBeVisible();
    await denied(1, 401);
    await expect(guest.getByText(/Entry and visitor services are unavailable/)).toBeVisible();
    await expect(button(guest, 'Withdraw Indoor location')).toHaveCount(0);
    await assertHistory(world, 1);
  });
