-- The runtime owns no objects. Scope is set by withRecords on this same lease.
-- Only opaque operator keys are indexed here. Sessions and their owners live in
-- encrypted per-entity records. Other tenants cannot read the winning row.
CREATE TABLE mobility_claims (
  tenant_id text NOT NULL DEFAULT nullif(current_setting('app.tenant_id', true), ''),
  campus_id text NOT NULL DEFAULT nullif(current_setting('app.campus_id', true), ''),
  resource_id text NOT NULL DEFAULT nullif(current_setting('app.resource_id', true), ''),
  kind text NOT NULL CHECK (kind IN ('BAY','VEHICLE','SLOT','PASSAGE','METER_SESSION','RECEIPT','INVOICE','OBLIGATION')),
  claim_id text NOT NULL CHECK (length(claim_id) BETWEEN 1 AND 128),
  source_id text NOT NULL CHECK (length(source_id) BETWEEN 1 AND 128),
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (campus_id, kind, claim_id)
);
CREATE INDEX mobility_claim_scope ON mobility_claims (tenant_id, campus_id, resource_id, kind, source_id);
REVOKE ALL ON mobility_claims FROM PUBLIC;
ALTER TABLE mobility_claims ENABLE ROW LEVEL SECURITY;
ALTER TABLE mobility_claims FORCE ROW LEVEL SECURITY;
CREATE POLICY mobility_boundary ON mobility_claims AS RESTRICTIVE FOR ALL USING (
  current_user = session_user
  AND current_user::text = nullif(current_setting('app.repository', true), '')
  AND current_setting('app.service_id', true) = 'mobility'
  AND tenant_id = nullif(current_setting('app.tenant_id', true), '')
  AND campus_id = nullif(current_setting('app.campus_id', true), '')
  AND resource_id = nullif(current_setting('app.resource_id', true), '')
  AND nullif(current_setting('app.actor_id', true), '') IS NOT NULL
  AND nullif(current_setting('app.grant_id', true), '') IS NOT NULL
  AND nullif(current_setting('app.role', true), '') IS NOT NULL
  AND (current_setting('app.role', true) NOT IN ('parking','valet')
       OR nullif(current_setting('app.shift_id', true), '') IS NOT NULL)
  AND EXISTS (SELECT FROM rmz_repository_roles WHERE role_name = current_user AND service_id = 'mobility')
);
CREATE POLICY mobility_read ON mobility_claims FOR SELECT TO rmz_runtime USING (true);
CREATE POLICY mobility_claim ON mobility_claims FOR INSERT TO rmz_runtime WITH CHECK (true);
CREATE POLICY mobility_release ON mobility_claims FOR DELETE TO rmz_runtime USING (
  (kind IN ('BAY','VEHICLE') AND current_setting('app.role', true) = 'mobility-worker')
  OR (kind = 'SLOT' AND current_setting('app.role', true) IN ('employee','parking','mobility-worker'))
);
GRANT SELECT, INSERT, DELETE ON mobility_claims TO rmz_runtime;
