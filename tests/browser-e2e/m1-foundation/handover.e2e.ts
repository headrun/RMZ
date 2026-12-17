import { operations } from '@rmz/contracts';
import { request } from 'playwright/test';
import { invite } from '../m4-guest-analytics-ui-audit/invitation.ts';
import { expect, fillSecret, test } from '../world.ts';
import { button, click, roster, submit } from './actors.ts';

test.use({ members: true });

test('PRD-42/12 · Idle reception clears local input before a second operator accepts custody and a draft @portrait @landscape',
  async ({ world }) => {
    const site = await world.admin();
    const recipient = await world.employee(site, 'synthetic-recipient@headrun.com');
    const owner = await world.context(recipient, 'customer');
    const visit = await invite(recipient, ['014']);
    await recipient.keyboard.press('Escape');
    const first = 'synthetic-desk-a@headrun.com';
    const second = 'synthetic-desk-b@headrun.com';
    const employment = async (email: string) => {
      const member = await world.context(await world.employee(site, email), 'customer');
      return member.authorities.find(a => a.permissions.includes(operations.getIdentitySession.permission))!;
    };
    const a = await employment(first);
    const b = await employment(second);
    expect(a.principal).not.toBe(b.principal);
    const change = await roster(world, site);
    await change('pilot-reception-desk-a', a.resource);
    await change('pilot-reception-b-desk-a', b.resource);

    const tablet = await world.open('front-office');
    await tablet.clock.install();
    const contextPath = new URL('/_pilot/front-office/context', tablet.url()).href;
    async function signIn(email: string) {
      const code = await world.requestCode(tablet, 'front-office', email);
      await fillSecret(tablet.getByLabel('Email code'), code);
      await click(tablet, 'Verify and sign in');
      await click(tablet, 'Sign in');
      await expect(button(tablet, 'Scan visitor pass')).toBeVisible();
      return world.context(tablet, 'front-office');
    }

    const outgoing = await signIn(first);
    expect(outgoing.authorities).toHaveLength(1);
    expect(outgoing.authorities[0]).toMatchObject({ principal: a.principal, role: 'reception', resource: 'desk-a' });
    const guest = 'Guest ' + visit.members[0].guestId + ' · Host ' + owner.authorities[0].principal;
    await expect(tablet.getByText(guest, { exact: true })).toBeVisible();
    await expect(tablet.locator('body')).not.toContainText('@headrun.com');
    const [target] = outgoing.duties!;
    expect(target.principal).toBe(b.principal);
    const reference = tablet.getByLabel('Consignment reference', { exact: true });
    const recipientField = tablet.getByLabel('Parcel recipient ID', { exact: true });
    const parcelForm = async (value: string) => {
      await click(tablet, 'New parcel');
      await expect(reference).toHaveValue('');
      await expect(recipientField).toHaveValue('');
      await reference.fill(value);
      await recipientField.fill(owner.authorities[0].principal);
    };
    await click(tablet, 'Parcels');
    await parcelForm('received-' + world.id);
    const held = await submit(tablet, 'Confirm receipt', 'logParcel');
    expect(held).toMatchObject({ state: 'HELD', custody: { state: 'ACCEPTED' } });
    await expect(tablet.getByText('In your custody')).toBeVisible();
    await parcelForm('draft-' + world.id);
    const draft = await submit(tablet, 'Save draft', 'logParcel');
    expect(draft).toMatchObject({ state: 'DRAFT', custody: { state: 'UNASSIGNED' } });
    await expect(tablet.getByText('Draft saved to the desk queue.')).toBeVisible();

    await recipient.bringToFront();
    // Invitation and parcel collection share this expanded Campus section.
    await expect(button(recipient, 'Visitors & parcels')).toHaveAttribute('aria-expanded', 'true');
    await click(recipient, /^Parcels,/);
    await expect(recipient.getByText(held.id.slice(-8), { exact: true })).toBeVisible();
    await expect(recipient.getByText(draft.id.slice(-8), { exact: true })).toHaveCount(0);
    const approval = await submit(recipient, 'Approve release for parcel ' + held.id.slice(-8), 'decideParcelRelease', held.id);
    expect(approval.release).toBe('APPROVED');
    await expect(tablet.getByText('Employee approved')).toBeVisible();
    await click(tablet, 'Offer handover');
    await expect(tablet.getByText('Transfer to Relief receptionist · ' + target.shiftId)).toBeVisible();
    const offered = await submit(tablet, 'Send custody offer', 'offerParcelHandover', held.id);
    expect(offered.custody.state).toBe('OFFERED');
    await expect(button(tablet, 'Accept custody')).toHaveCount(0);
    const unsaved = 'unsubmitted-' + world.id;
    await parcelForm(unsaved);
    await expect(reference).toHaveValue(unsaved);
    const previous = await tablet.context().storageState();
    const logout = () => tablet.waitForResponse(r => r.url().endsWith('/_auth/front-office/logout'));
    const [lock] = await Promise.all([logout(), tablet.clock.fastForward(301_000)]);
    expect(lock.status()).toBe(200);
    await expect(tablet.getByLabel('Work email')).toBeVisible();
    expect((await tablet.request.get(contextPath)).status()).toBe(401);
    await expect(reference).toHaveCount(0);
    await expect(button(tablet, 'End shift')).toHaveCount(0);
    const inspect = async (active = false) => {
      const exposed = await tablet.evaluate(async keys => {
        const persisted = JSON.stringify([localStorage, sessionStorage, history.state, document.body.innerText,
          ...Array.from(document.querySelectorAll('input'), i => i.value)]);
        const cacheNames = await caches.keys();
        // No command had an uncertain outcome. A signed-in operator keeps
        // one encrypted sign-out reference so a crash can still retire it.
        const stores = await indexedDB.databases();
        const pending = stores.some(item => item.name === 'rmz.command-recovery') ?
          await new Promise<IDBValidKey[]>((resolve, reject) => {
            const open = indexedDB.open('rmz.command-recovery');
            open.onerror = () => reject(open.error);
            open.onsuccess = () => {
              const db = open.result;
              const slots = db.transaction('pending', 'readonly').objectStore('pending').getAllKeys();
              slots.onerror = () => reject(slots.error);
              slots.onsuccess = () => resolve(slots.result);
              db.close();
            };
          }) : [];
        return { pending, cacheCount: cacheNames.length, leaked: keys.some(k => persisted.includes(k)) };
      }, [first, unsaved, a.principal, outgoing.sessionId, outgoing.authorities[0].grantId]);
      expect(exposed).toEqual({ pending: active ? ['rmz.shift.v1.front-office.logout'] : [], cacheCount: 0, leaked: false });
    };
    await inspect();
    await expect(tablet.locator('body')).not.toContainText(visit.members[0].guestId);
    await expect(tablet.locator('body')).not.toContainText(owner.authorities[0].principal);
    await expect(tablet.locator('body')).not.toContainText(held.id);
    await expect(tablet.locator('body')).not.toContainText('Employee approved');
    await tablet.clock.setSystemTime(Date.now());
    const incoming = await signIn(second);
    expect(incoming.sessionId).not.toBe(outgoing.sessionId);
    expect(incoming.authorities[0]).toMatchObject({ principal: b.principal, shiftId: target.shiftId });
    const retired = await request.newContext({ storageState: previous });
    try {
      expect((await retired.get(contextPath)).status()).toBe(401);
    } finally { await retired.dispose(); }
    expect((await tablet.request.get(contextPath, {
      headers: { 'x-rmz-session-id': outgoing.sessionId },
    })).status()).toBe(401);
    await expect(tablet.getByText(guest, { exact: true })).toBeVisible();
    await expect(tablet.locator('body')).not.toContainText('@headrun.com');
    await expect(tablet.getByText('Handover offered. Wait for acceptance.')).toHaveCount(0);
    await click(tablet, 'Parcels');
    await expect(tablet.getByText('Parcel ' + held.id, { exact: true })).toBeVisible();
    await expect(tablet.getByText('Parcel ' + draft.id, { exact: true })).toBeVisible();
    await expect(button(tablet, 'Receive draft')).toBeVisible();
    await expect(button(tablet, 'Accept custody')).toBeVisible();
    await expect(button(tablet, 'Collect')).toHaveCount(0);
    await inspect(true);
    await click(tablet, 'New parcel');
    await expect(reference).toHaveValue('');
    await expect(recipientField).toHaveValue('');
    await click(tablet, 'Discard');
    const accepted = await submit(tablet, 'Accept custody', 'acceptParcelHandover', held.id);
    expect(accepted).toMatchObject({ id: held.id, version: offered.version + 1, custody: { state: 'ACCEPTED' } });
    await expect(button(tablet, 'Collect')).toBeEnabled();
    const received = await submit(tablet, 'Receive draft', 'receiveParcelDraft', draft.id);
    expect(received).toMatchObject({ id: draft.id, state: 'HELD', version: draft.version + 1 });
    const [refreshed] = await Promise.all([
      recipient.waitForResponse(r => new URL(r.url()).pathname.endsWith(operations.listParcels.path)),
      click(recipient, 'Refresh parcels'),
    ]);
    const { parcels } = operations.listParcels.output.parse(await refreshed.json());
    expect(parcels.map(row => row.id).sort()).toEqual([held.id, draft.id].sort());
    expect(parcels.every(row => row.state === 'HELD' && row.custody.state === 'ACCEPTED')).toBe(true);
    await expect(recipient.getByText(draft.id.slice(-8), { exact: true })).toBeVisible();
    await expect(recipient.getByText(held.id.slice(-8), { exact: true })).toBeVisible();
    const [end] = await Promise.all([logout(), click(tablet, 'End shift')]);
    expect(end.status()).toBe(200);
    await expect(tablet.getByLabel('Work email')).toBeVisible();
    expect((await tablet.request.get(contextPath)).status()).toBe(401);
    await inspect();
  });
