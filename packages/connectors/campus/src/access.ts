import type { Authority } from '@rmz/contracts/core';
import { digest, requireThat, type Packet, type Value } from './adapter.ts';

type Issue = Extract<Packet, { action: 'access.provision' }>['input'];
type Passage = Extract<Packet, { action: 'access.passage' }>['input'];
export type ReaderFixture = Pick<Passage, 'readerId' | 'purpose' | 'direction'> &
  Pick<Issue, 'credentialId' | 'policyRef' | 'kind'> & { presentationRef: string };

export function accessStore(readers: ReaderFixture[]) {
  const issued = new Map<string, Issue>();
  const revoked = new Set<string>();
  const validations = new Map<string, { reader: ReaderFixture; expiresAt: string; used: boolean }>();
  const passages = new Set<string>();
  const scans = new Map<string, string>();

  function status(credentialId: string, now: number): Value<'access', 'status'> {
    if (revoked.has(credentialId)) return { credentialId, state: 'REVOKED', version: 2 };
    const item = issued.get(credentialId);
    requireThat(item, 'NOT_FOUND');
    return { credentialId, state: Date.parse(item.expiresAt) > now ? 'ACTIVE' : 'EXPIRED', version: 1 };
  }

  return (message: Packet, actor: Authority, now: number) => {
    switch (message.action) {
      case 'access.provision': {
        const item = message.input;
        requireThat(Date.parse(item.expiresAt) > now, 'EXPIRED');
        requireThat(!issued.has(item.credentialId) && !revoked.has(item.credentialId));
        issued.set(item.credentialId, item);
        return status(item.credentialId, now);
      }
      case 'access.revoke': {
        const { credentialId, expectedVersion } = message.input;
        requireThat((issued.has(credentialId) ? 1 : 0) === expectedVersion, 'VERSION_CONFLICT');
        revoked.add(credentialId);
        return status(credentialId, now);
      }
      case 'access.status': return status(message.input.credentialId, now);
      case 'access.scan': {
        const scan = message.input;
        const reader = readers.find(r => r.readerId === scan.readerId && r.presentationRef === scan.presentationRef);
        const item = reader && issued.get(reader.credentialId);
        if (!reader || !item || actor.resource !== reader.readerId || item.kind !== reader.kind ||
          item.policyRef !== reader.policyRef || item.medium !== scan.medium) {
          return { decision: 'DENY', reason: 'FORBIDDEN' };
        }
        const { state } = status(reader.credentialId, now);
        if (state !== 'ACTIVE') return { decision: 'DENY', reason: state };
        const validationId = 'validation-' + digest([message.binding, scan.scanId]);
        const seen = scans.get(scan.scanId);
        requireThat(!seen || seen === digest(scan), 'IDEMPOTENCY_CONFLICT');
        const previous = validations.get(validationId);
        if (previous?.used || (previous && Date.parse(previous.expiresAt) <= now)) {
          return { decision: 'DENY', reason: 'UNVERIFIED' };
        }
        const expiresAt = previous?.expiresAt ?? new Date(Math.min(Date.parse(item.expiresAt), now + 30_000)).toISOString();
        validations.set(validationId, { reader, expiresAt, used: false });
        scans.set(scan.scanId, digest(scan));
        return { decision: 'ALLOW', validationId, expiresAt };
      }
      case 'access.passage': {
        const e = message.input;
        const validation = validations.get(e.validationId);
        requireThat(validation && actor.resource === e.readerId && validation.reader.readerId === e.readerId &&
          validation.reader.purpose === e.purpose && validation.reader.direction === e.direction, 'FORBIDDEN');
        if (passages.has(e.passageId)) return { eventId: e.eventId, result: 'DUPLICATE' };
        if (validation.used || Date.parse(validation.expiresAt) <= now ||
          status(validation.reader.credentialId, now).state !== 'ACTIVE') return { eventId: e.eventId, result: 'REVIEW' };
        validation.used = true;
        passages.add(e.passageId);
        return { eventId: e.eventId, result: 'APPLIED' };
      }
    }
  };
}
