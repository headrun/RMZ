-- PostgreSQL 16, Events only. Common audit, replay, inbox and outbox are supplied separately.
CREATE TABLE event_organisers (
  tenant_id text NOT NULL, campus_id text NOT NULL, organiser_id text NOT NULL,
  version bigint NOT NULL CHECK (version > 0), active boolean NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, campus_id, organiser_id)
);

-- Immutable copies of Finance-approved terms. The full rules remain with Finance.
CREATE TABLE event_terms (
  tenant_id text NOT NULL, campus_id text NOT NULL, organiser_id text NOT NULL,
  terms_id text NOT NULL, version bigint NOT NULL CHECK (version > 0),
  effective_at timestamptz NOT NULL, rules_id text NOT NULL,
  partner_share_bps integer NOT NULL CHECK (partner_share_bps BETWEEN 0 AND 10000),
  due_basis text NOT NULL CHECK (due_basis IN ('FULFILMENT','POST_EVENT')),
  delay_days integer NOT NULL CHECK (delay_days >= 0),
  PRIMARY KEY (tenant_id, campus_id, organiser_id, terms_id, version),
  UNIQUE (tenant_id, campus_id, organiser_id, effective_at),
  FOREIGN KEY (tenant_id, campus_id, organiser_id) REFERENCES event_organisers
);

CREATE TABLE campus_events (
  tenant_id text NOT NULL, campus_id text NOT NULL, organiser_id text NOT NULL,
  event_id text NOT NULL, event_ref text NOT NULL, title text NOT NULL, venue_id text NOT NULL,
  door_ids text[] NOT NULL CHECK (cardinality(door_ids) BETWEEN 1 AND 100
    AND array_position(door_ids, NULL) IS NULL AND array_position(door_ids, '') IS NULL),
  capacity integer NOT NULL CHECK (capacity > 0),
  price_paise bigint NOT NULL CHECK (price_paise BETWEEN 0 AND 9007199254740991),
  sales_open_at timestamptz NOT NULL, sales_close_at timestamptz NOT NULL,
  admission_opens_at timestamptz NOT NULL, admission_closes_at timestamptz NOT NULL,
  starts_at timestamptz NOT NULL, ends_at timestamptz NOT NULL,
  version bigint NOT NULL DEFAULT 1, cancelled_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, campus_id, event_id),
  UNIQUE (tenant_id, campus_id, organiser_id, event_ref),
  UNIQUE (tenant_id, campus_id, organiser_id, event_id),
  FOREIGN KEY (tenant_id, campus_id, organiser_id) REFERENCES event_organisers,
  CHECK (char_length(title) BETWEEN 1 AND 160 AND length(btrim(title)) > 0),
  CHECK (sales_open_at < sales_close_at AND sales_close_at <= admission_closes_at),
  CHECK (starts_at < ends_at AND admission_opens_at < admission_closes_at AND admission_closes_at <= ends_at),
  CHECK ((version = 1 AND cancelled_at IS NULL) OR (version = 2 AND cancelled_at IS NOT NULL))
);
CREATE INDEX events_catalogue ON campus_events (tenant_id, campus_id, starts_at, event_id)
  WHERE cancelled_at IS NULL;

-- One row owns the hold, ticket and admission. A seat number is an internal capacity slot.
CREATE TABLE event_registrations (
  tenant_id text NOT NULL, campus_id text NOT NULL, organiser_id text NOT NULL,
  registration_id text NOT NULL, event_id text NOT NULL, person_id text NOT NULL,
  employment_id text NOT NULL, grant_id text NOT NULL, grant_version bigint NOT NULL CHECK (grant_version >= 0),
  seat integer NOT NULL CHECK (seat > 0), price_paise bigint NOT NULL CHECK (price_paise >= 0),
  booked_at timestamptz NOT NULL DEFAULT clock_timestamp(), hold_until timestamptz NOT NULL,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  state text NOT NULL CHECK (state IN ('HELD','CONFIRMED','CANCELLED','EXPIRED','ADMITTED')),
  funding text NOT NULL CHECK (funding IN ('PENDING','CONFIRMED','RELEASED','REVERSAL_PENDING','PARTIAL','REVERSED')),
  obligation_id text, terms_id text, terms_version bigint, confirmed_at timestamptz,
  scan_id text, validation_id text, door_id text, operator_id text, shift_id text, admitted_at timestamptz,
  PRIMARY KEY (tenant_id, campus_id, registration_id),
  FOREIGN KEY (tenant_id, campus_id, organiser_id, event_id) REFERENCES campus_events (tenant_id, campus_id, organiser_id, event_id),
  FOREIGN KEY (tenant_id, campus_id, organiser_id, terms_id, terms_version) REFERENCES event_terms,
  UNIQUE (tenant_id, campus_id, obligation_id),
  UNIQUE (tenant_id, campus_id, scan_id),
  UNIQUE (tenant_id, campus_id, validation_id),
  CHECK (booked_at < hold_until AND booked_at <= confirmed_at AND confirmed_at < hold_until),
  CHECK (funding IN ('PENDING','RELEASED') OR obligation_id IS NOT NULL),
  CHECK ((terms_id IS NULL) = (terms_version IS NULL) AND (terms_id IS NULL) = (confirmed_at IS NULL)),
  CHECK (CASE state
    WHEN 'HELD' THEN confirmed_at IS NULL AND funding = 'PENDING'
    WHEN 'CONFIRMED' THEN confirmed_at IS NOT NULL AND funding = 'CONFIRMED'
    WHEN 'ADMITTED' THEN confirmed_at IS NOT NULL AND funding IN ('CONFIRMED','REVERSAL_PENDING','PARTIAL','REVERSED')
    ELSE funding <> 'CONFIRMED' END),
  CHECK (num_nonnulls(scan_id, validation_id, door_id, operator_id, shift_id, admitted_at)
    = CASE WHEN state = 'ADMITTED' THEN 6 ELSE 0 END)
);
CREATE UNIQUE INDEX event_one_person ON event_registrations (tenant_id, campus_id, event_id, person_id)
  WHERE state IN ('HELD','CONFIRMED','ADMITTED');
CREATE UNIQUE INDEX event_one_seat ON event_registrations (tenant_id, campus_id, event_id, seat)
  WHERE state IN ('HELD','CONFIRMED','ADMITTED');
CREATE INDEX event_expiry ON event_registrations (tenant_id, campus_id, organiser_id, hold_until)
  WHERE state = 'HELD';
CREATE INDEX event_sales ON event_registrations (tenant_id, campus_id, organiser_id, event_id, booked_at, registration_id);
CREATE INDEX event_departure ON event_registrations (tenant_id, campus_id, person_id, employment_id, grant_id)
  WHERE state IN ('HELD','CONFIRMED');
CREATE INDEX event_history ON event_registrations (tenant_id, campus_id, person_id, employment_id, booked_at, registration_id);

-- Lock the event before the registration in every transaction. Runtime uses the same
-- lock order before calling UPDATE. SHARE interlocks with event cancellation.
CREATE FUNCTION guard_event_registration() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  e campus_events%ROWTYPE;
  t timestamptz;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.version IS DISTINCT FROM OLD.version + 1 OR
       (NEW.tenant_id, NEW.campus_id, NEW.organiser_id, NEW.registration_id, NEW.event_id,
        NEW.person_id, NEW.employment_id, NEW.grant_id, NEW.grant_version, NEW.seat, NEW.price_paise, NEW.booked_at, NEW.hold_until)
       IS DISTINCT FROM
       (OLD.tenant_id, OLD.campus_id, OLD.organiser_id, OLD.registration_id, OLD.event_id,
        OLD.person_id, OLD.employment_id, OLD.grant_id, OLD.grant_version, OLD.seat, OLD.price_paise, OLD.booked_at, OLD.hold_until)
       OR (OLD.obligation_id IS NOT NULL AND NEW.obligation_id IS DISTINCT FROM OLD.obligation_id)
       OR (OLD.funding = 'REVERSED' AND NEW.funding <> 'REVERSED')
       OR (OLD.funding = 'PARTIAL' AND NEW.funding NOT IN ('PARTIAL','REVERSED'))
       OR (NEW.state <> 'CONFIRMED' AND (NEW.terms_id, NEW.terms_version, NEW.confirmed_at)
           IS DISTINCT FROM (OLD.terms_id, OLD.terms_version, OLD.confirmed_at))
       OR (OLD.state = 'ADMITTED' AND (NEW.scan_id, NEW.validation_id, NEW.door_id, NEW.operator_id, NEW.shift_id, NEW.admitted_at)
           IS DISTINCT FROM (OLD.scan_id, OLD.validation_id, OLD.door_id, OLD.operator_id, OLD.shift_id, OLD.admitted_at))
       OR NOT (CASE OLD.state
         WHEN 'HELD' THEN NEW.state IN ('HELD','CONFIRMED','CANCELLED','EXPIRED')
         WHEN 'CONFIRMED' THEN NEW.state IN ('ADMITTED','CANCELLED')
         ELSE NEW.state = OLD.state AND NEW.funding <> 'CONFIRMED' END) THEN
      RAISE EXCEPTION 'invalid ticket change' USING ERRCODE = '23514';
    END IF;
    IF NEW.state = OLD.state OR NEW.state = 'CANCELLED' THEN RETURN NEW; END IF;
    IF NEW.state = 'EXPIRED' THEN
      IF clock_timestamp() < OLD.hold_until THEN
        RAISE EXCEPTION 'hold has not expired' USING ERRCODE = '23514';
      END IF;
      RETURN NEW;
    END IF;
  ELSIF NEW.version <> 1 OR NEW.state <> 'HELD' THEN
    RAISE EXCEPTION 'hold required' USING ERRCODE = '23514';
  END IF;

  SELECT * INTO STRICT e FROM campus_events
    WHERE (tenant_id, campus_id, organiser_id, event_id)
      = (NEW.tenant_id, NEW.campus_id, NEW.organiser_id, NEW.event_id) FOR SHARE;
  t := clock_timestamp();
  IF e.cancelled_at IS NOT NULL OR NEW.seat > e.capacity OR NEW.price_paise <> e.price_paise THEN
    RAISE EXCEPTION 'event or seat unavailable' USING ERRCODE = '23514';
  END IF;
  IF NEW.state = 'ADMITTED' THEN
    IF t < e.admission_opens_at OR t >= e.admission_closes_at OR NOT (NEW.door_id = ANY(e.door_ids))
       OR NEW.funding <> 'CONFIRMED'
       OR NEW.operator_id IS DISTINCT FROM nullif(current_setting('app.actor_id', true),'')
       OR NEW.shift_id IS DISTINCT FROM nullif(current_setting('app.shift_id', true),'') THEN
      RAISE EXCEPTION 'admission denied' USING ERRCODE = '23514';
    END IF;
    NEW.admitted_at := t;
  ELSE
    IF t < e.sales_open_at OR t >= NEW.hold_until OR NEW.hold_until > e.sales_close_at THEN
      RAISE EXCEPTION 'outside sale or hold window' USING ERRCODE = '23514';
    END IF;
    IF NEW.state = 'CONFIRMED' THEN NEW.confirmed_at := t; ELSE NEW.booked_at := t; END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER event_ticket_transition BEFORE INSERT OR UPDATE ON event_registrations
  FOR EACH ROW EXECUTE FUNCTION guard_event_registration();
REVOKE ALL ON FUNCTION guard_event_registration() FROM PUBLIC;

-- Restrictive ALL policies also check new rows. Only the scoped Events command
-- handler writes. It retains the initiating actor and shift for admission.
DO $$
DECLARE
  tab text;
BEGIN
  FOREACH tab IN ARRAY ARRAY['event_organisers','event_terms','campus_events','event_registrations'] LOOP
    EXECUTE format('REVOKE ALL ON %I FROM PUBLIC', tab);
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', tab);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', tab);
    EXECUTE format($p$CREATE POLICY event_scope ON %I AS RESTRICTIVE FOR ALL USING (
      tenant_id = nullif(current_setting('app.tenant_id', true),'')
      AND campus_id = nullif(current_setting('app.campus_id', true),'')
      AND nullif(current_setting('app.actor_id', true),'') IS NOT NULL
      AND nullif(current_setting('app.resource_id', true),'') IS NOT NULL
      AND nullif(current_setting('app.grant_id', true),'') IS NOT NULL
      AND nullif(current_setting('app.grant_version', true),'') ~ '^[0-9]+$'
    )$p$, tab);
    EXECUTE format($p$CREATE POLICY event_owner_read ON %I FOR SELECT USING (
      nullif(current_setting('app.role', true),'') IN ('organiser','events-worker')
      AND organiser_id = nullif(current_setting('app.resource_id', true),'')
    )$p$, tab);
    EXECUTE format($p$CREATE POLICY event_write ON %I FOR INSERT WITH CHECK (
      nullif(current_setting('app.role', true),'') = 'events-worker'
      AND organiser_id = nullif(current_setting('app.resource_id', true),'')
    )$p$, tab);
    IF tab <> 'event_terms' THEN
      EXECUTE format($p$CREATE POLICY event_change ON %I FOR UPDATE USING (
        nullif(current_setting('app.role', true),'') = 'events-worker'
        AND organiser_id = nullif(current_setting('app.resource_id', true),'')
      )$p$, tab);
    END IF;
  END LOOP;
END;
$$;
CREATE POLICY catalogue_read ON campus_events FOR SELECT USING (
  cancelled_at IS NULL AND (
    nullif(current_setting('app.role', true),'') = 'employee'
    OR (nullif(current_setting('app.role', true),'') = 'lobby-manager'
      AND event_id = nullif(current_setting('app.resource_id', true),'')
      AND nullif(current_setting('app.shift_id', true),'') IS NOT NULL)
  )
);
CREATE POLICY event_admin_read ON campus_events FOR SELECT USING (
  nullif(current_setting('app.role', true),'') IN ('content','finance')
  AND organiser_id = nullif(current_setting('app.resource_id', true),'')
);
CREATE POLICY finance_terms ON event_terms FOR SELECT USING (
  nullif(current_setting('app.role', true),'') = 'finance'
  AND organiser_id = nullif(current_setting('app.resource_id', true),'')
);
CREATE POLICY finance_sales ON event_registrations FOR SELECT USING (
  nullif(current_setting('app.role', true),'') = 'finance'
  AND organiser_id = nullif(current_setting('app.resource_id', true),'')
);
CREATE POLICY event_cancel_once ON campus_events AS RESTRICTIVE FOR UPDATE
  USING (cancelled_at IS NULL) WITH CHECK (cancelled_at IS NOT NULL);
CREATE POLICY own_registration ON event_registrations FOR SELECT USING (
  nullif(current_setting('app.role', true),'') = 'employee'
  AND person_id = nullif(current_setting('app.actor_id', true),'')
  AND employment_id = nullif(current_setting('app.resource_id', true),'')
);
