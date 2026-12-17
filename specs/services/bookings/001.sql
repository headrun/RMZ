-- PostgreSQL 16, private Bookings database. Apply in one migration transaction.
CREATE EXTENSION IF NOT EXISTS btree_gist;

-- One immutable physical slice per owner and tenant. Numbering is campus-wide per resource.
CREATE TABLE booking_slots (
  tenant_id text NOT NULL,
  campus_id text NOT NULL,
  tower_id text NOT NULL,
  slot_id text NOT NULL,
  resource_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('COURT','MEETING_ROOM','GYM','SHARED_SPACE','CLASS','SHOWER','LOCKER')),
  label text NOT NULL CHECK (length(label) BETWEEN 1 AND 100),
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  first_unit integer NOT NULL CHECK (first_unit > 0),
  tenant_quota integer NOT NULL CHECK (tenant_quota > 0),
  owner text NOT NULL CHECK (owner IN ('PLATFORM','LEGACY')),
  allocation text NOT NULL CHECK (allocation IN ('DEDICATED','SYNCED','LEGACY')),
  evidence_id text NOT NULL CHECK (evidence_id <> ''),
  verified_until timestamptz NOT NULL,
  availability text NOT NULL DEFAULT 'PAUSED' CHECK (availability IN ('PAUSED','PUBLISHED')),
  price_paise bigint CHECK (price_paise BETWEEN 0 AND 9007199254740991),
  version bigint NOT NULL DEFAULT 1 CHECK (version BETWEEN 1 AND 9007199254740991),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, campus_id, slot_id),
  UNIQUE (tenant_id, campus_id, tower_id, slot_id, owner, tenant_quota),
  CHECK (tenant_id <> '' AND campus_id <> '' AND tower_id <> '' AND slot_id <> '' AND resource_id <> ''),
  CHECK (isfinite(starts_at) AND isfinite(ends_at) AND starts_at < ends_at AND isfinite(verified_until)),
  CHECK (kind NOT IN ('COURT','MEETING_ROOM','SHOWER','LOCKER') OR (first_unit = 1 AND tenant_quota = 1)),
  CHECK ((owner = 'LEGACY') = (allocation = 'LEGACY')),
  CHECK ((owner = 'PLATFORM') = (price_paise IS NOT NULL)),
  CHECK (owner = 'PLATFORM' OR availability = 'PAUSED'),
  -- Deliberately omit tenant, tower and owner. Two writers cannot partition the same unit twice.
  EXCLUDE USING gist (
    campus_id WITH =, resource_id WITH =,
    tstzrange(starts_at, ends_at, '[)') WITH &&,
    int8range(first_unit::bigint, first_unit::bigint + tenant_quota, '[)') WITH &&
  )
);
CREATE INDEX booking_availability ON booking_slots (tenant_id, campus_id, tower_id, starts_at, slot_id);

-- The hold and the booking share a single immutable business key and one occupancy claim.
CREATE TABLE booking_reservations (
  tenant_id text NOT NULL,
  campus_id text NOT NULL,
  tower_id text NOT NULL,
  booking_id text NOT NULL CHECK (booking_id <> ''),
  member_id text NOT NULL CHECK (member_id <> ''),
  grant_id text CHECK (grant_id <> ''),
  grant_version bigint CHECK (grant_version BETWEEN 0 AND 9007199254740991),
  slot_id text NOT NULL,
  owner text NOT NULL,
  tenant_quota integer NOT NULL,
  unit_ordinal integer NOT NULL CHECK (unit_ordinal BETWEEN 1 AND tenant_quota),
  state text NOT NULL CHECK (state IN ('HELD','CONFIRMED','EXPIRED','RELEASED','CANCELLED','FULFILLED')),
  expires_at timestamptz,
  obligation_id text CHECK (obligation_id <> ''),
  recovery text NOT NULL DEFAULT 'NONE_DUE' CHECK (recovery IN ('NONE_DUE','PENDING','REVERSED','UNDER_REVIEW')),
  reason text CHECK (reason IN ('TIMEOUT','REVOKED','LOST_INVENTORY','DECLINED','CANCELLED','OFFBOARDED')),
  legacy_ref text CHECK (legacy_ref <> ''),
  legacy_verified_at timestamptz,
  legacy_case_id text CHECK (legacy_case_id <> ''),
  version bigint NOT NULL DEFAULT 1 CHECK (version BETWEEN 1 AND 9007199254740991),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, campus_id, booking_id),
  FOREIGN KEY (tenant_id, campus_id, tower_id, slot_id, owner, tenant_quota)
    REFERENCES booking_slots (tenant_id, campus_id, tower_id, slot_id, owner, tenant_quota),
  UNIQUE (tenant_id, campus_id, obligation_id),
  UNIQUE (tenant_id, campus_id, legacy_ref),
  UNIQUE (tenant_id, campus_id, legacy_case_id),
  CHECK ((state IN ('EXPIRED','RELEASED','CANCELLED')) = (reason IS NOT NULL)),
  CHECK (state <> 'EXPIRED' OR reason = 'TIMEOUT'),
  CHECK (recovery = 'NONE_DUE' OR state IN ('EXPIRED','RELEASED','CANCELLED')),
  CHECK (
    (owner = 'PLATFORM' AND grant_id IS NOT NULL AND grant_version IS NOT NULL
      AND expires_at IS NOT NULL AND expires_at > created_at AND isfinite(expires_at)
      AND legacy_ref IS NULL AND legacy_verified_at IS NULL AND legacy_case_id IS NULL
      AND (state NOT IN ('CONFIRMED','FULFILLED') OR obligation_id IS NOT NULL))
    OR
    (owner = 'LEGACY' AND state IN ('CONFIRMED','FULFILLED','CANCELLED')
      AND legacy_ref IS NOT NULL AND legacy_verified_at IS NOT NULL
      AND grant_id IS NULL AND grant_version IS NULL AND expires_at IS NULL
      AND obligation_id IS NULL AND recovery = 'NONE_DUE')
  )
);
CREATE UNIQUE INDEX booking_one_claim ON booking_reservations (tenant_id, campus_id, slot_id, unit_ordinal)
  WHERE state IN ('HELD','CONFIRMED');
CREATE UNIQUE INDEX booking_one_member ON booking_reservations (tenant_id, campus_id, slot_id, member_id)
  WHERE state IN ('HELD','CONFIRMED') AND owner = 'PLATFORM';
CREATE INDEX booking_member ON booking_reservations (tenant_id, campus_id, tower_id, member_id, booking_id);
CREATE INDEX booking_expiry ON booking_reservations (tenant_id, campus_id, tower_id, expires_at)
  WHERE state = 'HELD';
CREATE INDEX booking_duty ON booking_reservations (tenant_id, campus_id, tower_id, slot_id)
  WHERE state = 'CONFIRMED';
CREATE INDEX booking_recovery ON booking_reservations (tenant_id, campus_id, tower_id, updated_at)
  WHERE recovery IN ('PENDING','UNDER_REVIEW') OR legacy_case_id IS NOT NULL;

ALTER TABLE booking_slots ENABLE ROW LEVEL SECURITY;
ALTER TABLE booking_slots FORCE ROW LEVEL SECURITY;
ALTER TABLE booking_reservations ENABLE ROW LEVEL SECURITY;
ALTER TABLE booking_reservations FORCE ROW LEVEL SECURITY;

-- Restrictive ALL policies apply to both old and proposed rows, including UPDATE.
CREATE POLICY slot_scope ON booking_slots AS RESTRICTIVE FOR ALL USING (
  tenant_id = nullif(current_setting('app.tenant_id', true),'')
  AND campus_id = nullif(current_setting('app.campus_id', true),'')
  AND tower_id = nullif(current_setting('app.resource_id', true),'')
  AND nullif(current_setting('app.actor_id', true),'') IS NOT NULL
  AND CASE nullif(current_setting('app.role', true),'')
    WHEN 'employee' THEN true
    WHEN 'lobby-manager' THEN nullif(current_setting('app.shift_id', true),'') IS NOT NULL
    WHEN 'site-admin' THEN owner = 'PLATFORM' AND kind IN ('COURT','MEETING_ROOM','GYM','SHARED_SPACE')
    WHEN 'booking-inventory' THEN true
    WHEN 'booking-legacy' THEN owner = 'LEGACY'
    WHEN 'booking-recovery' THEN owner = 'PLATFORM'
    ELSE false
  END
);
CREATE POLICY slot_read ON booking_slots FOR SELECT USING (true);
CREATE POLICY slot_provision ON booking_slots FOR INSERT WITH CHECK (
  current_setting('app.role', true) = 'booking-inventory' AND availability = 'PAUSED' AND version = 1
);
-- PostgreSQL uses UPDATE policies for SELECT FOR SHARE as well. The trigger limits actual changes.
CREATE POLICY slot_lock ON booking_slots FOR UPDATE USING (
  owner = 'PLATFORM' AND current_setting('app.role', true) IN ('employee','booking-inventory','booking-recovery','site-admin')
) WITH CHECK (current_setting('app.role', true) IN ('booking-inventory','site-admin'));

CREATE POLICY reservation_scope ON booking_reservations AS RESTRICTIVE FOR ALL USING (
  tenant_id = nullif(current_setting('app.tenant_id', true),'')
  AND campus_id = nullif(current_setting('app.campus_id', true),'')
  AND tower_id = nullif(current_setting('app.resource_id', true),'')
  AND nullif(current_setting('app.actor_id', true),'') IS NOT NULL
  AND CASE nullif(current_setting('app.role', true),'')
    WHEN 'employee' THEN member_id = nullif(current_setting('app.actor_id', true),'')
    WHEN 'lobby-manager' THEN state = 'CONFIRMED' AND nullif(current_setting('app.shift_id', true),'') IS NOT NULL
    WHEN 'booking-inventory' THEN owner = 'PLATFORM' AND state IN ('HELD','CONFIRMED')
    WHEN 'booking-legacy' THEN owner = 'LEGACY'
    WHEN 'booking-recovery' THEN owner = 'PLATFORM'
    ELSE false
  END
);
CREATE POLICY reservation_read ON booking_reservations FOR SELECT USING (true);
CREATE POLICY reservation_create ON booking_reservations FOR INSERT WITH CHECK (
  version = 1 AND (
    (current_setting('app.role', true) = 'employee' AND owner = 'PLATFORM'
      AND state = 'HELD' AND obligation_id IS NULL)
    OR (current_setting('app.role', true) = 'booking-legacy' AND owner = 'LEGACY')
  )
);
CREATE POLICY reservation_change ON booking_reservations FOR UPDATE USING (
  (current_setting('app.role', true) = 'employee' AND owner = 'PLATFORM' AND state IN ('HELD','CONFIRMED'))
  OR current_setting('app.role', true) IN ('booking-legacy','booking-recovery')
) WITH CHECK (
  (current_setting('app.role', true) = 'employee' AND owner = 'PLATFORM'
    AND state IN ('CONFIRMED','CANCELLED','EXPIRED'))
  OR current_setting('app.role', true) IN ('booking-legacy','booking-recovery')
);

CREATE FUNCTION guard_booking_slot() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF (to_jsonb(NEW) - ARRAY['availability','evidence_id','verified_until','version','updated_at'])
     IS DISTINCT FROM
     (to_jsonb(OLD) - ARRAY['availability','evidence_id','verified_until','version','updated_at'])
     OR NEW.version <> OLD.version + 1
     OR (current_setting('app.role', true) = 'site-admin'
         AND (NEW.evidence_id, NEW.verified_until) IS DISTINCT FROM (OLD.evidence_id, OLD.verified_until))
     OR (NEW.availability = 'PUBLISHED' AND clock_timestamp() >= least(NEW.starts_at, NEW.verified_until)) THEN
    RAISE EXCEPTION 'invalid slot change' USING ERRCODE = '23514';
  END IF;
  NEW.updated_at := clock_timestamp();
  RETURN NEW;
END;
$$;
CREATE TRIGGER booking_slot_guard BEFORE UPDATE ON booking_slots
  FOR EACH ROW EXECUTE FUNCTION guard_booking_slot();

CREATE FUNCTION guard_booking_reservation() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  deadline timestamptz;
  checked_at timestamptz;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF (NEW.tenant_id, NEW.campus_id, NEW.tower_id, NEW.booking_id, NEW.slot_id, NEW.owner, NEW.tenant_quota,
        NEW.unit_ordinal, NEW.member_id, NEW.grant_id, NEW.grant_version, NEW.created_at, NEW.expires_at, NEW.legacy_ref)
       IS DISTINCT FROM
       (OLD.tenant_id, OLD.campus_id, OLD.tower_id, OLD.booking_id, OLD.slot_id, OLD.owner, OLD.tenant_quota,
        OLD.unit_ordinal, OLD.member_id, OLD.grant_id, OLD.grant_version, OLD.created_at, OLD.expires_at, OLD.legacy_ref)
       OR NEW.version <> OLD.version + 1
       OR (OLD.obligation_id IS NOT NULL AND OLD.obligation_id IS DISTINCT FROM NEW.obligation_id)
       OR (OLD.legacy_case_id IS NOT NULL AND OLD.legacy_case_id IS DISTINCT FROM NEW.legacy_case_id)
       OR (OLD.recovery = 'REVERSED' AND NEW.recovery <> 'REVERSED')
       OR NEW.legacy_verified_at < OLD.legacy_verified_at
       OR NOT (CASE
         WHEN OLD.state = 'HELD' THEN NEW.state IN ('CONFIRMED','RELEASED','EXPIRED','CANCELLED')
         WHEN OLD.state = 'CONFIRMED' THEN NEW.state IN ('CANCELLED','FULFILLED')
           OR (NEW.owner = 'LEGACY' AND NEW.state = OLD.state)
         ELSE NEW.state = OLD.state AND NEW.reason IS NOT DISTINCT FROM OLD.reason
       END) THEN
      RAISE EXCEPTION 'invalid booking transition' USING ERRCODE = '23514';
    END IF;
  END IF;

  -- Lock live inventory before reading the wall clock. Never reuse transaction-start time.
  IF NEW.owner = 'PLATFORM' AND NEW.state IN ('HELD','CONFIRMED') THEN
    SELECT least(starts_at, verified_until) INTO deadline FROM public.booking_slots
      WHERE tenant_id = NEW.tenant_id AND campus_id = NEW.campus_id AND slot_id = NEW.slot_id
        AND availability = 'PUBLISHED' AND owner = 'PLATFORM' FOR SHARE;
    IF NOT FOUND OR NEW.expires_at > deadline THEN
      RAISE EXCEPTION 'inventory unavailable' USING ERRCODE = '23514';
    END IF;
  END IF;
  checked_at := clock_timestamp();
  IF NEW.owner = 'PLATFORM' AND (
    (NEW.state IN ('HELD','CONFIRMED') AND checked_at >= NEW.expires_at)
    OR (NEW.state = 'EXPIRED' AND checked_at < NEW.expires_at)
    OR (TG_OP = 'UPDATE' AND OLD.state = 'HELD' AND NEW.state <> 'EXPIRED' AND checked_at >= NEW.expires_at)
  ) THEN
    RAISE EXCEPTION 'hold deadline violated' USING ERRCODE = '23514';
  END IF;
  NEW.updated_at := checked_at;
  RETURN NEW;
END;
$$;
CREATE TRIGGER booking_reservation_guard BEFORE INSERT OR UPDATE ON booking_reservations
  FOR EACH ROW EXECUTE FUNCTION guard_booking_reservation();

-- A unique-index wait or delayed transaction can outlive the initial check.
CREATE FUNCTION check_booking_deadline() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF clock_timestamp() >= NEW.expires_at THEN
    RAISE EXCEPTION 'hold expired before commit' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER booking_commit_deadline AFTER INSERT OR UPDATE ON booking_reservations
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  WHEN (NEW.owner = 'PLATFORM' AND NEW.state IN ('HELD','CONFIRMED'))
  EXECUTE FUNCTION check_booking_deadline();

REVOKE ALL ON FUNCTION guard_booking_slot(), guard_booking_reservation(), check_booking_deadline() FROM PUBLIC;
REVOKE ALL ON booking_slots, booking_reservations FROM PUBLIC;
