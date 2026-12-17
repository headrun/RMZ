-- Run as the actual LOGIN, never SET ROLE from an administrator. Check all
-- permanent user tables including newly added ones, even if no fixture exists.
DO $$
DECLARE
  relation record;
  has_rows boolean;
BEGIN
  IF current_user <> session_user OR EXISTS (
    SELECT FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls)
  ) OR EXISTS (
    SELECT FROM pg_database WHERE datname = current_database() AND pg_has_role(datdba, 'MEMBER')
  ) THEN RAISE EXCEPTION 'unsafe database principal'; END IF;

  IF EXISTS (
    SELECT FROM pg_database WHERE datname <> current_database()
      AND datname LIKE 'svc\_%' AND has_database_privilege(oid, 'CONNECT')
  ) THEN RAISE EXCEPTION 'foreign service database accessible'; END IF;

  FOR relation IN
    SELECT c.oid, c.oid::regclass AS name, relowner, relrowsecurity, relforcerowsecurity
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind IN ('r','p') AND n.nspname NOT LIKE 'pg_%' AND n.nspname <> 'information_schema'
  LOOP
    IF pg_has_role(relation.relowner, 'MEMBER')
       OR NOT has_table_privilege(relation.oid, 'SELECT')
       OR NOT relation.relrowsecurity OR NOT relation.relforcerowsecurity
       OR NOT row_security_active(relation.oid)
       OR NOT EXISTS (SELECT FROM pg_policy WHERE polrelid = relation.oid) THEN
      RAISE EXCEPTION 'invalid owner, SELECT ACL, RLS or policies on %', relation.name;
    END IF;
    EXECUTE format('SELECT EXISTS (SELECT FROM %s)', relation.name) INTO has_rows;
    IF has_rows THEN RAISE EXCEPTION 'unscoped SELECT on % returned a row', relation.name; END IF;
  END LOOP;
END
$$;

-- Supply every mandatory value explicitly. A NULL constraint or missing INSERT
-- privilege must not be mistaken for an RLS denial.
CREATE FUNCTION pg_temp.must_deny_insert(t text, c text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO audit (tenant_id,campus_id,actor_id,resource_id,role_id,grant_id,grant_version,
                     shift_id,event_id,request_id,app,action,outcome,reason)
  VALUES (t,c,'actor-a',coalesce(current_setting('app.resource_id',true),'resource-a'),coalesce(current_setting('app.role',true),'employee'),
          'grant-a',1,'shift-a','forbidden','request-x','probe','restore','ALLOWED','practice');
  RAISE EXCEPTION 'forbidden INSERT succeeded';
EXCEPTION WHEN insufficient_privilege THEN
  IF SQLERRM NOT LIKE 'new row violates row-level security policy%' THEN RAISE; END IF;
END
$$;

SELECT pg_temp.must_deny_insert('tenant-a','campus-a');

-- Use transaction-local scope. The allowed read prevents a deny-all policy from passing.
BEGIN;
SET LOCAL app.tenant_id = 'tenant-a';
SET LOCAL app.campus_id = 'campus-a';
SET LOCAL app.actor_id = 'actor-a';
SET LOCAL app.resource_id = :'resource';
SET LOCAL app.role = :'role';
SET LOCAL app.grant_id = 'grant-a';
SET LOCAL app.grant_version = '1';
SET LOCAL app.shift_id = 'shift-a';

CREATE FUNCTION pg_temp.expect_scope(domain_table regclass, audit_id text, expected integer)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  seen integer;
BEGIN
  EXECUTE format('SELECT count(*) FROM %s', domain_table) INTO seen;
  IF seen <> expected OR (SELECT count(*) FROM idempotency) <> expected
     OR (SELECT count(*) FROM processed_events) <> expected
     OR (SELECT count(*) FROM outbox_events) <> expected
     OR (SELECT array_agg(event_id) FROM audit) IS DISTINCT FROM
        (CASE WHEN audit_id IS NULL THEN NULL ELSE ARRAY[audit_id] END)
    THEN RAISE EXCEPTION 'wrong scope on %, expected % and audit %',domain_table,expected,audit_id; END IF;
END
$$;
SELECT pg_temp.expect_scope(:'sample','event-a',1);
SELECT pg_temp.must_deny_insert('tenant-b','campus-a');
SELECT pg_temp.must_deny_insert('tenant-a','campus-b');
SET LOCAL app.tenant_id = 'tenant-b';
SELECT pg_temp.expect_scope(:'sample','event-b',0);
SET LOCAL app.tenant_id = 'tenant-a';
SET LOCAL app.campus_id = 'campus-b';
SELECT pg_temp.expect_scope(:'sample','event-c',0);
COMMIT;
SELECT pg_temp.expect_scope(:'sample',NULL,0);

BEGIN;
SET LOCAL app.tenant_id = 'tenant-a';
SET LOCAL app.campus_id = 'campus-a';
SET LOCAL app.actor_id = 'actor-a';
SET LOCAL app.resource_id = :'resource';
SET LOCAL app.role = :'role';
SET LOCAL app.grant_id = 'grant-a';
SET LOCAL app.grant_version = '1';
SET LOCAL app.shift_id = 'shift-a';
SELECT pg_temp.expect_scope(:'sample','event-a',1);
INSERT INTO audit (event_id,request_id,app,action,outcome,reason)
  VALUES ('positive','request-ok','probe','restore','ALLOWED','practice');
DO $$
BEGIN
  IF (SELECT count(*) FROM audit WHERE event_id = 'positive') <> 1 THEN
    RAISE EXCEPTION 'authorised audit row was not readable';
  END IF;
END
$$;
ROLLBACK;
SELECT pg_temp.expect_scope(:'sample',NULL,0);
