import { afterEach, describe, expect, it, vi } from 'vitest';
import { apps, attempt, route } from '../../../../specs/integrations/messaging/contract.ts';
import type { Authority } from '@rmz/contracts/core';
import {
  adapterPermissions, createMessagingAdapter, createMessagingSimulator,
  type AdapterOptions, type Configuration, type Destination, type Packet, type SimulationOptions, type Submission,
} from '../src/index.ts';

const initial = Date.parse('2026-12-17T05:00:00Z');
const expiresAt = new Date(initial + 120_000).toISOString();
const accepted = { outcome: 'ACCEPTED' } as const;
const unknown = { outcome: 'UNKNOWN' } as const;
const delivered = { outcome: 'DELIVERED' } as const;
const transient = { outcome: 'RETRYABLE_FAILURE', reason: 'CONFIRMED_NOT_SENT' } as const;
const unregistered = { outcome: 'PERMANENT_FAILURE', reason: 'UNREGISTERED' } as const;
const rejected = { outcome: 'PERMANENT_FAILURE', reason: 'TEMPLATE_REJECTED' } as const;
const bounce = { outcome: 'PERMANENT_FAILURE', reason: 'BOUNCE' } as const;
const key = { attemptId: 'attempt-1', providerKey: 'stable-key' };
const contact = { contactRef: 'address-ref', payloadRef: 'vault-ref' };
const scope = { tenant: 'tenant-A', campus: 'campus-A', resource: 'tower-1' };

function fixture(channel: Configuration['channel'], environment: Configuration['environment'] = 'SANDBOX',
  platform: 'ANDROID' | 'IOS' = 'ANDROID') {
  const common = {
    ...scope, environment, accountRef: 'provider-1', interfaceVersion: 'v1',
    templateRef: 'template-1', templateVersion: 2,
  };
  const owner: Authority = {
    ...scope, principal: 'staff-1', role: 'reception', sessionId: 'session-1', grantVersion: 2,
    grantId: 'grant-1', shiftId: 'shift-1', permissions: ['notifications.resolveNotificationHint'],
  };
  const worker: Authority = {
    ...scope, principal: common.accountRef, role: 'notification-adapter', sessionId: 'worker-session',
    grantId: 'worker-grant', grantVersion: 1, permissions: Object.values(adapterPermissions),
  };
  const template = { ...common, approved: true, templateId: 'registered-2' } as const;
  const binding = { bindingId: 'device-1', version: 1, app: 'front-office', platform } as const;
  const config: Configuration = channel === 'SMS'
    ? { ...template, channel, senderId: 'RMZTEST', kind: 'otp' }
    : channel === 'EMAIL'
      ? { ...template, channel, from: 'campus@rmz.example', domain: 'rmz.example', kind: 'welcome' }
      : channel === 'WHATSAPP'
        ? { ...template, channel, senderId: 'bsp-1', kind: 'invitation', language: 'en_IN' }
        : { ...common, channel, app: binding.app, platform, projectId: 'rmz-test', appId: 'example.rmz.front' };
  const job: Submission = {
    ...key, ...common, expiresAt, intentId: 'intent-1', recipientRef: owner.principal,
    target: channel === 'PUSH' ? { channel, binding, data: { hintId: 'hint-1' } }
      : channel === 'SMS' ? { channel, kind: 'otp', ...contact }
        : channel === 'EMAIL' ? { channel, kind: 'welcome', ...contact }
          : { channel, kind: 'invitation', language: 'en_IN', ...contact },
  };
  const device = {
    binding, owner, current: structuredClone(owner), expiresAt, active: true, fid: 'test-installation',
    installation: 'installation-1', currentInstallation: 'installation-1',
  } as const;
  const destination: Destination = channel === 'PUSH' ? device
    : channel === 'EMAIL' ? { ...contact, to: 'member@example.org', variables: {} }
      : { ...contact, to: '+12025550101', variables: channel === 'SMS' ? { code: '123456' } : { invitationRef: 'invite-1' } };
  const state = { worker, job, destination, now: initial, allowed: true };
  const packets: Packet[] = [];
  const options: AdapterOptions = {
    config, authorize: async () => state.allowed ? { command: state.job, worker: state.worker } : null,
    claim: async () => ({ state: 'NEW', destination: state.destination }),
    now: () => state.now,
    onUnregistered: vi.fn(() => true),
    transport: {
      route: route.strip().parse(config),
      submit: async packet => { packets.push(packet); return accepted; },
      lookup: async ref => ({ ...ref, accountRef: common.accountRef, evidence: delivered }),
      verify: async () => null,
    },
  };
  const simulation: SimulationOptions = {
    config, authorize: options.authorize, now: () => state.now, seed: 'only-for-tests',
    steps: [{ outcome: accepted }], resolve: async () => state.destination,
  };
  const reference = attempt.strip().parse(job);
  return { job, options, simulation, state, packets, reference, device };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe('PRD-37 • scoped provider adapters', () => {
  it.each(['SMS', 'EMAIL', 'WHATSAPP'] as const)('W-01/W-03 sends only approved %s template fields', async channel => {
    const { options, job, reference, packets } = fixture(channel);
    const adapter = createMessagingAdapter(options);
    await expect(adapter.submit(job)).resolves.toEqual(accepted);
    const base = { channel, templateId: 'registered-2', expiresAt };
    expect(packets).toEqual([channel === 'SMS' ? {
      ...base, to: '+12025550101', senderId: 'RMZTEST', variables: { code: '123456' },
    } : channel === 'EMAIL' ? {
      ...base, to: 'member@example.org', from: 'campus@rmz.example', variables: {},
    } : {
      ...base, to: '+12025550101', senderId: 'bsp-1', language: 'en_IN', variables: { invitationRef: 'invite-1' },
    }]);
    await expect(adapter.lookup(reference)).resolves.toEqual(delivered);
  });

  it.each(['ANDROID', 'IOS'] as const)('W-13 sends only an opaque %s hint with a binding-limited lifetime', async platform => {
    const { options, job, packets, state, device } = fixture('PUSH', 'SANDBOX', platform);
    state.destination = { ...device, expiresAt: new Date(initial + 15_000).toISOString() };
    await expect(createMessagingAdapter(options).submit(job)).resolves.toEqual(accepted);
    const expected = platform === 'ANDROID'
      ? { android: { restricted_package_name: 'example.rmz.front', ttl: '15s' } }
      : { apns: { headers: {
        'apns-topic': 'example.rmz.front', 'apns-push-type': 'background', 'apns-priority': '5',
        'apns-expiration': String((initial + 15_000) / 1_000),
      }, payload: { aps: { 'content-available': 1 } } } };
    expect(packets).toEqual([{
      channel: 'PUSH', projectId: 'rmz-test',
      message: { fid: 'test-installation', data: { hintId: 'hint-1' }, ...expected },
    }]);
  });

  it('matches all six app registrations on both platforms and rejects an unrelated app', async () => {
    const roles = {
      employee: 'employee', 'parking-valet': 'parking', security: 'guard', facilities: 'facilities',
      'front-office': 'reception', 'delivery-runner': 'runner',
    };
    for (const app of apps) for (const platform of ['ANDROID', 'IOS'] as const) {
      const { options, job, state, device, packets } = fixture('PUSH', 'SANDBOX', platform);
      if (options.config.channel !== 'PUSH' || job.target.channel !== 'PUSH') throw new Error('bad fixture');
      const owner = { ...device.owner, role: roles[app], shiftId: app === 'employee' ? undefined : 'shift' };
      const binding = { ...device.binding, app };
      state.destination = { ...device, owner, current: owner, binding };
      job.target.binding = binding;
      options.config.app = app;
      options.config.appId = 'example.rmz.' + app.replaceAll('-', '');
      await expect(createMessagingAdapter(options).submit(job)).resolves.toEqual(accepted);
      options.config.app = app === 'employee' ? 'security' : 'employee';
      await expect(createMessagingAdapter(options).submit(job)).rejects.toThrow('FORBIDDEN');
      expect(packets).toHaveLength(1);
    }
  });

  it('W-01/W-04 rejects unverified sender, domain, language, raw body, malformed OTP and expired secret', async () => {
    for (const channel of ['SMS', 'EMAIL', 'WHATSAPP'] as const) {
      const { job, options, state, packets } = fixture(channel);
      for (const change of [channel === 'EMAIL' ? { domain: 'other.example' } : { senderId: '' }, { approved: false }]) {
        expect(() => createMessagingAdapter({ ...options, config: { ...options.config, ...change } as Configuration }))
          .toThrow('NOT_CONFIGURED');
      }
      const adapter = createMessagingAdapter(options);
      for (const change of [{ variables: { body: 'freeform' } }, { variables: { code: 'bad' } },
        { contactRef: 'other' }, { payloadRef: 'other' }, { to: 'bad\r\nCc:inj@example.org' }]) {
        state.destination = { ...fixture(channel).state.destination, ...change } as Destination;
        await expect(adapter.submit(job)).rejects.toThrow('FORBIDDEN');
      }
      if (job.target.channel === 'WHATSAPP') {
        state.job = { ...job, target: { ...job.target, language: 'de' } };
        await expect(adapter.submit(state.job)).rejects.toThrow('FORBIDDEN');
      }
      state.job = job;
      state.now = Date.parse(expiresAt);
      await expect(adapter.submit(job)).rejects.toThrow('EXPIRED');
      expect(packets).toHaveLength(0);
    }
  });

  it('rejects production simulation, mismatched provider, missing registration retirement and missing verifier', () => {
    const { options, simulation } = fixture('PUSH');
    expect(() => createMessagingSimulator(simulation)).toThrow('SIMULATOR_DISABLED');
    const testOnly = fixture('SMS', 'SIMULATION');
    expect(() => createMessagingAdapter(testOnly.options)).toThrow('NOT_CONFIGURED');
    expect(() => createMessagingAdapter({ ...options, onUnregistered: undefined })).toThrow('NOT_CONFIGURED');
    expect(() => createMessagingAdapter({ ...options, timeoutMs: 0 })).toThrow('NOT_CONFIGURED');
    options.transport.route.accountRef = 'other';
    expect(() => createMessagingAdapter(options)).toThrow('NOT_CONFIGURED');
    const missing = fixture('SMS').options;
    Reflect.deleteProperty(missing.transport, 'verify');
    expect(() => createMessagingAdapter(missing)).toThrow('NOT_CONFIGURED');
    vi.stubEnv('NODE_ENV', 'production');
    expect(() => createMessagingSimulator(testOnly.simulation)).toThrow('SIMULATOR_DISABLED');
  });

  it('rejects stale tenants, campuses, actor, grants, permissions and altered contents before any transport', async () => {
    const { options, job, state, reference, packets } = fixture('SMS');
    const adapter = createMessagingAdapter(options);
    for (const change of [{ tenant: 'B' }, { campus: 'B' }, { resource: 'B' }, { accountRef: 'B' },
      { interfaceVersion: 'v2' }, { intentId: 'B' }, { attemptId: 'B' }, { providerKey: 'B' }]) {
      await expect(adapter.submit({ ...job, ...change })).rejects.toThrow('FORBIDDEN');
      await expect(adapter.lookup({ ...reference, ...change })).rejects.toThrow('FORBIDDEN');
    }
    for (const change of [{ role: 'employee' }, { principal: 'other' }, { permissions: [] },
      { resource: 'other' }, { campus: 'other' }, { tenant: 'other' }]) {
      state.worker = { ...fixture('SMS').state.worker, ...change };
      await expect(adapter.submit(job)).rejects.toThrow('FORBIDDEN');
    }
    state.worker = fixture('SMS').state.worker;
    await expect(adapter.submit({ ...job, recipientRef: 'changed' })).rejects.toThrow('FORBIDDEN');
    state.allowed = false;
    await expect(adapter.lookup(reference)).rejects.toThrow('FORBIDDEN');
    expect(packets).toHaveLength(0);
  });

  it('W-13 denies rotation, handover, stale roles, stale sessions and unavailable bindings at dispatch', async () => {
    const { options, job, state, device, packets } = fixture('PUSH');
    const adapter = createMessagingAdapter(options);
    for (const change of [{ binding: { ...device.binding, version: 2 } }, { currentInstallation: 'reassigned' },
      { active: false }, { expiresAt: new Date(initial).toISOString() }, { fid: '' }]) {
      state.destination = { ...device, ...change } as Destination;
      await expect(adapter.submit(job)).rejects.toThrow('FORBIDDEN');
    }
    for (const change of [{ role: 'other' }, { principal: 'other' }, { sessionId: 'after-restart' },
      { grantVersion: 3 }, { shiftId: 'next-duty' }, { permissions: [] }]) {
      state.destination = { ...device, current: { ...device.current, ...change } };
      await expect(adapter.submit(job)).rejects.toThrow('FORBIDDEN');
    }
    state.destination = { ...device, current: { ...device.current, shiftId: undefined },
      owner: { ...device.owner, shiftId: undefined } };
    await expect(adapter.submit(job)).rejects.toThrow('FORBIDDEN');
    options.claim = async () => {
      state.now = Date.parse(expiresAt);
      return { state: 'NEW', destination: device };
    };
    await expect(createMessagingAdapter(options).submit(job)).rejects.toThrow('FORBIDDEN');
    expect(packets).toHaveLength(0);
  });

  it('discards stale claims and late replies after an authority or account change', async () => {
    const { options, state, job, reference, packets } = fixture('SMS');
    const original = options.claim;
    options.claim = async (request, signal) => {
      state.worker.grantVersion++;
      return original(request, signal);
    };
    await expect(createMessagingAdapter(options).submit(job)).rejects.toThrow('FORBIDDEN');
    expect(packets).toHaveLength(0);
    options.claim = original;
    options.transport.submit = async () => { state.worker.sessionId = 'reset'; return accepted; };
    options.transport.lookup = async ref => {
      options.transport.route.accountRef = 'other';
      return { ...ref, accountRef: job.accountRef, evidence: delivered };
    };
    const adapter = createMessagingAdapter(options);
    await expect(adapter.submit(job)).rejects.toThrow('FORBIDDEN');
    await expect(adapter.lookup(reference)).rejects.toThrow('FORBIDDEN');
  });
});

describe('Provider evidence and recovery', () => {
  it.each(['SMS', 'EMAIL', 'WHATSAPP', 'PUSH'] as const)('W-03/W-04 • concurrent %s calls commit once and re-authorize replays', async channel => {
    const { simulation, state, job, reference } = fixture(channel, 'SIMULATION');
    const sim = createMessagingSimulator(simulation);
    const answers = await Promise.all([sim.provider.submit(job), sim.provider.submit(job)]);
    expect(answers).toContainEqual(accepted);
    expect(sim.stats()).toEqual({ effects: 1, submissions: 1, lookups: 0 });
    await expect(sim.restart().submit(job)).resolves.toEqual(accepted);
    await expect(sim.provider.lookup(reference)).resolves.toEqual(accepted);
    state.job = { ...job, expiresAt: new Date(initial + 180_000).toISOString() };
    await expect(sim.provider.submit(state.job)).rejects.toThrow('FORBIDDEN');
    state.job = { ...job, intentId: 'member-B', attemptId: 'other' };
    await expect(sim.provider.submit(state.job)).rejects.toThrow('FORBIDDEN');
    state.job = job;
    state.allowed = false;
    await expect(sim.restart().submit(job)).rejects.toThrow('FORBIDDEN');
    await expect(sim.restart().lookup(reference)).rejects.toThrow('FORBIDDEN');
    expect(sim.stats().effects).toBe(1);
  });

  it.each(['LOST_BEFORE_RECEIPT', 'LOST_AFTER_COMMIT'] as const)('W-03/W-13 • %s requires fresh lookup after restart', async outcome => {
    const { simulation, job, state, reference } = fixture('WHATSAPP', 'SIMULATION');
    const sim = createMessagingSimulator({ ...simulation, steps: [{ outcome, visibleAfterMs: 5_000 }] });
    await expect(sim.provider.submit(job)).resolves.toEqual(unknown);
    const next = sim.restart();
    await expect(next.submit(job)).resolves.toEqual(unknown);
    await expect(next.lookup(reference)).resolves.toEqual(unknown);
    state.worker = { ...state.worker, sessionId: 'updated-session', grantVersion: 2 };
    state.now += 5_000;
    await expect(next.lookup(reference)).resolves.toEqual(outcome === 'LOST_AFTER_COMMIT' ? accepted : unknown);
    state.job = { ...job, attemptId: 'new-attempt' };
    await expect(next.submit(state.job)).rejects.toThrow('FORBIDDEN');
    expect(sim.stats()).toEqual({ submissions: 1, effects: outcome === 'LOST_AFTER_COMMIT' ? 1 : 0, lookups: 2 });
  });

  it('W-01 • one explicit mail retry after proven non-delivery, bounce with a stable receipt ID', async () => {
    const { simulation, job, state } = fixture('EMAIL', 'SIMULATION');
    const sim = createMessagingSimulator({ ...simulation, steps: [{ outcome: transient }, { outcome: accepted }] });
    await expect(sim.provider.submit(job)).resolves.toEqual(transient);
    await expect(sim.provider.submit(job)).resolves.toEqual(transient);
    state.job = { ...job, attemptId: 'next' };
    await expect(sim.provider.submit(state.job)).resolves.toEqual(accepted);
    const event = sim.callback({ ...key, attemptId: 'next' }, 'bounce-1', bounce);
    const received = await sim.provider.verifyReceipt(event.body, event.headers);
    expect(received).toMatchObject({ ...scope, attemptId: 'next', evidence: bounce });
    await expect(sim.restart().verifyReceipt(event.body, event.headers)).resolves.toEqual(received);
    expect(sim.stats()).toEqual({ effects: 1, submissions: 2, lookups: 0 });
  });

  it.each(['SMS', 'WHATSAPP'] as const)('W-01/W-03 • %s rejected template never creates an effect', async channel => {
    const { simulation, job, state } = fixture(channel, 'SIMULATION');
    const sim = createMessagingSimulator({ ...simulation, steps: [{ outcome: rejected }] });
    await expect(sim.provider.submit(job)).resolves.toEqual(rejected);
    state.job = { ...job, attemptId: 'next' };
    await expect(sim.restart().submit(state.job)).rejects.toThrow('FORBIDDEN');
    expect(sim.stats()).toEqual({ effects: 0, submissions: 1, lookups: 0 });
  });

  it('W-01 • delayed SMS receipts are authenticated, scoped and replayable after OTP expiry', async () => {
    const { simulation, job, state } = fixture('SMS', 'SIMULATION');
    const sim = createMessagingSimulator(simulation);
    await sim.provider.submit(job);
    state.now = Date.parse(expiresAt) + 1;
    const event = sim.callback(key, 'arrival-confirmed', delivered);
    const actual = await sim.provider.verifyReceipt(event.body, event.headers);
    expect(actual).toMatchObject({ evidence: delivered, observedAt: new Date(state.now).toISOString() });
    await expect(sim.provider.submit(job)).rejects.toThrow('EXPIRED');
    const old = sim.callback(key, 'older', accepted, new Date(initial).toISOString());
    await expect(sim.provider.verifyReceipt(old.body, old.headers)).resolves.toMatchObject({ evidence: accepted });
    for (const bad of [
      { ...event, headers: {} }, { ...event, body: new Uint8Array(65_537) },
      { ...event, body: Buffer.from('tampered') }, sim.callback(key, 'wrong-channel', unregistered),
      sim.callback({ ...key, attemptId: 'wrong' }, 'other', delivered),
    ]) await expect(sim.provider.verifyReceipt(bad.body, bad.headers)).resolves.toBeNull();
    state.worker = { ...state.worker, campus: 'campus-B' };
    await expect(sim.provider.verifyReceipt(event.body, event.headers)).resolves.toBeNull();
    expect(sim.stats().effects).toBe(1);
  });

  it('W-13 • only a verified unregistered push retires its bound installation', async () => {
    const { options, job, reference } = fixture('PUSH');
    options.transport.submit = async () => unregistered;
    const adapter = createMessagingAdapter(options);
    await expect(adapter.submit(job)).resolves.toEqual(unregistered);
    expect(options.onUnregistered).toHaveBeenCalledWith(reference, expect.any(AbortSignal), undefined);
    options.transport.verify = async () => ({
      ...key, observedAt: expiresAt, eventId: 'retire-1', accountRef: job.accountRef, evidence: unregistered,
    });
    const event = await adapter.verifyReceipt(Buffer.from('signed'), {});
    expect(event).toMatchObject({ ...reference, evidence: unregistered });
    expect(options.onUnregistered).toHaveBeenLastCalledWith(reference, expect.any(AbortSignal), event);
    const f = fixture('PUSH', 'SIMULATION');
    const sim = createMessagingSimulator({ ...f.simulation, steps: [{ outcome: unregistered }] });
    await expect(sim.provider.submit(f.job)).resolves.toEqual(unregistered);
    f.state.job = { ...f.job, intentId: 'new', attemptId: 'second', providerKey: 'key-2' };
    await expect(sim.restart().submit(f.state.job)).rejects.toThrow('FORBIDDEN');
    expect(sim.stats().effects).toBe(0);
  });

  it('redacts provider faults and treats malformed, mismatched and dry-run results as uncertain', async () => {
    const { options, job, reference } = fixture('SMS');
    for (const response of [{ outcome: 'VALIDATED' }, unregistered, { ...accepted, detail: 'secret' }]) {
      options.transport.submit = async () => response;
      const adapter = createMessagingAdapter(options);
      await expect(adapter.submit(job)).resolves.toEqual(unknown);
    }
    options.transport.submit = async () => { throw new Error('private address'); };
    options.transport.lookup = async () => ({ ...key, accountRef: 'other', evidence: delivered });
    const adapter = createMessagingAdapter(options);
    await expect(adapter.submit(job)).resolves.toEqual(unknown);
    await expect(adapter.lookup(reference)).resolves.toEqual(unknown);
    options.transport.lookup = async () => { throw new Error('private provider response'); };
    await expect(adapter.lookup(reference)).resolves.toEqual(unknown);
    options.authorize = async () => { throw new Error('private grant'); };
    await expect(createMessagingAdapter(options).submit(job)).rejects.toThrow(/^FORBIDDEN$/);
  });

  it('W-03 • timeout aborts the transport and never repeats a submission', async () => {
    vi.useFakeTimers();
    const { options, job } = fixture('WHATSAPP');
    let signal: AbortSignal | undefined;
    options.timeoutMs = 20;
    const send = vi.fn<AdapterOptions['transport']['submit']>(async (_packet, _key, control) => {
      signal = control;
      return new Promise(() => {});
    });
    options.transport.submit = send;
    const result = createMessagingAdapter(options).submit(job);
    await vi.advanceTimersByTimeAsync(21);
    await expect(result).resolves.toEqual(unknown);
    expect(signal?.aborted).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
  });
});
