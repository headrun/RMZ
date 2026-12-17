import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import type { Authority } from '@rmz/contracts';
import { PNG } from 'pngjs';
import { createApiClient } from '../../../packages/api-clients/src/index.ts';
import { createAdminPasswordVerifier } from '../../../services/identity-and-tenancy/src/index.ts';
import { withPilotCluster } from '../database/fixture.ts';
import { pilotPools } from '../database/pools.ts';
import { createCampusRuntime } from '../runtime/index.ts';
import { createHost } from '../server/host.ts';
import { image, uploaded } from './contracts.ts';
import { picture } from './fixtures.ts';

const email = 'invited@example.invalid';
const origin = 'http://127.0.0.1:18933';
function cookie(response: { cookies: { name: string; value: string }[] }) {
  const fresh = response.cookies.filter(item => item.value);
  assert.equal(fresh.length, 1);
  return fresh[0].name + '=' + fresh[0].value;
}

test('private evidence binds upload, repair, grant, operator and expiry across host restart', async () => {
  assert.equal(process.env.NODE_ENV, 'test');
  await withPilotCluster(async db => {
    const key = randomBytes(32);
    const secret = randomBytes(32).toString('hex');
    const inspect = db.inspect('pilot_auth');
    let host: ReturnType<typeof createHost>;
    const admin = { passwordVerifier: await createAdminPasswordVerifier(randomBytes(32).toString('hex')),
      totpSecret: randomBytes(32) };
    let pools: ReturnType<typeof pilotPools> = db;
    const launch = () => createCampusRuntime({
      admin, pool: pools.pool, key: service => createHmac('sha256', key).update(service).digest(),
      bindDuty: (s, grant, signal) => host.auth.bindDuty(s, grant, signal),
      current: (s, signal) => host.auth.currentBySessionId(s.sessionId, signal, s),
    });
    let campus = await launch();
    const codes = new Map<string, string>();
    const start = () => createHost({
      site: { async send() { throw Error('Not a page request'); } }, campus,
      loginScript: Buffer.alloc(0), campusPhoto: Buffer.alloc(0),
      auth: { pool: pools.auth, origin, secret, email, sendCode: async row => { codes.set(row.portal, row.code); } },
    });
    host = start();
    async function stop() {
      try { await host.app.close(); }
      finally {
        try { await campus.close(); }
        finally { await pools.close(); }
      }
    }
    async function restart() {
      // Each host binds one session reader. Reopen the actual writers to
      // verify that neither photo bytes nor permissions depend on memory.
      await stop();
      pools = pilotPools(db.config);
      campus = await launch();
      host = start();
      await host.app.ready();
    }
    async function login(portal: 'customer' | 'front-office' | 'facilities') {
      const authPath = '/_auth/' + portal;
      const challenge = await host.app.inject({
        method: 'POST', url: authPath + '/request', headers: { origin },
        payload: { email, intent: portal === 'customer' ? 'register' : 'login' },
      });
      assert.equal(challenge.statusCode, 202);
      assert(codes.has(portal));
      const verified = await host.app.inject({
        method: 'POST', url: authPath + '/verify', headers: { origin, cookie: cookie(challenge) },
        payload: { code: codes.get(portal) },
      });
      assert.equal(verified.statusCode, 200);
      const prefix = '/_pilot/' + portal;
      const credential = cookie(verified);
      const context = await host.app.inject({ url: prefix + '/context', headers: { cookie: credential } });
      assert.equal(context.statusCode, 200);
      const grants = context.json<{ authorities: Authority[] }>().authorities;
      const actor = grants.find(item => item.resource === 'tower-a');
      assert(actor);
      const headers = {
        cookie: credential, origin, 'x-rmz-grant-id': actor.grantId, 'x-rmz-session-id': actor.sessionId,
        'x-tenant-id': actor.tenant, 'x-campus-id': actor.campus, 'x-csrf-token': String(context.headers['x-csrf-token']),
      };
      const api = createApiClient({ authority: actor, correlationId: randomUUID,
        async transport(request) {
          const reply = await host.app.inject({
            method: request.method, url: prefix + request.path, headers: { ...request.headers, ...headers }, payload: request.body,
          });
          return { status: reply.statusCode, headers: { 'x-correlation-id': String(reply.headers['x-correlation-id']) },
            body: reply.json() };
        },
      });
      return {
        actor, api,
        send: (op: 'upload' | 'read', payload: Record<string, unknown>, override: Record<string, string> = {}) =>
          host.app.inject({ method: 'POST', url: prefix + '/media/' + op, headers: { ...headers, ...override }, payload }),
        logout: () => host.app.inject({ method: 'POST', url: authPath + '/logout', headers, payload: {} }),
      };
    }
    try {
      const customer = await login('customer');
      const tech = await login('facilities');
      const lobby = await login('front-office');
      const png = picture().toString('base64');
      const requestRef = randomUUID();
      const upload = { target: { requestRef }, png };
      for (const headers of [
        ['x-rmz-grant-id', 'wrong-grant'], ['x-campus-id', 'other'], ['x-tenant-id', 'other'],
        ['x-csrf-token', 'missing'], ['x-rmz-session-id', randomUUID()], ['cookie', ''], ['origin', 'https://invalid.test'],
      ]) {
        const denied = await customer.send('upload', upload, { [headers[0]]: headers[1] });
        assert([401, 403].includes(denied.statusCode));
        assert.deepEqual(denied.json(), { ok: false });
      }
      assert.equal((await tech.send('upload', upload)).statusCode, 403);
      assert.equal((await lobby.send('upload', upload)).statusCode, 403);
      assert.equal((await customer.send('upload', { ...upload, filename: 'not-permitted' })).statusCode, 400);
      assert.equal((await customer.send('upload', { ...upload, png: png.slice(0, -8) })).statusCode, 400);
      assert.equal((await customer.send('upload', { ...upload, png: 'a'.repeat(2_800_001) })).statusCode, 413);
      const saved = await Promise.all([customer.send('upload', upload), customer.send('upload', upload)]);
      for (const res of saved) assert.equal(res.statusCode, 200);
      const { reference } = uploaded.parse(saved[0].json());
      assert.deepEqual(saved[1].json(), { reference });
      const raw = await inspect.query('SELECT payload FROM pilot_auth.repair_photos');
      assert.equal(raw.rowCount, 1);
      assert(!raw.rows[0].payload.includes(Buffer.from(png, 'base64').subarray(0, 16)));
      assert(!raw.rows[0].payload.includes('synthetic-marker'));
      assert.equal((await db.auth.query('SELECT 1 FROM pilot_auth.repair_photos')).rowCount, 0);
      assert.equal((await db.auth.query('DELETE FROM pilot_auth.repair_photos')).rowCount, 0);

      const form = { requestRef, title: 'Test light', locationId: 'room-a', details: 'Light fixture', photoRef: reference };
      const command = () => ({ idempotencyKey: randomUUID() });
      await assert.rejects(customer.api.call('createServiceRequest', { ...form, requestRef: randomUUID() }, command()),
        { code: 'FORBIDDEN' });
      const { id } = await customer.api.call('createServiceRequest', form, command());
      const read = { requestId: id, reference };
      assert.equal((await tech.send('read', read)).statusCode, 403);
      assert.equal((await lobby.send('read', read)).statusCode, 403);
      assert.equal((await customer.send('read', { ...read, requestId: randomUUID() })).statusCode, 403);
      const assigned = await lobby.api.call('assignServiceRequest', {
        id, expectedVersion: 1, assigneeId: tech.actor.principal, priority: 'HIGH',
      }, command());
      const proof = { target: { requestId: id, expectedVersion: assigned.version }, png: picture(99).toString('base64') };
      assert.equal((await tech.send('upload', proof)).statusCode, 403);
      const report = await tech.send('read', read);
      assert.equal(report.statusCode, 200);
      assert.match(String(report.headers['cache-control']), /private, no-store/);
      const pixels = Buffer.from(image.parse(report.json()).png, 'base64');
      assert(!pixels.includes('synthetic-marker'));
      assert.deepEqual(PNG.sync.read(pixels).data, PNG.sync.read(picture()).data);
      const progress = async (expectedVersion: number) => tech.api.call('updateRepairProgress',
        { id, expectedVersion, progress: 'Inspecting light' }, command());
      proof.target.expectedVersion = (await progress(assigned.version)).version;
      const first = await tech.send('upload', proof);
      assert.equal(first.statusCode, 200);
      const stale = uploaded.parse(first.json()).reference;
      assert.equal((await tech.send('read', { requestId: id, reference: stale })).statusCode, 403);
      const next = await progress(proof.target.expectedVersion);
      assert.equal((await tech.send('upload', proof)).statusCode, 403);
      const close = (repairPhotoRef: string) => tech.api.call('closeRepair', {
        id, expectedVersion: next.version, resolution: 'Repaired light', proofRef: 'pilot-repair-' + id, repairPhotoRef,
      }, command());
      await assert.rejects(close(stale), { code: 'FORBIDDEN' });
      proof.target.expectedVersion = next.version;
      const second = await tech.send('upload', proof);
      assert.equal(second.statusCode, 200);
      const work = uploaded.parse(second.json()).reference;
      assert.notEqual(work, stale);
      assert.equal((await close(work)).state, 'CLOSED');

      await restart();
      const preview = { requestId: id, reference: work };
      const done = await customer.send('read', preview);
      assert.equal(done.statusCode, 200);
      assert.deepEqual(PNG.sync.read(Buffer.from(image.parse(done.json()).png, 'base64')).data, PNG.sync.read(picture(99)).data);
      assert.equal((await tech.logout()).statusCode, 200);
      assert.equal((await tech.send('read', preview)).statusCode, 401);
      assert.equal((await customer.send('read', read)).statusCode, 200);

      await inspect.query(`UPDATE pilot_auth.repair_photos SET created_at=now()-interval '25 hours',
        expires_at=now()-interval '1 hour' WHERE reference=$1`, [work]);
      assert.equal((await customer.send('read', preview)).statusCode, 403);
      await restart();
      assert.equal((await inspect.query('SELECT 1 FROM pilot_auth.repair_photos WHERE reference=$1', [work])).rowCount, 0);
      assert.equal((await customer.send('read', read)).statusCode, 200);
      // No admin rewrite can swap ciphertext between references or work orders.
      await inspect.query(`UPDATE pilot_auth.repair_photos SET payload =
        (SELECT payload FROM pilot_auth.repair_photos WHERE reference=$1) WHERE reference=$2`, [stale, reference]);
      const tampered = await customer.send('read', read);
      assert.equal(tampered.statusCode, 503);
      assert.deepEqual(tampered.json(), { ok: false });
      customer.api.close();
      tech.api.close();
      lobby.api.close();
    } finally {
      await stop();
    }
  });
});
