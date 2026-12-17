import { authority, type Authority } from '@rmz/contracts/core';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { DatabaseError, type Pool, type PoolClient } from 'pg';
import { authorityFingerprint } from './record-codec.ts';

/** Install once, before the service's own schema, using its migration role. */
export const commonMigrationUrl = new URL('../migrations/000.sql', import.meta.url);

// Reject unsafe credentials, read replicas and session state inherited from outside this helper.
// On a reused connection PostgreSQL can return '' for an expired transaction-local setting.
const bindScope = `
  SELECT set_config('app.tenant_id', $1, true),
         set_config('app.campus_id', $2, true),
         set_config('app.actor_id', $3, true),
         set_config('app.resource_id', $4, true),
         set_config('app.role', $5, true),
         set_config('app.shift_id', $6, true),
         set_config('app.grant_id', $7, true),
         set_config('app.grant_version', $8, true),
         set_config('app.authority_fingerprint', $9, true)
    FROM pg_catalog.pg_roles r
   WHERE r.rolname = current_user AND current_user = session_user
     AND NOT r.rolsuper AND NOT r.rolbypassrls
     AND NOT pg_is_in_recovery() AND current_setting('transaction_read_only') = 'off'
     AND NOT EXISTS (SELECT FROM pg_catalog.pg_database
                      WHERE datname = current_database() AND pg_has_role(datdba, 'MEMBER'))
     AND NOT EXISTS (SELECT FROM pg_catalog.pg_class
                      WHERE relrowsecurity AND pg_has_role(relowner, 'MEMBER'))
     AND NOT EXISTS (
       SELECT FROM unnest(ARRAY['app.tenant_id', 'app.campus_id', 'app.actor_id',
                               'app.resource_id', 'app.role', 'app.shift_id',
                               'app.grant_id', 'app.grant_version', 'app.authority_fingerprint',
                               'app.service_id', 'app.repository']) AS s(key)
        WHERE nullif(current_setting(s.key, true), '') IS NOT NULL
     )`;

/** A transport failure during COMMIT requires a fresh, authorised status lookup. */
export class UnknownCommitError extends Error {
  readonly code = 'UNKNOWN_OUTCOME';
  constructor(cause: unknown) {
    super('Commit acknowledgement unavailable. Check the operation status before retrying.', { cause });
  }
}

/**
 * The caller must first resolve current authority and resource ownership against the writer.
 * Only use the leased client inside work. Await all queries, and leave transaction control
 * and release to this helper. No implicit retries, including on lost commit acknowledgements.
 */
export async function withScope<T>(
  pool: Pool,
  verified: Authority,
  work: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const scope = authority.parse(verified);
  const client = await pool.connect();
  let destroy = true;
  let open = false;
  try {
    if (client.getTransactionStatus() !== 'I') throw new Error('Database lease is not idle');
    await client.query('BEGIN');
    open = true;
    const context = await client.query(bindScope, [
      scope.tenant, scope.campus, scope.principal, scope.resource, scope.role,
      scope.shiftId ?? '', scope.grantId, String(scope.grantVersion), authorityFingerprint(scope),
    ]);
    if (context.rowCount !== 1) throw new Error('Unsafe database role, writer or session scope');
    destroy = false;
    const result = await work(client);
    if (client.getTransactionStatus() === 'I') {
      open = false;
      destroy = true;
      throw new Error('Work ended the scoped transaction');
    }
    const commit = await client.query('COMMIT').catch((cause: unknown) => {
      // Deferred constraint errors and explicit transaction rollbacks are definitive.
      if (cause instanceof DatabaseError &&
          (cause.code?.startsWith('23') || cause.code === '40001' || cause.code === '40P01')) throw cause;
      destroy = true;
      throw new UnknownCommitError(cause);
    });
    open = false;
    // COMMIT resolves with ROLLBACK when work swallowed an earlier statement error.
    if (commit.command !== 'COMMIT') throw new Error('Scoped transaction did not commit');
    return result;
  } catch (error) {
    if (open) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackError) {
        destroy = true;
        const failure = new AggregateError([error, rollbackError], 'Scoped transaction cleanup failed', { cause: error });
        if (error instanceof UnknownCommitError) throw new UnknownCommitError(failure);
        throw failure;
      }
    }
    throw error;
  } finally {
    client.release(destroy);
  }
}

/** Drizzle runs on the same client. Starting another top-level transaction would end the scope. */
export function withDrizzleScope<T>(
  pool: Pool,
  verified: Authority,
  work: (db: Omit<NodePgDatabase, 'transaction'>) => Promise<T>,
): Promise<T> {
  return withScope(pool, verified, client => work(drizzle(client)));
}

export {
  discardChanges, getRecord, putRecord, recordsMigrationUrl, withRecords, withRecordsOnClient,
  type Records, type Pool, type PoolClient,
} from './records.ts';
