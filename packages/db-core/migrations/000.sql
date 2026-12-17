-- PostgreSQL 16. Run once per private service database as the migration owner.
-- Keep application roles separate from the owner. Grant only SELECT/INSERT as needed.
-- Give the scoped publisher SELECT and UPDATE (published_at, attempts, next_attempt_at,
-- version) on outbox_events. Never grant TRUNCATE or schema ownership to a runtime.
CREATE TEMP TABLE rmz_scope_columns (
  tenant_id text NOT NULL DEFAULT nullif(current_setting('app.tenant_id', true), ''),
  campus_id text NOT NULL DEFAULT nullif(current_setting('app.campus_id', true), ''),
  resource_id text NOT NULL DEFAULT nullif(current_setting('app.resource_id', true), ''),
  actor_id text NOT NULL DEFAULT nullif(current_setting('app.actor_id', true), ''),
  role_id text NOT NULL DEFAULT nullif(current_setting('app.role', true), ''),
  grant_id text NOT NULL DEFAULT nullif(current_setting('app.grant_id', true), ''),
  grant_version bigint NOT NULL DEFAULT nullif(current_setting('app.grant_version', true), '')::bigint,
  shift_id text DEFAULT nullif(current_setting('app.shift_id', true), ''),
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  version bigint NOT NULL DEFAULT 1 CHECK (version BETWEEN 1 AND 9007199254740991),
  CHECK (grant_version BETWEEN 0 AND 9007199254740991),
  CHECK (tenant_id ~ '^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$'
     AND campus_id ~ '^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$'
     AND actor_id ~ '^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$'
     AND resource_id ~ '^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$'
     AND role_id ~ '^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$'
     AND grant_id ~ '^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$'
     AND (shift_id IS NULL OR shift_id ~ '^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$'))
);

-- Record opaque references and approved state/reason codes only. Log a denied action
-- in its own transaction after rolling back the protected change.
CREATE TABLE audit (
  LIKE rmz_scope_columns INCLUDING DEFAULTS INCLUDING CONSTRAINTS,
  event_id text NOT NULL CHECK (event_id <> ''),
  request_id text NOT NULL CHECK (request_id <> ''),
  app text NOT NULL CHECK (app <> ''),
  action text NOT NULL CHECK (action <> ''),
  before_state text,
  after_state text,
  outcome text NOT NULL CHECK (outcome IN ('ALLOWED', 'DENIED', 'FAILED')),
  reason text NOT NULL CHECK (reason <> ''),
  PRIMARY KEY (tenant_id, campus_id, event_id)
);
CREATE INDEX audit_request ON audit (tenant_id, campus_id, request_id, created_at);

-- Store the digest and minimal result with the domain effect. A new shift/version does
-- not create a new key. A fresh, authorised status operation handles changes of duty.
CREATE TABLE idempotency (
  LIKE rmz_scope_columns INCLUDING DEFAULTS INCLUDING CONSTRAINTS,
  operation text NOT NULL CHECK (length(operation) BETWEEN 1 AND 128),
  operation_id text NOT NULL CHECK (operation_id ~ '^[A-Za-z0-9][A-Za-z0-9._~-]{21,127}$'),
  request_digest text NOT NULL CHECK (request_digest ~ '^[a-f0-9]{64}$'),
  outcome jsonb NOT NULL CHECK (jsonb_typeof(outcome) = 'object'),
  PRIMARY KEY (tenant_id, campus_id, actor_id, grant_id, role_id, resource_id, operation, operation_id)
);
CREATE INDEX idempotency_status ON idempotency (tenant_id, campus_id, resource_id, operation_id);

-- Delivery keys survive worker reassignment. Insert before applying the effect in the
-- same transaction. A conflicting digest for an existing identity needs reconciliation.
CREATE TABLE processed_events (
  LIKE rmz_scope_columns INCLUDING DEFAULTS INCLUDING CONSTRAINTS,
  consumer text NOT NULL CHECK (consumer <> ''),
  source text NOT NULL CHECK (source <> ''),
  event_id text NOT NULL CHECK (event_id <> ''),
  payload_digest text NOT NULL CHECK (payload_digest ~ '^[a-f0-9]{64}$'),
  PRIMARY KEY (tenant_id, campus_id, consumer, source, event_id)
);

-- Validate the full CloudEvent and its domain payload with @rmz/contracts before insert.
-- Only a scoped publisher can advance publication. Never replace an event on retry.
CREATE TABLE outbox_events (
  LIKE rmz_scope_columns INCLUDING DEFAULTS INCLUDING CONSTRAINTS,
  business_key text NOT NULL CHECK (business_key <> ''),
  envelope jsonb NOT NULL,
  source text GENERATED ALWAYS AS (envelope ->> 'source') STORED,
  event_type text GENERATED ALWAYS AS (envelope ->> 'type') STORED NOT NULL,
  event_id text GENERATED ALWAYS AS (envelope ->> 'id') STORED,
  published_at timestamptz,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (tenant_id, campus_id, source, event_id),
  UNIQUE (tenant_id, campus_id, source, event_type, business_key),
  CHECK ((source <> '' AND event_type <> '' AND event_id <> ''
    AND envelope ->> 'specversion' = '1.0'
    AND envelope ->> 'datacontenttype' = 'application/json'
    AND envelope ->> 'tenantid' = tenant_id AND envelope ->> 'campusid' = campus_id
    AND envelope ->> 'subject' <> '' AND envelope ->> 'time' <> ''
    AND envelope ->> 'correlationid' <> '' AND envelope ->> 'causationid' <> ''
    AND envelope ->> 'schemaversion' <> ''
    AND jsonb_typeof(envelope -> 'entityversion') = 'number'
    AND (envelope ->> 'entityversion') ~ '^[0-9]+$'
    AND jsonb_typeof(envelope -> 'data') = 'object') IS TRUE)
);
CREATE INDEX outbox_due ON outbox_events (tenant_id, campus_id, resource_id, next_attempt_at, event_id)
  WHERE published_at IS NULL;
DROP TABLE pg_temp.rmz_scope_columns;

-- Subject checks apply to both reads and inserts. Explicit permissive policies keep
-- UPDATE and DELETE denied by default, even if granted accidentally at table level.
DO $policies$
DECLARE
  target text;
  author_scope constant text := $predicate$
    actor_id = nullif(current_setting('app.actor_id', true), '')
    AND role_id = nullif(current_setting('app.role', true), '')
    AND grant_id = nullif(current_setting('app.grant_id', true), '')
    AND grant_version::text = nullif(current_setting('app.grant_version', true), '')
    AND shift_id IS NOT DISTINCT FROM nullif(current_setting('app.shift_id', true), '')
  $predicate$;
BEGIN
  FOREACH target IN ARRAY ARRAY['audit', 'idempotency', 'processed_events', 'outbox_events'] LOOP
    EXECUTE format('REVOKE ALL ON %I FROM PUBLIC', target);
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', target);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', target);
    -- A restrictive ALL policy with no explicit WITH CHECK applies USING to new rows too.
    EXECUTE format($policy$
      CREATE POLICY common_scope ON %I AS RESTRICTIVE FOR ALL USING (
        tenant_id = nullif(current_setting('app.tenant_id', true), '')
        AND campus_id = nullif(current_setting('app.campus_id', true), '')
        AND resource_id = nullif(current_setting('app.resource_id', true), '')
      )
    $policy$, target);
    EXECUTE format('CREATE POLICY author_read ON %I FOR SELECT USING (%s)', target, author_scope);
    EXECUTE format('CREATE POLICY author_insert ON %I FOR INSERT WITH CHECK (%s)', target, author_scope);
  END LOOP;
END
$policies$;

CREATE POLICY outbox_initial ON outbox_events AS RESTRICTIVE FOR INSERT
  WITH CHECK (published_at IS NULL AND attempts = 0 AND version = 1);
-- A worker publishes under its own grant, including after the original actor has left.
-- The separate publisher must still carry a valid scoped identity on every statement.
CREATE POLICY outbox_identity ON outbox_events AS RESTRICTIVE FOR ALL USING (
  nullif(current_setting('app.actor_id', true), '') ~ '^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$'
  AND nullif(current_setting('app.grant_id', true), '') ~ '^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$'
  AND nullif(current_setting('app.grant_version', true), '') ~ '^(0|[1-9][0-9]{0,15})$'
  AND nullif(current_setting('app.grant_version', true), '')::bigint BETWEEN 0 AND 9007199254740991
);
CREATE POLICY publisher_read ON outbox_events FOR SELECT USING (
  nullif(current_setting('app.role', true), '') = 'outbox-publisher'
);
CREATE POLICY publisher_mark ON outbox_events FOR UPDATE USING (
  published_at IS NULL AND nullif(current_setting('app.role', true), '') = 'outbox-publisher'
) WITH CHECK (nullif(current_setting('app.role', true), '') = 'outbox-publisher');
