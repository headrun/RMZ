-- PostgreSQL 16, reporting database. Common inbox, outbox, audit and idempotency are separate.
CREATE TABLE report_snapshots (
  tenant_id text NOT NULL,
  campus_id text NOT NULL,
  resource_id text NOT NULL,
  audience_role text NOT NULL,
  report_type text NOT NULL,
  business_day date NOT NULL,
  item_key text NOT NULL DEFAULT '',
  version bigint NOT NULL CHECK (version > 0),
  as_of timestamptz NOT NULL,
  freshness text NOT NULL CHECK (freshness IN ('CURRENT','DELAYED','GAP')),
  metrics jsonb NOT NULL CHECK (jsonb_typeof(metrics) = 'object' AND metrics ? 'type'
    AND metrics->>'type' IS NOT DISTINCT FROM report_type),
  PRIMARY KEY (tenant_id, campus_id, resource_id, audience_role, report_type, business_day, item_key, version),
  CHECK ((audience_role, report_type) IN (
    ('tenant-admin','TENANT_USAGE'), ('supervisor','SECURITY_DAILY'),
    ('content','CONTENT_ENGAGEMENT'), ('finance','FINANCE_DAILY'),
    ('outlet','OUTLET_DAILY'), ('organiser','ORGANISER_SALES'))),
  CHECK (CASE report_type
    WHEN 'CONTENT_ENGAGEMENT' THEN item_key <> '' AND metrics->>'publicationId' IS NOT DISTINCT FROM item_key
    WHEN 'ORGANISER_SALES' THEN item_key <> '' AND metrics->>'eventId' IS NOT DISTINCT FROM item_key
    ELSE item_key = '' END)
);

CREATE TABLE report_exports (
  tenant_id text NOT NULL,
  campus_id text NOT NULL,
  resource_id text NOT NULL,
  export_id text NOT NULL,
  actor_id text NOT NULL,
  audience_role text NOT NULL,
  grant_id text NOT NULL,
  grant_version bigint NOT NULL CHECK (grant_version >= 0),
  shift_id text CHECK (shift_id <> ''),
  report_type text NOT NULL,
  business_day date NOT NULL,
  item_key text NOT NULL DEFAULT '',
  snapshot_version bigint NOT NULL,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  status text NOT NULL DEFAULT 'QUEUED' CHECK (status IN
    ('QUEUED','RUNNING','READY','CLAIMED','ACCESSED','FAILED','EXPIRED')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz,
  object_ref text,
  download_id text,
  claim_expires_at timestamptz,
  accessed_at timestamptz,
  failure text CHECK (failure IN ('SOURCE_GAP','LIMIT','UNAVAILABLE')),
  PRIMARY KEY (tenant_id, campus_id, resource_id, export_id),
  FOREIGN KEY (tenant_id, campus_id, resource_id, audience_role, report_type, business_day, item_key, snapshot_version)
    REFERENCES report_snapshots,
  CHECK ((status = 'FAILED') = (failure IS NOT NULL)),
  CHECK ((status IN ('READY','CLAIMED')) = (object_ref IS NOT NULL)),
  CHECK ((status IN ('READY','CLAIMED','ACCESSED')) = (expires_at IS NOT NULL)),
  CHECK ((status = 'CLAIMED') = (download_id IS NOT NULL)),
  CHECK ((status = 'CLAIMED') = (claim_expires_at IS NOT NULL)),
  CHECK ((status = 'ACCESSED') = (accessed_at IS NOT NULL)),
  CHECK (expires_at > created_at AND claim_expires_at <= expires_at),
  CHECK (claim_expires_at > created_at AND accessed_at < expires_at)
);
CREATE INDEX report_export_queue ON report_exports (tenant_id, campus_id, resource_id, status, updated_at)
  WHERE status IN ('QUEUED','RUNNING');
CREATE INDEX report_export_expiry ON report_exports (tenant_id, campus_id, resource_id, expires_at)
  WHERE status IN ('READY','CLAIMED');

-- This is a private acceptance receipt. Neither sink inherits actor or grant identifiers.
CREATE TABLE interaction_receipts (
  tenant_id text NOT NULL,
  campus_id text NOT NULL,
  resource_id text NOT NULL,
  event_id text NOT NULL,
  actor_id text NOT NULL,
  audience_role text NOT NULL,
  grant_id text NOT NULL,
  grant_version bigint NOT NULL CHECK (grant_version >= 0),
  shift_id text CHECK (shift_id <> ''),
  request_digest bytea NOT NULL CHECK (octet_length(request_digest) = 32),
  accepted_at timestamptz NOT NULL DEFAULT now(),
  version bigint NOT NULL DEFAULT 1 CHECK (version = 1),
  PRIMARY KEY (tenant_id, campus_id, resource_id, event_id)
);
CREATE INDEX interaction_expiry ON interaction_receipts (tenant_id, campus_id, resource_id, accepted_at);

-- Bounded service identities own projection progress. Raw analytics stay in the approved sinks.
CREATE TABLE reporting_projections (
  tenant_id text NOT NULL,
  campus_id text NOT NULL,
  resource_id text NOT NULL,
  source text NOT NULL,
  subject_id text NOT NULL,
  last_event_id text NOT NULL,
  entity_version bigint NOT NULL CHECK (entity_version >= 0),
  state text NOT NULL CHECK (state IN ('APPLIED','GAP','QUARANTINED')),
  updated_at timestamptz NOT NULL DEFAULT now(),
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (tenant_id, campus_id, resource_id, source, subject_id)
);
CREATE INDEX projection_recovery ON reporting_projections (tenant_id, campus_id, resource_id, updated_at)
  WHERE state <> 'APPLIED';

CREATE TABLE analytics_checkpoints (
  tenant_id text NOT NULL,
  campus_id text NOT NULL,
  resource_id text NOT NULL,
  source text NOT NULL,
  sink text NOT NULL CHECK (sink IN ('native-bigquery','rmz-consumer')),
  window_start timestamptz NOT NULL,
  window_end timestamptz NOT NULL,
  expected_unique bigint NOT NULL CHECK (expected_unique >= 0),
  matched_unique bigint NOT NULL CHECK (matched_unique BETWEEN 0 AND expected_unique),
  unexpected_unique bigint NOT NULL CHECK (unexpected_unique >= 0),
  duplicates bigint NOT NULL CHECK (duplicates >= 0),
  conflicts bigint NOT NULL CHECK (conflicts >= 0),
  checked_at timestamptz NOT NULL DEFAULT now(),
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (tenant_id, campus_id, resource_id, source, sink, window_start),
  CHECK (window_end > window_start)
);
CREATE INDEX analytics_reconcile ON analytics_checkpoints (tenant_id, campus_id, resource_id, sink, checked_at)
  WHERE expected_unique <> matched_unique OR unexpected_unique > 0 OR conflicts > 0;

-- Reporting snapshots are immutable. Only the scoped projection job may append a revision.
ALTER TABLE report_snapshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE report_snapshots FORCE ROW LEVEL SECURITY;
CREATE POLICY snapshot_scope ON report_snapshots FOR SELECT
  USING (tenant_id = nullif(current_setting('app.tenant_id', true),'')
    AND campus_id = nullif(current_setting('app.campus_id', true),'')
    AND resource_id = nullif(current_setting('app.resource_id', true),'')
    AND audience_role = nullif(current_setting('app.role', true),'')
    AND nullif(current_setting('app.grant_id', true),'') IS NOT NULL
    AND nullif(current_setting('app.grant_version', true),'') ~ '^[0-9]+$'
    AND nullif(current_setting('app.actor_id', true),'') IS NOT NULL);
CREATE POLICY snapshot_append ON report_snapshots FOR INSERT
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true),'')
    AND campus_id = nullif(current_setting('app.campus_id', true),'')
    AND resource_id = nullif(current_setting('app.resource_id', true),'')
    AND nullif(current_setting('app.role', true),'') = 'reporting-worker'
    AND nullif(current_setting('app.grant_id', true),'') IS NOT NULL
    AND nullif(current_setting('app.grant_version', true),'') ~ '^[0-9]+$'
    AND nullif(current_setting('app.actor_id', true),'') IS NOT NULL);

-- For the remaining policies PostgreSQL applies the same predicate to USING and WITH CHECK.
ALTER TABLE report_exports ENABLE ROW LEVEL SECURITY;
ALTER TABLE report_exports FORCE ROW LEVEL SECURITY;
CREATE POLICY export_scope ON report_exports
  USING (tenant_id = nullif(current_setting('app.tenant_id', true),'')
    AND campus_id = nullif(current_setting('app.campus_id', true),'')
    AND resource_id = nullif(current_setting('app.resource_id', true),'')
    AND audience_role = nullif(current_setting('app.role', true),'')
    AND actor_id = nullif(current_setting('app.actor_id', true),'')
    AND grant_id = nullif(current_setting('app.grant_id', true),'')
    AND grant_version::text = nullif(current_setting('app.grant_version', true),'')
    AND shift_id IS NOT DISTINCT FROM nullif(current_setting('app.shift_id', true),''));

ALTER TABLE interaction_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE interaction_receipts FORCE ROW LEVEL SECURITY;
CREATE POLICY receipt_scope ON interaction_receipts
  USING (tenant_id = nullif(current_setting('app.tenant_id', true),'')
    AND campus_id = nullif(current_setting('app.campus_id', true),'')
    AND resource_id = nullif(current_setting('app.resource_id', true),'')
    AND audience_role = nullif(current_setting('app.role', true),'')
    AND actor_id = nullif(current_setting('app.actor_id', true),'')
    AND grant_id = nullif(current_setting('app.grant_id', true),'')
    AND grant_version::text = nullif(current_setting('app.grant_version', true),'')
    AND shift_id IS NOT DISTINCT FROM nullif(current_setting('app.shift_id', true),''));

ALTER TABLE reporting_projections ENABLE ROW LEVEL SECURITY;
ALTER TABLE reporting_projections FORCE ROW LEVEL SECURITY;
CREATE POLICY projection_scope ON reporting_projections
  USING (tenant_id = nullif(current_setting('app.tenant_id', true),'')
    AND campus_id = nullif(current_setting('app.campus_id', true),'')
    AND resource_id = nullif(current_setting('app.resource_id', true),'')
    AND nullif(current_setting('app.role', true),'') = 'reporting-worker'
    AND nullif(current_setting('app.grant_id', true),'') IS NOT NULL
    AND nullif(current_setting('app.grant_version', true),'') ~ '^[0-9]+$'
    AND nullif(current_setting('app.actor_id', true),'') IS NOT NULL);

ALTER TABLE analytics_checkpoints ENABLE ROW LEVEL SECURITY;
ALTER TABLE analytics_checkpoints FORCE ROW LEVEL SECURITY;
CREATE POLICY checkpoint_scope ON analytics_checkpoints
  USING (tenant_id = nullif(current_setting('app.tenant_id', true),'')
    AND campus_id = nullif(current_setting('app.campus_id', true),'')
    AND resource_id = nullif(current_setting('app.resource_id', true),'')
    AND nullif(current_setting('app.role', true),'') = 'reporting-worker'
    AND nullif(current_setting('app.grant_id', true),'') IS NOT NULL
    AND nullif(current_setting('app.grant_version', true),'') ~ '^[0-9]+$'
    AND nullif(current_setting('app.actor_id', true),'') IS NOT NULL);

REVOKE ALL ON report_snapshots, report_exports, interaction_receipts, reporting_projections, analytics_checkpoints FROM PUBLIC;
