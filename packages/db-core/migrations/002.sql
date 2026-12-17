-- One private service database, applied by the migration owner after the common
-- and domain migrations. Register each exact runtime login out of band.
-- Grant SELECT on rmz_repository_roles and SELECT/INSERT/UPDATE/DELETE on
-- rmz_records. The application must never own these tables or have TRUNCATE.
CREATE TABLE rmz_repository_roles (
  role_name name PRIMARY KEY,
  service_id text NOT NULL CHECK (service_id ~ '^[a-z][a-z0-9-]{0,62}$')
);
REVOKE ALL ON rmz_repository_roles FROM PUBLIC;
ALTER TABLE rmz_repository_roles ENABLE ROW LEVEL SECURITY;
ALTER TABLE rmz_repository_roles FORCE ROW LEVEL SECURITY;
DO $binding$
BEGIN
  EXECUTE format('CREATE POLICY register_login ON rmz_repository_roles FOR ALL TO %I USING (true) WITH CHECK (true)', current_user);
END
$binding$;
CREATE POLICY own_login ON rmz_repository_roles FOR SELECT USING (
  role_name = current_user AND current_user = session_user
);

CREATE TABLE rmz_records (
  service_id text NOT NULL CHECK (service_id ~ '^[a-z][a-z0-9-]{0,62}$'),
  tenant_id text NOT NULL CHECK (tenant_id ~ '^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$'),
  campus_id text NOT NULL CHECK (campus_id ~ '^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$'),
  collection text NOT NULL CHECK (collection ~ '^[A-Za-z][A-Za-z0-9_]{0,62}$'),
  kind text NOT NULL CHECK (kind IN ('map', 'list', 'set')),
  CHECK (collection <> 'rmzRuntimeReceiptBindings' OR kind = 'map'),
  key_hash text NOT NULL CHECK (key_hash ~ '^[0-9a-f]{64}$'),
  position bigint NOT NULL CHECK (position BETWEEN 0 AND 9007199254740991),
  version bigint NOT NULL CHECK (version BETWEEN 1 AND 9007199254740991),
  ciphertext bytea NOT NULL CHECK (octet_length(ciphertext) > 29),
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (service_id, tenant_id, campus_id, collection, key_hash),
  UNIQUE (service_id, tenant_id, campus_id, collection, position) DEFERRABLE INITIALLY DEFERRED
);
-- Domain hydration should visit domain rows only, even in a scope where the
-- append-only journal dwarfs active entities. The partial hash index gives
-- a freshly loaded scope a direct receipt path before ANALYZE has run.
CREATE INDEX rmz_records_domain_order
  ON rmz_records (service_id, tenant_id, campus_id, collection, position)
  WHERE collection <> 'rmzRuntimeReceiptBindings';
CREATE INDEX rmz_records_binding_key ON rmz_records USING hash (key_hash)
  WHERE collection = 'rmzRuntimeReceiptBindings';
REVOKE ALL ON rmz_records FROM PUBLIC;
ALTER TABLE rmz_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE rmz_records FORCE ROW LEVEL SECURITY;

-- Evaluate the login, role registry and context syntax once per statement.
-- Every row must match that service, tenant and campus, including on writes.
CREATE POLICY repository_scope ON rmz_records FOR ALL USING (
  service_id = nullif(current_setting('app.service_id', true), '')
  AND tenant_id = nullif(current_setting('app.tenant_id', true), '')
  AND campus_id = nullif(current_setting('app.campus_id', true), '')
  AND (SELECT
    current_user = session_user
    AND nullif(current_setting('app.repository', true), '') = current_user::text
    AND nullif(current_setting('app.actor_id', true), '') ~ '^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$'
    AND nullif(current_setting('app.role', true), '') ~ '^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$'
    AND nullif(current_setting('app.resource_id', true), '') ~ '^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$'
    AND (current_setting('app.shift_id', true) = ''
         OR current_setting('app.shift_id', true) ~ '^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$')
    AND nullif(current_setting('app.grant_id', true), '') ~ '^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$'
    AND nullif(current_setting('app.authority_fingerprint', true), '') ~ '^[0-9a-f]{64}$'
    AND nullif(current_setting('app.grant_version', true), '') ~ '^(0|[1-9][0-9]{0,15})$'
    AND nullif(current_setting('app.grant_version', true), '')::bigint BETWEEN 0 AND 9007199254740991
    AND EXISTS (
      SELECT FROM rmz_repository_roles AS allowed
      WHERE allowed.role_name = current_user
        AND allowed.service_id = nullif(current_setting('app.service_id', true), '')
    )
  )
);

-- Binding rows share the command journal's insert-only lifecycle. Prevent
-- rewriting, moving a domain row into the index, or deleting a prior binding.
CREATE POLICY immutable_binding ON rmz_records AS RESTRICTIVE FOR UPDATE
  USING (collection <> 'rmzRuntimeReceiptBindings')
  WITH CHECK (collection <> 'rmzRuntimeReceiptBindings');
CREATE POLICY retain_binding ON rmz_records AS RESTRICTIVE FOR DELETE
  USING (collection <> 'rmzRuntimeReceiptBindings');
