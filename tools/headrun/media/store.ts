import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from 'node:crypto';
import type { Authority } from '@rmz/contracts';
import { withScope, type Pool } from '../../../packages/db-core/src/index.ts';
import type { PhotoBinding } from './evidence.ts';

const site = { tenant: 'headrun', campus: 'headrun-pilot', resource: 'tower-a' };
const cleaner: Authority = {
  ...site, principal: 'photo-cleanup', role: 'photo-cleanup', grantId: 'photo-cleanup',
  sessionId: 'photo-cleanup', grantVersion: 1, permissions: [],
};

type Photo = {
  principal: string;
  role_name: string;
  grant_id: string;
  grant_version: number;
  session_id: string;
  record_id: string;
  expected_version: number | null;
  purpose: PhotoBinding['purpose'];
  reference: string;
  payload: Buffer;
  expires_at: Date;
};

function binding(actor: Authority, proof: PhotoBinding) {
  return Buffer.from(JSON.stringify([actor.tenant, actor.campus, actor.resource, actor.principal,
    actor.role, actor.grantId, actor.grantVersion, actor.sessionId, proof.purpose, proof.recordId,
    proof.expectedVersion ?? null]));
}

export function repairPhotoStore(pool: Pool, secret: string) {
  const derive = (purpose: string) => Buffer.from(hkdfSync('sha256', secret, 'headrun-repair-v1', purpose, 32));
  const key = derive('encrypted-image');
  const referenceKey = derive('opaque-reference');
  const identify = (aad: Buffer, bytes: Buffer) =>
    'photo-' + createHmac('sha256', referenceKey).update(aad).update(bytes).digest('hex');

  async function purge() {
    return withScope(pool, cleaner, async db => {
      const result = await db.query('DELETE FROM pilot_auth.repair_photos WHERE expires_at <= statement_timestamp()');
      return result.rowCount;
    });
  }

  async function save(actor: Authority, proof: PhotoBinding, data: Buffer) {
    const aad = binding(actor, proof);
    // A retry of the same photo under the same session, request and revision
    // yields one record. An earlier operator's reference is never reusable.
    const reference = identify(aad, data);
    return withScope(pool, actor, async db => {
      await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', ['repair-photos:' + actor.principal]);
      await db.query("SELECT set_config('pilot.photo_ref', '$quota', true)");
      const { rows: [usage] } = await db.query<{ present: boolean; limited: boolean }>(`
        SELECT bool_or(reference=$1) AS present, count(*) >= 20 OR
          count(*) FILTER (WHERE created_at > statement_timestamp() - interval '1 minute') >= 5 AS limited
        FROM pilot_auth.repair_photos WHERE principal=$2`, [reference, actor.principal]);
      if (usage.present) return reference;
      if (usage.limited) return;
      await db.query("SELECT set_config('pilot.photo_ref', $1, true), set_config('pilot.photo_session', $2, true)",
        [reference, actor.sessionId]);
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv).setAAD(aad);
      const payload = Buffer.concat([iv, cipher.update(data), cipher.final(), cipher.getAuthTag()]);
      await db.query(`INSERT INTO pilot_auth.repair_photos
        (tenant, campus, resource, principal, role_name, grant_id, grant_version, session_id,
         reference, record_id, expected_version, purpose, payload)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
      [actor.tenant, actor.campus, actor.resource, actor.principal, actor.role, actor.grantId, actor.grantVersion,
        actor.sessionId, reference, proof.recordId, proof.expectedVersion ?? null, proof.purpose, payload]);
      return reference;
    });
  }

  // Callers must first authorize this exact reference through the workplace
  // owner, or verify an unsubmitted binding for the original uploader.
  async function load(reader: Authority, reference: string, expected?: PhotoBinding) {
    const row = await withScope(pool, reader, async db => {
      await db.query("SELECT set_config('pilot.photo_ref', $1, true)", [reference]);
      const { rows } = await db.query<Photo>(`
        SELECT principal, role_name, grant_id, grant_version, session_id, reference,
          record_id, expected_version, purpose, payload, expires_at
        FROM pilot_auth.repair_photos WHERE reference=$1 AND expires_at > statement_timestamp()
          AND ($2::text IS NULL OR (principal=$2 AND session_id=$3 AND grant_id=$4 AND grant_version=$5
            AND role_name=$6 AND record_id=$7 AND purpose=$8 AND expected_version IS NOT DISTINCT FROM $9))`,
      [reference, expected ? reader.principal : null, reader.sessionId, reader.grantId, reader.grantVersion,
        reader.role, expected?.recordId, expected?.purpose, expected?.expectedVersion]);
      return rows[0];
    });
    if (!row || row.expires_at.getTime() <= Date.now()) return;
    const aad = binding({ ...reader, principal: row.principal, role: row.role_name, grantId: row.grant_id,
      grantVersion: row.grant_version, sessionId: row.session_id },
    { purpose: row.purpose, recordId: row.record_id, expectedVersion: row.expected_version ?? undefined });
    const { payload } = row;
    const decipher = createDecipheriv('aes-256-gcm', key, payload.subarray(0, 12))
      .setAAD(aad).setAuthTag(payload.subarray(-16));
    const data = Buffer.concat([decipher.update(payload.subarray(12, -16)), decipher.final()]);
    if (identify(aad, data) !== reference) return;
    return { data, purpose: row.purpose, recordId: row.record_id, expiresAt: row.expires_at.getTime() };
  }

  return { save, load, purge, close() { key.fill(0); referenceKey.fill(0); } };
}
