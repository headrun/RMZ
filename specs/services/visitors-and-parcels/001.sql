-- Private PostgreSQL 16 database. The platform supplies audit, inbox, outbox and idempotency tables.
-- resource_id is the verified tower for visitors or the assigned gate/tower for physical custody.
CREATE TABLE visit_policies (
  tenant_id text NOT NULL, campus_id text NOT NULL, visit_type text NOT NULL,
  version bigint NOT NULL CHECK (version > 0),
  arrival_confirmation_mode text NOT NULL DEFAULT 'RECEPTION_REQUIRED',
  approval_ref text, created_at timestamptz NOT NULL DEFAULT now(), retired_at timestamptz,
  PRIMARY KEY (tenant_id, campus_id, visit_type, version),
  UNIQUE (tenant_id, campus_id, visit_type, version, arrival_confirmation_mode),
  CHECK (arrival_confirmation_mode = 'RECEPTION_REQUIRED' OR
         (arrival_confirmation_mode = 'FIRST_SCAN' AND visit_type = 'DIRECT_ENTRY'
          AND nullif(approval_ref, '') IS NOT NULL)),
  CHECK (retired_at IS NULL OR retired_at >= created_at)
);
CREATE UNIQUE INDEX one_current_visit_policy ON visit_policies (tenant_id, campus_id, visit_type)
  WHERE retired_at IS NULL;

CREATE TABLE visits (
  tenant_id text NOT NULL, campus_id text NOT NULL, resource_id text NOT NULL,
  id text NOT NULL, invitation_id text NOT NULL, host_id text NOT NULL,
  employment_id text NOT NULL, host_grant_id text NOT NULL, visit_type text NOT NULL,
  group_label text CHECK (char_length(group_label) BETWEEN 1 AND 80), meeting_place_id text NOT NULL,
  starts_at timestamptz NOT NULL, ends_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (tenant_id, campus_id, id),
  UNIQUE (tenant_id, campus_id, invitation_id),
  UNIQUE (tenant_id, campus_id, resource_id, id, host_id, visit_type),
  CHECK (ends_at > starts_at)
);
CREATE INDEX visit_agenda ON visits (tenant_id, campus_id, resource_id, starts_at, id);
CREATE INDEX visit_offboarding ON visits (tenant_id, campus_id, employment_id, ends_at);

CREATE TABLE visit_members (
  tenant_id text NOT NULL, campus_id text NOT NULL, resource_id text NOT NULL,
  id text NOT NULL, visit_id text NOT NULL, host_id text NOT NULL, guest_id text NOT NULL,
  visit_type text NOT NULL, policy_version bigint NOT NULL, arrival_confirmation_mode text NOT NULL,
  channel text NOT NULL CHECK (channel IN ('SMS','EMAIL','WHATSAPP')),
  state text NOT NULL CHECK (state IN ('PENDING_APPROVAL','EXPECTED','ARRIVED','CHECKED_OUT','REVOKED')),
  approved_by text, approved_at timestamptz, invitation_intent_id text, entitlement_id text,
  link_digest bytea, link_consumed_at timestamptz, checked_out_at timestamptz, revoked_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0), created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, campus_id, id),
  UNIQUE (tenant_id, campus_id, visit_id, guest_id),
  UNIQUE (tenant_id, campus_id, invitation_intent_id),
  UNIQUE (tenant_id, campus_id, entitlement_id),
  UNIQUE (tenant_id, campus_id, link_digest),
  UNIQUE (tenant_id, campus_id, resource_id, id, guest_id),
  UNIQUE (tenant_id, campus_id, resource_id, id, visit_id, guest_id, host_id, arrival_confirmation_mode),
  FOREIGN KEY (tenant_id, campus_id, resource_id, visit_id, host_id, visit_type)
    REFERENCES visits (tenant_id, campus_id, resource_id, id, host_id, visit_type),
  FOREIGN KEY (tenant_id, campus_id, visit_type, policy_version, arrival_confirmation_mode)
    REFERENCES visit_policies (tenant_id, campus_id, visit_type, version, arrival_confirmation_mode),
  CHECK ((approved_at IS NULL) = (approved_by IS NULL)),
  CHECK (state NOT IN ('EXPECTED','ARRIVED','CHECKED_OUT') OR
         (approved_at IS NOT NULL AND invitation_intent_id IS NOT NULL AND entitlement_id IS NOT NULL)),
  CHECK (state <> 'PENDING_APPROVAL' OR (approved_at IS NULL AND invitation_intent_id IS NULL AND entitlement_id IS NULL)),
  CHECK (link_digest IS NULL OR (octet_length(link_digest) = 32 AND link_consumed_at IS NULL AND state IN ('EXPECTED','ARRIVED'))),
  CHECK (state = 'REVOKED' OR (state = 'CHECKED_OUT') = (checked_out_at IS NOT NULL)),
  CHECK ((state = 'REVOKED') = (revoked_at IS NOT NULL))
);
CREATE INDEX member_lookup ON visit_members (tenant_id, campus_id, guest_id, visit_id);

-- The unique receipt is the source of the single arrival event. Access validates the scan first.
CREATE TABLE visit_arrivals (
  tenant_id text NOT NULL, campus_id text NOT NULL, resource_id text NOT NULL,
  id text NOT NULL, member_id text NOT NULL, visit_id text NOT NULL, guest_id text NOT NULL, host_id text NOT NULL,
  arrival_confirmation_mode text NOT NULL, source text NOT NULL, validation_id text NOT NULL,
  operator_id text NOT NULL, shift_id text NOT NULL, confirmed_at timestamptz NOT NULL DEFAULT now(),
  version bigint NOT NULL CHECK (version > 1),
  PRIMARY KEY (tenant_id, campus_id, id),
  UNIQUE (tenant_id, campus_id, member_id),
  UNIQUE (tenant_id, campus_id, visit_id, guest_id, host_id),
  UNIQUE (tenant_id, campus_id, validation_id),
  FOREIGN KEY (tenant_id, campus_id, resource_id, member_id, visit_id, guest_id, host_id, arrival_confirmation_mode)
    REFERENCES visit_members (tenant_id, campus_id, resource_id, id, visit_id, guest_id, host_id, arrival_confirmation_mode),
  CHECK (source = 'RECEPTION' OR (source = 'DESIGNATED_ENTRY' AND arrival_confirmation_mode = 'FIRST_SCAN'))
);

-- The service locks the member, authorises Access's live validation and inserts the receipt.
-- Fail the whole statement on a terminal state, expired window or stale member version.
CREATE FUNCTION record_visit_arrival() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE visit_members m SET state = 'ARRIVED', version = NEW.version
  FROM visits v
  WHERE (m.tenant_id,m.campus_id,m.id) = (NEW.tenant_id,NEW.campus_id,NEW.member_id)
    AND (v.tenant_id,v.campus_id,v.id) = (m.tenant_id,m.campus_id,m.visit_id)
    AND m.state = 'EXPECTED' AND m.version = NEW.version - 1
    AND NEW.confirmed_at >= v.starts_at AND NEW.confirmed_at < v.ends_at
    AND clock_timestamp() >= v.starts_at AND clock_timestamp() < v.ends_at;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Inactive or stale visit member' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION record_visit_arrival() FROM PUBLIC;
CREATE TRIGGER confirm_visit_arrival AFTER INSERT ON visit_arrivals
  FOR EACH ROW EXECUTE FUNCTION record_visit_arrival();

CREATE FUNCTION guard_visit_member() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.id, NEW.visit_id, NEW.guest_id, NEW.host_id, NEW.visit_type, NEW.policy_version, NEW.arrival_confirmation_mode)
     IS DISTINCT FROM
     (OLD.id, OLD.visit_id, OLD.guest_id, OLD.host_id, OLD.visit_type, OLD.policy_version, OLD.arrival_confirmation_mode)
     OR NEW.version <> OLD.version + 1 OR OLD.state = 'REVOKED'
     OR (OLD.state = 'CHECKED_OUT' AND NEW.state <> 'REVOKED')
     OR (OLD.state = 'ARRIVED' AND NEW.state NOT IN ('ARRIVED','CHECKED_OUT','REVOKED'))
     OR (OLD.state = 'EXPECTED' AND NEW.state = 'PENDING_APPROVAL')
     OR (NEW.state = 'ARRIVED' AND OLD.state <> 'ARRIVED' AND NOT EXISTS (
       SELECT FROM visit_arrivals a WHERE (a.tenant_id,a.campus_id,a.member_id,a.version) =
         (NEW.tenant_id,NEW.campus_id,NEW.id,NEW.version)
     ))
  THEN RAISE EXCEPTION 'Invalid member transition' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION guard_visit_member() FROM PUBLIC;
CREATE TRIGGER check_visit_transition BEFORE UPDATE ON visit_members
  FOR EACH ROW EXECUTE FUNCTION guard_visit_member();

-- Each residual is a single already-open resource. Reauthorise with its owner on every use.
CREATE TABLE visit_outstanding_services (
  tenant_id text NOT NULL, campus_id text NOT NULL, resource_id text NOT NULL,
  member_id text NOT NULL, guest_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('ORDER','PARKING_PAYMENT','RETURN','CLAIM')),
  service_ref text NOT NULL, opened_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL, closed_at timestamptz, version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (tenant_id, campus_id, kind, service_ref),
  FOREIGN KEY (tenant_id, campus_id, resource_id, member_id, guest_id)
    REFERENCES visit_members (tenant_id, campus_id, resource_id, id, guest_id),
  CHECK (expires_at > opened_at AND (closed_at IS NULL OR closed_at >= opened_at))
);
CREATE INDEX open_member_services ON visit_outstanding_services (tenant_id, campus_id, member_id, expires_at)
  WHERE closed_at IS NULL;

CREATE TABLE vehicle_preapprovals (
  tenant_id text NOT NULL, campus_id text NOT NULL, resource_id text NOT NULL, -- gate
  id text NOT NULL, booking_id text NOT NULL, employee_id text NOT NULL, employment_id text NOT NULL,
  grant_id text NOT NULL, kind text NOT NULL CHECK (kind IN ('CAB','COURIER')), subject_ref text NOT NULL,
  starts_at timestamptz NOT NULL, ends_at timestamptz NOT NULL, approved_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz, admitted_at timestamptz, validation_id text, guard_id text, shift_id text,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (tenant_id, campus_id, id),
  UNIQUE (tenant_id, campus_id, booking_id),
  UNIQUE (tenant_id, campus_id, validation_id),
  CHECK (starts_at < ends_at AND approved_at < ends_at),
  CHECK ((admitted_at IS NULL AND num_nonnulls(validation_id, guard_id, shift_id) = 0) OR
         (admitted_at IS NOT NULL AND num_nonnulls(validation_id, guard_id, shift_id) = 3
          AND revoked_at IS NULL AND admitted_at >= greatest(starts_at, approved_at) AND admitted_at < ends_at))
);
CREATE INDEX active_vehicle_permits ON vehicle_preapprovals (tenant_id, campus_id, resource_id, ends_at)
  WHERE admitted_at IS NULL AND revoked_at IS NULL;
CREATE INDEX vehicle_offboarding ON vehicle_preapprovals (tenant_id, campus_id, employment_id, ends_at);

-- A single locked row is the authority for approval, code generation, handover and collection.
-- Historical offers, decisions, challenges and acceptances also go to the shared audit log.
CREATE TABLE parcels (
  tenant_id text NOT NULL, campus_id text NOT NULL, resource_id text NOT NULL,
  id text NOT NULL, consignment_id text NOT NULL, location_id text NOT NULL, recipient_id text NOT NULL,
  created_by text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), received_at timestamptz,
  receipt_intent_id text, custodian_id text, custodian_shift_id text,
  transfer_id text, incoming_id text, incoming_shift_id text,
  decision text NOT NULL DEFAULT 'PENDING' CHECK (decision IN ('PENDING','APPROVED','DECLINED')),
  decided_by text, decided_at timestamptz,
  code_digest bytea, code_intent_id text, code_expires_at timestamptz,
  collection_id text, collected_at timestamptz, collected_by text, collector_id text, proof_id text,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (tenant_id, campus_id, id),
  UNIQUE (tenant_id, campus_id, consignment_id),
  UNIQUE (tenant_id, campus_id, receipt_intent_id),
  UNIQUE (tenant_id, campus_id, transfer_id),
  UNIQUE (tenant_id, campus_id, code_intent_id),
  UNIQUE (tenant_id, campus_id, collection_id),
  UNIQUE (tenant_id, campus_id, proof_id),
  CHECK (num_nonnulls(received_at, receipt_intent_id, custodian_id, custodian_shift_id) IN (0,4)),
  CHECK (received_at IS NULL OR received_at >= created_at),
  CHECK (num_nonnulls(transfer_id, incoming_id, incoming_shift_id) IN (0,3)),
  CHECK (transfer_id IS NULL OR (received_at IS NOT NULL AND incoming_id <> custodian_id AND collected_at IS NULL)),
  CHECK ((decision = 'PENDING' AND decided_at IS NULL AND decided_by IS NULL) OR
         (decision <> 'PENDING' AND received_at IS NOT NULL AND decided_at IS NOT NULL
          AND decided_at >= received_at AND decided_by IS NOT NULL AND decided_by = recipient_id)),
  CHECK ((code_expires_at IS NULL AND code_digest IS NULL AND code_intent_id IS NULL) OR
         (decision = 'APPROVED' AND code_expires_at IS NOT NULL AND code_expires_at > decided_at
          AND code_intent_id IS NOT NULL AND
          ((collected_at IS NULL AND code_digest IS NOT NULL AND octet_length(code_digest) = 32)
           OR (collected_at IS NOT NULL AND code_digest IS NULL)))),
  CHECK (num_nonnulls(collection_id, collected_at, collected_by, collector_id, proof_id) IN (0,5)),
  CHECK (collected_at IS NULL OR
         (decision = 'APPROVED' AND code_expires_at IS NOT NULL AND collected_at >= decided_at
          AND collected_at < code_expires_at AND collected_by = custodian_id AND collector_id = recipient_id))
);
CREATE INDEX parcel_queue ON parcels (tenant_id, campus_id, resource_id, location_id, created_at, id)
  WHERE collected_at IS NULL;
CREATE INDEX parcel_recipient ON parcels (tenant_id, campus_id, recipient_id, created_at, id);

-- Check the previous row too. Approval, handover and proof consumption are distinct writes.
CREATE FUNCTION guard_parcel_transition() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  actor text := nullif(current_setting('app.actor_id', true), '');
  duty text := nullif(current_setting('app.shift_id', true), '');
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.decision <> 'PENDING' OR NEW.transfer_id IS NOT NULL OR NEW.created_by IS DISTINCT FROM actor
       OR (NEW.received_at IS NOT NULL AND (NEW.custodian_id, NEW.custodian_shift_id) IS DISTINCT FROM (actor, duty))
    THEN RAISE EXCEPTION 'Invalid initial custody' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.collected_at IS NOT NULL OR NEW.version <> OLD.version + 1
     OR (NEW.id,NEW.consignment_id,NEW.location_id,NEW.recipient_id,NEW.created_by)
        IS DISTINCT FROM (OLD.id,OLD.consignment_id,OLD.location_id,OLD.recipient_id,OLD.created_by)
     OR (OLD.received_at IS NOT NULL AND NEW.received_at IS DISTINCT FROM OLD.received_at)
     OR (NEW.decision IS DISTINCT FROM OLD.decision AND
         (OLD.received_at IS NULL OR current_setting('app.role', true) <> 'employee' OR actor <> OLD.recipient_id))
     OR (NEW.code_digest IS NOT NULL AND NEW.code_digest IS DISTINCT FROM OLD.code_digest AND
         (OLD.decision <> 'APPROVED' OR current_setting('app.role', true) <> 'employee' OR actor <> OLD.recipient_id))
     OR (NEW.transfer_id IS DISTINCT FROM OLD.transfer_id AND NEW.transfer_id IS NOT NULL AND
         (OLD.transfer_id IS NOT NULL OR (OLD.custodian_id,OLD.custodian_shift_id) IS DISTINCT FROM (actor,duty)))
     OR (OLD.transfer_id IS NOT NULL AND NEW.transfer_id IS NOT NULL AND
         (NEW.incoming_id,NEW.incoming_shift_id) IS DISTINCT FROM (OLD.incoming_id,OLD.incoming_shift_id))
     OR ((NEW.custodian_id,NEW.custodian_shift_id) IS DISTINCT FROM (OLD.custodian_id,OLD.custodian_shift_id) AND
         ((NEW.custodian_id,NEW.custodian_shift_id) IS DISTINCT FROM (actor,duty) OR NEW.transfer_id IS NOT NULL OR
          (OLD.received_at IS NOT NULL AND (OLD.incoming_id,OLD.incoming_shift_id) IS DISTINCT FROM (actor,duty))))
     OR (OLD.transfer_id IS NOT NULL AND NEW.transfer_id IS NULL AND
         (NEW.custodian_id,NEW.custodian_shift_id) IS DISTINCT FROM (OLD.incoming_id,OLD.incoming_shift_id))
     OR (NEW.collected_at IS NOT NULL AND
         (OLD.transfer_id IS NOT NULL OR OLD.code_digest IS NULL OR OLD.decision <> 'APPROVED'
          OR OLD.code_expires_at <= clock_timestamp() OR OLD.code_expires_at IS DISTINCT FROM NEW.code_expires_at
          OR (OLD.custodian_id,OLD.custodian_shift_id) IS DISTINCT FROM (actor,duty)))
  THEN RAISE EXCEPTION 'Invalid parcel transition' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION guard_parcel_transition() FROM PUBLIC;
CREATE TRIGGER check_parcel_transition BEFORE INSERT OR UPDATE ON parcels
  FOR EACH ROW EXECUTE FUNCTION guard_parcel_transition();

-- Enforce tenant, campus and exact operational resource for every role, including jobs.
-- No permissive policy below can override these restrictions. USING also supplies WITH CHECK.
DO $scope$
DECLARE
  target text;
BEGIN
  FOREACH target IN ARRAY ARRAY['visit_policies','visits','visit_members','visit_arrivals',
                                'visit_outstanding_services','vehicle_preapprovals','parcels']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', target);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', target);
    EXECUTE format($policy$
      CREATE POLICY verified_context ON %I AS RESTRICTIVE USING (
        tenant_id = nullif(current_setting('app.tenant_id', true), '')
        AND campus_id = nullif(current_setting('app.campus_id', true), '')
        AND nullif(current_setting('app.actor_id', true), '') IS NOT NULL
        AND nullif(current_setting('app.resource_id', true), '') IS NOT NULL
        AND (current_setting('app.role', true) NOT IN ('guard','reception')
             OR nullif(current_setting('app.shift_id', true), '') IS NOT NULL)
        %s
      )
    $policy$, target, CASE WHEN target = 'visit_policies' THEN ''
                          ELSE 'AND resource_id = nullif(current_setting(''app.resource_id'', true), '''')' END);
  END LOOP;
END
$scope$;

CREATE POLICY read_arrival_rules ON visit_policies FOR SELECT USING (
  current_setting('app.role', true) IN ('employee','tenant-admin','reception','visit-worker')
);
CREATE POLICY scoped_visits ON visits USING (
  current_setting('app.role', true) IN ('tenant-admin','reception','visit-worker')
  OR (current_setting('app.role', true) = 'employee' AND host_id = current_setting('app.actor_id', true))
);
CREATE POLICY scoped_members ON visit_members USING (
  current_setting('app.role', true) IN ('tenant-admin','reception','visit-worker')
  OR (current_setting('app.role', true) = 'employee' AND host_id = current_setting('app.actor_id', true))
);
CREATE POLICY own_member ON visit_members FOR SELECT USING (
  current_setting('app.role', true) = 'visitor' AND guest_id = current_setting('app.actor_id', true)
);
CREATE POLICY own_itinerary ON visits FOR SELECT USING (
  current_setting('app.role', true) = 'visitor' AND EXISTS (
    SELECT FROM visit_members m WHERE m.tenant_id = visits.tenant_id AND m.campus_id = visits.campus_id
      AND m.visit_id = visits.id AND m.state IN ('EXPECTED','ARRIVED')
  )
);
CREATE POLICY read_arrivals ON visit_arrivals FOR SELECT USING (
  current_setting('app.role', true) IN ('reception','tenant-admin','visit-worker')
  OR (current_setting('app.role', true) = 'employee' AND host_id = current_setting('app.actor_id', true))
);
CREATE POLICY confirm_arrival ON visit_arrivals FOR INSERT WITH CHECK (
  (source = 'RECEPTION' AND current_setting('app.role', true) = 'reception'
    AND operator_id = current_setting('app.actor_id', true) AND shift_id = current_setting('app.shift_id', true))
  OR (source = 'DESIGNATED_ENTRY' AND current_setting('app.role', true) = 'visit-worker')
);
CREATE POLICY scoped_residuals ON visit_outstanding_services USING (current_setting('app.role', true) = 'visit-worker');
CREATE POLICY own_residual ON visit_outstanding_services FOR SELECT USING (
  current_setting('app.role', true) = 'visitor' AND guest_id = current_setting('app.actor_id', true)
  AND closed_at IS NULL AND expires_at > statement_timestamp()
);
CREATE POLICY scoped_vehicles ON vehicle_preapprovals USING (
  current_setting('app.role', true) IN ('guard','visit-worker')
  OR (current_setting('app.role', true) = 'employee' AND employee_id = current_setting('app.actor_id', true))
);
CREATE POLICY staff_parcels ON parcels USING (current_setting('app.role', true) IN ('guard','reception','visit-worker'));
CREATE POLICY own_parcels ON parcels USING (
  current_setting('app.role', true) = 'employee' AND recipient_id = current_setting('app.actor_id', true)
  AND received_at IS NOT NULL
);
