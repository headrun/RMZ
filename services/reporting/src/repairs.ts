import type { Input, Output } from '@rmz/contracts';
import { id, revision } from '@rmz/contracts/core';
import { domain as content } from '@rmz/contracts/content-and-community';
import { ServiceError, type DurableContext } from '@rmz/service-runtime';
import { updateHealth } from './projections.ts';
import { digest, type Resource } from './scope.ts';

export type ProjectionTarget = { source: string; subject: string; entityVersion: number; eventId: string };
type Command = Input<'getContentOperation'>;
export type ReadContentOperation = (scope: Resource, reference: Command) => Promise<Output<'getContentOperation'>>;

// Creation, revision and scheduling do not emit events. Only the source writer can
// attest these versions. Never accept proof supplied as caller-provided outcomes.
export function contentProof(target: ProjectionTarget, references: readonly Command[]) {
  const { source, subject, entityVersion, eventId } = target;
  if (source !== '/services/' + content.name) throw new ServiceError('FORBIDDEN');
  if (!id.safeParse(subject).success || !id.safeParse(eventId).success || !revision.safeParse(entityVersion).success ||
      entityVersion < 2 || !Array.isArray(references)) throw new ServiceError('INVALID_INPUT');
  if (references.length > 256) throw new ServiceError('RATE_LIMITED');
  const unique = new Set<string>();
  const refs = references.map((reference, i) => {
    const parsed = content.operations.getContentOperation.input.safeParse(reference);
    if (!parsed.success) throw new ServiceError('INVALID_INPUT');
    const { id, operation } = parsed.data;
    if (unique.has(id) || (i === 0 ? operation !== 'createPublication'
      : operation !== 'revisePublication' && operation !== 'schedulePublication')) throw new ServiceError('INVALID_INPUT');
    unique.add(id);
    return parsed.data;
  });
  const proof = digest([source, subject, entityVersion, eventId, refs]);
  async function validateTarget({ actor, client }: DurableContext) {
    const { rows: [row] } = await client.query<{
      state: string; entity_version: string; last_event_id: string; seen_versions: string; proof_digest: string | null;
    }>(`SELECT state,entity_version,last_event_id,seen_versions,proof_digest FROM reporting_projections
        WHERE tenant_id=$1 AND campus_id=$2 AND resource_id=$3 AND source=$4 AND subject_id=$5 FOR UPDATE`,
      [actor.tenant, actor.campus, actor.resource, source, subject]);
    if (!row) throw new ServiceError('NOT_FOUND');
    if (Number(row.entity_version) !== entityVersion || row.last_event_id !== eventId) {
      throw new ServiceError('VERSION_CONFLICT');
    }
    if (row.state === 'QUARANTINED' || Number(row.seen_versions) !== 1 ||
        (row.state === 'APPLIED' && row.proof_digest !== proof)) throw new ServiceError('CONFLICT');
    return row.state;
  }
  async function verify(scope: Resource, read?: ReadContentOperation) {
    if (refs.length !== entityVersion - 1) return false;
    if (!read) throw new ServiceError('UNAVAILABLE');
    for (const [i, reference] of refs.entries()) {
      let response;
      try {
        response = await read({ ...scope }, { ...reference });
      } catch (error) {
        if (error && typeof error === 'object' && 'code' in error && error.code === 'FORBIDDEN') {
          throw new ServiceError('FORBIDDEN');
        }
        throw new ServiceError('UNAVAILABLE');
      }
      const parsed = content.operations.getContentOperation.output.safeParse(response);
      if (!parsed.success) throw new ServiceError('UNAVAILABLE');
      const { outcome } = parsed.data;
      if (outcome.status !== 'COMMITTED') return false;
      if (outcome.id !== subject) throw new ServiceError('FORBIDDEN');
      if (outcome.version !== i + 1) throw new ServiceError('CONFLICT');
    }
    return true;
  }
  async function commit(db: DurableContext) {
    if (await validateTarget(db) === 'APPLIED') return;
    const { tenant, campus, resource } = db.actor;
    const result = await db.client.query(
      `UPDATE reporting_projections SET state='APPLIED', verified_prefix=$6, proof_digest=$7,
        version=version+1, updated_at=now()
       WHERE tenant_id=$1 AND campus_id=$2 AND resource_id=$3 AND source=$4 AND subject_id=$5 AND state='GAP'`,
      [tenant, campus, resource, source, subject, entityVersion - 1, proof]);
    if (result.rowCount !== 1) throw new ServiceError('VERSION_CONFLICT');
    await updateHealth(db, true);
  }
  return { validateTarget, verify, commit };
}
