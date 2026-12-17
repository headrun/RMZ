import { describe, expect, it } from 'vitest';
import { event, fixture, scope, start } from './fixtures.ts';

describe('interaction receipts and independent analytics delivery', () => {
  it('separates acceptance from delivery and preserves event identity across retries', async () => {
    const { call, service, advance } = fixture();
    const key = 'synthetic-record-operation';
    const receipt = { eventId: event.eventId, status: 'ACCEPTED', acceptedAt: new Date(start).toISOString(), version: 1 };
    const send = () => call('recordClientInteraction', event, {}, key);
    const lookup = { eventId: event.eventId };
    await expect(call('getClientInteraction', lookup)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(await Promise.all([send(), send(), call('recordClientInteraction', event)])).toEqual([receipt, receipt, receipt]);
    advance(1000);
    await expect(call('getClientInteraction', lookup)).resolves.toEqual(receipt);
    const changed = { ...event, durationMs: 90 };
    await expect(call('recordClientInteraction', changed, {}, key)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    await expect(call('recordClientInteraction', changed)).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(call('recordClientInteraction', event, { principal: 'other' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    const published = await service.readPublication(scope, event.eventId);
    expect(published).toEqual({ scope, event, payloadDigest: expect.stringMatching(/^[a-f0-9]{64}$/) });
    published.event.client = 'untrusted';
    expect((await service.readPublication(scope, event.eventId)).event).toEqual(event);
    await expect(service.readPublication({ ...scope, tenant: 'other' }, event.eventId)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    for (const change of [{ principal: 'other' }, { role: 'finance' }, { shiftId: 's2' },
      { tenant: 't2' }, { campus: 'c2' }, { resource: 'r2' }, { grantVersion: 6 }]) {
      await expect(call('getClientInteraction', lookup, change)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    }
  });

  it('rejects unregistered, premature and over-collected interactions and stops on withdrawal', async () => {
    const { call } = fixture();
    await expect(call('recordClientInteraction', { ...event, email: 'private' })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(call('recordClientInteraction', { ...event, occurredAt: new Date(start + 1).toISOString() }))
      .rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(call('recordClientInteraction', { ...event, catalogueId: 'not-approved' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    for (const permitsInteraction of [undefined, async () => { throw new Error('unavailable'); }]) {
      await expect(fixture({ permitsInteraction }).call('recordClientInteraction', event))
        .rejects.toMatchObject({ code: 'UNAVAILABLE' });
    }
    let consent = true;
    const actual = fixture({ permitsInteraction: async () => consent });
    await actual.call('recordClientInteraction', event);
    consent = false;
    await expect(actual.service.readPublication(scope, event.eventId)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(actual.call('getClientInteraction', { eventId: event.eventId })).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('reconciles by unique ID, digest and occurrence window despite independent outages and delays', async () => {
    const { call, service } = fixture();
    const window = { start, end: start + 60_000 };
    const delivery = async (eventId: string, lag: number) => {
      await call('recordClientInteraction', { ...event, eventId });
      const { payloadDigest } = await service.readPublication(scope, eventId);
      return { scope, eventId, payloadDigest, receivedAt: new Date(start + lag).toISOString() };
    };
    const a = await delivery('a', 100), b = await delivery('b', 200), c = await delivery('c', 75_000);
    await call('recordClientInteraction', { ...event, eventId: 'prior-day', occurredAt: new Date(start - 1).toISOString() });
    const reconcile = service.reconcileInteractions;
    const table = reconcile(scope, 'native-bigquery', window, [c, a, a]);
    expect(table).toEqual({ sink: 'native-bigquery', expected: 3, matched: 2, missing: ['b'],
      unexpected: [], conflicts: [], duplicates: 1, p95Ms: 75_000 });
    expect(reconcile(scope, 'rmz-consumer', window, [b, c, a])).toMatchObject({ matched: 3, missing: [] });
    expect(reconcile(scope, 'rmz-consumer', { ...window, catalogue: event }, [b, c, a])).toMatchObject({ matched: 3 });
    expect(reconcile(scope, 'rmz-consumer', { ...window, catalogue: { ...event, release: 'other' } }, [a]))
      .toMatchObject({ expected: 0, unexpected: ['a'] });
    expect(() => reconcile(scope, 'rmz-consumer', { ...window, catalogue: { ...event, release: '' } }, []))
      .toThrow('INVALID_INPUT');
    expect(reconcile(scope, 'native-bigquery', window, [c, a, a, b])).toMatchObject({ matched: 3, missing: [] });
    expect(reconcile(scope, 'rmz-consumer', window, [a, b, c, { ...c, payloadDigest: 'changed' }, { ...b, eventId: 'foreign' }]))
      .toMatchObject({ matched: 2, missing: [], unexpected: ['foreign'], conflicts: ['c'], p95Ms: 200 });
    expect(reconcile(scope, 'rmz-consumer', window, [])).toMatchObject({ matched: 0, missing: ['a', 'b', 'c'], p95Ms: null });
    expect(() => reconcile(scope, 'rmz-consumer', window, [{ ...a, scope: { ...scope, campus: 'other' } }]))
      .toThrow('FORBIDDEN');
    expect(() => reconcile(scope, 'native-bigquery', { start, end: start }, [])).toThrow('INVALID_INPUT');
  });
});
