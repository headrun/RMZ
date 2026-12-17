-- Private PostgreSQL 16 database. Apply atomically with the common tables.
CREATE TABLE campus_passes (
  tenant_id text NOT NULL,
  campus_id text NOT NULL,
  pass_id text NOT NULL,
  holder_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (tenant_id, campus_id, pass_id),
  UNIQUE (tenant_id, campus_id, pass_id, holder_id),
  CHECK (revoked_at IS NULL OR revoked_at >= created_at)
);
CREATE UNIQUE INDEX active_holder ON campus_passes (tenant_id, campus_id, holder_id) WHERE revoked_at IS NULL;

CREATE TABLE campus_credentials (
  tenant_id text NOT NULL,
  campus_id text NOT NULL,
  credential_id text NOT NULL,
  pass_id text NOT NULL,
  holder_resource_id text NOT NULL CHECK (holder_resource_id <> ''),
  issuance_id text NOT NULL,
  medium text NOT NULL CHECK (medium IN ('ROTATING_QR','NFC','APPLE_WALLET','GOOGLE_WALLET')),
  proof_digest bytea NOT NULL CHECK (octet_length(proof_digest) = 32),
  issued_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL CHECK (expires_at > issued_at),
  revoked_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (tenant_id, campus_id, credential_id),
  UNIQUE (tenant_id, campus_id, pass_id, issuance_id),
  UNIQUE (tenant_id, campus_id, proof_digest),
  FOREIGN KEY (tenant_id, campus_id, pass_id) REFERENCES campus_passes
);

-- Only an authorised scan can carry a validation through to a physical crossing.
-- Persist the scoped live grant, visit member or preapproval version used at decision.
CREATE TABLE pass_validations (
  tenant_id text NOT NULL,
  campus_id text NOT NULL,
  validation_id text NOT NULL,
  reader_id text NOT NULL,
  scan_id text NOT NULL,
  actor_id text NOT NULL,
  shift_id text,
  purpose text NOT NULL CHECK (purpose IN ('PARKING','GATE','TURNSTILE','RECEPTION','VERIFY_ONLY','EVENT')),
  decision text NOT NULL CHECK (decision IN ('ALLOWED','DENIED','EXPIRED','UNVERIFIED')),
  kind text CHECK (kind IN ('EMPLOYEE','VISITOR','CAB','COURIER')),
  pass_id text,
  holder_id text,
  -- The holder's authenticated employment or visit scope, separate from the reader.
  holder_resource_id text CHECK (holder_resource_id <> ''),
  entitlement_id text,
  entitlement_version bigint CHECK (entitlement_version >= 0),
  decided_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz,
  passage_id text,
  direction text CHECK (direction IN ('IN','OUT')),
  occurred_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (tenant_id, campus_id, validation_id),
  UNIQUE (tenant_id, campus_id, reader_id, scan_id),
  UNIQUE (tenant_id, campus_id, passage_id),
  FOREIGN KEY (tenant_id, campus_id, pass_id, holder_id) REFERENCES campus_passes (tenant_id, campus_id, pass_id, holder_id),
  CHECK ((decision = 'ALLOWED' AND kind IS NOT NULL AND pass_id IS NOT NULL AND holder_id IS NOT NULL
          AND holder_resource_id IS NOT NULL
          AND entitlement_id IS NOT NULL AND entitlement_version IS NOT NULL AND expires_at IS NOT NULL AND expires_at > decided_at)
      OR (decision <> 'ALLOWED' AND kind IS NULL AND pass_id IS NULL AND holder_id IS NULL
          AND holder_resource_id IS NULL
          AND entitlement_id IS NULL AND entitlement_version IS NULL AND expires_at IS NULL)),
  CHECK ((passage_id IS NULL AND direction IS NULL AND occurred_at IS NULL)
      OR (passage_id IS NOT NULL AND direction IS NOT NULL AND occurred_at IS NOT NULL
          AND decision = 'ALLOWED' AND purpose NOT IN ('VERIFY_ONLY','EVENT')
          AND occurred_at >= decided_at AND occurred_at < expires_at))
);
CREATE INDEX my_entries ON pass_validations (tenant_id, campus_id, holder_id, holder_resource_id, occurred_at DESC, passage_id)
  WHERE passage_id IS NOT NULL;
CREATE INDEX gate_exceptions ON pass_validations (tenant_id, campus_id, reader_id, decided_at DESC, scan_id)
  WHERE decision <> 'ALLOWED';

CREATE TABLE safety_incidents (
  tenant_id text NOT NULL,
  campus_id text NOT NULL,
  incident_id text NOT NULL,
  team_id text NOT NULL,
  reporter_id text NOT NULL,
  reporter_role text NOT NULL CHECK (reporter_role IN ('employee','visitor')),
  reporter_resource_id text NOT NULL CHECK (reporter_resource_id <> ''),
  signal_id text NOT NULL,
  state text NOT NULL CHECK (state IN ('OPEN','ACKNOWLEDGED','ON_SCENE','CLOSED')),
  opened_at timestamptz NOT NULL DEFAULT now(),
  encrypted_location bytea,
  observed_at timestamptz,
  escalation_level integer NOT NULL DEFAULT 0 CHECK (escalation_level >= 0),
  escalate_at timestamptz,
  assigned_actor_id text,
  assigned_shift_id text,
  offered_actor_id text,
  offered_shift_id text,
  acknowledged_at timestamptz,
  arrived_at timestamptz,
  closed_at timestamptz,
  outcome text CHECK (outcome IN ('RESOLVED','REFERRED','FALSE_ALARM')),
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (tenant_id, campus_id, incident_id),
  UNIQUE (tenant_id, campus_id, reporter_id, reporter_role, reporter_resource_id, signal_id),
  CHECK ((encrypted_location IS NULL) = (observed_at IS NULL)),
  CHECK ((offered_actor_id IS NULL) = (offered_shift_id IS NULL)),
  CHECK ((assigned_actor_id IS NULL) = (assigned_shift_id IS NULL)),
  CHECK ((state = 'OPEN') = (assigned_actor_id IS NULL)),
  CHECK ((state = 'OPEN') = (acknowledged_at IS NULL)),
  CHECK (acknowledged_at >= opened_at AND arrived_at >= acknowledged_at),
  CHECK ((state = 'ON_SCENE' AND arrived_at IS NOT NULL) OR state = 'CLOSED' OR
         (state IN ('OPEN','ACKNOWLEDGED') AND arrived_at IS NULL)),
  CHECK ((state = 'CLOSED') = (closed_at IS NOT NULL)),
  CHECK ((state = 'CLOSED') = (outcome IS NOT NULL)),
  CHECK ((state = 'CLOSED') = (escalate_at IS NULL)),
  CHECK (closed_at IS NULL OR (offered_actor_id IS NULL AND closed_at >= coalesce(arrived_at, acknowledged_at)))
);
CREATE INDEX unanswered_incidents ON safety_incidents (tenant_id, campus_id, escalate_at) WHERE state <> 'CLOSED';
CREATE INDEX team_incidents ON safety_incidents (tenant_id, campus_id, team_id, opened_at DESC, incident_id);
CREATE INDEX own_incidents ON safety_incidents (tenant_id, campus_id, reporter_id, reporter_role, reporter_resource_id, opened_at DESC)
  WHERE state <> 'CLOSED';

CREATE TABLE incident_history (
  tenant_id text NOT NULL,
  campus_id text NOT NULL,
  incident_id text NOT NULL,
  version bigint NOT NULL CHECK (version > 0),
  action text NOT NULL CHECK (action IN ('OPENED','LOCATED','OFFERED','ACCEPTED','ESCALATED','ARRIVED','CLOSED')),
  actor_id text NOT NULL,
  duty_id text,
  recorded_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, campus_id, incident_id, version),
  FOREIGN KEY (tenant_id, campus_id, incident_id) REFERENCES safety_incidents
);

-- Private per-recipient intent. No location, message body or contact data.
CREATE TABLE incident_dispatch (
  tenant_id text NOT NULL,
  campus_id text NOT NULL,
  incident_id text NOT NULL,
  version bigint NOT NULL,
  intent_id text NOT NULL,
  target_actor_id text NOT NULL,
  target_shift_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  withdrawn_at timestamptz,
  PRIMARY KEY (tenant_id, campus_id, intent_id),
  UNIQUE (tenant_id, campus_id, incident_id, version, target_actor_id, target_shift_id),
  FOREIGN KEY (tenant_id, campus_id, incident_id, version) REFERENCES incident_history
);
CREATE INDEX active_dispatch ON incident_dispatch (tenant_id, campus_id, target_actor_id, target_shift_id)
  WHERE withdrawn_at IS NULL;

CREATE TABLE patrol_rounds (
  tenant_id text NOT NULL,
  campus_id text NOT NULL,
  round_id text NOT NULL,
  team_id text NOT NULL,
  actor_id text NOT NULL,
  shift_id text NOT NULL,
  starts_at timestamptz NOT NULL,
  due_at timestamptz NOT NULL CHECK (due_at > starts_at),
  completed_at timestamptz CHECK (completed_at >= starts_at),
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (tenant_id, campus_id, round_id)
);
CREATE INDEX duty_rounds ON patrol_rounds (tenant_id, campus_id, team_id, due_at, round_id);
CREATE TABLE patrol_checkpoints (
  tenant_id text NOT NULL,
  campus_id text NOT NULL,
  round_id text NOT NULL,
  checkpoint_id text NOT NULL,
  proof_id text,
  recorded_at timestamptz,
  recorded_by text,
  recorded_shift_id text,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (tenant_id, campus_id, round_id, checkpoint_id),
  UNIQUE (tenant_id, campus_id, proof_id),
  FOREIGN KEY (tenant_id, campus_id, round_id) REFERENCES patrol_rounds,
  CHECK (num_nonnulls(proof_id, recorded_at, recorded_by, recorded_shift_id) IN (0, 4))
);

-- One authorised tenant partition at a time, including the initiating partition.
CREATE TABLE emergency_broadcasts (
  tenant_id text NOT NULL,
  campus_id text NOT NULL,
  broadcast_id text NOT NULL,
  campaign_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('DRILL','EMERGENCY')),
  template_id text NOT NULL,
  template_version bigint NOT NULL CHECK (template_version >= 0),
  state text NOT NULL CHECK (state IN ('QUEUED','DISPATCHING','RECONCILING','COMPLETE','PARTIAL_FAILURE')),
  issued_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL CHECK (expires_at > issued_at),
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (tenant_id, campus_id, broadcast_id),
  UNIQUE (tenant_id, campus_id, campaign_id)
);
CREATE TABLE broadcast_targets (
  tenant_id text NOT NULL,
  campus_id text NOT NULL,
  broadcast_id text NOT NULL,
  target_id text NOT NULL,
  intent_id text NOT NULL,
  cohort text NOT NULL CHECK (cohort IN ('PILOT','LEGACY','ACTIVE_VISITOR')),
  receipt text NOT NULL CHECK (receipt IN ('PENDING','DELIVERED','FAILED')),
  updated_at timestamptz NOT NULL DEFAULT now(),
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (tenant_id, campus_id, broadcast_id, target_id),
  UNIQUE (tenant_id, campus_id, intent_id),
  FOREIGN KEY (tenant_id, campus_id, broadcast_id) REFERENCES emergency_broadcasts
);
CREATE INDEX recipient_alerts ON broadcast_targets (tenant_id, campus_id, target_id, broadcast_id);

-- Restrictive scope AND a permissive policy below are both required. FOR ALL
-- inherits USING for WITH CHECK. Empty settings after transaction reuse deny.
DO $scope$
DECLARE relation text;
BEGIN
  FOREACH relation IN ARRAY ARRAY[
    'campus_passes','campus_credentials','pass_validations','safety_incidents','incident_history',
    'incident_dispatch','patrol_rounds','patrol_checkpoints','emergency_broadcasts','broadcast_targets'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', relation);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', relation);
    EXECUTE format($policy$
      CREATE POLICY required_scope ON %I AS RESTRICTIVE FOR ALL USING (
        tenant_id = nullif(current_setting('app.tenant_id', true),'')
        AND campus_id = nullif(current_setting('app.campus_id', true),'')
        AND nullif(current_setting('app.actor_id', true),'') IS NOT NULL
        AND nullif(current_setting('app.resource_id', true),'') IS NOT NULL
        AND nullif(current_setting('app.role', true),'') IS NOT NULL
        AND (current_setting('app.role', true) NOT IN ('guard','supervisor','reception','parking')
             OR nullif(current_setting('app.shift_id', true),'') IS NOT NULL)
      )$policy$, relation);
  END LOOP;
END
$scope$;

-- The internal writer is bound to exactly one verified pass, reader, incident,
-- patrol round or broadcast. Recipient lookups are read-only.
CREATE POLICY manage_pass ON campus_passes FOR ALL USING (
  current_setting('app.role', true) = 'access-worker' AND pass_id = current_setting('app.resource_id', true));
CREATE POLICY resolve_holder ON campus_passes FOR SELECT USING (
  current_setting('app.role', true) = 'access-worker' AND holder_id = current_setting('app.resource_id', true)
  AND revoked_at IS NULL);
CREATE POLICY manage_credentials ON campus_credentials FOR ALL USING (
  current_setting('app.role', true) = 'access-worker' AND pass_id = current_setting('app.resource_id', true));
CREATE POLICY manage_reader ON pass_validations FOR ALL USING (
  current_setting('app.role', true) = 'access-worker' AND reader_id = current_setting('app.resource_id', true));
CREATE POLICY gate_exceptions ON pass_validations FOR SELECT USING (
  current_setting('app.role', true) = 'guard' AND reader_id = current_setting('app.resource_id', true)
  AND decision <> 'ALLOWED');
CREATE POLICY own_entries ON pass_validations FOR SELECT USING (
  current_setting('app.role', true) IN ('employee','visitor') AND passage_id IS NOT NULL
  AND kind = upper(current_setting('app.role', true))
  AND holder_id = current_setting('app.actor_id', true)
  AND holder_resource_id = current_setting('app.resource_id', true));

CREATE POLICY manage_incident ON safety_incidents FOR ALL USING (
  current_setting('app.role', true) = 'access-worker' AND incident_id = current_setting('app.resource_id', true));
CREATE POLICY incident_detail ON safety_incidents FOR SELECT USING (
  (reporter_role = current_setting('app.role', true) AND reporter_id = current_setting('app.actor_id', true)
    AND reporter_resource_id = current_setting('app.resource_id', true))
  OR (team_id = current_setting('app.resource_id', true) AND (
    current_setting('app.role', true) = 'supervisor'
    OR (current_setting('app.role', true) = 'guard' AND assigned_actor_id = current_setting('app.actor_id', true)
      AND assigned_shift_id = current_setting('app.shift_id', true)))));
CREATE POLICY append_history ON incident_history FOR INSERT WITH CHECK (
  current_setting('app.role', true) = 'access-worker' AND incident_id = current_setting('app.resource_id', true));
CREATE POLICY read_history ON incident_history FOR SELECT USING (
  EXISTS (SELECT FROM safety_incidents i WHERE (i.tenant_id,i.campus_id,i.incident_id) =
    (incident_history.tenant_id,incident_history.campus_id,incident_history.incident_id)));
CREATE POLICY manage_dispatch ON incident_dispatch FOR ALL USING (
  current_setting('app.role', true) = 'access-worker' AND incident_id = current_setting('app.resource_id', true));
CREATE POLICY active_alerts ON incident_dispatch FOR SELECT USING (
  current_setting('app.role', true) = 'access-worker' AND target_actor_id = current_setting('app.resource_id', true)
  AND target_shift_id = nullif(current_setting('app.shift_id', true),'') AND withdrawn_at IS NULL);

CREATE POLICY manage_round ON patrol_rounds FOR ALL USING (
  current_setting('app.role', true) = 'access-worker' AND round_id = current_setting('app.resource_id', true));
CREATE POLICY read_round ON patrol_rounds FOR SELECT USING (
  team_id = current_setting('app.resource_id', true) AND (current_setting('app.role', true) = 'supervisor'
    OR (current_setting('app.role', true) = 'guard' AND actor_id = current_setting('app.actor_id', true)
      AND shift_id = current_setting('app.shift_id', true))));
CREATE POLICY manage_checkpoint ON patrol_checkpoints FOR ALL USING (
  current_setting('app.role', true) = 'access-worker' AND round_id = current_setting('app.resource_id', true));
CREATE POLICY read_checkpoint ON patrol_checkpoints FOR SELECT USING (
  EXISTS (SELECT FROM patrol_rounds r WHERE (r.tenant_id,r.campus_id,r.round_id) =
    (patrol_checkpoints.tenant_id,patrol_checkpoints.campus_id,patrol_checkpoints.round_id)));

CREATE POLICY manage_broadcast ON emergency_broadcasts FOR ALL USING (
  current_setting('app.role', true) = 'access-worker' AND broadcast_id = current_setting('app.resource_id', true));
CREATE POLICY broadcast_summary ON emergency_broadcasts FOR SELECT USING (
  current_setting('app.role', true) IN ('site-admin','supervisor') AND campus_id = current_setting('app.resource_id', true));
CREATE POLICY manage_targets ON broadcast_targets FOR ALL USING (
  current_setting('app.role', true) = 'access-worker' AND broadcast_id = current_setting('app.resource_id', true));
CREATE POLICY resolve_recipient ON broadcast_targets FOR SELECT USING (
  current_setting('app.role', true) = 'access-worker' AND target_id = current_setting('app.resource_id', true));
