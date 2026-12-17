// Only a fresh, private PostgreSQL 16 cluster. Ignore all connection/environment defaults.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempDisposableSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const bin = process.env.PG16_BIN ?? (process.platform === 'darwin'
  ? '/opt/homebrew/opt/postgresql@16/bin' : '/usr/lib/postgresql/16/bin');
const env = { LC_ALL: 'C', TZ: 'UTC' };
const pg = (tool: string, ...args: string[]) => execFileSync(join(bin, tool), args, { encoding: 'utf8', env });
assert.match(pg('postgres', '--version'), /PostgreSQL\) 16\./);
const migration = readFileSync(new URL('../../../specs/services/identity-and-tenancy/001.sql', import.meta.url), 'utf8');
const scratch = mkdtempDisposableSync('/tmp/rmz-identity-pg-');
const data = join(scratch.path, 'db');

const setup = `
  CREATE ROLE scoped_reader LOGIN NOSUPERUSER NOBYPASSRLS;
  INSERT INTO identity_sites (tenant_id,campus_id,registration_ref,appointment_id,first_admin_ref)
    VALUES ('tenant-a','campus-a','registration','appointment','nominee');
  INSERT INTO identity_memberships (tenant_id,campus_id,membership_id,principal_id,source,source_ref,state,verified_level)
    VALUES ('tenant-a','campus-a','employment-a','person-a','BULK','row-a','ACTIVE',1),
           ('tenant-a','campus-a','member-v','person-v','VISITOR','invite-a','ACTIVE',1),
           ('tenant-a','campus-a','appointment','person-t','ADMIN','nominee','ACTIVE',3);
  INSERT INTO identity_grants (tenant_id,campus_id,grant_id,principal_id,membership_id,assignment_ref,role,resource_id,level,starts_at)
    VALUES ('tenant-a','campus-a','grant-a','person-a','employment-a','a','employee','employment-a',1,now()),
           ('tenant-a','campus-a','grant-v','person-v','member-v','b','visitor','member-v',1,now()),
           ('tenant-a','campus-a','grant-t','person-t','appointment','c','tenant-admin','tenant-a',3,now());
  INSERT INTO identity_profiles (tenant_id,campus_id,principal_id,encrypted_fields,key_ref)
    VALUES ('tenant-a','campus-a','contact','opaque','key');
  INSERT INTO identity_notices (tenant_id,campus_id,purpose_id,title,notice_text)
    VALUES ('tenant-a','campus-a','purpose','News','Optional');
  INSERT INTO identity_privacy_requests (tenant_id,campus_id,request_id,principal_id,kind,state)
    VALUES ('tenant-a','campus-a','request-a','person-a','ACCESS','REQUESTED'),
           ('tenant-a','campus-a','request-v','person-v','ACCESS','REQUESTED');
  GRANT SELECT (tenant_id,campus_id,membership_id,principal_id) ON identity_memberships TO scoped_reader;
  GRANT SELECT ON identity_grants,identity_notices,identity_privacy_requests TO scoped_reader;
  GRANT SELECT, INSERT ON identity_choices,identity_guest_links TO scoped_reader;
  SET SESSION AUTHORIZATION scoped_reader;
  SET plpgsql.check_asserts = on;
`;

const employee = `
  SET LOCAL app.tenant_id = 'tenant-a'; SET LOCAL app.campus_id = 'campus-a';
  SET LOCAL app.actor_id = 'person-a'; SET LOCAL app.role = 'employee'; SET LOCAL app.resource_id = 'employment-a';
  SET LOCAL app.grant_id = 'grant-a'; SET LOCAL app.grant_version = '1';
`;
const denied = `
  DO $$ BEGIN
    ASSERT NOT EXISTS (SELECT FROM identity_guest_links);
    ASSERT NOT EXISTS (SELECT FROM identity_choices);
    ASSERT NOT EXISTS (SELECT FROM identity_privacy_requests);
    ASSERT NOT EXISTS (SELECT FROM identity_notices);
    BEGIN
      INSERT INTO identity_choices (tenant_id,campus_id,principal_id,purpose_id,notice_version,decision,version)
        VALUES ('tenant-a','campus-a','person-a','purpose',1,'DECLINED',2);
      RAISE 'invalid write was accepted';
    EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  END $$;
`;
const checks = `
  BEGIN;
  ${employee}
  INSERT INTO identity_guest_links (tenant_id,campus_id,host_id,guest_id,principal_id,expires_at)
    VALUES ('tenant-a','campus-a','person-a','guest-a','contact',now()+interval '1 day');
  INSERT INTO identity_choices (tenant_id,campus_id,principal_id,purpose_id,notice_version,decision,version)
    VALUES ('tenant-a','campus-a','person-a','purpose',1,'ACCEPTED',1);
  DO $$ BEGIN
    ASSERT (SELECT count(*) = 1 FROM identity_notices);
    ASSERT (SELECT array_agg(request_id) = ARRAY['request-a'] FROM identity_privacy_requests);
    ASSERT (SELECT count(*) = 1 FROM identity_guest_links);
    ASSERT (SELECT count(*) = 1 FROM identity_choices);
    BEGIN
      INSERT INTO identity_choices (tenant_id,campus_id,principal_id,purpose_id,notice_version,decision,version)
        VALUES ('tenant-a','campus-a','person-v','purpose',1,'DECLINED',2);
      RAISE 'another principal accepted consent';
    EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  END $$;
  COMMIT;
  ${denied}
  BEGIN;
  ${employee}
  SET LOCAL app.actor_id = 'person-v'; SET LOCAL app.resource_id = 'member-v';
  SET LOCAL app.grant_id = 'grant-v'; SET LOCAL app.role = 'visitor';
  INSERT INTO identity_choices (tenant_id,campus_id,principal_id,purpose_id,notice_version,decision,version)
    VALUES ('tenant-a','campus-a','person-v','purpose',1,'DECLINED',1);
  DO $$ BEGIN
    ASSERT (SELECT array_agg(principal_id) = ARRAY['person-v'] FROM identity_choices);
    ASSERT (SELECT array_agg(request_id) = ARRAY['request-v'] FROM identity_privacy_requests);
    ASSERT NOT EXISTS (SELECT FROM identity_guest_links);
  END $$;
  SET LOCAL app.resource_id='person-v';
  ${denied}
  COMMIT;
  BEGIN;
  ${employee}
  SET LOCAL app.actor_id='person-t'; SET LOCAL app.resource_id='tenant-a';
  SET LOCAL app.grant_id='grant-t'; SET LOCAL app.role='tenant-admin';
  INSERT INTO identity_guest_links (tenant_id,campus_id,host_id,guest_id,principal_id,expires_at)
    VALUES ('tenant-a','campus-a','person-t','guest-t','contact',now()+interval '1 day');
  DO $$ BEGIN
    ASSERT (SELECT array_agg(guest_id) = ARRAY['guest-t'] FROM identity_guest_links);
    ASSERT NOT EXISTS (SELECT FROM identity_choices);
    ASSERT NOT EXISTS (SELECT FROM identity_privacy_requests);
  END $$;
  SET LOCAL app.resource_id='person-t';
  ${denied}
  COMMIT;
  ${['resource_id=person-a','resource_id=member-v','actor_id=person-v','role=visitor','grant_id=grant-v',
      'grant_version=2','grant_version=','grant_id=','shift_id=extra','tenant_id=tenant-b','campus_id=campus-b']
    .map(entry => {
      const [field, value] = entry.split('=');
      return `BEGIN; ${employee} SET LOCAL app.${field}='${value}'; ${denied} ROLLBACK;`;
    }).join('\n')}
  RESET SESSION AUTHORIZATION;
  UPDATE identity_memberships SET state='OFFBOARDED' WHERE membership_id='employment-a';
  SET SESSION AUTHORIZATION scoped_reader;
  BEGIN; ${employee} ${denied} COMMIT;
  RESET SESSION AUTHORIZATION;
  UPDATE identity_memberships SET state='ACTIVE' WHERE membership_id='employment-a';
  UPDATE identity_grants SET revoked_at=now() WHERE grant_id='grant-a';
  SET SESSION AUTHORIZATION scoped_reader;
  BEGIN; ${employee} ${denied} COMMIT;
`;

try {
  pg('initdb', '-D', data, '-U', 'scratch_owner', '-A', 'trust', '--locale=C', '-E', 'UTF8', '--no-sync');
  pg('pg_ctl', '-D', data, '-w', '-l', join(scratch.path, 'log'),
    '-o', "-c listen_addresses='' -F -p 5432 -k " + scratch.path, 'start');
  try {
    execFileSync(join(bin, 'psql'), ['-Xq', '-h', scratch.path, '-p', '5432', '-U', 'scratch_owner',
      '-d', 'postgres', '-v', 'ON_ERROR_STOP=1'], { env, input: migration + setup + checks });
    console.log('PASS PostgreSQL 16 employee, visitor and tenant admin grants, owner isolation and denial after revocation');
  } finally {
    pg('pg_ctl', '-D', data, '-w', '-m', 'fast', 'stop');
  }
} finally {
  scratch.remove();
}
