import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, request, type Server } from 'node:http';
import { setTimeout as pause } from 'node:timers/promises';
import { domains } from '@rmz/contracts';
import { buildSync } from 'esbuild';
import { createAdminPasswordVerifier } from '../../services/identity-and-tenancy/src/index.ts';
import { loadSite, policy, scriptHashes } from '../../tools/headrun/assets/index.ts';
import { withPilotCluster } from '../../tools/headrun/database/fixture.ts';
import { createCampusRuntime } from '../../tools/headrun/runtime/index.ts';
import { createHost, portals, type HostOptions } from '../../tools/headrun/server/host.ts';
import { staffDirectory } from '../../tools/headrun/staff/index.ts';

import { mailbox as createMailbox } from './messages.ts';
import { seedScopes, type Scopes } from './scopes.ts';
import type { TestScenarios } from '../../tools/headrun/runtime/types.ts';

export type Slug = keyof typeof portals;
const slugs = Object.keys(portals) as Slug[];
const web = ['admin', 'partner', 'tenant', 'visitor'];
const address = (port: number) => 'http://127.0.0.1:' + port;
type Cluster = Parameters<Parameters<typeof withPilotCluster>[0]>[0];
export interface Stack {
  origin: string;
  scopes: Scopes;
  scenario(kind: keyof TestScenarios, id: string, result: string): void;
  deliveries(): Promise<ReturnType<typeof createMailbox>['receipts']>;
  privacyInvitation(): Promise<string>;
  publications(): ReturnType<typeof import('./analytics.ts').publications>;
  organiser(): ReturnType<typeof import('./m3-commerce-delivery/organiser-seed.ts').seedOrganiser>;
  finance(action: string, id: string): Promise<unknown>;
  url(slug: Slug): string;
  db: Pick<Cluster, 'inspect'>;
  health: Record<string, number>;
  invited: string;
  password: string;
  totpSecret: Buffer;
  nominee?: { workEmail: string; password: string; totpSecret: Buffer };
  code(slug: Slug, address: string): string;
}

async function withMailbox<T>(work: (redis: (args: string[], input?: string) => string) => Promise<T>) {
  const dir = mkdtempSync('/tmp/rmz-mail-');
  const socket = dir + '/redis.sock';
  const child = spawn('redis-server', ['--port', '0', '--unixsocket', socket, '--unixsocketperm', '700',
    '--dir', dir, '--save', '', '--appendonly', 'no'], { stdio: 'ignore' });
  const done = once(child, 'exit');
  const redis = (args: string[], input?: string) => execFileSync('redis-cli',
    ['-s', socket, '--raw', ...(input ? ['-x'] : []), ...args], { encoding: 'utf8', input, timeout: 3000 }).trim();
  try {
    for (let n = 0; !existsSync(socket); n++) {
      assert(n < 100 && child.exitCode === null, 'Private Redis unavailable');
      await pause(25);
    }
    assert.equal(redis(['PING']), 'PONG');
    return await work(redis);
  } finally {
    child.kill('SIGTERM');
    await done;
    rmSync(dir, { recursive: true, force: true });
  }
}

async function applicationSite(): Promise<HostOptions['site']> {
  const expo = await loadSite('.local/waves/headrun', slugs.filter(s => !web.includes(s)));
  return {
    async send(slug, path, reply) {
      const i = web.indexOf(slug);
      if (i === -1) {
        const route = /^[a-z0-9-]+(?:\/[a-z0-9-]+)*$/.test(path);
        return expo.send(slug, route ? '' : path, reply);
      }
      if (path && (!/^_next\/static\/[\w./-]+$/.test(path) || path.includes('..'))) {
        await reply.code(404).send();
        return;
      }
      const upstream = await fetch(address(41930 + i) + '/' + slug + (path ? '/' + path : ''), {
        redirect: 'error', signal: AbortSignal.timeout(10_000),
      });
      assert.equal(upstream.status, 200, slug + ' asset');
      const bytes = Buffer.from(await upstream.arrayBuffer());
      reply.header('content-security-policy', policy(path ? [] : scriptHashes(bytes)));
      await reply.type(upstream.headers.get('content-type')!).send(bytes);
    },
  };
}

// Preserve the host's single same-origin, cookie and CSRF boundary behind the
// ten loopback listeners. An untrusted Origin must never be rewritten.
function listener(port: number, target: number) {
  return createServer((req, res) => {
    const headers = { ...req.headers };
    if (headers.host !== '127.0.0.1:' + port || (headers.origin && headers.origin !== address(port)) ||
      !req.url?.startsWith('/') || req.url.startsWith('//')) {
      res.writeHead(403).end();
      return;
    }
    if (headers.origin) headers.origin = address(target);
    headers.host = '127.0.0.1:' + target;
    const upstream = request({ hostname: '127.0.0.1', port: target, method: req.method, path: req.url, headers }, reply => {
      res.writeHead(reply.statusCode!, reply.headers);
      reply.pipe(res);
    });
    upstream.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); });
    req.pipe(upstream);
  });
}

export async function withStack<T>(base: number, members: boolean, work: (stack: Stack) => Promise<T>) {
  assert.equal(process.env.NODE_ENV, 'test');
  assert(Number.isInteger(base) && base >= 42000 && base <= 49000);
  const staff = members && process.env.RMZ_E2E_CAMPUS !== '1';
  const origin = address(base);
  const site = await applicationSite();
  const key = randomBytes(32);
  const invited = 'invited@example.invalid';
  const password = randomBytes(32).toString('base64url');
  const totpSecret = randomBytes(32);
  const nominee = members ? { workEmail: 'synthetic-nominee@headrun.com',
    password: randomBytes(32).toString('base64url'), totpSecret: randomBytes(32) } : undefined;
  const loginScript = buildSync({
    entryPoints: ['tools/headrun/entry/client.ts'], bundle: true, write: false, platform: 'browser',
  }).outputFiles[0];
  const mailbox = (portal: string, recipient: string) =>
    createHash('sha256').update(portal + '/' + recipient.toLowerCase()).digest('hex');
  return withMailbox(redis => withPilotCluster(async db => {
    let host: ReturnType<typeof createHost> | undefined;
    const writer = <S extends Parameters<Cluster['pool']>[0]>(name: S) =>
      ({ pool: db.pool(name), key: createHmac('sha256', key).update(name).digest() });
    const pos = new Map<string, ReturnType<TestScenarios['pos']>>();
    const payment = new Map<string, ReturnType<TestScenarios['payment']>>();
    let activeGuest: { principal: string; until: number } | undefined;
    const drillEnd = new Date(Date.now() + 3_600_000).toISOString();
    const campaign: TestScenarios['campaign'] = (actor, input) => {
      const site = { tenant: 'headrun', campus: 'headrun-pilot' };
      const guest = members ? activeGuest && activeGuest.until > Date.now() && activeGuest.principal : 'pilot-visitor';
      if (process.env.RMZ_E2E_CAMPUS !== '1' || !guest || actor.role !== 'site-admin' ||
        actor.principal !== 'pilot-administrator' || actor.tenant !== site.tenant ||
        actor.campus !== site.campus || actor.resource !== site.campus ||
        input.campaignId !== 'assembly-practice' || input.templateId !== 'east-lawn' ||
        input.kind !== 'DRILL' || input.templateVersion !== 1) return;
      return { ...input, message: 'Exercise only. Meet on the east lawn.', expiresAt: drillEnd, recipients: [
        { ...site, principal: 'pilot-employee', cohort: 'PILOT' },
        { ...site, principal: guest, cohort: 'ACTIVE_VISITOR' },
      ] };
    };
    const campus = await createCampusRuntime({
      testScenarios: { pos: id => pos.get(id), payment: id => payment.get(id), campaign },
      admin: { passwordVerifier: await createAdminPasswordVerifier(password), totpSecret },
      ...(nominee && { firstAdministrator: {
        uid: randomUUID(), grantId: randomUUID(), workEmail: nominee.workEmail, registrationRef: randomUUID(),
        firstAdminRef: randomUUID(), totpSecret: nominee.totpSecret,
        passwordVerifier: await createAdminPasswordVerifier(nominee.password),
      }, memberDomain: 'headrun.com' }),
      ...(staff && { staffDirectory: (rows, signal) => staffDirectory(db.auth, rows, signal) }),
      pool: db.pool, key: domain => createHmac('sha256', key).update(domain).digest(),
      bindDuty: (s, grant, signal) => host ? host.auth.bindDuty(s, grant, signal) : Promise.resolve(false),
      async current(s, signal) {
        const current = !!host && await host.auth.currentBySessionId(s.sessionId, signal, s);
        if (s.portal === 'visitor' && s.guestLink && s.guestLink.tenant === 'headrun' &&
          s.guestLink.campus === 'headrun-pilot' && s.principal === s.guestLink.guestId) {
          activeGuest = current ? { principal: s.principal, until: s.expiresAtMs } : undefined;
        }
        return current;
      },
    });
    const messages = createMailbox();
    const listeners: Server[] = [];
    try {
      const scopes = await seedScopes({ 'workplace-services': writer('workplace-services'), bookings: writer('bookings') });
      const authSecret = randomBytes(32).toString('hex');
      host = createHost({
        campus, site, loginScript: Buffer.from(loginScript.contents),
        campusPhoto: readFileSync('packages/mobile-design-system/src/editorial/campus.png'),
        auth: { pool: db.auth, origin, email: invited, secret: authSecret,
          ...(nominee && { memberDomain: 'headrun.com', ...(staff && { staffEnabled: true as const }), firstAdministratorEmail: nominee.workEmail }),
          sendCode: async ({ portal, to, code }) => {
            await messages.otp(to, code);
            assert.equal(redis(['SETEX', mailbox(portal, to), '300'], code), 'OK');
          } },
      });
      host.app.addHook('onSend', async (req, reply, payload) => {
        if (req.method === 'POST' && reply.statusCode === 200 && (typeof payload === 'string' || Buffer.isBuffer(payload))) {
          await messages.committed(req.url, payload.toString());
        }
        return payload;
      });
      host.app.get('/_health', async () => {
        const writers = await campus.ready();
        assert.equal(writers, domains.length);
        assert.equal(redis(['PING']), 'PONG');
        return { writers, redis: true };
      });
      await host.app.listen({ host: '127.0.0.1', port: base });
      const health: Record<string, number> = {};
      const url = (slug: Slug) => address(base + slugs.indexOf(slug)) + '/' + slug;
      for (const [n, slug] of slugs.entries()) {
        const port = base + n;
        if (port !== base) {
          const server = listener(port, base);
          listeners.push(server);
          await once(server.listen(port, '127.0.0.1'), 'listening');
        }
        const response = await fetch(url(slug), { redirect: 'error' });
        assert.equal(health[slug] = response.status, 200);
        assert((await response.text()).includes('/_entry/login.js'));
        if (web.includes(slug)) {
          const html = await fetch(address(41930 + web.indexOf(slug)) + '/' + slug, { redirect: 'error' });
          assert.equal(html.status, 200);
          assert((await html.text()).includes('/' + slug + '/_next/static/'));
        }
      }
      const response = await fetch(origin + '/_health');
      assert.equal(health.gateway = response.status, 200);
      assert.deepEqual(await response.json(), { writers: 13, redis: true });
      let secondOrganiser: ReturnType<Stack['organiser']> | undefined;
      let invitation: string | undefined;
      if (process.env.RMZ_E2E_PRIVACY_GUEST === '1') {
        assert(!members && process.env.RMZ_E2E_FIXTURES === '1' && campus.privacyInvitation);
        invitation = await campus.privacyInvitation({ pool: db.auth, secret: authSecret, origin });
      }
      return await work({ origin, url, health, scopes,
        async privacyInvitation() {
          const link = invitation;
          invitation = undefined;
          assert(link && new URL(link).origin === origin && new URL(link).pathname === '/invitation',
            'Missing one-use local privacy invitation');
          return link;
        },
        organiser() {
          return secondOrganiser ??= import('./m3-commerce-delivery/organiser-seed.ts').then(({ seedOrganiser }) =>
            seedOrganiser({ events: writer('events'), 'payments-and-finance': writer('payments-and-finance') }));
        },
        scenario(kind, id, result) {
          assert(/^[A-Za-z0-9_-]{1,128}$/.test(id));
          if (kind === 'pos') {
            assert(['NO_REPLY', 'REJECT', 'UNRESOLVED', 'READY'].includes(result));
            pos.set(id, result as ReturnType<TestScenarios['pos']>);
          } else {
            assert(kind === 'payment' && ['CAPTURED', 'DECLINED', 'PENDING', 'FAILED', 'REPLAY'].includes(result));
            payment.set(id, result as ReturnType<TestScenarios['payment']>);
          }
        },
        async deliveries() { return messages.receipts; },
        async publications() {
          assert.equal(process.env.RMZ_SYNTHETIC_ANALYTICS, '1');
          const { publications } = await import('./analytics.ts');
          const { rows } = await db.inspect('reporting').query<{ resource_id: string; event_id: string }>(
            "SELECT resource_id, event_id FROM interaction_receipts WHERE tenant_id='headrun' AND campus_id='headrun-pilot'");
          return publications(writer('reporting'), rows);
        },
        async finance(action, id) {
          const { finance } = await import('./m3-finance-reconciliation/simulator.ts');
          return finance(writer('payments-and-finance'), action, id);
        }, db: { inspect: db.inspect }, invited, password, totpSecret, nominee,
        code: (slug, recipient) => redis(['GETDEL', mailbox(slug, recipient)]) });
    } finally {
      await Promise.all(listeners.map(s => new Promise<void>(done => { s.close(() => done()); s.closeAllConnections(); })));
      try { await host?.app.close(); } finally { await campus.close(); key.fill(0); }
    }
  }));
}
