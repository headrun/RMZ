import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { createShiftController, type OperationalApp, type ShiftHint } from '../src/index.ts';
import { active, arrival, covered, deferred, draft, duty, fixture, parcel } from './device.ts';

test('no adapter cannot unlock or expose scoped state', async () => {
  const controller = createShiftController();
  await controller.resume();
  assert.equal(controller.getSnapshot().phase, 'locked');
  covered(controller.getSnapshot());
});

test('PRD-42 all operational duties require fresh scoped initialization and the correct app', async t => {
  const { adapter, boot, state } = await fixture(t);
  const pairs: [OperationalApp, string][] = [
    ['security', 'guard'], ['parking-valet', 'parking'], ['parking-valet', 'valet'],
    ['delivery-runner', 'runner'], ['facilities', 'facilities'],
    ['front-office', 'lobby-manager'], ['front-office', 'reception'],
  ];
  for (const [app, role] of pairs) {
    adapter.app = app;
    const controller = boot();
    state.next = duty();
    state.next.app = app;
    state.next.authority.role = role;
    await controller.resume();
    assert.equal(active(controller).scope.role, role);
    await controller.lock('handover');
    state.next = duty();
    state.next.app = app;
    state.next.authority.role = 'employee';
    await controller.resume();
    covered(controller.getSnapshot());
    assert.equal(await adapter.storage.readSecret(), null);
  }
  assert.equal(state.calls.filter(name => name === 'initialize').length, pairs.length);
  for (const invalid of ['wrong app', 'no duty', 'expired', 'empty grant', 'no result']) {
    const controller = boot();
    state.next = duty();
    if (invalid === 'wrong app') state.next.app = 'security';
    if (invalid === 'no duty') delete state.next.authority.shiftId;
    if (invalid === 'expired') state.next.expiresAt = Date.now();
    if (invalid === 'empty grant') state.next.authority.permissions = [];
    if (invalid === 'no result') state.next = null;
    await controller.resume();
    assert.equal(controller.getSnapshot().phase, 'locked');
    covered(controller.getSnapshot());
  }
});

test('lock invalidates synchronously, cancels devices, coalesces cleanup and waits for all erasures', async t => {
  const { adapter, boot, state } = await fixture(t);
  const controller = boot();
  const phases: string[] = [];
  const unsubscribe = controller.subscribe(() => phases.push(controller.getSnapshot().phase));
  await controller.resume();
  const old = active(controller);
  const wait = deferred();
  const started = deferred();
  const original = adapter.storage.clearSecret;
  adapter.storage.clearSecret = async () => {
    started.resolve();
    await wait.promise;
    await original();
  };
  state.forms.push('synthetic unsaved input');
  state.calls.length = 0;
  const locking = old.lock('idle');
  assert.equal(controller.getSnapshot().phase, 'cleaning');
  assert.ok(controller.getSnapshot().generation > old.generation);
  assert.equal(old.signal.aborted, true);
  assert.equal(old.isCurrent(), false);
  covered(controller.getSnapshot());
  assert.deepEqual(state.calls, ['suppress', 'stop', 'cancel devices', 'cancel requests']);
  assert.equal(controller.lock('handover'), locking);
  assert.deepEqual(await old.submit({ operation: arrival, businessRef: 'guest' }, async () => assert.fail()),
    { state: 'stale' });
  await started.promise;
  await controller.resume();
  assert.equal(controller.getSnapshot().phase, 'cleaning');
  assert.equal(state.calls.includes('verify'), false);
  assert.deepEqual(state.forms, []);
  for (const step of ['erase queries', 'erase navigation', 'erase stores', 'erase media', 'remove delivered']) {
    assert.ok(state.calls.includes(step), step);
  }
  wait.resolve();
  await locking;
  assert.equal(await adapter.storage.readSecret(), null);
  assert.equal(await adapter.storage.readRevocation(), null);
  assert.equal(state.revoked.length, 1);
  state.next = duty('operator-B');
  await old.resume();
  assert.equal(controller.getSnapshot().phase, 'locked');
  await controller.resume();
  assert.equal(active(controller).scope.principal, 'operator-B');
  await old.lock('handover');
  assert.equal(active(controller).scope.principal, 'operator-B');
  unsubscribe();
  assert.deepEqual(phases, ['cleaning', 'locked', 'checking', 'active', 'cleaning', 'locked', 'checking', 'active']);
});

test('every local failure keeps actions locked, attempts sibling erasures, and allows retry', async t => {
  const { adapter, boot, state } = await fixture(t);
  const controller = boot();
  const steps = [
    'suppressPreviews', 'stopPollingAndSubscriptions', 'stopDevicesAndUploads', 'cancelRequests',
    'clearQueriesAndMutations', 'resetStoresAndForms', 'resetNavigation', 'clearTemporaryMedia',
    'removeNotifications', 'clearSecret', 'clearCache',
  ] as const;
  for (const step of steps) {
    state.next = duty();
    await controller.resume();
    active(controller);
    const target = step in adapter ? adapter : adapter.storage;
    const original = Reflect.get(target, step);
    Reflect.set(target, step, () => { throw new Error('Synthetic failure'); });
    const prior = state.revoked.length;
    await controller.lock('sign-out');
    assert.equal(controller.getSnapshot().phase, 'cleanupFailed', step);
    covered(controller.getSnapshot());
    assert.equal(state.revoked.length, prior + 1);
    assert.equal(await adapter.storage.readSecret() === null, step !== 'clearSecret');
    await controller.resume();
    assert.equal(controller.getSnapshot().phase, 'cleanupFailed');
    Reflect.set(target, step, original);
    await controller.getSnapshot().retryCleanup();
    assert.equal(controller.getSnapshot().phase, 'locked');
    assert.equal(await adapter.storage.readSecret(), null);
  }
});

test('an old sign-in resolving after lock never opens a store or leaks its binding', async t => {
  const { adapter, boot, state } = await fixture(t);
  const controller = boot();
  const started = deferred();
  const reply = deferred<ReturnType<typeof duty>>();
  adapter.authenticateAndVerifyDuty = () => { started.resolve(); return reply.promise; };
  const signingIn = controller.resume();
  await started.promise;
  const locking = controller.lock('reassigned');
  assert.equal(controller.getSnapshot().phase, 'cleaning');
  const late = duty();
  reply.resolve(late);
  await Promise.all([signingIn, locking]);
  assert.equal(controller.getSnapshot().phase, 'locked');
  assert.equal(state.calls.includes('initialize'), false);
  assert.equal(state.revoked[0].sessionId, late.authority.sessionId);
  assert.equal(await adapter.storage.readSecret(), null);
});

test('a lock during cold boot prevents implicit sign-in even when cleanup later succeeds', async t => {
  const { adapter, boot, state } = await fixture(t);
  const waiting = deferred();
  const controller = boot();
  adapter.removeNotifications = () => waiting.promise;
  const opening = controller.resume();
  const locking = controller.lock('background');
  waiting.resolve();
  await Promise.all([opening, locking]);
  assert.equal(state.calls.includes('verify'), false);
  assert.equal(controller.getSnapshot().phase, 'locked');
});

test('PRD-37 old push callbacks and deep links fail on every dimension and generation', async t => {
  const { state, boot } = await fixture(t);
  const controller = boot();
  await controller.resume();
  const session = active(controller);
  const hint: ShiftHint = {
    ...session.scope, shiftId: session.shiftId, bindingId: state.next!.bindingId,
    app: 'front-office', operation: arrival, version: 2,
  };
  assert.equal(session.acceptsHint(hint, 1), true);
  assert.equal(session.acceptsHint(hint, 2), false);
  for (const field of ['principal', 'tenant', 'campus', 'role', 'resource', 'operation', 'bindingId', 'shiftId', 'app']) {
    assert.equal(session.acceptsHint({ ...hint, [field]: 'different' }, 1), false, field);
  }
  await controller.lock('reassigned');
  state.next = duty();
  await controller.resume();
  assert.equal(session.acceptsHint(hint, 1), false);
  assert.equal(active(controller).acceptsHint(hint, 1), false);
});

test('background and duty expiry lock immediately, reconnect retries incomplete revocation before login', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 5_000 });
  const { state, boot, adapter } = await fixture(t);
  const controller = boot();
  const unmount = controller.mount();
  await controller.retryCleanup();
  await controller.resume();
  const session = active(controller);
  state.bindingPending = true;
  t.mock.timers.tick(60_000);
  assert.equal(session.isCurrent(), false);
  assert.equal(controller.getSnapshot().phase, 'cleaning');
  await controller.retryCleanup();
  assert.equal(controller.getSnapshot().phase, 'revocationPending');
  assert.ok(await adapter.storage.readRevocation());
  await controller.resume();
  assert.equal(controller.getSnapshot().phase, 'revocationPending');
  state.bindingPending = false;
  state.control!('reconnect');
  await controller.retryCleanup();
  assert.equal(controller.getSnapshot().phase, 'locked');
  state.next = duty('operator-B');
  await controller.resume();
  active(controller);
  state.control!('background');
  assert.equal(controller.getSnapshot().phase, 'cleaning');
  await controller.retryCleanup();
  assert.equal(await adapter.storage.readSecret(), null);
  unmount();
  await controller.retryCleanup();
});

test('SQLite rows expire, isolate scope, reject late writes, and are erased on handover', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 20_000 });
  const { state, boot, adapter, db } = await fixture(t);
  const controller = boot();
  await controller.resume();
  const cache = state.cache!;
  await cache.put(arrival, 'receipt', Date.now() + 1_000);
  assert.equal(await cache.get(arrival), 'receipt');
  assert.equal(await cache.get(draft), null);
  await assert.rejects(cache.get('unassigned'));
  await assert.rejects(cache.put(arrival, 'receipt', Date.now() + 120_000));
  const auth = state.next!.authority;
  for (const field of ['principal', 'tenant', 'campus', 'role', 'resource', 'grantId', 'sessionId', 'shiftId']) {
    const other = adapter.storage.openCache({ ...auth, [field]: 'other' }, active(controller).signal, state.next!.expiresAt);
    assert.equal(await other.get(arrival), null, field);
  }
  t.mock.timers.tick(1_000);
  assert.equal(await cache.get(arrival), null);
  await cache.put(arrival, 'receipt', Date.now() + 1_000);
  await controller.lock();
  await assert.rejects(cache.put(arrival, 'late', Date.now() + 1_000));
  assert.equal(db.prepare('SELECT count(*) AS n FROM shift_cache').get()?.n, 0);
});

test('process death after activation still requires erasure and remote revocation before another operator', async t => {
  const { state, boot, adapter, openStorage } = await fixture(t);
  const old = boot();
  await old.resume();
  const prior = state.next!;
  assert.equal(await adapter.storage.readSecret(), prior.secret);
  const reboot = boot();
  adapter.storage = await openStorage();
  state.next = duty('operator-B');
  state.offline = true;
  await reboot.resume();
  covered(reboot.getSnapshot());
  assert.equal(reboot.getSnapshot().phase, 'revocationPending');
  assert.equal(await adapter.storage.readSecret(), null);
  const ref = await adapter.storage.readRevocation();
  assert.deepEqual(ref, { sessionId: prior.authority.sessionId, bindingId: prior.bindingId, version: 1 });
  assert.equal(state.calls.filter(name => name === 'verify').length, 1);
  state.offline = false;
  await reboot.retryCleanup();
  assert.equal(reboot.getSnapshot().phase, 'locked');
  await reboot.resume();
  assert.equal(active(reboot).scope.principal, 'operator-B');
  await reboot.lock();
  await old.lock();
});

for (const operation of [arrival, parcel, draft]) {
  for (const committed of [false, true]) {
    test('W-13 ' + operation + ' disconnect ' + (committed ? 'after commit' : 'before receipt') +
      ', reboot offline, deny unrelated staff and reconcile by the original key', async t => {
      const { adapter, boot, state, openStorage, encrypted, keys } = await fixture(t);
      const controller = boot();
      const original = state.next!;
      await controller.resume();
      const outgoing = active(controller);
      const businessRef = 'work-25';
      const input = { operation, businessRef, form: 'synthetic unsaved input', pass: 'synthetic raw pass' };
      state.forms.push(input.form);
      let sent = 0;
      let hostAlerts = 0;
      let operationId = '';
      const result = await outgoing.submit(input, async key => {
        sent++;
        operationId = key;
        const records = (await adapter.storage.readSlots()).filter(Boolean);
        assert.equal(records.length, 1);
        assert.equal(JSON.parse(records[0]!).operationId, key);
        if (committed) {
          state.committed.set(key, 'confirmed-work');
          if (operation === arrival) hostAlerts++;
        }
        throw new Error('Connection lost');
      });
      assert.deepEqual(result, { state: 'pending' });
      assert.equal(sent, 1);
      assert.equal(keys.size, 2);
      for (const ciphertext of encrypted.values()) {
        for (const protectedValue of [original.secret, businessRef, operationId, original.authority.principal]) {
          assert.equal(ciphertext.includes(protectedValue), false);
        }
      }
      const saved = (await adapter.storage.readSlots()).find(Boolean)!;
      const record = JSON.parse(saved);
      assert.deepEqual(Object.keys(record).sort(), [
        'businessRef', 'campus', 'createdAt', 'custody', 'expiresAt', 'operation', 'operationId',
        'principal', 'resource', 'role', 'shiftId', 'status', 'tenant',
      ]);
      assert.equal(record.operationId, operationId);
      assert.equal(record.principal, original.authority.principal);
      assert.equal(record.businessRef, businessRef);
      assert.equal(record.operation, operation);
      assert.equal(record.status, 'pending');
      assert.equal(record.expiresAt - record.createdAt, adapter.reconciliation.ttlMs);
      for (const omitted of [original.secret, original.authority.sessionId, original.bindingId, input.form, input.pass]) {
        assert.equal(saved.includes(omitted), false);
      }
      state.offline = true;
      await outgoing.lock('handover');
      assert.deepEqual(state.forms, []);
      assert.equal(await adapter.storage.readSecret(), null);
      assert.equal(controller.getSnapshot().phase, 'revocationPending');
      adapter.storage = await openStorage();
      const restarted = boot();
      state.next = duty('unrelated');
      await restarted.resume();
      assert.equal(restarted.getSnapshot().phase, 'revocationPending');
      state.offline = false;
      await restarted.retryCleanup();
      assert.equal(restarted.getSnapshot().phase, 'locked');
      await restarted.resume();
      assert.deepEqual(await active(restarted).recover(), []);
      assert.deepEqual(await active(restarted).submit(input, async () => { sent++; }), { state: 'denied' });
      assert.equal(state.lookups.length, 0);
      await restarted.lock('handover');
      state.next = duty('operator-B');
      await restarted.resume();
      const incoming = active(restarted);
      if (operation === parcel) {
        assert.deepEqual(await incoming.recover(), []);
        adapter.reconciliation.authorize = async () => 'offered';
        assert.deepEqual(await incoming.recover(), [{ state: 'acceptanceRequired', businessRef, operation }]);
        assert.equal(state.lookups.length, 0);
        adapter.reconciliation.authorize = async () => 'accepted';
      }
      const outcomes = await incoming.recover();
      assert.equal(outcomes.length, 1);
      const resolution = outcomes[0];
      assert.equal(state.lookups[0].principal, 'operator-B');
      assert.equal(state.lookups[0].sessionId, state.next.authority.sessionId);
      assert.equal(state.lookups[0].ref.operationId, operationId);
      assert.equal(state.lookups[0].ref.principal, original.authority.principal);
      assert.equal(JSON.stringify(outcomes).includes(original.authority.principal), false);
      if (committed) {
        assert.equal(resolution.state, 'committed');
        assert.equal(resolution.resultRef, 'confirmed-work');
        assert.equal(await resolution.acknowledge(), true);
        assert.equal(await resolution.acknowledge(), false);
      } else {
        assert.equal(resolution.state, 'revalidate');
        assert.equal(resolution.businessRef, businessRef);
        assert.equal(await resolution.transferToCase(), true);
        assert.equal(state.cases[0].operationId, operationId);
      }
      assert.deepEqual(await incoming.recover(), []);
      assert.equal((await adapter.storage.readSlots()).filter(Boolean).length, 0);
      assert.equal(sent, 1);
      assert.equal(hostAlerts, committed && operation === arrival ? 1 : 0);
      assert.equal(state.committed.size, committed ? 1 : 0);
    });
  }
}

test('a changed tenant, campus, role, resource or permission leaks no work to a successor', async t => {
  const { adapter, state, boot } = await fixture(t);
  const controller = boot();
  await controller.resume();
  const input = { operation: draft, businessRef: 'draft-23' };
  await active(controller).submit(input, async () => { throw new Error('No reply'); });
  await controller.lock();
  let grants = 0;
  adapter.reconciliation.authorize = async () => { grants++; return 'eligible'; };
  for (const field of ['tenant', 'campus', 'role', 'resource', 'permissions']) {
    state.next = duty('operator-B');
    if (field === 'permissions') state.next.authority.permissions = [arrival];
    else Reflect.set(state.next.authority, field, field === 'role' ? 'lobby-manager' : 'other');
    await controller.resume();
    assert.deepEqual(await active(controller).recover(), []);
    await controller.lock();
  }
  assert.equal(grants, 0);
  assert.equal(state.lookups.length, 0);
  assert.equal((await adapter.storage.readSlots()).filter(Boolean).length, 1);
});

test('double tap sends once, rejects a stale completion, and stale status cannot acknowledge a successor’s task', async t => {
  const { adapter, state, boot } = await fixture(t);
  const controller = boot();
  await controller.resume();
  const outgoing = active(controller);
  const started = deferred();
  const lateReply = deferred<string>();
  let calls = 0;
  const input = { operation: arrival, businessRef: 'visit-5' };
  const command = (operationId: string) => {
    calls++;
    state.committed.set(operationId, 'arrival-result');
    started.resolve();
    return lateReply.promise;
  };
  const first = outgoing.submit(input, command);
  const second = outgoing.submit(input, command);
  await started.promise;
  assert.deepEqual(await second, { state: 'pending' });
  assert.equal(calls, 1);
  await controller.lock();
  state.next = duty('operator-B');
  await controller.resume();
  lateReply.resolve('previous caller result');
  assert.deepEqual(await first, { state: 'stale' });
  const observer = active(controller);
  const [outcome] = await observer.recover();
  assert.equal(outcome.state, 'committed');
  const originalLookup = adapter.reconciliation.lookup;
  const lookupStarted = deferred();
  const unlock = deferred();
  adapter.reconciliation.lookup = async (...args) => {
    lookupStarted.resolve();
    await unlock.promise;
    return originalLookup(...args);
  };
  const read = observer.recover();
  await lookupStarted.promise;
  await controller.lock();
  state.next = duty('operator-C');
  await controller.resume();
  unlock.resolve();
  assert.deepEqual(await read, []);
  assert.equal(await outcome.acknowledge(), false);
  const [current] = await active(controller).recover();
  assert.equal(current.state, 'committed');
  assert.equal(await current.acknowledge(), true);
});

test('storage failure or capacity exhaustion opens staffed review and never dispatches', async t => {
  const { adapter, boot, state } = await fixture(t);
  const controller = boot();
  await controller.resume();
  const session = active(controller);
  const save = adapter.storage.saveSlot;
  adapter.storage.saveSlot = async () => { throw new Error('secure storage unavailable'); };
  let sent = 0;
  const send = async () => { sent++; return 'impossible'; };
  const input = { operation: draft, businessRef: 'draft-56' };
  assert.deepEqual(await session.submit(input, send), { state: 'support' });
  adapter.storage.saveSlot = save;
  const read = adapter.storage.readSlots;
  adapter.storage.readSlots = async () => [];
  assert.deepEqual(await session.submit(input, send), { state: 'support' });
  adapter.storage.readSlots = read;
  assert.equal(sent, 0);
  assert.equal(state.calls.filter(step => step === 'staffed review').length, 2);
  assert.deepEqual(await session.submit({ ...input, operation: 'unsaved' }, send), { state: 'denied' });
  assert.equal(sent, 0);
  assert.deepEqual(await session.submit(input, async () => 'draft-receipt'),
    { state: 'confirmed', result: 'draft-receipt' });
  assert.deepEqual(await session.recover(), []);
});

test('ambiguous, mismatched, pending and expired statuses persist until authenticated case transfer', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100_000 });
  const { adapter, boot } = await fixture(t);
  const controller = boot();
  await controller.resume();
  const session = active(controller);
  await session.submit({ operation: draft, businessRef: 'work' }, async () => { throw new Error(); });
  adapter.reconciliation.lookup = async () => { throw new Error('404'); };
  assert.equal((await session.recover())[0].state, 'ambiguous');
  adapter.reconciliation.lookup = async () => ({ operationId: 'wrong', state: 'missing' });
  assert.equal((await session.recover())[0].state, 'ambiguous');
  adapter.reconciliation.lookup = async ref => ({ operationId: ref.operationId, state: 'pending' });
  assert.equal((await session.recover())[0].state, 'pending');
  let calls = 0;
  adapter.reconciliation.lookup = async ref => { calls++; return { operationId: ref.operationId, state: 'missing' }; };
  t.mock.timers.tick(adapter.reconciliation.ttlMs);
  const [expired] = await session.recover();
  assert.equal(expired.state, 'expired');
  assert.equal(calls, 0);
  const realCase = adapter.reconciliation.openCase;
  adapter.reconciliation.openCase = async () => ({ operationId: 'wrong', caseId: 'some-other-case' });
  assert.equal(await expired.transferToCase(), false);
  assert.equal((await session.recover())[0].state, 'expired');
  adapter.reconciliation.openCase = realCase;
  assert.equal(await expired.transferToCase(), true);
  assert.deepEqual(await session.recover(), []);
});

test('lock while the reference is being persisted cancels the pending dispatch', async t => {
  const { adapter, boot } = await fixture(t);
  const controller = boot();
  await controller.resume();
  const save = adapter.storage.saveSlot;
  const wait = deferred();
  const started = deferred();
  adapter.storage.saveSlot = async (...args) => {
    started.resolve();
    await wait.promise;
    await save(...args);
  };
  let sent = false;
  const command = active(controller).submit({ operation: arrival, businessRef: 'guest' }, async () => { sent = true; });
  await started.promise;
  const locking = controller.lock('idle');
  await tick();
  assert.equal(controller.getSnapshot().phase, 'cleaning');
  wait.resolve();
  await locking;
  assert.deepEqual(await command, { state: 'stale' });
  assert.equal(sent, false);
});

for (const step of ['stopping', 'revoke', 'forget'] as const) {
  test('provider replacement waits for old ' + step + ' across storage handles and rejects stale cleanup', async t => {
    const { adapter, state, boot, openStorage } = await fixture(t);
    const first = boot();
    const unmount = first.mount();
    await first.retryCleanup();
    await first.resume();
    const outgoing = active(first);
    const waiting = deferred();
    const started = deferred();
    let blocked = false;
    async function pause() {
      if (blocked) return;
      blocked = true;
      started.resolve();
      await waiting.promise;
    }
    if (step === 'stopping') adapter.stopDevicesAndUploads = pause;
    if (step === 'revoke') {
      const original = adapter.revoke;
      adapter.revoke = async ref => { await pause(); return original(ref); };
    }
    if (step === 'forget') {
      const original = adapter.storage.forgetRevocation;
      adapter.storage.forgetRevocation = async () => { await pause(); await original(); };
    }
    unmount();
    await started.promise;
    const secondStorage = await openStorage();
    const next = createShiftController({ ...adapter, storage: secondStorage });
    const unmountNext = next.mount();
    t.after(unmountNext);
    state.next = duty('operator-B');
    const entering = next.retryCleanup().then(() => next.resume());
    await tick();
    const phaseWhileBlocked = next.getSnapshot().phase;
    const signInsBeforeRelease = state.calls.filter(name => name === 'verify').length;
    waiting.resolve();
    await entering;
    await first.retryCleanup();
    await first.resume();
    assert.equal(phaseWhileBlocked, 'cleaning');
    assert.equal(signInsBeforeRelease, 1);
    assert.equal(outgoing.isCurrent(), false);
    assert.equal(active(next).scope.principal, 'operator-B');
    assert.equal((await secondStorage.readRevocation())?.sessionId, state.next.authority.sessionId);
    assert.equal(await secondStorage.readSecret(), state.next.secret);
    await next.lock();
  });
}

test('server revocation timeout leaves a durable retry that ignores the old late receipt', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000 });
  const { adapter, boot, state } = await fixture(t);
  const controller = boot();
  await controller.resume();
  const started = deferred();
  const reply = deferred<{ sessionRevoked: boolean; bindingRevoked: boolean }>();
  const revoke = adapter.revoke;
  let attempt: AbortSignal | undefined;
  adapter.revoke = async (_ref, signal) => { attempt = signal; started.resolve(); return reply.promise; };
  const old = state.next!;
  const cleaning = controller.lock('handover');
  await started.promise;
  t.mock.timers.tick(10_001);
  await tick();
  assert.equal(controller.getSnapshot().phase, 'revocationPending');
  assert.equal(attempt?.aborted, true);
  await cleaning;
  assert.equal((await adapter.storage.readRevocation())?.sessionId, old.authority.sessionId);
  assert.equal(await adapter.storage.readSecret(), null);
  adapter.revoke = revoke;
  await controller.retryCleanup();
  state.next = duty('operator-B');
  await controller.resume();
  active(controller);
  reply.resolve({ sessionRevoked: true, bindingRevoked: true });
  await tick();
  assert.equal((await adapter.storage.readRevocation())?.sessionId, state.next.authority.sessionId);
  assert.equal(await adapter.storage.readSecret(), state.next.secret);
});
