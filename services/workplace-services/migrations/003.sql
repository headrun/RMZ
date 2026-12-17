-- Guard the two irreversible decisions independently of the repository lock.
-- Only opaque IDs and a keyed digest leave the encrypted claim records.
CREATE TABLE workplace_claim_awards (
  tenant_id text NOT NULL DEFAULT nullif(current_setting('app.tenant_id', true), ''),
  campus_id text NOT NULL DEFAULT nullif(current_setting('app.campus_id', true), ''),
  resource_id text NOT NULL DEFAULT nullif(current_setting('app.resource_id', true), ''),
  item_id text NOT NULL, claim_id text NOT NULL,
  verified_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  receipt_digest text CHECK (receipt_digest ~ '^[0-9a-f]{64}$'),
  returned_at timestamptz,
  PRIMARY KEY (tenant_id, campus_id, resource_id, item_id),
  UNIQUE (tenant_id, campus_id, resource_id, claim_id),
  UNIQUE (tenant_id, campus_id, receipt_digest),
  CHECK ((receipt_digest IS NULL) = (returned_at IS NULL))
);
REVOKE ALL ON workplace_claim_awards FROM PUBLIC;
ALTER TABLE workplace_claim_awards ENABLE ROW LEVEL SECURITY;
ALTER TABLE workplace_claim_awards FORCE ROW LEVEL SECURITY;
CREATE POLICY award_scope ON workplace_claim_awards AS RESTRICTIVE FOR ALL USING (
  workplace_scope(tenant_id, campus_id, resource_id)
  AND current_setting('app.role',true) IN ('guard','reception')
  AND current_setting('app.service_id',true) = 'workplace-services'
  AND current_user = session_user
);
CREATE POLICY read_award ON workplace_claim_awards FOR SELECT USING (true);
CREATE POLICY verify_once ON workplace_claim_awards FOR INSERT
  WITH CHECK (returned_at IS NULL AND receipt_digest IS NULL);
CREATE POLICY return_once ON workplace_claim_awards FOR UPDATE
  USING (returned_at IS NULL AND receipt_digest IS NULL)
  WITH CHECK (returned_at IS NOT NULL AND receipt_digest IS NOT NULL);
GRANT EXECUTE ON FUNCTION workplace_scope(text,text,text) TO rmz_runtime;
GRANT SELECT, INSERT (item_id, claim_id), UPDATE (receipt_digest, returned_at) ON workplace_claim_awards TO rmz_runtime;
