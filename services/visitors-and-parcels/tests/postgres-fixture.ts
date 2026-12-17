import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Authority } from '@rmz/contracts/core';
import { domain } from '@rmz/contracts/visitors-and-parcels';
import { commonMigrationUrl } from '@rmz/db-core';
import type { GatewayCall } from '@rmz/service-runtime';
import type { Pool } from 'pg';
import { createPostgresReception, type PostgresReceptionOptions } from '../src/postgres.ts';

const site = { tenant: 'tenant-a', campus: 'campus-a' };
export const receptionist: Authority = {
  ...site, role: 'reception', resource: 'tower-a', principal: 'receptionist-a', shiftId: 'shift-a',
  grantId: 'grant-a', grantVersion: 1, sessionId: 'session-a',
  permissions: [domain.operations.checkInVisitor.permission, domain.operations.getVisitorOperationStatus.permission],
};
export const second = { ...receptionist, principal: 'receptionist-b', grantId: 'grant-b', shiftId: 'shift-b', sessionId: 'session-b' };
export const visitWorker: Authority = {
  ...site, role: 'visit-worker', resource: 'tower-a', principal: 'subscriber', grantId: 'grant-worker',
  grantVersion: 1, sessionId: 'session-worker', permissions: ['events.consume'],
};
export function checkInCommand(actor = receptionist, memberId = 'member-a'): GatewayCall {
  return {
    ...site, authority: actor, domain: domain.name, operation: 'checkInVisitor',
    input: { id: 'visit-a', memberId, validationId: 'scan-' + actor.principal + '-' + memberId, expectedVersion: 1 },
    correlationId: randomUUID(), operationId: randomUUID(),
  };
}
export const optionsFor = (pool: Pool, digestKey: Uint8Array): PostgresReceptionOptions => ({
  pool, digestKey,
  verify: async (actor, permission) => actor.permissions.includes(permission) && actor.grantVersion === 1,
  resolveHostGrantVersion: async host =>
    host.tenant === site.tenant && host.campus === site.campus && host.hostId === 'host-a' &&
    host.grantId === 'host-grant' && host.employmentId === 'employment-a' && host.resource === 'tower-a' ? 3 : undefined,
  resolveVisitorValidation: ({ authority, validationId }) => {
    const prefix = 'scan-' + authority.principal + '-';
    if (!validationId.startsWith(prefix)) return undefined;
    const memberId = validationId.slice(prefix.length);
    return {
      kind: 'VISITOR', purpose: 'RECEPTION', memberId, entitlementId: 'pass-' + memberId,
      version: 1, readerId: 'tower-a', scanId: validationId,
    };
  },
});

/** Only for a new, test-owned PostgreSQL database on a private Unix socket. */
export async function seedReception(admin: Pool, connect: (user: string) => Pool) {
  const { rows } = await admin.query(`SELECT current_setting('listen_addresses') AS listen,
    inet_server_addr() AS network, current_setting('server_version_num')::int AS version`);
  if (rows[0].listen !== '' || rows[0].network !== null || Math.floor(rows[0].version / 10000) !== 16) {
    throw new Error('A private, socket-only PostgreSQL 16 test cluster is required');
  }
  await admin.query(`CREATE ROLE visitor_migrator LOGIN NOSUPERUSER NOBYPASSRLS;
    CREATE ROLE visitor_app LOGIN NOSUPERUSER NOBYPASSRLS;
    GRANT CREATE ON SCHEMA public TO visitor_migrator;
    DO $$ BEGIN
      EXECUTE format('GRANT CONNECT,TEMP ON DATABASE %I TO visitor_migrator', current_database());
      EXECUTE format('GRANT CONNECT ON DATABASE %I TO visitor_app', current_database());
    END $$`);
  const migration = connect('visitor_migrator');
  await migration.query(readFileSync(commonMigrationUrl, 'utf8'));
  await migration.query(readFileSync(new URL('../../../specs/services/visitors-and-parcels/001.sql', import.meta.url), 'utf8'));
  await migration.query(`GRANT SELECT, INSERT ON audit,idempotency,outbox_events,visit_arrivals TO visitor_app;
    GRANT SELECT, UPDATE(version) ON visits TO visitor_app;
    GRANT SELECT, UPDATE(version,state,checked_out_at) ON visit_members TO visitor_app`);
  await admin.query(`INSERT INTO visit_policies(tenant_id,campus_id,visit_type,version) VALUES ('tenant-a','campus-a','GROUP',1);
    INSERT INTO visits (tenant_id,campus_id,resource_id,id,invitation_id,host_id,employment_id,host_grant_id,
      visit_type,meeting_place_id,starts_at,ends_at) VALUES
      ('tenant-a','campus-a','tower-a','visit-a','invite-a','host-a','employment-a','host-grant',
       'GROUP','meeting-a',now()-interval '1 hour',now()+interval '1 hour');
    INSERT INTO visit_members (tenant_id,campus_id,resource_id,id,visit_id,host_id,guest_id,visit_type,
      policy_version,arrival_confirmation_mode,channel,state,approved_by,approved_at,invitation_intent_id,entitlement_id)
    SELECT 'tenant-a','campus-a','tower-a',member,'visit-a','host-a','guest-'||member,'GROUP',
      1,'RECEPTION_REQUIRED','EMAIL','EXPECTED','host-a',now(),'intent-'||member,'pass-'||member
    FROM unnest(ARRAY['member-a','member-b','member-c','member-d']) AS member`);
  const pool = connect('visitor_app');
  const options = optionsFor(pool, randomBytes(32));
  const reception = createPostgresReception(options);
  return { reception, visitWorker, command: checkInCommand(), receptionist, options, pool };
}
