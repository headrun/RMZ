-- Fresh reporting database. Deploy before admitting any interactive traffic.
ALTER TABLE report_snapshots
  ADD COLUMN proof_generation bigint NOT NULL DEFAULT 0 CHECK (proof_generation >= 0),
  ADD COLUMN source_as_of text NOT NULL CHECK (source_as_of::timestamptz = as_of),
  ADD COLUMN outlet_benefits jsonb CHECK (outlet_benefits IS NULL OR (
    report_type = 'OUTLET_DAILY' AND freshness = 'CURRENT'
    AND jsonb_typeof(outlet_benefits) = 'object'
    AND outlet_benefits->>'outletId' IS NOT DISTINCT FROM resource_id
    AND outlet_benefits->>'asOf' IS NOT DISTINCT FROM source_as_of
    AND outlet_benefits->>'version' IS NOT DISTINCT FROM version::text
    AND outlet_benefits->>'day' IS NOT DISTINCT FROM to_char(business_day,'YYYY-MM-DD')
  ));

ALTER TABLE interaction_receipts
  ADD COLUMN occurred_at timestamptz NOT NULL,
  ADD COLUMN catalogue_key text NOT NULL CHECK (catalogue_key ~ '^[0-9a-f]{64}$'),
  ADD COLUMN encrypted_event text NOT NULL CHECK (encrypted_event <> '');
CREATE INDEX interaction_window ON interaction_receipts
  (tenant_id, campus_id, resource_id, occurred_at, event_id) INCLUDE (request_digest);
CREATE INDEX interaction_catalogue_window ON interaction_receipts
  (tenant_id, campus_id, resource_id, catalogue_key, occurred_at, event_id) INCLUDE (request_digest);

ALTER TABLE report_exports ADD COLUMN snapshot_digest bytea NOT NULL CHECK (octet_length(snapshot_digest) = 32);
CREATE INDEX report_claim_cleanup ON report_exports (tenant_id, campus_id, resource_id, claim_expires_at)
  WHERE status = 'CLAIMED';

-- Count unique positive versions to close gaps without rescanning an entity's history.
ALTER TABLE reporting_projections
  ADD COLUMN seen_versions bigint NOT NULL CHECK (seen_versions BETWEEN 0 AND entity_version),
  ADD COLUMN verified_prefix bigint NOT NULL DEFAULT 0 CHECK (verified_prefix BETWEEN 0 AND entity_version),
  ADD COLUMN proof_digest text CHECK (proof_digest ~ '^[0-9a-f]{64}$'),
  ADD CONSTRAINT projection_evidence CHECK ((verified_prefix > 0) = (proof_digest IS NOT NULL));

-- Readers see only this scope's health. Source, subject and event identities stay worker-only.
CREATE TABLE reporting_projection_health (
  tenant_id text NOT NULL,
  campus_id text NOT NULL,
  resource_id text NOT NULL,
  blocked boolean NOT NULL,
  proof_generation bigint NOT NULL DEFAULT 0 CHECK (proof_generation >= 0),
  PRIMARY KEY (tenant_id, campus_id, resource_id)
);
ALTER TABLE reporting_projection_health ENABLE ROW LEVEL SECURITY;
ALTER TABLE reporting_projection_health FORCE ROW LEVEL SECURITY;
CREATE POLICY reporting_health_read ON reporting_projection_health FOR SELECT TO rmz_runtime USING (
  tenant_id = nullif(current_setting('app.tenant_id', true),'')
  AND campus_id = nullif(current_setting('app.campus_id', true),'')
  AND resource_id = nullif(current_setting('app.resource_id', true),'')
  AND nullif(current_setting('app.service_id', true),'') = 'reporting'
  AND nullif(current_setting('app.role', true),'') IN ('tenant-admin','supervisor','content','finance','outlet','organiser')
  AND nullif(current_setting('app.actor_id', true),'') IS NOT NULL
  AND nullif(current_setting('app.grant_id', true),'') IS NOT NULL
  AND nullif(current_setting('app.grant_version', true),'') ~ '^[0-9]+$'
);
REVOKE ALL ON reporting_projection_health FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE (blocked,proof_generation) ON reporting_projection_health TO rmz_runtime;

-- A reporting worker is a server identity verified for this service and one resource.
-- It can read receipts and snapshots, materialise exports and expire temporary files.
-- The original requester policy still guards user reads and claims.
DO $workers$
DECLARE
  worker CONSTANT text := $scope$
    tenant_id = nullif(current_setting('app.tenant_id', true),'')
    AND campus_id = nullif(current_setting('app.campus_id', true),'')
    AND resource_id = nullif(current_setting('app.resource_id', true),'')
    AND nullif(current_setting('app.service_id', true),'') = 'reporting'
    AND nullif(current_setting('app.role', true),'') = 'reporting-worker'
    AND nullif(current_setting('app.actor_id', true),'') IS NOT NULL
    AND nullif(current_setting('app.grant_id', true),'') IS NOT NULL
    AND nullif(current_setting('app.grant_version', true),'') ~ '^[0-9]+$'
  $scope$;
  target text;
BEGIN
  FOREACH target IN ARRAY ARRAY['interaction_receipts','report_snapshots','report_exports'] LOOP
    EXECUTE format('CREATE POLICY reporting_worker_read ON %I FOR SELECT TO rmz_runtime USING (%s)', target, worker);
  END LOOP;
  EXECUTE format('CREATE POLICY reporting_worker_update ON report_exports FOR UPDATE TO rmz_runtime USING (%s)', worker);
  EXECUTE format('CREATE POLICY reporting_worker_health ON reporting_projection_health TO rmz_runtime USING (%s)', worker);
  EXECUTE format('CREATE POLICY reporting_worker_dedupe ON processed_events FOR SELECT TO rmz_runtime
    USING (consumer = ''reporting'' AND %s)', worker);
END
$workers$;

-- Append only for approved snapshots and interaction acceptance, no detached deletes.
GRANT SELECT, INSERT ON report_snapshots, interaction_receipts TO rmz_runtime;
GRANT SELECT, INSERT, UPDATE (version, status, updated_at, expires_at, object_ref, download_id,
  claim_expires_at, accessed_at, failure) ON report_exports TO rmz_runtime;
GRANT SELECT, INSERT, UPDATE (version, last_event_id, entity_version, seen_versions,
  verified_prefix, proof_digest, state, updated_at)
  ON reporting_projections TO rmz_runtime;
GRANT SELECT, INSERT, UPDATE (version, expected_unique, matched_unique, unexpected_unique,
  duplicates, conflicts, checked_at) ON analytics_checkpoints TO rmz_runtime;

-- Keep only event identity and version. Incoming domain payloads never enter this index.
CREATE TABLE reporting_event_versions (
  tenant_id text NOT NULL,
  campus_id text NOT NULL,
  resource_id text NOT NULL,
  source text NOT NULL,
  subject_id text NOT NULL,
  entity_version bigint NOT NULL CHECK (entity_version >= 0),
  event_id text NOT NULL,
  PRIMARY KEY (tenant_id,campus_id,resource_id,source,subject_id,entity_version),
  UNIQUE (tenant_id,campus_id,resource_id,source,event_id)
);
ALTER TABLE reporting_event_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE reporting_event_versions FORCE ROW LEVEL SECURITY;
CREATE POLICY scoped_version ON reporting_event_versions TO rmz_runtime USING (
  tenant_id = nullif(current_setting('app.tenant_id', true),'')
  AND campus_id = nullif(current_setting('app.campus_id', true),'')
  AND resource_id = nullif(current_setting('app.resource_id', true),'')
  AND nullif(current_setting('app.service_id', true),'') = 'reporting'
  AND nullif(current_setting('app.role', true),'') = 'reporting-worker'
  AND nullif(current_setting('app.actor_id', true),'') IS NOT NULL
  AND nullif(current_setting('app.grant_id', true),'') IS NOT NULL
  AND nullif(current_setting('app.grant_version', true),'') ~ '^[0-9]+$'
);
REVOKE ALL ON reporting_event_versions FROM PUBLIC;
GRANT SELECT, INSERT ON reporting_event_versions TO rmz_runtime;
