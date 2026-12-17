import { randomBytes, randomUUID } from 'node:crypto';
import { deserialize, serialize } from 'node:v8';
import { expect, test, vi } from 'vitest';
import type { Authority, Output } from '@rmz/contracts';
import { domain } from '@rmz/contracts/identity-and-tenancy';
import { withRecords, type Pool } from '@rmz/db-core';
import type { DurableContext, GatewayCall } from '@rmz/service-runtime';
import type { GrantRecord } from '@rmz/auth-rbac';
import { createAdminPasswordVerifier, createPostgresService, createService, type Options } from '../src/index.ts';
import { postgresAdapters } from '../src/postgres.ts';

vi.mock('@rmz/db-core', async original => ({
  ...await original<typeof import('@rmz/db-core')>(), withRecords: vi.fn(),
}));

const site = { tenant: 'tenant', campus: 'campus' };
const bootstrap: Authority = { ...site, principal: 'bootstrap', grantId: 'bootstrap', grantVersion: 0,
  permissions: ['identity-and-tenancy.bootstrap'], resource: 'bootstrap', sessionId: 'bootstrap', role: 'bootstrap' };
const signal = new AbortController().signal;
const employee: NonNullable<Options['accounts']>[number] = { uid: 'employee', grants: [
  { tenantId: site.tenant, campusId: site.campus, role: 'employee', resourceId: 'employment', level: 1 },
] };

// Exercise the detached delivery and session callbacks, including crash windows
// which are hard to stage in the live PG16 suite. SQL isolation is tested there.
function fixture(extra: Options = {}) {
  let now = 59000;
  let locked = false;
  const key = randomBytes(32);
  const effects: (() => void | Promise<void>)[] = [];
  const columns = new Map<string, unknown>();
  const vault = new Map<string, unknown>();
  const ledger = new Map<string, { revision: number; sealed: Buffer }>();
  const sends: Parameters<NonNullable<Options['sendOtp']>>[0][] = [];
  const grants: GrantRecord[] = [];
  const options: Options = {
    accounts: [employee], clock: () => now,
    sendOtp(msg) { expect(locked).toBe(false); sends.push(msg); },
    onSession(rows) { expect(locked).toBe(false); grants.push(...rows); },
    ...extra,
  };
  const persistence = { key, pool: { connect: vi.fn() } as unknown as Pool, verify: () => true };
  const adapters = postgresAdapters(options, persistence);

  async function transaction<T>(actor: Authority, work: (state: DurableContext) => Promise<T>) {
    expect(locked).toBe(false);
    locked = true;
    const hooks: (() => Promise<void>)[] = [];
    const table = <T>(name: string, empty: T) => {
      if (!columns.has(name)) columns.set(name, empty);
      return columns.get(name) as T;
    };
    const tx: DurableContext = {
      actor, service: domain.name, client: {
        async query(sql: string, [subject, sealed, revision]: [string, Buffer, number]) {
          if (sql.includes('set_config')) return { rowCount: 1 };
          if (sql.includes('SELECT revision')) return { rows: [ledger.get(subject)] };
          if (!sql.includes('identity_factor_limits')) throw new Error('Unexpected statement');
          ledger.set(subject, { revision, sealed });
          return { rowCount: 1 };
        },
      } as unknown as DurableContext['client'],
      map: <K, V>(name: string) => table(name, new Map<K, V>()),
      set: <V>(name: string) => table(name, new Set<V>()),
      list: <V>(name: string) => table(name, [] as V[]),
      secret: () => Buffer.from(key),
      open: <T>(_label: string, encoded: string) => vault.get(encoded) as T,
      seal(_label, value) { const ref = randomUUID(); vault.set(ref, value); return ref; },
      beforeCommit(f) { hooks.push(f); },
      afterCommit(f) { effects.push(f); },
      publish() { throw new Error('Unexpected publication'); },
    };
    try {
      const result = await work(tx);
      for (const hook of hooks) await hook();
      // Rehydrate every row independently, preserving Buffer identity.
      for (const [name, collection] of columns) {
        if (collection instanceof Map) {
          columns.set(name, new Map([...collection].map(pair => deserialize(serialize(pair)))));
        } else columns.set(name, deserialize(serialize(collection)));
      }
      return result;
    } finally { locked = false; }
  }
  vi.mocked(withRecords).mockImplementation(async (_pool, actor, _service, _key, work) => transaction(actor, work));

  async function dispatch(operation: string, input: GatewayCall['input'], actor?: Authority) {
    const call: GatewayCall = { ...site, authority: actor, operation, input, domain: domain.name,
      operationId: randomUUID(), correlationId: randomUUID() };
    const candidate = operation === 'verifySignIn' ? await adapters.preflight(call) : undefined;
    return transaction(actor ?? bootstrap, async state => {
      const instance = createService(adapters.scoped(state), state, {
        load: uid => adapters.load(state, uid), candidate,
      });
      return instance.dispatch(call);
    });
  }
  async function request(uid = 'employee') {
    const result = await dispatch('requestOtp', { target: { kind: 'ACCOUNT', uid } }) as Output<'requestOtp'>;
    return result.challengeId;
  }
  return { ...adapters, dispatch, request, sends, grants, ledger, columns, persistence,
    advance(ms: number) { now += ms; },
    async flush() { while (effects.length) await effects.shift()!(); } };
}

test('A committed OTP intent survives a missed wakeup, and a claimed one can never send twice', async () => {
  const db = fixture();
  const old = await db.request();
  const current = await db.request();
  expect(db.sends).toHaveLength(0);
  await db.deliver(site, old);
  await db.deliver(site, current);
  await db.deliver(site, current);
  expect(db.sends).toHaveLength(1);
  const { challengeId, otp } = db.sends[0];
  const challenge = (db.columns.get('challenges') as Map<string, object>).get(current);
  expect(challenge).toMatchObject({ uid: 'employee', ready: true });
  expect(challenge).not.toHaveProperty('otp');
  expect(challenge).not.toHaveProperty('intent');
  const proof = { kind: 'OTP', challengeId, otp };
  const result = await db.dispatch('verifySignIn', { proof }) as Output<'verifySignIn'>;
  expect(result.result.state).toBe('SIGNED_IN');
  expect(db.grants).toHaveLength(0);
  await db.flush();
  const actor = db.grants[0].authority;
  expect((await db.writer(actor, signal))?.authority).toEqual(actor);
  expect(await db.writer(actor, AbortSignal.abort())).toBeNull();
  expect(await db.writer({ ...actor, tenant: 'identity-vault' }, signal)).toBeNull();
  await db.dispatch('revokeIdentitySession', { id: actor.sessionId, expectedVersion: 1 }, actor);
  expect(await db.writer(actor, signal)).toBeNull();
});

test('A grant expiring between commit and trusted attachment cannot escape in a stale callback', async () => {
  const db = fixture();
  await db.deliver(site, await db.request());
  const { challengeId, otp } = db.sends[0];
  await db.dispatch('verifySignIn', { proof: { kind: 'OTP', challengeId, otp } });
  db.advance(16 * 60000);
  await db.flush();
  expect(db.grants).toHaveLength(0);
  const expired = await db.request();
  db.advance(6 * 60000);
  await db.deliver(site, expired);
  expect(db.sends).toHaveLength(1);
});

test('A corrupted account budget fails closed and never resets the attempt count', async () => {
  const db = fixture();
  await db.request();
  const [[subject, row]] = [...db.ledger];
  expect(subject).toMatch(/^[0-9a-f]{64}$/);
  expect(row.sealed.includes('employee')).toBe(false);
  row.sealed[20] ^= 1;
  await expect(db.request()).rejects.toThrow();
  expect(db.sends).toHaveLength(0);
});

test('MFA preflight and current credential are required before issuing an administrator grant', async () => {
  const password = randomBytes(32).toString('base64url');
  const db = fixture({ accounts: [{ uid: 'admin', totpSecret: Buffer.from('12345678901234567890123456789012'),
    passwordVerifier: await createAdminPasswordVerifier(password),
    grants: [{ tenantId: site.tenant, campusId: site.campus, role: 'site-admin', resourceId: site.tenant, level: 3 }] }] });
  await db.deliver(site, await db.request('admin'));
  const { challengeId, otp } = db.sends[0];
  const proof = { kind: 'ADMIN', password, totp: '46119246', challengeId, otp };
  await db.dispatch('verifySignIn', { proof });
  await db.flush();
  expect(db.grants[0]).toMatchObject({ adminAccount: true, mfaVerified: true });
  const api = createPostgresService({}, db.persistence);
  await expect(api.run(db.grants[0].authority, 'identity-and-tenancy.acknowledgePrivacy', () => 1))
    .rejects.toMatchObject({ code: 'FORBIDDEN' });
  await expect(api.dispatch({ ...site, operation: 'requestOtp', input: {}, domain: domain.name,
    correlationId: randomUUID(), operationId: randomUUID() })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
}, 20000);
