-- One account can use multiple campuses. Its sole shared state is an opaque
-- subject and an authenticated, encrypted factor budget. No contact, grant,
-- destination, tenant, campus or account identifier is copied here.
CREATE TABLE identity_factor_limits (
  subject text PRIMARY KEY CHECK (subject ~ '^[0-9a-f]{64}$'),
  revision bigint NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740991),
  sealed bytea NOT NULL CHECK (octet_length(sealed) BETWEEN 29 AND 4096)
);
REVOKE ALL ON identity_factor_limits FROM PUBLIC;
ALTER TABLE identity_factor_limits ENABLE ROW LEVEL SECURITY;
ALTER TABLE identity_factor_limits FORCE ROW LEVEL SECURITY;

-- The delivery worker may only check the latest generation. Bootstrap changes
-- the budget on the same connection and in the same transaction as the challenge.
CREATE POLICY factor_scope ON identity_factor_limits AS RESTRICTIVE FOR ALL TO rmz_runtime USING (
  current_user = session_user
  AND current_setting('app.repository', true) = current_user::text
  AND current_setting('app.service_id', true) = 'identity-and-tenancy'
  AND EXISTS (SELECT FROM rmz_repository_roles
               WHERE role_name = current_user AND service_id = 'identity-and-tenancy')
  AND current_setting('app.tenant_id', true) ~ '^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$'
  AND current_setting('app.campus_id', true) ~ '^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$'
  AND current_setting('app.tenant_id', true) <> 'identity-vault'
  AND current_setting('app.campus_id', true) <> 'identity-vault'
  AND current_setting('app.authority_fingerprint', true) ~ '^[0-9a-f]{64}$'
  AND current_setting('app.shift_id', true) = ''
  AND subject = current_setting('app.identity_factor', true)
);
CREATE POLICY bootstrap_factors ON identity_factor_limits FOR ALL TO rmz_runtime USING (
  current_setting('app.actor_id', true) = 'bootstrap'
  AND current_setting('app.role', true) = 'bootstrap'
  AND current_setting('app.grant_id', true) = 'bootstrap'
  AND current_setting('app.resource_id', true) = 'bootstrap'
  AND current_setting('app.grant_version', true) = '0'
);
CREATE POLICY check_generation ON identity_factor_limits FOR SELECT TO rmz_runtime USING (
  current_setting('app.actor_id', true) = 'identity-sender'
  AND current_setting('app.role', true) = 'identity-sender'
  AND current_setting('app.grant_id', true) = 'identity-otp'
  AND current_setting('app.grant_version', true) = '1'
  AND current_setting('app.resource_id', true) ~ '^[0-9a-f-]{36}$'
);
GRANT SELECT, INSERT, UPDATE (revision, sealed) ON identity_factor_limits TO rmz_runtime;
