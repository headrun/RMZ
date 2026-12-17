import { id, instant, type Authority } from '@rmz/contracts/core';
import type { Input, Output } from '@rmz/contracts';
import type { Records } from '@rmz/db-core';
import { ServiceError } from '@rmz/service-runtime';

type Bind = Input<'bindNotificationDevice'>;
type Binding = Output<'getNotificationBinding'>;
export type Boundary = Pick<Authority, 'tenant' | 'campus' | 'resource'>;
export type Registration = Pick<Bind, 'app' | 'platform'> & {
  installationId: string;
  expiresAt: string;
};
export type RegistrationVerifier = (ref: string, actor: Authority) => Registration | undefined;

const appRoles: Record<Bind['app'], string[]> = {
  employee: ['employee'],
  security: ['guard', 'supervisor'],
  'front-office': ['reception', 'lobby-manager'],
  'parking-valet': ['parking', 'valet'],
  'delivery-runner': ['runner'],
  facilities: ['facilities'],
};

type Entry = Pick<Bind, 'app' | 'platform'> & { owner: Authority; record: Binding; installation: string };
export function key(scope: Boundary, ...parts: string[]) {
  return JSON.stringify([scope.tenant, scope.campus, ...parts]);
}

export function createBindings(now: () => number, verify?: RegistrationVerifier, records?: Records) {
  const rows = records?.map<string, Entry>('deviceBindings') ?? new Map<string, Entry>();
  const active = new Map<string, Entry>();
  const spent = records?.set<string>('consumedRegistrations') ?? new Set<string>();
  // Rebuild mutable references from the authoritative rows after every checkout.
  for (const [identity, entry] of rows) {
    if (identity !== key(entry.owner, entry.record.id) ||
        (records && (entry.owner.tenant !== records.actor.tenant || entry.owner.campus !== records.actor.campus))) {
      throw new Error('Invalid device identity');
    }
    if (entry.record.state !== 'ACTIVE') continue;
    if (active.has(entry.installation)) throw new Error('Conflicting active binding');
    active.set(entry.installation, entry);
  }

  function retire(entry: Entry) {
    if (entry.record.state === 'ACTIVE') {
      entry.record.state = 'REVOKED';
      entry.record.version++;
      active.delete(entry.installation);
    }
  }

  function view(entry: Entry): Binding {
    const record = { ...entry.record };
    if (record.state === 'ACTIVE' && Date.parse(record.expiresAt) <= now()) record.state = 'EXPIRED';
    return record;
  }

  function owned(actor: Authority, bindingId: string) {
    const entry = rows.get(key(actor, bindingId));
    if (!entry) throw new ServiceError('NOT_FOUND');
    const { owner } = entry;
    if (owner.resource !== actor.resource || owner.principal !== actor.principal ||
        owner.grantId !== actor.grantId || owner.grantVersion !== actor.grantVersion ||
        owner.sessionId !== actor.sessionId || owner.role !== actor.role || owner.shiftId !== actor.shiftId) {
      throw new ServiceError('FORBIDDEN');
    }
    return entry;
  }

  function register(input: Bind, actor: Authority): Binding {
    const { app, platform, bindingId, registrationRef } = input;
    if (!appRoles[app].includes(actor.role) || (app !== 'employee') !== Boolean(actor.shiftId)) {
      throw new ServiceError('FORBIDDEN');
    }
    if (!verify) throw new ServiceError('UNAVAILABLE');
    const identity = key(actor, bindingId);
    if (rows.has(identity) || spent.has(registrationRef)) throw new ServiceError('CONFLICT');
    const proof = verify(registrationRef, structuredClone(actor));
    if (!proof || proof.app !== app || proof.platform !== platform ||
        !id.safeParse(proof.installationId).success || !instant.safeParse(proof.expiresAt).success) {
      throw new ServiceError('FORBIDDEN');
    }
    if (Date.parse(proof.expiresAt) <= now()) throw new ServiceError('EXPIRED');
    // Only a fresh device attestation can fence an installation across operator or scope changes.
    const installation = JSON.stringify([app, platform, proof.installationId]);
    const previous = active.get(installation);
    if (previous) retire(previous);
    const record: Binding = { id: bindingId, version: 1, state: 'ACTIVE', expiresAt: proof.expiresAt };
    const entry = { owner: structuredClone(actor), record, installation, app, platform };
    spent.add(registrationRef);
    rows.set(identity, entry);
    active.set(installation, entry);
    return view(entry);
  }

  function get(actor: Authority, bindingId: string, requireActive = false) {
    const binding = view(owned(actor, bindingId));
    if (requireActive && binding.state !== 'ACTIVE') throw new ServiceError('EXPIRED');
    return binding;
  }

  function revoke(actor: Authority, input: Input<'revokeNotificationDevice'>) {
    const entry = owned(actor, input.id);
    if (entry.record.version !== input.expectedVersion) throw new ServiceError('VERSION_CONFLICT');
    retire(entry);
    return view(entry);
  }

  // Only for authenticated Identity cleanup. A delayed logout cannot retire a later session.
  function revokeBindings(scope: Boundary & Pick<Authority, 'principal' | 'grantId' | 'sessionId'>) {
    let revoked = 0;
    for (const entry of active.values()) {
      const { owner } = entry;
      if (owner.tenant === scope.tenant && owner.campus === scope.campus &&
          owner.resource === scope.resource && owner.principal === scope.principal &&
          owner.grantId === scope.grantId && owner.sessionId === scope.sessionId) {
        retire(entry);
        revoked++;
      }
    }
    return revoked;
  }

  function recipient(scope: Boundary, bindingId: string, recipientId: string) {
    const entry = rows.get(key(scope, bindingId));
    if (!entry || entry.owner.resource !== scope.resource || entry.owner.principal !== recipientId ||
        view(entry).state !== 'ACTIVE') return undefined;
    return {
      owner: structuredClone(entry.owner),
      binding: { bindingId, version: entry.record.version, app: entry.app, platform: entry.platform },
    };
  }

  function retireRegistration(scope: Boundary, bindingId: string, recipientId: string) {
    const entry = rows.get(key(scope, bindingId));
    if (!entry || entry.owner.resource !== scope.resource || entry.owner.principal !== recipientId ||
        entry.record.state !== 'ACTIVE') return false;
    retire(entry);
    return true;
  }

  return { register, get, revoke, revokeBindings, recipient, retireRegistration };
}
