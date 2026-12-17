import { randomBytes, randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { Authority, Output } from '@rmz/contracts';
import type { Pool } from '@rmz/db-core';
import type { DurableContext } from '@rmz/service-runtime';
import { createPostgresService, createService, workerPermission } from '../src/index.ts';
import { employee, fixtures, foreign, owner, request, site, worker } from './durable-fixture.ts';

// This harness only observes the ordering of transaction hooks and detached
// records. PostgreSQL constraints and competing connections run in exercise().
function memory() {
  let rows = new Map<string, Map<unknown, unknown> | Set<unknown>>();
  const secret = randomBytes(32);
  const sql: { text: string; params: unknown[] }[] = [];
  const published: { event: unknown; key: string }[] = [];
  const f = fixtures();
  function transaction(actor: Authority) {
    const changes = structuredClone(rows);
    const hooks: (() => Promise<void>)[] = [];
    const state: DurableContext = {
      service: 'events', actor,
      client: {
        async query(text: string, params: unknown[]) {
          sql.push({ text, params });
          return { rowCount: 1 };
        },
      } as unknown as DurableContext['client'],
      map<K, V>(name: string) {
        if (!changes.has(name)) changes.set(name, new Map());
        return changes.get(name) as Map<K, V>;
      },
      set<V>(name: string) {
        if (!changes.has(name)) changes.set(name, new Set());
        return changes.get(name) as Set<V>;
      },
      list() { throw new Error('unexpected list'); },
      open() { throw new Error('unexpected open'); },
      seal() { throw new Error('unexpected seal'); },
      secret: () => secret,
      publish(event, key) { published.push({ event, key }); },
      beforeCommit(effect) { hooks.push(effect); },
      afterCommit() { throw new Error('unexpected wakeup'); },
    };
    const instance = createService(f.options, state);
    return { instance, async commit() {
      for (const hook of hooks) await hook();
      rows = changes;
    } };
  }
  return { f, transaction, published, sql, removeListings: () => rows.delete('events') };
}

describe('Events transaction boundaries', () => {
  it('projects each transition under the stored organiser and restores the caller for one publication', async () => {
    const { f, transaction, published, sql, removeListings } = memory();
    const create = request(owner, 'createCampusEvent', f.proposal);
    const publisher = transaction(owner);
    const listing = await publisher.instance.dispatch(create) as Output<'createCampusEvent'>;
    expect(sql).toHaveLength(0);
    await publisher.commit();
    transaction(owner).instance.checkReplay(create);
    const register = request(employee, 'registerForEvent', { eventId: listing.id, expectedVersion: 1 });
    const buyer = transaction(employee);
    const ticket = await buyer.instance.dispatch(register) as Output<'registerForEvent'>;
    await buyer.commit();
    transaction(employee).instance.checkReplay(register);
    expect(sql.at(-1)?.params).toEqual(['employee', employee.resource]);
    const paid = transaction(worker);
    paid.instance.receive(f.funded(ticket).message);
    await paid.commit();
    const assigned = { ...owner, role: 'lobby-manager', resource: listing.id };
    const scan = request(assigned, 'validateEventTicket', {
      eventId: listing.id, expectedVersion: 1, presentationRef: 'demo-pass', doorId: 'east',
    });
    const scanner = transaction(assigned);
    expect(await scanner.instance.dispatch(scan)).toMatchObject({ decision: 'ADMITTED' });
    await scanner.commit();
    expect(sql.at(-1)?.params).toEqual(['lobby-manager', listing.id]);
    expect(sql.filter(item => item.text.includes('FROM rmz_repository_roles')).map(item => item.params[0]))
      .toEqual([owner.resource, owner.resource, owner.resource, owner.resource]);
    expect(sql.filter(item => item.text.includes('INSERT INTO event_terms'))).toHaveLength(1);
    expect(sql.filter(item => item.text.includes('UPDATE event_registrations')).map(item => item.params[6]))
      .toEqual(['CONFIRMED', 'ADMITTED']);
    expect(published).toEqual([{ key: ticket.id, event: expect.objectContaining({
      type: 'ticket.admitted', subject: ticket.id, source: '/services/events',
    }) }]);
    expect(JSON.stringify({ sql, published })).not.toContain('demo-pass');
    const recovered = transaction(worker).instance;
    expect(recovered.fundingDecisions(site, ticket.id)).toMatchObject([{ decision: 'COMMITTED' }]);
    expect(recovered.paymentSource(site, ticket.id).outstandingOnly).toBe(true);
    expect(recovered.admissionEvents(site)).toHaveLength(1);
    const denied = transaction({ ...worker, resource: foreign.resource }).instance;
    expect(denied.fundingDecisions(site, ticket.id)).toEqual([]);
    expect(denied.admissionEvents(site)).toEqual([]);
    expect(() => denied.paymentSource(site, ticket.id)).toThrow('NOT_FOUND');
    expect(() => transaction(employee).instance.expireHolds()).toThrow('FORBIDDEN');
    await expect(transaction(employee).instance.dispatch(create)).rejects.toThrow('FORBIDDEN');
    const cancelled = transaction(owner);
    await cancelled.instance.dispatch(request(owner, 'cancelCampusEvent', { id: listing.id, expectedVersion: 1 }));
    await cancelled.commit();
    expect(sql.some(item => item.text.includes('UPDATE campus_events'))).toBe(true);
    removeListings();
    expect(() => transaction(worker)).toThrow('UNAVAILABLE');
  });

  it('rejects public or mismatched worker authority before opening a connection', async () => {
    let connections = 0;
    const pool = { connect() { connections++; throw new Error('unexpected connection'); } } as unknown as Pool;
    const api = createPostgresService({}, { pool, key: randomBytes(32), verify: () => false });
    await expect(api.run(owner, workerPermission, s => s.expireHolds())).rejects.toThrow('FORBIDDEN');
    await expect(api.run(worker, 'events.other', s => s.expireHolds())).rejects.toThrow('FORBIDDEN');
    await expect(api.run(worker, workerPermission, s => s.expireHolds())).rejects.toThrow('FORBIDDEN');
    await expect(api.dispatch(request(owner, 'listCampusEvents', {}, randomUUID()))).rejects.toThrow('FORBIDDEN');
    expect(connections).toBe(0);
  });
});
