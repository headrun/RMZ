import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { targets } from '../../tools/headrun/database/config.ts';
import type { Stack, Slug } from './stack.ts';

const slugs: Slug[] = ['customer', 'security', 'parking-valet', 'delivery-runner', 'facilities',
  'front-office', 'admin', 'tenant', 'partner', 'visitor'];
export type Live = Omit<Stack, 'code' | 'scenario'> & { scenario(...args: Parameters<Stack['scenario']>): Promise<void>; code(slug: Slug, email: string): Promise<string> };

export interface StackOptions {
  lastClass: boolean; analytics: boolean; members: boolean; firstScan: boolean; campusDuty: boolean;
  shortHolds: boolean; privacyGuest: boolean;
}

export async function launch(base: number, { members, firstScan, campusDuty, shortHolds, lastClass, analytics, privacyGuest }: StackOptions, work: (live: Live) => Promise<void>) {
  assert(!privacyGuest || !(members || analytics || campusDuty || firstScan || shortHolds || lastClass),
    'Use a separate visitor identity cohort for consent');
  const child = fork('tests/browser-e2e/worker.ts', [String(base), members ? 'members' : 'practice'], {
    execArgv: ['--import', 'tsx'], serialization: 'advanced',
    env: { PATH: process.env.PATH, NODE_ENV: 'test', RMZ_E2E_FIXTURES: '1', RMZ_E2E_FIRST_SCAN: firstScan ? '1' : '0',
      RMZ_E2E_LAST_CLASS: lastClass ? '1' : '0',
      RMZ_E2E_PRIVACY_GUEST: privacyGuest ? '1' : '0',
      RMZ_SYNTHETIC_ANALYTICS: analytics && !members && !campusDuty ? '1' : '0',
      RMZ_E2E_CAMPUS: campusDuty ? '1' : '0', RMZ_E2E_SHORT_HOLDS: shortHolds ? '1' : '0', TZ: 'UTC', PG16_BIN: process.env.PG16_BIN },
  });
  const closed = once(child, 'exit');
  let ready = false;
  const pools = new Map<string, Pool>();
  try {
    const [{ initial, socket }] = await Promise.race([
      once(child, 'message'), closed.then(() => { throw Error('Campus stack failed to start'); }),
    ]);
    assert(/^\/tmp\/rmz-headrun-[a-zA-Z0-9]+$/.test(socket));
    ready = true;
    const pending = new Map<string, (result: unknown, error?: string) => void>();
    child.on('message', message => {
      const { id, result, error } = message as { id: string; result: unknown; error?: string };
      pending.get(id)?.(result, error);
      pending.delete(id);
    });
    function control<T>(data: Record<string, string>): Promise<T> {
      return new Promise((resolve, reject) => {
        const id = randomUUID();
        pending.set(id, (value, error) => error ? reject(new Error(error)) : resolve(value as T));
        child.send({ id, ...data });
      });
    }
    await work({
      ...initial,
      url: slug => 'http://127.0.0.1:' + (base + slugs.indexOf(slug)) + '/' + slug,
      code: (slug, email) => control<string>({ slug, email }),
      deliveries: () => control({ action: 'deliveries' }),
      privacyInvitation: () => control<string>({ action: 'privacyInvitation' }),
      publications: () => control({ action: 'publications' }),
      organiser: () => control({ action: 'organiser' }),
      finance: (action, entity) => control({ action, entity }),
      scenario: (kind, entity, outcome) => control<void>({ kind, entity, outcome }),
      db: { inspect(service) {
        const database = targets.find(t => t.service === service)?.database;
        assert(database);
        if (!pools.has(service)) pools.set(service, new Pool({
          user: 'cloudsqladmin', database, host: socket, port: 5432, max: 1, ssl: false,
          options: '-c default_transaction_read_only=on -c statement_timeout=10000',
        }));
        return pools.get(service)!;
      } },
    });
  } finally {
    await Promise.all([...pools.values()].map(pool => pool.end()));
    if (child.connected) child.disconnect();
    const [code] = await closed;
    if (ready) assert.equal(code, 0, 'Stack shutdown');
  }
}
