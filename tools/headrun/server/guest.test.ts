import assert from 'node:assert/strict';
import { test } from 'node:test';
import { operations } from '@rmz/contracts';
import { parseContext } from '../client/context.ts';
import { withPilotBrowser } from './fixture.ts';

test('Visitor QR check-in at Front Office renews the same visit and checkout retires the pass',
  { timeout: 180_000 }, async () => {
    await withPilotBrowser({ port: 38235, slugs: ['customer', 'front-office', 'visitor'] },
      async ({ origin, login, db, httpErrors }) => {
        const { page: employee } = await login('customer');
        const profile = employee.context();
        await employee.close();
        const { page: desk, ctx: duty } = await login('front-office', profile);
        assert(duty.authorities.some(actor => actor.role === 'reception' && actor.shiftId));
        const scan = desk.getByRole('button', { name: 'Scan visitor pass' });
        await scan.waitFor();

        // Two tabs in one profile receive the pilot's refresh hint. Only a new
        // authenticated read can establish a change to the guest's authority.
        const { page: visitor, ctx } = await login('visitor', profile);
        const assigned = ctx.visitor;
        assert(assigned && assigned.state === 'EXPECTED');
        const contextPath = '/_pilot/visitor/context';
        const contextUrl = origin + contextPath;
        const pass = visitor.getByRole('button', { name: 'Campus pass', exact: true });
        const qr = visitor.getByRole('img', { name: 'Visitor QR for the Headrun test reader' });
        const arrived = visitor.getByText(/Checked in/);
        const deskResponse = (name: 'checkInVisitor' | 'checkOutVisitor') => {
          const { method, path } = operations[name];
          const url = origin + '/_pilot/front-office' + path.replace('{id}', encodeURIComponent(assigned.visitId));
          return desk.waitForResponse(response => response.url() === url && response.request().method() === method);
        };
        const arrivalEvents = async () => {
          const result = await db.inspect('visitors-and-parcels').query<{ count: number }>(
            `SELECT count(*)::int AS count FROM outbox_events
              WHERE tenant_id = 'headrun' AND campus_id = 'headrun-pilot' AND event_type = 'visitor.arrival-confirmed'
                AND envelope->'data'->>'visitId' = $1 AND envelope->'data'->>'memberId' = $2`,
            [assigned.visitId, assigned.memberId]);
          return result.rows[0].count;
        };
        await visitor.getByText(/Waiting for reception check-in/).waitFor();
        assert.equal(await arrivalEvents(), 0);
        await pass.click();
        // Exercise the real exported renderer, image picker and pixel decoder.
        // No proofs, screenshots or credentials are written to disk.
        const image = await qr.screenshot();
        try {
          const [picker] = await Promise.all([desk.waitForEvent('filechooser'), scan.click()]);
          const [checkIn, refreshed] = await Promise.all([
            deskResponse('checkInVisitor'),
            visitor.waitForResponse(async response => response.url() === contextUrl && response.ok() &&
              parseContext('visitor', await response.json()).visitor?.state === 'ARRIVED'),
            picker.setFiles({ name: 'pass.png', mimeType: 'image/png', buffer: image }),
          ]);
          assert.equal(checkIn.status(), 200);
          const result = operations.checkInVisitor.output.safeParse(await checkIn.json());
          assert(result.success && result.data.memberId === assigned.memberId && result.data.id === assigned.visitId);
          const next = parseContext('visitor', await refreshed.json());
          assert(next.sessionId === ctx.sessionId && next.visitor?.memberId === assigned.memberId &&
            next.visitor.visitId === assigned.visitId && next.visitor.grantId !== assigned.grantId &&
            next.visitor.version === result.data.version && next.visitor.version > assigned.version);
        } finally {
          image.fill(0);
        }
        await desk.getByText(/Arrival confirmed at/).waitFor();
        await arrived.waitFor();
        assert.equal(await qr.count(), 0);
        assert.equal(await arrivalEvents(), 1);
        const [manual] = await Promise.all([
          visitor.waitForResponse(contextUrl),
          visitor.getByRole('button', { name: 'Refresh visit' }).click(),
        ]);
        const current = parseContext('visitor', await manual.json()).visitor;
        assert(current && current.state === 'ARRIVED' && current.memberId === assigned.memberId);
        await arrived.waitFor();

        // With no outstanding services the active pass must disappear even
        // when the visitor left it on screen at the time of checkout.
        await pass.click();
        await qr.waitFor();
        await desk.getByRole('button', { name: /^Check out / }).click();
        await desk.getByText(/Checkout ends entry immediately/).waitFor();
        const [checkout] = await Promise.all([
          deskResponse('checkOutVisitor'),
          visitor.waitForResponse(response => response.url() === contextUrl && response.status() === 403),
          desk.getByRole('button', { name: 'Confirm checkout' }).click(),
        ]);
        assert.equal(checkout.status(), 200);
        const ended = operations.checkOutVisitor.output.safeParse(await checkout.json());
        assert(ended.success && ended.data.id === assigned.visitId && ended.data.memberId === assigned.memberId &&
          ended.data.version > current.version);
        await desk.getByText(/Checked out at/).waitFor();
        await visitor.getByText(/Entry and visitor services are unavailable/).waitFor();
        assert.equal(await pass.count(), 0);
        assert.equal(await qr.count(), 0);
        assert.equal(await arrivalEvents(), 1);
        assert(httpErrors.length === 1 && httpErrors[0].slug === 'visitor' && httpErrors[0].status === 403 &&
          httpErrors[0].path === contextPath, 'Expected only the denied visitor context after checkout');
      });
  });
