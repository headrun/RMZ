import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import test from 'node:test';
import { z } from 'zod';
import type { Authority } from '@rmz/contracts/core';
import { createMessaging } from '../../../services/partners/messaging/index.mjs';
import { apps, attempt, evidence, receipt, route, submission, submissionResult } from './contract.ts';
import type { Attempt, Evidence, MessagingProvider, Receipt, Submission, SubmissionResult } from './contract.ts';

const start = '2026-12-17T05:10:00Z';
const expiresAt = '2026-12-17T05:15:00Z';
const approved = { contactRef: 'contact-1', payloadRef: 'vault-1' };
const sms = { ...approved, channel: 'SMS', kind: 'otp' } as const;
const mail = { ...approved, channel: 'EMAIL', kind: 'welcome' } as const;
const invite = { ...approved, channel: 'WHATSAPP', kind: 'invitation', language: 'en_IN' } as const;
const push = {
  channel: 'PUSH', data: { hintId: 'hint-1' },
  binding: { bindingId: 'binding-1', version: 1, app: 'front-office', platform: 'IOS' },
} as const;
const recipient: Authority = {
  tenant: 'tenant-A', campus: 'campus-A', principal: 'operator-1', role: 'reception', resource: 'lobby-1',
  grantId: 'grant-1', grantVersion: 1, shiftId: 'shift-1', sessionId: 'session-1',
  permissions: ['notifications.resolveNotificationHint'],
};
function intent(target: Submission['target'], id = '1', person = 'employee-1'): Submission {
  return submission.parse({
    tenant: 'tenant-A', campus: 'campus-A', resource: 'lobby-1', recipientRef: person,
    accountRef: 'account-' + target.channel, interfaceVersion: 'fixture-1', environment: 'SIMULATION',
    templateRef: 'template-' + target.channel, templateVersion: 1,
    intentId: 'intent-' + id, attemptId: 'attempt-' + id, providerKey: 'key-' + id, expiresAt, target,
  });
}
const accepted = { outcome: 'ACCEPTED' } as const;
const unknown = { outcome: 'UNKNOWN' } as const;
const delivered = { outcome: 'DELIVERED' } as const;
const transient = { outcome: 'RETRYABLE_FAILURE', reason: 'CONFIRMED_NOT_SENT' } as const;
type Step = SubmissionResult | 'LOST_AFTER_COMMIT' | 'LOST_BEFORE_RECEIPT';

// Test-only transport. Fixed fixtures stand in for authenticated provider packets.
// The hidden provider ledger and the S02 observation deliberately diverge on loss.
function scriptedProvider(...steps: Step[]) {
  const calls: Submission[] = [];
  const committed = new Map<string, Submission>();
  const packets = new Map<string, Receipt>();
  const provider: MessagingProvider = {
    async submit(job) {
      if (job.environment !== 'SIMULATION') throw new Error('SIMULATOR_DISABLED');
      calls.push(submission.parse(job));
      const step = steps.shift();
      assert.ok(step, 'unexpected dispatch');
      if (step === 'LOST_BEFORE_RECEIPT') return unknown;
      if (step === 'LOST_AFTER_COMMIT' || step.outcome === 'ACCEPTED') {
        assert.ok(!committed.has(job.providerKey), 'duplicate provider effect');
        committed.set(job.providerKey, job);
      }
      return step === 'LOST_AFTER_COMMIT' ? unknown : submissionResult.parse(step);
    },
    async lookup(reference) {
      const job = committed.get(reference.providerKey);
      return job && isDeepStrictEqual(attempt.parse(reference), referenceOf(job)) ? accepted : unknown;
    },
    async verifyReceipt(bytes, headers) {
      const event = packets.get(Buffer.from(bytes).toString('hex'));
      return event && event.accountRef === headers['fixture-account'] ? receipt.parse(event) : null;
    },
  };
  function packet(event: Receipt) {
    const bytes = Buffer.from(JSON.stringify(event));
    packets.set(bytes.toString('hex'), event);
    return bytes;
  }
  return { provider, calls, committed, packet };
}
function referenceOf(job: Submission): Attempt {
  return attempt.strip().parse(job);
}

// One server-owned S02 intent. A new worker attaches to the same synthetic record.
// Each check reads the current assignment, including on replay and after reconnect.
function scenario(job: Submission, ...steps: Step[]) {
  const wire = scriptedProvider(...steps);
  const record = {
    now: start, allowed: true, current: route.strip().parse(job),
    result: undefined as Evidence | undefined, active: job,
  };
  const seen = new Map<string, Receipt>();
  let pending: Promise<SubmissionResult> | undefined;
  function checkScope() {
    if (!record.allowed || !isDeepStrictEqual(record.current, route.strip().parse(job))) {
      throw new Error('FORBIDDEN');
    }
  }
  async function dispatch(candidate = job) {
    checkScope();
    if (!isDeepStrictEqual(submission.parse(candidate), job)) throw new Error('IDEMPOTENCY_CONFLICT');
    if (Date.parse(record.now) >= Date.parse(job.expiresAt)) throw new Error('EXPIRED');
    if (record.result) return record.result;
    pending ??= wire.provider.submit(job);
    const result = await pending;
    record.result ??= result;
    checkScope();
    return record.result;
  }
  async function retry() {
    checkScope();
    if (record.result?.outcome !== 'RETRYABLE_FAILURE' || record.active !== job) throw new Error('BLOCKED');
    if (Date.parse(record.now) >= Date.parse(job.expiresAt)) throw new Error('EXPIRED');
    record.active = { ...job, attemptId: job.attemptId + '-retry' };
    record.result = undefined;
    pending = wire.provider.submit(record.active);
    const result = await pending;
    record.result ??= result;
    checkScope();
    return record.result;
  }
  async function reconcile() {
    checkScope();
    if (record.result?.outcome === 'UNKNOWN') {
      const result = await wire.provider.lookup(referenceOf(record.active));
      if (record.result.outcome === 'UNKNOWN') record.result = result;
      checkScope();
    }
    return record.result;
  }
  async function receive(bytes: Uint8Array, account = job.accountRef) {
    const receipt = await wire.provider.verifyReceipt(bytes, { 'fixture-account': account });
    if (!receipt) throw new Error('UNVERIFIED');
    const { receiptId, observedAt, evidence, ...ref } = receipt;
    if (!pending || !isDeepStrictEqual(ref, referenceOf(record.active))) throw new Error('WRONG_ATTEMPT');
    const prior = seen.get(receiptId);
    if (prior && !isDeepStrictEqual(prior, receipt)) throw new Error('RECEIPT_CONFLICT');
    if (prior) return;
    seen.set(receiptId, receipt);
    if (['PERMANENT_FAILURE', 'DELIVERED'].includes(record.result?.outcome ?? '')) return;
    if (record.result?.outcome === 'ACCEPTED'
      && ['UNKNOWN', 'RETRYABLE_FAILURE'].includes(evidence.outcome)) return;
    record.result = evidence;
  }
  return { wire, record, dispatch, retry, reconcile, receive };
}

test('PRD-37 • §8 strict templates, opaque references and all six app registrations', async () => {
  for (const schema of [submission, submissionResult, attempt, evidence, receipt]) {
    assert.ok(z.toJSONSchema(schema).$schema);
  }
  for (const target of [
    sms, { ...sms, kind: 'pass' }, { ...sms, kind: 'alert' }, { ...sms, kind: 'pickup' },
    { ...sms, kind: 'orderUpdate' }, { ...invite, kind: 'orderUpdate' },
    mail, { ...mail, kind: 'otp' }, { ...mail, kind: 'verification' }, { ...mail, kind: 'pass' },
    { ...mail, kind: 'receipt' }, invite, { ...invite, kind: 'update' }, { ...invite, kind: 'pass' },
    { ...invite, kind: 'pickup' },
  ] as const) {
    const example = intent(target);
    assert.deepEqual(await scenario(example, accepted).dispatch(), accepted);
  }
  for (const app of apps) for (const platform of ['ANDROID', 'IOS'] as const) {
    const job = intent({ ...push, binding: { ...push.binding, app, platform } });
    const run = scenario(job, accepted);
    assert.deepEqual(await run.dispatch(), accepted);
    assert.deepEqual(run.wire.calls[0].target, job.target);
  }
  for (const target of [
    { ...invite, kind: 'otp' }, { ...mail, from: 'forged' }, { ...sms, code: 'forbidden' },
    { ...invite, body: 'unapproved' }, { ...push, data: { ...push.data, route: '/private' } },
  ]) assert.equal(submission.safeParse({ ...intent(sms), target }).success, false);
  for (const result of [{ outcome: 'VALIDATED' }, { outcome: 'DELIVERED' }, { ...accepted, token: 'leak' }]) {
    assert.equal(submissionResult.safeParse(result).success, false);
  }
});

test('PRD-37 • existing prototype distinguishes template acceptance from FCM validation', async () => {
  const job = intent(mail);
  const scope = { campusId: job.campus, tenantId: job.tenant };
  const settings = {
    ...scope, now: () => Date.parse(start),
    email: {
      from: 'sender@rmz.example', domain: 'rmz.example', templates: { welcome: job.templateRef },
      transport: async () => ({ status: 'accepted' }),
    },
    push: {
      projectId: 'rmz-campus-dev', iosBundleId: 'example.rmz.employee',
      getAccessToken: async () => 'fixture', transport: async () => Response.json({}),
    },
  };
  const prototype = createMessaging(settings);
  const base = { ...scope, expiresAt: Date.parse(expiresAt) };
  const result = await prototype.send({
    ...base, requestId: job.providerKey, channel: 'email', kind: 'welcome', to: 'person@example.org',
  });
  assert.deepEqual(submissionResult.parse({ outcome: result.status.toUpperCase() }), accepted);
  const dry = await prototype.send({
    ...base, requestId: 'validate-1', channel: 'push', platform: 'ios', kind: 'update', to: 'fixture',
  });
  assert.equal(dry.status, 'validated');
  assert.equal(submissionResult.safeParse({ outcome: dry.status.toUpperCase() }).success, false);
});

test('W-01 • OTP expiry, delayed SMS receipt and SMS/WhatsApp template rejection', async () => {
  const job = intent(sms);
  const expired = scenario(job);
  expired.record.now = expiresAt;
  await assert.rejects(expired.dispatch(), /EXPIRED/);
  assert.equal(expired.wire.calls.length, 0);
  const delayed = scenario(job, accepted);
  assert.deepEqual(await delayed.dispatch(), accepted);
  delayed.record.now = expiresAt;
  await delayed.receive(delayed.wire.packet({
    ...referenceOf(job), receiptId: 'late', observedAt: expiresAt, evidence: delivered,
  }));
  assert.deepEqual(delayed.record.result, delivered);
  await assert.rejects(delayed.dispatch(), /EXPIRED/);
  for (const choice of [sms, invite]) {
    const failure = { outcome: 'PERMANENT_FAILURE', reason: 'TEMPLATE_REJECTED' } as const;
    const run = scenario(intent(choice), failure);
    assert.deepEqual(await run.dispatch(), failure);
    await assert.rejects(run.retry(), /BLOCKED/);
  }
});

test('W-01 • mail retry only on confirmed non-submission, bounce ends delivery', async () => {
  const run = scenario(intent(mail), transient, accepted);
  assert.deepEqual(await Promise.all([run.dispatch(), run.dispatch()]), [transient, transient]);
  assert.deepEqual(await run.retry(), accepted);
  const [first, next] = run.wire.calls;
  assert.equal(first.providerKey, next.providerKey);
  assert.notEqual(first.attemptId, next.attemptId);
  const bounce = { outcome: 'PERMANENT_FAILURE', reason: 'BOUNCE' } as const;
  await run.receive(run.wire.packet({
    ...referenceOf(next), receiptId: 'bounce', observedAt: start, evidence: bounce,
  }));
  assert.deepEqual(await run.dispatch(), bounce);
  await assert.rejects(run.retry(), /BLOCKED/);
  assert.equal(run.wire.calls.length, 2);
});

test('W-01/W-13 • deny expired or revoked retries and suppress a late response after lock', async () => {
  const expired = scenario(intent(mail), transient);
  await expired.dispatch();
  expired.record.now = expiresAt;
  await assert.rejects(expired.retry(), /EXPIRED/);
  const revoked = scenario(intent(mail), transient);
  await revoked.dispatch();
  revoked.record.allowed = false;
  await assert.rejects(revoked.retry(), /FORBIDDEN/);
  const locked = scenario(intent(push, 'duty', recipient.principal), accepted);
  const response = locked.dispatch();
  locked.record.allowed = false;
  await assert.rejects(response, /FORBIDDEN/);
  assert.deepEqual(locked.record.result, accepted);
  for (const run of [expired, revoked, locked]) assert.equal(run.wire.calls.length, 1);
});

test('PRD-37/42 • fail closed on each route dimension, revocation and production configuration', async () => {
  for (const target of [sms, mail, invite, push]) {
    const job = intent(target);
    const run = scenario(job, accepted);
    for (const change of [
      { tenant: 'tenant-B' }, { campus: 'campus-B' }, { resource: 'lobby-2' }, { accountRef: 'other' },
    ]) {
      run.record.current = { ...route.strip().parse(job), ...change };
      await assert.rejects(run.dispatch(), /FORBIDDEN/);
      await assert.rejects(run.reconcile(), /FORBIDDEN/);
    }
    assert.equal(run.wire.calls.length, 0);
    run.record.current = route.strip().parse(job);
    assert.deepEqual(await run.dispatch(), accepted);
    run.record.allowed = false;
    await assert.rejects(run.dispatch(), /FORBIDDEN/);
    assert.equal(run.wire.calls.length, 1);
    await assert.rejects(run.wire.provider.submit({ ...job, environment: 'LIVE' }), /SIMULATOR_DISABLED/);
  }
});

test('W-03/W-04 • per-guest outcomes, concurrent dispatch, lost WhatsApp ACK and no fallback', async () => {
  const first = intent(invite, 'member-1', 'guest-1');
  const other = intent({ ...invite, contactRef: 'contact-2', payloadRef: 'vault-2' }, 'member-2', 'guest-2');
  for (const loss of ['LOST_BEFORE_RECEIPT', 'LOST_AFTER_COMMIT'] as const) {
    const run = scenario(first, loss);
    assert.deepEqual(await Promise.all([run.dispatch(), run.dispatch()]), [unknown, unknown]);
    const unaffected = scenario(other, accepted);
    assert.deepEqual(await unaffected.dispatch(), accepted);
    assert.deepEqual(await run.dispatch(), unknown);
    await assert.rejects(run.dispatch({ ...first, target: { ...sms, kind: 'pass' } }), /IDEMPOTENCY_CONFLICT/);
    await assert.rejects(run.retry(), /BLOCKED/);
    assert.deepEqual(await run.reconcile(), loss === 'LOST_AFTER_COMMIT' ? accepted : unknown);
    assert.equal(run.wire.calls.length, 1);
    assert.equal(run.wire.committed.size, loss === 'LOST_AFTER_COMMIT' ? 1 : 0);
  }
});

test('W-04 • reject unverified and mismatched receipts, replay and late evidence cannot regress delivery', async () => {
  const job = intent(invite, 'member-1', 'guest-1');
  const run = scenario(job, 'LOST_AFTER_COMMIT');
  await run.dispatch();
  const event = { ...referenceOf(job), receiptId: 'confirmed', observedAt: expiresAt, evidence: delivered };
  const bytes = run.wire.packet(event);
  await assert.rejects(run.receive(Buffer.from('untrusted')), /UNVERIFIED/);
  await assert.rejects(run.receive(bytes, 'other-account'), /UNVERIFIED/);
  for (const change of [{ tenant: 'tenant-B' }, { campus: 'campus-B' }, { attemptId: 'other' }]) {
    await assert.rejects(run.receive(run.wire.packet({ ...event, ...change })), /WRONG_ATTEMPT/);
  }
  await run.receive(bytes);
  await run.receive(bytes);
  await assert.rejects(run.receive(run.wire.packet({ ...event, evidence: unknown })), /RECEIPT_CONFLICT/);
  await run.receive(run.wire.packet({ ...event, receiptId: 'earlier', observedAt: start, evidence: accepted }));
  assert.deepEqual(await run.reconcile(), delivered);
  assert.equal(run.wire.calls.length, 1);
});

test('W-13 • delayed FCM/APNs hints require a current assignment and binding on both platforms', async () => {
  for (const platform of ['ANDROID', 'IOS'] as const) {
    const target = { ...push, binding: { ...push.binding, platform } };
    const job = intent(target, 'duty', recipient.principal);
    const run = scenario(job, accepted);
    const stale = scenario(job, { outcome: 'PERMANENT_FAILURE', reason: 'UNREGISTERED' });
    assert.equal((await stale.dispatch()).outcome, 'PERMANENT_FAILURE');
    await assert.rejects(stale.retry(), /BLOCKED/);
    const bound = { owner: recipient, binding: target.binding };
    let active = structuredClone(bound);
    function canResolve(hintId: string) {
      return run.record.allowed && Date.parse(run.record.now) < Date.parse(job.expiresAt)
        && hintId === target.data.hintId && isDeepStrictEqual(active, bound);
    }
    await run.dispatch();
    assert.deepEqual(Object.keys(target.data), ['hintId']);
    assert.ok(canResolve(target.data.hintId));
    assert.ok(!canResolve('unrelated-hint'));
    for (const change of [
      { principal: 'operator-2' }, { grantVersion: 2 }, { role: 'other' }, { resource: 'lobby-2' },
      { tenant: 'tenant-B' }, { campus: 'campus-B' }, { sessionId: 'restarted' }, { shiftId: 'next-duty' },
    ]) {
      active = { ...bound, owner: { ...recipient, ...change } };
      assert.ok(!canResolve(target.data.hintId));
    }
    active = structuredClone(bound);
    run.record.allowed = false; // local suppression during offline lock
    assert.ok(!canResolve(target.data.hintId));
    run.record.allowed = true;
    active.binding.version++;
    assert.ok(!canResolve(target.data.hintId));
    active = structuredClone(bound);
    run.record.now = expiresAt;
    assert.ok(!canResolve(target.data.hintId));
  }
});

test('W-03/W-13 • after restart a newly assigned operator checks arrival status without resending', async () => {
  const host = intent({ ...push, binding: { ...push.binding, app: 'employee' } }, 'visit-member-host', 'host-1');
  const permission = 'visitors-and-parcels.getVisitorOperationStatus';
  const next = {
    ...recipient, principal: 'operator-2', shiftId: 'shift-2', grantId: 'grant-2', sessionId: 'session-2',
    permissions: [permission],
  };
  for (const committed of [false, true]) {
    const run = scenario(host, accepted);
    const arrivals = new Set<string>();
    const journal = {
      operationId: 'op-check-in-1', originalActor: recipient.principal, resource: recipient.resource,
      tenant: recipient.tenant, campus: recipient.campus, createdAt: start, expiresAt, status: 'PENDING',
    };
    if (committed) {
      arrivals.add(journal.operationId);
      await Promise.all([run.dispatch(), run.dispatch()]);
    }
    // Model a journal read after restart, without an old token or a form body.
    const reference = structuredClone(journal);
    function status(current: Authority) {
      if (current.principal !== next.principal || current.role !== next.role || current.shiftId !== next.shiftId
        || current.grantId !== next.grantId || current.grantVersion !== next.grantVersion
        || current.sessionId !== next.sessionId || !current.permissions.includes(permission)
        || current.tenant !== reference.tenant || current.campus !== reference.campus
        || current.resource !== reference.resource) throw new Error('FORBIDDEN');
      if (Date.parse(run.record.now) >= Date.parse(reference.expiresAt)) return 'REVIEW';
      return arrivals.has(reference.operationId) ? 'COMMITTED' : 'NOT_RECEIVED';
    }
    for (const wrong of [
      recipient, { ...next, permissions: [] }, { ...next, campus: 'campus-B' }, { ...next, tenant: 'tenant-B' },
    ]) {
      assert.throws(() => status(wrong), /FORBIDDEN/);
    }
    assert.equal(status(next), committed ? 'COMMITTED' : 'NOT_RECEIVED');
    run.record.now = expiresAt;
    assert.equal(status(next), 'REVIEW');
    assert.equal(run.wire.calls.length, committed ? 1 : 0);
  }
});
