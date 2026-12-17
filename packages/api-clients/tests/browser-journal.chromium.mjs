import assert from 'node:assert/strict';
import { mkdtempDisposableSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright';

// No app server, external dependencies at runtime or existing browser profile.
// The bundle stays in memory. Only the temporary browser profile is persistent.
const bundle = await build({
  stdin: {
    contents: "export * from './browser-journal.ts'; export { ApiError } from './wire.ts';",
    resolveDir: fileURLToPath(new URL('../src/', import.meta.url)),
  },
  bundle: true, format: 'iife', globalName: 'Journal', platform: 'browser', target: 'es2022', write: false,
});
let batchReads = 0;
const server = createServer((request, response) => {
  response.setHeader('cache-control', 'no-store');
  response.setHeader('content-security-policy', "default-src 'none'; script-src 'self'; connect-src 'self'");
  if (request.method === 'GET' && request.url === '/api/v1/employees/imports/batch-original') {
    response.setHeader('content-type', 'application/json');
    response.statusCode = ++batchReads === 1 ? 503 : 200;
    response.end(JSON.stringify(batchReads === 1 ? {} : { importId: 'batch-original', state: 'REVIEW' }));
  } else if (request.url === '/journal.js') {
    response.setHeader('content-type', 'application/javascript');
    response.end(bundle.outputFiles[0].contents);
  } else {
    response.setHeader('content-type', 'text/html');
    response.end('<!doctype html><script src="/journal.js"></script>');
  }
});

async function initialize(page, origin, sessionId) {
  await page.goto(origin);
  await page.evaluate(async sessionId => {
    // Simulate a deployment-owned non-exportable key that survives a browser
    // restart. The journal never creates, writes or rotates this key itself.
    const key = await new Promise((resolve, reject) => {
      const open = indexedDB.open('synthetic-deployment', 1);
      open.onupgradeneeded = () => open.result.createObjectStore('keys');
      open.onerror = reject;
      open.onsuccess = () => {
        const db = open.result;
        const read = db.transaction('keys').objectStore('keys').get('local');
        read.onerror = reject;
        read.onsuccess = () => {
          if (read.result) {
            db.close();
            return resolve(read.result);
          }
          crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']).then(value => {
            const tx = db.transaction('keys', 'readwrite');
            tx.objectStore('keys').add(value, 'local');
            tx.onabort = reject;
            tx.oncomplete = () => { db.close(); resolve(value); };
          }).catch(reject);
        };
      };
    });
    const authority = {
      principal: 'synth-employee', tenant: 'scope-tenant', campus: 'scope-campus', role: 'tenant-admin',
      resource: 'scope-building', sessionId, grantId: 'grant-base', grantVersion: 1,
      permissions: ['workplace-services.createServiceRequest'],
    };
    window.command = 'createServiceRequest';
    window.outcome = 'PENDING';
    window.options = {
      authority, api: { matches: () => true }, installationId: 'a02f86ec-2fb4-433f-bf06-bfb875c02626',
      key, ttlMs: 60_000, authorize: async () => true,
      lookup: async ref => ({ id: ref.id, operation: ref.operation, status: window.outcome, caseId: 'case-a' }),
    };
    window.journal = window.Journal.openBrowserJournal(window.options);
    window.importOptions = {
      ...window.options,
      authority: {
        ...authority, tenant: 'headrun', campus: 'headrun-pilot', resource: 'identity',
        permissions: ['identity-and-tenancy.importEmployees'],
      },
      lookup: async ({ id, operation }) => {
        window.lookups++;
        return { id, operation, ...window.proof };
      },
    };
    window.lookups = 0;
    window.proof = { status: 'PENDING' };
    window.imports = window.Journal.openBrowserJournal(window.importOptions);
    window.rows = (tamper = false) => new Promise((resolve, reject) => {
      const open = indexedDB.open('rmz.command-recovery');
      open.onerror = reject;
      open.onsuccess = () => {
        const db = open.result;
        const tx = db.transaction('pending', tamper ? 'readwrite' : 'readonly');
        const store = tx.objectStore('pending');
        const keys = store.getAllKeys();
        const values = store.getAll();
        values.onsuccess = () => {
          if (tamper) {
            const bytes = values.result[0];
            bytes[bytes.length - 1] ^= 1;
            store.put(bytes, keys.result[0]);
          }
        };
        tx.onabort = reject;
        tx.oncomplete = () => {
          db.close();
          resolve({ keys: keys.result, bytes: values.result.map(value => new TextDecoder().decode(value)) });
        };
      };
    });
  }, sessionId);
}

async function interruptedImport(first, other, origin) {
  const id = await first.evaluate(async () => {
    let calls = 0;
    const host = window.Journal.bindTenantJournal({
      ...window.importOptions,
      api: {
        matches: () => true, close() {},
        async call() {
          calls++;
          throw new window.Journal.ApiError('FORBIDDEN', 'synthetic');
        },
      },
    });
    const idempotencyKey = crypto.randomUUID();
    await host.reserve(idempotencyKey, 'importEmployees');
    const submit = () => host.api.call('importEmployees', {}, { idempotencyKey }).catch(error => error.code);
    const refused = await submit();
    const replay = await submit();
    host.api.close();
    if (calls !== 1 || refused !== 'UNKNOWN_OUTCOME' || replay !== 'FORBIDDEN' || window.lookups !== 1) {
      throw new Error('An unverified 403 must retain the reference and consume the permit.');
    }
    return idempotencyKey;
  });
  await initialize(first, origin, 'fresh-import-session');
  for (const page of [first, other]) {
    assert.equal(await page.evaluate(() => window.imports.review()), 'PENDING');
    assert.equal(await page.evaluate(async id => (await window.imports.pending()).id === id, id), true);
    assert.equal(await page.evaluate(async () =>
      window.imports.portal.reserve('importEmployees').then(() => false, () => true)), true);
  }
  assert.equal(await first.evaluate(async id => {
    window.proof = { status: 'PENDING', caseId: 'case-1', untrusted: 'must not escape' };
    const result = await window.imports.reviewWithProof();
    return !result.resolved && result.entry.id === id && result.proof.id === id &&
      result.proof.operation === 'importEmployees' && result.proof.caseId === 'case-1' &&
      !('untrusted' in result.proof) && window.lookups === 2;
  }, id), true);
  assert.equal(await first.evaluate(async id => {
    for (const proof of [
      { status: 'CONFIRMED', id: crypto.randomUUID() },
      { status: 'REJECTED', operation: 'createServiceRequest' },
      { status: 'TRANSFERRED' }, { status: 'TRANSFERRED', caseId: 'in valid' },
      { status: 'PENDING', caseId: '' }, { status: 'UNKNOWN' },
      { status: 'TRANSFERRED', caseId: id }, { status: 'CONFIRMED', importRef: id },
      { status: 'CONFIRMED', importRef: 'unsafe@ref' },
    ]) {
      window.proof = proof;
      const result = await window.imports.reviewWithProof();
      if (result.resolved || !result.entry || result.proof) return false;
    }
    return true;
  }, id), true);
  await failureStages(first);
  assert.equal(await other.evaluate(async id => {
    window.proof = { status: 'CONFIRMED', importRef: 'batch-original' };
    const result = await window.imports.reviewWithProof();
    return result.resolved && result.entry.id === id && result.proof.id === id &&
      result.proof.importRef === 'batch-original' && window.lookups === 2;
  }, id), true);
  assert.deepEqual(await first.evaluate(() => window.imports.reviewWithProof()), { resolved: true });
}

async function failureStages(page) {
  assert.deepEqual(await page.evaluate(async () => {
    const options = window.importOptions;
    const open = overrides => window.Journal.openBrowserJournal({ ...options, ...overrides });
    const fail = () => { throw new Error('private-adapter-detail'); };
    const stage = async overrides => {
      try { await open(overrides).reviewWithProof(); }
      catch (error) {
        if (error instanceof window.Journal.JournalError && error instanceof window.Journal.ApiError &&
            ![error.message, error.stack, JSON.stringify(error)].join(' ').includes('private-adapter-detail')) {
          return [error.stage, error.code];
        }
      }
      return 'unexpected';
    };
    const results = [];
    const original = IDBFactory.prototype.open;
    try {
      IDBFactory.prototype.open = fail;
      results.push(await stage({}));
    } finally { IDBFactory.prototype.open = original; }
    results.push(await stage({ key: {} }), await stage({ authorize: fail }), await stage({ lookup: fail }));
    let active = true;
    results.push(await stage({
      authorize: async () => active,
      lookup: async ref => {
        active = false;
        return { ...ref, status: 'CONFIRMED', importRef: 'protected-batch' };
      },
    }));
    const before = window.lookups;
    for (const field of ['principal', 'tenant', 'campus', 'grantId', 'resource']) {
      const journal = open({ authority: { ...options.authority, [field]: 'unrelated' } });
      const { resolved, entry, proof } = await journal.reviewWithProof();
      if (!resolved || entry || proof || window.lookups !== before) throw new Error('Cross-assignment disclosure.');
    }
    return results;
  }), [
    ['storage', 'UNAVAILABLE'], ['key', 'UNAVAILABLE'], ['authorization', 'UNAVAILABLE'],
    ['lookup', 'UNAVAILABLE'], ['authorization', 'FORBIDDEN'],
  ]);
}

async function deferredImport(page, origin) {
  // The POST returned a different batch from the independent receipt. The
  // command must stay reserved, even when the first batch GET also fails.
  assert.equal(await page.evaluate(async () => {
    window.proof = { status: 'CONFIRMED', importRef: 'batch-original' };
    const host = window.Journal.bindTenantJournal({
      ...window.importOptions,
      api: { matches: () => true, close() {}, call: async () => ({ importId: 'batch-other' }) },
    });
    const idempotencyKey = crypto.randomUUID();
    await host.reserve(idempotencyKey, 'importEmployees');
    const code = await host.api.call('importEmployees', {}, { idempotencyKey }).catch(error => error.code);
    if (code !== 'UNKNOWN_OUTCOME') return false;
    const result = await host.journal.reviewWithProof({ deferImport: true });
    const response = await fetch('/api/v1/employees/imports/' + result.proof.importRef);
    return response.status === 503 && result.resolved && !!result.acknowledgeImport &&
      (await host.journal.pending()).id === idempotencyKey;
  }), true);
  await initialize(page, origin, 'fresh-after-batch-failure');
  assert.equal(await page.evaluate(async () => {
    const confirmed = { status: 'CONFIRMED', importRef: 'batch-original' };
    window.proof = confirmed;
    const result = await window.imports.reviewWithProof({ deferImport: true });
    const response = await fetch('/api/v1/employees/imports/' + result.proof.importRef);
    if (!response.ok || (await response.json()).importId !== result.proof.importRef) return false;
    for (const mismatch of [
      { status: 'REJECTED' }, { ...confirmed, caseId: 'different' }, { ...confirmed, importRef: 'batch-other' },
    ]) {
      window.proof = mismatch;
      if (!await result.acknowledgeImport().then(() => false, () => true) ||
          (await window.imports.pending()).id !== result.entry.id) return false;
    }
    window.proof = confirmed;
    await result.acknowledgeImport();
    if (await window.imports.pending()) return false;
    // Even reusing the same opaque ID cannot let an old callback delete the
    // ciphertext of a different reservation.
    await window.imports.reserve(result.entry.id, 'importEmployees');
    if (!await result.acknowledgeImport().then(() => false, () => true)) return false;
    return (await window.imports.reviewWithProof()).resolved && window.lookups === 6;
  }), true);
  assert.equal(batchReads, 2);
}

async function expiredImport(first, other) {
  // Reaching the deadline during a lookup must also force transfer. Restoring
  // the real clock leaves the same reference expired on the second tab.
  assert.equal(await first.evaluate(async () => {
    const now = Date.now;
    const start = now() - 2 * window.importOptions.ttlMs;
    Date.now = () => start;
    try {
      const journal = window.Journal.openBrowserJournal({
        ...window.importOptions,
        lookup: async ref => {
          Date.now = () => ref.expiresAt;
          return { ...ref, status: 'CONFIRMED', caseId: 'expired-case', importRef: 'protected-batch' };
        },
      });
      await journal.portal.reserve('importEmployees');
      const { resolved, proof, entry } = await journal.reviewWithProof();
      return !resolved && entry.state === 'EXPIRED' && proof.status === 'PENDING' &&
        proof.caseId === 'expired-case' && !('importRef' in proof);
    } finally { Date.now = now; }
  }), true);
  assert.equal(await other.evaluate(async () => {
    window.proof = { status: 'REJECTED', caseId: 'expired-case' };
    const expired = await window.imports.reviewWithProof();
    if (expired.resolved || expired.proof.status !== 'PENDING' || expired.proof.caseId !== 'expired-case') return false;
    window.proof = { status: 'TRANSFERRED', caseId: 'expired-case', importRef: 'protected-batch' };
    const accepted = await window.imports.reviewWithProof({ deferImport: true });
    if (!accepted.resolved || accepted.proof.status !== 'TRANSFERRED' || accepted.proof.caseId !== 'expired-case' ||
        accepted.entry.id !== expired.entry.id || accepted.proof.importRef !== 'protected-batch') return false;
    if ((await window.imports.pending()).id !== expired.entry.id) return false;
    await accepted.acknowledgeImport();
    const next = await window.imports.portal.reserve('importEmployees');
    window.proof = { status: 'REJECTED' };
    const rejected = await window.imports.reviewWithProof();
    return rejected.resolved && rejected.proof.id === next && rejected.proof.status === 'REJECTED';
  }), true);
}

async function exercise(origin, profile) {
  const browser = await chromium.launchPersistentContext(profile, { headless: true, serviceWorkers: 'block' });
  try {
    await browser.route('**/*', route => new URL(route.request().url()).origin === origin ?
      route.continue() : route.abort());
    const first = await browser.newPage();
    const other = await browser.newPage();
    await initialize(first, origin, 'session-1');
    await initialize(other, origin, 'session-2');
    await interruptedImport(first, other, origin);
    await deferredImport(first, origin);
    await expiredImport(first, other);
    const ids = ['564f1468-ed7f-48d3-9793-f21773a34205', '9b6fdb8c-cde3-4e5b-817a-29875a10990e'];
    const race = await Promise.all([first, other].map((page, i) => page.evaluate(
      id => window.journal.reserve(id, window.command).then(() => true, () => false), ids[i],
    )));
    assert.equal(race.filter(Boolean).length, 1);
    const id = ids[race.indexOf(true)];
    const raw = await first.evaluate(() => window.rows());
    assert.equal(raw.keys.length, 1);
    assert.match(raw.keys[0], /^[a-f0-9]{64}$/);
    for (const value of [id, 'synth-employee', 'scope-tenant', 'scope-campus', 'tenant-admin', 'scope-building',
      'session-', 'grant-base', 'createServiceRequest']) {
      assert.ok(!JSON.stringify(raw).includes(value));
    }
    assert.equal(await first.evaluate(() => localStorage.length + sessionStorage.length), 0);

    await initialize(first, origin, 'fresh-generation');
    assert.equal(await first.evaluate(async () => (await window.journal.pending()).id), id);
    assert.equal(await first.evaluate(() => window.journal.review()), 'PENDING');
    assert.equal(await first.evaluate(async () => {
      const otherActor = { ...window.options.authority, principal: 'second' };
      const other = window.Journal.openBrowserJournal({ ...window.options, authority: otherActor });
      return (await other.pending()) === undefined;
    }), true);
    assert.equal(await other.evaluate(async () => {
      const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
      const wrong = window.Journal.openBrowserJournal({ ...window.options, key });
      return wrong.pending().then(() => false, error => error.code === 'UNAVAILABLE' && error.stage === 'key');
    }), true);

    // A concurrent acknowledgement and new reservation must win over an
    // earlier review still awaiting the reconciliation service.
    await first.evaluate(() => {
      window.finish = [];
      window.waiting = ['CONFIRMED', 'PENDING'].map(status => {
        const slow = window.Journal.openBrowserJournal({
          ...window.options,
          lookup: async ref => new Promise(resolve => {
            window.finish.push(() => resolve({ ...ref, status }));
          }),
        });
        return slow.reviewWithProof().catch(error => error.code);
      });
    });
    await first.waitForFunction(() => window.finish.length === 2);
    assert.equal(await other.evaluate(() => {
      window.outcome = 'CONFIRMED';
      return window.journal.review();
    }), 'RESOLVED');
    const next = await other.evaluate(() => window.journal.portal.reserve(window.command));
    await first.evaluate(() => window.finish.forEach(finish => finish()));
    assert.deepEqual(await first.evaluate(() => Promise.all(window.waiting)), ['UNAVAILABLE', 'UNAVAILABLE']);
    assert.equal(await first.evaluate(async () => (await window.journal.pending()).id), next);
    await first.evaluate(async () => {
      window.outcome = 'CONFIRMED';
      await window.journal.acknowledge((await window.journal.pending()).id);
    });
    assert.equal(await first.evaluate(async () => (await window.rows()).keys.length), 0);

    // Move the synthetic clock past the exact stored deadline, without sleeps.
    await first.evaluate(async () => {
      await window.journal.portal.reserve(window.command);
      const { expiresAt } = await window.journal.pending();
      Date.now = () => expiresAt;
    });
    assert.equal(await first.evaluate(async () => (await window.journal.pending()).state), 'EXPIRED');
    assert.equal(await first.evaluate(() => window.journal.review()), 'PENDING');
    assert.equal(await first.evaluate(() => {
      window.outcome = 'TRANSFERRED';
      return window.journal.review();
    }), 'RESOLVED');

    await other.evaluate(async () => {
      await window.journal.portal.reserve(window.command);
      await window.rows(true);
    });
    assert.equal(await first.evaluate(() =>
      window.journal.pending().then(() => false, error => error.code === 'UNAVAILABLE' && error.stage === 'key')), true);
    assert.equal(await other.evaluate(() =>
      window.journal.portal.reserve(window.command).then(() => false, () => true)), true);
  } finally {
    await browser.close();
  }
}

const profile = mkdtempDisposableSync(join(tmpdir(), 'rmz-journal-'));
try {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  await exercise('http://127.0.0.1:' + server.address().port, profile.path);
  console.log('PASS Chromium import 403 recovery, proof validation, error stages, cross-tab races, scope, expiry, transfer and tampering.');
} finally {
  await new Promise(resolve => server.close(resolve));
  profile.remove();
}
