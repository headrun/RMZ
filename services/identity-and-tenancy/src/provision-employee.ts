import { randomUUID } from 'node:crypto';
import { id, type Authority } from '@rmz/contracts/core';
import { domain } from '@rmz/contracts/identity-and-tenancy';
import { withRecords } from '@rmz/db-core';
import type { PersistenceOptions } from '@rmz/service-runtime';
import { check, createState, iso, key, scope, type Site } from './state.ts';

type Employee = Site & { uid: string; grantId: string; resourceId: string; level: 1 | 2 };

/**
 * Private deployment adapter for an employee added to a previously seeded
 * directory. Never an HTTP operation. New directories initialise all configured
 * accounts together on first use. Existing accounts, including retired ones,
 * must never be granted access again by a deployment.
 */
export async function provisionEmployee(persistence: Pick<PersistenceOptions, 'pool' | 'key'>, employee: Employee) {
  const { tenant, campus, uid, grantId, resourceId, level } = employee;
  check([tenant, campus, uid, grantId, resourceId].every(value => id.safeParse(value).success &&
    value !== 'bootstrap' && value !== 'identity-vault') && (level === 1 || level === 2), 'INVALID_INPUT');
  const actor: Authority = {
    tenant, campus, principal: 'identity-provisioner', role: 'identity-provisioner',
    resource: resourceId, sessionId: randomUUID(), grantId: 'employee-provisioning', grantVersion: 1, permissions: [],
  };
  await withRecords(persistence.pool, actor, domain.name, persistence.key, async records => {
    const initialized = records.set<string>('initialized');
    if (!initialized.has('accounts')) return;
    const migration = key(actor, 'provision-employee', uid);
    if (initialized.has(migration)) return;
    const state = createState({}, records);
    if (records.map('accounts').has(uid)) {
      // Subject and employment indexes are retained on departure. Require the
      // same original assignment, even if it is no longer active.
      check(state.subjects.get(key(actor, grantId)) === uid &&
        state.members.get(key(actor, resourceId))?.uid === uid, 'CONFLICT');
    } else {
      state.addGrant(uid, { ...scope(actor), role: 'employee', grantId, resourceId, level });
      records.list('audit').push({ tenant, campus, actor: actor.principal, operation: 'provisionEmployee',
        correlationId: actor.sessionId, at: iso(state.clock()), ok: true });
    }
    initialized.add(migration);
  });
}
