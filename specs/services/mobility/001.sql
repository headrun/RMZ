-- Private Mobility database, PostgreSQL 16. The migration runner owns the transaction.
-- resource_id identifies one facility. All references to other services are opaque.
CREATE TABLE mobility_vehicles (
  tenant_id text NOT NULL, campus_id text NOT NULL, resource_id text NOT NULL,
  id text NOT NULL, owner_id text NOT NULL, grant_id text NOT NULL, plate_ref text NOT NULL,
  verified_at timestamptz NOT NULL, revoked_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (tenant_id, campus_id, resource_id, id),
  UNIQUE (tenant_id, campus_id, resource_id, id, owner_id)
);
CREATE UNIQUE INDEX mobility_active_plate ON mobility_vehicles
  (tenant_id, campus_id, resource_id, plate_ref) WHERE revoked_at IS NULL;
CREATE INDEX mobility_grant ON mobility_vehicles (tenant_id, campus_id, grant_id) WHERE revoked_at IS NULL;

CREATE TABLE parking_allocations (
  tenant_id text NOT NULL, campus_id text NOT NULL, resource_id text NOT NULL,
  ceiling integer NOT NULL CHECK (ceiling >= 0),
  fixed_quota integer NOT NULL CHECK (fixed_quota >= 0),
  flexible_quota integer NOT NULL CHECK (flexible_quota >= 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (tenant_id, campus_id, resource_id),
  UNIQUE (tenant_id, campus_id, resource_id, fixed_quota, flexible_quota),
  CHECK (fixed_quota::bigint + flexible_quota <= ceiling)
);

-- Each enabled bay occupies one numbered position within its quota. A quota
-- reduction cascades to these checks and fails until surplus bays are removed.
CREATE TABLE parking_bays (
  tenant_id text NOT NULL, campus_id text NOT NULL, resource_id text NOT NULL,
  id text NOT NULL, level_id text NOT NULL,
  pool text NOT NULL CHECK (pool IN ('FIXED', 'FLEXIBLE')),
  position integer NOT NULL, fixed_vehicle_id text,
  fixed_quota integer NOT NULL, flexible_quota integer NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (tenant_id, campus_id, resource_id, id),
  UNIQUE (campus_id, id),
  UNIQUE (tenant_id, campus_id, resource_id, pool, position) DEFERRABLE INITIALLY IMMEDIATE,
  UNIQUE (tenant_id, campus_id, resource_id, id, pool),
  UNIQUE (tenant_id, campus_id, resource_id, id, fixed_vehicle_id),
  UNIQUE (tenant_id, campus_id, resource_id, fixed_vehicle_id),
  FOREIGN KEY (tenant_id, campus_id, resource_id, fixed_quota, flexible_quota)
    REFERENCES parking_allocations (tenant_id, campus_id, resource_id, fixed_quota, flexible_quota) ON UPDATE CASCADE,
  FOREIGN KEY (tenant_id, campus_id, resource_id, fixed_vehicle_id)
    REFERENCES mobility_vehicles (tenant_id, campus_id, resource_id, id),
  CHECK (pool = 'FIXED' OR fixed_vehicle_id IS NULL),
  CHECK (position BETWEEN 1 AND CASE pool WHEN 'FIXED' THEN fixed_quota ELSE flexible_quota END)
);
CREATE INDEX parking_by_level ON parking_bays (tenant_id, campus_id, resource_id, level_id, pool);

-- Payments owns attempts, redemption, ledger, receipts and any compensations.
-- This projection retains one obligation and one versioned price per source.
CREATE TABLE mobility_charges (
  tenant_id text NOT NULL, campus_id text NOT NULL, resource_id text NOT NULL,
  source_type text NOT NULL CHECK (source_type IN ('PARKING', 'EV')),
  source_id text NOT NULL, owner_id text NOT NULL, obligation_id text NOT NULL UNIQUE,
  payer text NOT NULL CHECK (payer IN ('EMPLOYEE', 'VISITOR', 'HOST')),
  payer_ref text NOT NULL, terms_id text NOT NULL,
  state text NOT NULL DEFAULT 'UNPRICED' CHECK (state IN
    ('UNPRICED','PENDING','UNPAID','REQUESTED','ESCALATED','SETTLED','REVIEW','REVERSED')),
  fee_paise bigint, benefit_paise bigint, cash_paise bigint,
  attempt_id text, recovery_id text UNIQUE, escalation_id text UNIQUE, receipt_id text UNIQUE,
  updated_at timestamptz NOT NULL DEFAULT now(),
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (tenant_id, campus_id, resource_id, source_type, source_id),
  UNIQUE (tenant_id, campus_id, resource_id, source_type, source_id, owner_id),
  CHECK (source_type = 'PARKING' OR payer = 'EMPLOYEE'),
  CHECK (CASE WHEN state = 'UNPRICED' THEN num_nonnulls(fee_paise, benefit_paise, cash_paise) = 0
              ELSE num_nonnulls(fee_paise, benefit_paise, cash_paise) = 3
                AND fee_paise BETWEEN 0 AND 9007199254740991 AND benefit_paise BETWEEN 0 AND fee_paise
                AND cash_paise = fee_paise - benefit_paise END),
  CHECK (state <> 'SETTLED' OR receipt_id IS NOT NULL),
  CHECK (state NOT IN ('REQUESTED','ESCALATED') OR recovery_id IS NOT NULL),
  CHECK (state <> 'ESCALATED' OR escalation_id IS NOT NULL)
);
CREATE INDEX mobility_unresolved ON mobility_charges (tenant_id, campus_id, resource_id, state, updated_at)
  WHERE state IN ('PENDING','UNPAID','REQUESTED','ESCALATED','REVIEW');

CREATE TABLE parking_sessions (
  tenant_id text NOT NULL, campus_id text NOT NULL, resource_id text NOT NULL,
  id text NOT NULL, owner_id text NOT NULL, vehicle_id text NOT NULL, grant_id text NOT NULL,
  source_type text GENERATED ALWAYS AS ('PARKING'::text) STORED,
  bay_id text NOT NULL, level_id text NOT NULL, pool text NOT NULL CHECK (pool IN ('FIXED','FLEXIBLE')),
  entry_method text NOT NULL CHECK (entry_method IN ('FASTAG','PLATE','CAMPUS_PASS')),
  entry_ref text NOT NULL, entered_at timestamptz NOT NULL,
  state text NOT NULL DEFAULT 'PARKED' CHECK (state IN ('PARKED','EXIT_REQUESTED','EXIT_AUTHORISED','EXITED')),
  exit_ref text, authorised_at timestamptz, exited_at timestamptz,
  release_settlement text CHECK (release_settlement IN ('SETTLED','PENDING')),
  exception_actor_id text, exception_shift_id text,
  exception_reason text CHECK (exception_reason IN ('PENDING_CONFIRMATION','PROVIDER_TIMEOUT')),
  mode text NOT NULL CHECK (mode IN ('SELF','VALET')),
  custodian_id text, custodian_shift_id text, requested_at timestamptz, returned_at timestamptz,
  handover_id text UNIQUE, incoming_id text, incoming_shift_id text,
  -- Retain bay history after departure without blocking a later reassignment.
  active_pool text GENERATED ALWAYS AS (CASE WHEN exited_at IS NULL THEN pool END) STORED,
  fixed_vehicle_id text GENERATED ALWAYS AS (CASE WHEN exited_at IS NULL AND pool = 'FIXED' THEN vehicle_id END) STORED,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (tenant_id, campus_id, resource_id, id),
  UNIQUE (campus_id, entry_ref), UNIQUE (campus_id, exit_ref),
  FOREIGN KEY (tenant_id, campus_id, resource_id, vehicle_id, owner_id)
    REFERENCES mobility_vehicles (tenant_id, campus_id, resource_id, id, owner_id),
  FOREIGN KEY (tenant_id, campus_id, resource_id, source_type, id, owner_id)
    REFERENCES mobility_charges (tenant_id, campus_id, resource_id, source_type, source_id, owner_id),
  FOREIGN KEY (tenant_id, campus_id, resource_id, bay_id, active_pool)
    REFERENCES parking_bays (tenant_id, campus_id, resource_id, id, pool),
  FOREIGN KEY (tenant_id, campus_id, resource_id, bay_id, fixed_vehicle_id)
    REFERENCES parking_bays (tenant_id, campus_id, resource_id, id, fixed_vehicle_id),
  CHECK ((state = 'PARKED') = (exit_ref IS NULL)),
  CHECK ((state IN ('EXIT_AUTHORISED','EXITED')) = (authorised_at IS NOT NULL)),
  CHECK ((state = 'EXITED') = (exited_at IS NOT NULL)),
  CHECK (authorised_at >= entered_at AND exited_at >= authorised_at),
  CHECK ((authorised_at IS NULL) = (release_settlement IS NULL)),
  CHECK (CASE WHEN release_settlement = 'PENDING'
    THEN num_nonnulls(exception_actor_id, exception_shift_id, exception_reason) = 3
    ELSE num_nonnulls(exception_actor_id, exception_shift_id, exception_reason) = 0 END),
  CHECK (CASE WHEN mode = 'SELF'
    THEN num_nonnulls(custodian_id, custodian_shift_id, requested_at, returned_at, handover_id) = 0
    ELSE custodian_id IS NOT NULL AND custodian_shift_id IS NOT NULL
      AND (state = 'PARKED' OR returned_at IS NOT NULL) END),
  CHECK (requested_at >= entered_at AND (returned_at IS NULL OR
    (requested_at IS NOT NULL AND returned_at >= requested_at AND handover_id IS NULL))),
  CHECK (num_nonnulls(handover_id, incoming_id, incoming_shift_id) IN (0,3)),
  CHECK (incoming_id <> custodian_id)
);
CREATE UNIQUE INDEX parking_occupied_bay ON parking_sessions (campus_id, bay_id) WHERE exited_at IS NULL;
CREATE UNIQUE INDEX parking_active_vehicle ON parking_sessions (campus_id, vehicle_id) WHERE exited_at IS NULL;
CREATE INDEX parking_owner ON parking_sessions (tenant_id, campus_id, resource_id, owner_id, entered_at DESC);
CREATE INDEX valet_queue ON parking_sessions (tenant_id, campus_id, resource_id, requested_at)
  WHERE requested_at IS NOT NULL AND returned_at IS NULL;

-- Keep a keyed verifier out of every customer projection. Consume at handback.
CREATE TABLE valet_challenges (
  tenant_id text NOT NULL, campus_id text NOT NULL, resource_id text NOT NULL,
  session_id text NOT NULL, challenge_id text NOT NULL UNIQUE,
  pin_mac bytea NOT NULL CHECK (octet_length(pin_mac) >= 32),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  expires_at timestamptz NOT NULL, version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (tenant_id, campus_id, resource_id, session_id),
  FOREIGN KEY (tenant_id, campus_id, resource_id, session_id)
    REFERENCES parking_sessions (tenant_id, campus_id, resource_id, id)
);

-- Slot IDs are canonical, campus-wide keys from the non-overlapping operator schedule.
CREATE TABLE ev_reservations (
  tenant_id text NOT NULL, campus_id text NOT NULL, resource_id text NOT NULL,
  id text NOT NULL, owner_id text NOT NULL, vehicle_id text NOT NULL, grant_id text NOT NULL,
  source_type text GENERATED ALWAYS AS ('EV'::text) STORED,
  slot_id text NOT NULL, slot_version bigint NOT NULL CHECK (slot_version >= 0),
  charger_id text NOT NULL, tariff_id text NOT NULL, provider_id text NOT NULL, hold_ref text NOT NULL,
  starts_at timestamptz NOT NULL, ends_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), hold_expires_at timestamptz NOT NULL, confirmed_at timestamptz,
  state text NOT NULL CHECK (state IN ('HELD','CONFIRMING','CONFIRMED','CHARGING','INTERRUPTED',
    'COMPLETED','CANCELLING','EXPIRED','CANCELLED','REVIEW')),
  provider_session_id text, meter_id text, start_wh bigint, latest_wh bigint, measured_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (tenant_id, campus_id, resource_id, id),
  UNIQUE (campus_id, provider_id, hold_ref),
  UNIQUE (campus_id, provider_id, provider_session_id),
  FOREIGN KEY (tenant_id, campus_id, resource_id, vehicle_id, owner_id)
    REFERENCES mobility_vehicles (tenant_id, campus_id, resource_id, id, owner_id),
  FOREIGN KEY (tenant_id, campus_id, resource_id, source_type, id, owner_id)
    REFERENCES mobility_charges (tenant_id, campus_id, resource_id, source_type, source_id, owner_id),
  CHECK (starts_at < ends_at AND created_at < hold_expires_at AND hold_expires_at <= ends_at),
  CHECK (confirmed_at >= created_at AND confirmed_at < hold_expires_at),
  CHECK (state NOT IN ('HELD','CONFIRMING','EXPIRED') OR confirmed_at IS NULL),
  CHECK (state NOT IN ('CONFIRMED','CHARGING','INTERRUPTED','COMPLETED') OR confirmed_at IS NOT NULL),
  CHECK (num_nonnulls(provider_session_id, meter_id, start_wh, latest_wh, measured_at) IN (0,5)),
  CHECK (state NOT IN ('CHARGING','INTERRUPTED','COMPLETED') OR measured_at IS NOT NULL),
  CHECK (measured_at IS NULL OR (confirmed_at IS NOT NULL AND measured_at >= confirmed_at
    AND start_wh >= 0 AND latest_wh BETWEEN start_wh AND 9007199254740991))
);
CREATE UNIQUE INDEX ev_claim ON ev_reservations (campus_id, slot_id) WHERE state NOT IN ('CANCELLED','EXPIRED');
CREATE INDEX ev_expiry ON ev_reservations (tenant_id, campus_id, resource_id, hold_expires_at)
  WHERE state IN ('HELD','CONFIRMING');
CREATE INDEX ev_owner ON ev_reservations (tenant_id, campus_id, resource_id, owner_id, starts_at DESC);

-- Combine the mandatory boundary with a positive role policy. No PUBLIC privileges.
DO $migration$
DECLARE
  tab text;
  boundary text := $scope$
    tenant_id = nullif(current_setting('app.tenant_id', true),'')
    AND campus_id = nullif(current_setting('app.campus_id', true),'')
    AND resource_id = nullif(current_setting('app.resource_id', true),'')
    AND nullif(current_setting('app.actor_id', true),'') IS NOT NULL
    AND (current_setting('app.role', true) NOT IN ('parking','valet')
      OR nullif(current_setting('app.shift_id', true),'') IS NOT NULL)
  $scope$;
BEGIN
  FOREACH tab IN ARRAY ARRAY['mobility_vehicles','parking_allocations','parking_bays','mobility_charges',
    'parking_sessions','valet_challenges','ev_reservations']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', tab);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', tab);
    EXECUTE format('CREATE POLICY boundary ON %I AS RESTRICTIVE USING (%s) WITH CHECK (%s)', tab, boundary, boundary);
    EXECUTE format('CREATE POLICY worker ON %I USING (current_setting(''app.role'', true) = ''mobility-worker'')', tab);
  END LOOP;
END
$migration$;

CREATE POLICY allocation_read ON parking_allocations FOR SELECT USING
  (current_setting('app.role', true) IN ('parking','valet','tenant-admin','site-admin'));
CREATE POLICY allocation_admin ON parking_allocations FOR UPDATE USING
  (current_setting('app.role', true) IN ('tenant-admin','site-admin'));
CREATE POLICY bays_read ON parking_bays FOR SELECT USING
  (current_setting('app.role', true) IN ('parking','valet'));
CREATE POLICY bays_admin ON parking_bays USING
  (current_setting('app.role', true) IN ('tenant-admin','site-admin'));
CREATE POLICY vehicle_read ON mobility_vehicles FOR SELECT USING
  (current_setting('app.role', true) IN ('parking','valet') OR
   (current_setting('app.role', true) IN ('employee','visitor') AND owner_id = current_setting('app.actor_id', true)));
CREATE POLICY charge_read ON mobility_charges FOR SELECT USING
  (current_setting('app.role', true) IN ('parking','valet') OR
   (current_setting('app.role', true) IN ('employee','visitor') AND owner_id = current_setting('app.actor_id', true)));
CREATE POLICY parking_read ON parking_sessions FOR SELECT USING
  (current_setting('app.role', true) = 'parking' OR
   (current_setting('app.role', true) = 'valet' AND mode = 'VALET' AND returned_at IS NULL) OR
   (current_setting('app.role', true) IN ('employee','visitor') AND owner_id = current_setting('app.actor_id', true)));
CREATE POLICY valet_verification ON valet_challenges FOR SELECT USING (
  current_setting('app.role', true) = 'valet' AND EXISTS (
    SELECT 1 FROM parking_sessions s
    WHERE (s.tenant_id, s.campus_id, s.resource_id, s.id) =
          (valet_challenges.tenant_id, valet_challenges.campus_id, valet_challenges.resource_id, valet_challenges.session_id)
      AND s.custodian_id = current_setting('app.actor_id', true)
      AND s.custodian_shift_id = current_setting('app.shift_id', true)
      AND s.handover_id IS NULL AND s.requested_at IS NOT NULL AND s.returned_at IS NULL
  )
);
CREATE POLICY ev_read ON ev_reservations FOR SELECT USING
  (current_setting('app.role', true) = 'parking' OR
   (current_setting('app.role', true) = 'employee' AND owner_id = current_setting('app.actor_id', true)));
