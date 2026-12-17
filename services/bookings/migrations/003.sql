-- Apply before admitting a cohort. Backfill pre-existing rows under the migration
-- procedure with their verified owner and employment records before enabling writes.
ALTER TABLE booking_slots
  ADD COLUMN physical_capacity integer NOT NULL,
  ADD COLUMN proof_valid boolean NOT NULL,
  ADD CHECK (physical_capacity >= first_unit::bigint + tenant_quota - 1),
  ADD CHECK (availability = 'PAUSED' OR proof_valid),
  ADD CHECK (kind NOT IN ('COURT','MEETING_ROOM','SHOWER','LOCKER') OR physical_capacity = 1),
  ADD EXCLUDE USING gist (campus_id WITH =, resource_id WITH =, physical_capacity WITH <>),
  ADD EXCLUDE USING gist (campus_id WITH =, resource_id WITH =, kind WITH <>);

ALTER TABLE booking_reservations
  ADD COLUMN employment_id text NOT NULL CHECK (employment_id <> ''),
  ADD COLUMN legacy_revision bigint CHECK (legacy_revision BETWEEN 1 AND 9007199254740991),
  ADD CHECK ((owner = 'LEGACY') = (legacy_revision IS NOT NULL));

-- Principals may be rehired. Bind each public employee transaction to the
-- employment resolved by the identity writer, including legacy reservations.
CREATE POLICY reservation_employment ON booking_reservations AS RESTRICTIVE FOR ALL USING (
  current_setting('app.role', true) <> 'employee'
  OR employment_id = nullif(current_setting('app.booking_employment_id', true),'')
);
-- Inventory workers need only the projection below, never members or obligations.
CREATE POLICY reservation_no_inventory ON booking_reservations AS RESTRICTIVE FOR ALL USING (
  current_setting('app.role', true) <> 'booking-inventory'
);

-- Read availability without granting employees access to another member's reservation.
-- The original claim constraint is authoritative. A failed projection aborts the same statement.
CREATE TABLE booking_occupied_units (
  tenant_id text NOT NULL,
  campus_id text NOT NULL,
  tower_id text NOT NULL,
  slot_id text NOT NULL,
  unit_ordinal integer NOT NULL CHECK (unit_ordinal > 0),
  PRIMARY KEY (tenant_id, campus_id, slot_id, unit_ordinal),
  FOREIGN KEY (tenant_id, campus_id, slot_id) REFERENCES booking_slots (tenant_id, campus_id, slot_id)
);
REVOKE ALL ON booking_occupied_units FROM PUBLIC;
ALTER TABLE booking_occupied_units ENABLE ROW LEVEL SECURITY;
ALTER TABLE booking_occupied_units FORCE ROW LEVEL SECURITY;
CREATE POLICY occupied_scope ON booking_occupied_units AS RESTRICTIVE FOR ALL USING (
  tenant_id = nullif(current_setting('app.tenant_id', true),'')
  AND campus_id = nullif(current_setting('app.campus_id', true),'')
  AND tower_id = nullif(current_setting('app.resource_id', true),'')
  AND nullif(current_setting('app.actor_id', true),'') IS NOT NULL
  AND current_setting('app.role', true) IN ('employee','booking-inventory','booking-recovery','site-admin')
  AND EXISTS (
    SELECT FROM booking_slots s
    WHERE s.tenant_id = booking_occupied_units.tenant_id AND s.campus_id = booking_occupied_units.campus_id
      AND s.tower_id = booking_occupied_units.tower_id AND s.slot_id = booking_occupied_units.slot_id
      AND s.owner = 'PLATFORM'
  )
);
CREATE POLICY occupied_read ON booking_occupied_units FOR SELECT USING (true);
CREATE POLICY occupied_claim ON booking_occupied_units FOR INSERT WITH CHECK (pg_trigger_depth() > 0);
CREATE POLICY occupied_release ON booking_occupied_units FOR DELETE USING (pg_trigger_depth() > 0);

CREATE FUNCTION project_booking_claim() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO public.booking_occupied_units(tenant_id,campus_id,tower_id,slot_id,unit_ordinal)
      VALUES (NEW.tenant_id,NEW.campus_id,NEW.tower_id,NEW.slot_id,NEW.unit_ordinal);
  ELSIF OLD.state IN ('HELD','CONFIRMED') AND NEW.state NOT IN ('HELD','CONFIRMED') THEN
    DELETE FROM public.booking_occupied_units
      WHERE tenant_id=OLD.tenant_id AND campus_id=OLD.campus_id AND tower_id=OLD.tower_id
        AND slot_id=OLD.slot_id AND unit_ordinal=OLD.unit_ordinal;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'missing booking allocation' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NULL;
END;
$$;
CREATE TRIGGER project_claim AFTER INSERT OR UPDATE ON booking_reservations
  FOR EACH ROW WHEN (NEW.owner = 'PLATFORM') EXECUTE FUNCTION project_booking_claim();
REVOKE ALL ON FUNCTION project_booking_claim() FROM PUBLIC;

GRANT SELECT, INSERT, UPDATE (availability, verified_until, version) ON booking_slots TO rmz_runtime;
GRANT SELECT, INSERT, UPDATE (state, obligation_id, recovery, reason, legacy_verified_at,
  legacy_case_id, legacy_revision, version) ON booking_reservations TO rmz_runtime;
GRANT SELECT, INSERT, DELETE ON booking_occupied_units TO rmz_runtime;
