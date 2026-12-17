import { randomUUID } from 'node:crypto';
import { authority, type Authority } from '@rmz/contracts';
import type { Pool, PoolClient } from 'pg';
import { requireAccess, type ServiceName } from './contracts.ts';

export type Verify = (actor: Readonly<Authority>, permission: string) => Promise<boolean>;
export interface Binding {
  service: ServiceName;
  pool: Pool;
  // Resolve current grant, MFA/duty, session and resource against the active writer.
  verify: Verify;
}
export function bind(binding: Binding, verified: Authority, permission: string, role?: string) {
  const actor = authority.parse(verified);
  requireAccess((!role || role === actor.role) && actor.permissions.includes(permission));
  return {
    actor,
    async check() { requireAccess(await binding.verify(structuredClone(actor), permission)); },
  };
}

export async function audit(
  client: PoolClient, app: ServiceName, action: string, requestId: string, reason: string, resultId: string,
) {
  await client.query(`INSERT INTO audit(event_id, request_id, app, action, outcome, reason, after_state)
    VALUES ($1,$2,$3,$4,'ALLOWED',$5,$6)`, [randomUUID(), requestId, app, action, reason, resultId]);
}
