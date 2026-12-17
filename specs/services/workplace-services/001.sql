-- PostgreSQL 16, workplace-services only. Apply with the shared audit, outbox,
-- inbox and idempotency migration in the migration runner's transaction.
-- resource_id identifies a verified map audience, tower or shuttle campus.
CREATE FUNCTION workplace_scope(t text, c text, r text)
RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER AS $$
  SELECT t = nullif(current_setting('app.tenant_id', true),'')
     AND c = nullif(current_setting('app.campus_id', true),'')
     AND r = nullif(current_setting('app.resource_id', true),'')
     AND t ~ '^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$'
     AND c ~ '^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$'
     AND r ~ '^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$'
     AND nullif(current_setting('app.actor_id', true),'') ~ '^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$'
     AND CASE current_setting('app.role', true)
           WHEN 'employee' THEN true WHEN 'visitor' THEN true
           WHEN 'site-admin' THEN true WHEN 'tenant-admin' THEN true
           ELSE current_setting('app.role', true) IN ('reception','guard','lobby-manager','facilities')
             AND nullif(current_setting('app.shift_id', true),'') ~ '^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$'
         END
$$;
REVOKE ALL ON FUNCTION workplace_scope(text,text,text) FROM PUBLIC;

-- Each approved graph is immutable. Swap the active revision in one transaction.
CREATE TABLE workplace_maps (
  tenant_id text NOT NULL, campus_id text NOT NULL, resource_id text NOT NULL,
  version bigint NOT NULL CHECK (version > 0), active boolean NOT NULL DEFAULT false,
  approved_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id,campus_id,resource_id,version)
);
CREATE UNIQUE INDEX workplace_active_map ON workplace_maps (tenant_id,campus_id,resource_id) WHERE active;

CREATE TABLE workplace_locations (
  tenant_id text NOT NULL, campus_id text NOT NULL, resource_id text NOT NULL,
  map_version bigint NOT NULL, id text NOT NULL,
  building_id text NOT NULL, floor_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('BUILDING','FLOOR','LANDMARK','ROOM','OUTLET','AMENITY','STOP')),
  label text NOT NULL CHECK (length(label) BETWEEN 1 AND 120),
  PRIMARY KEY (tenant_id,campus_id,resource_id,map_version,id),
  FOREIGN KEY (tenant_id,campus_id,resource_id,map_version) REFERENCES workplace_maps
);
CREATE INDEX workplace_floor ON workplace_locations (tenant_id,campus_id,resource_id,map_version,building_id,floor_id,id);

CREATE TABLE workplace_edges (
  tenant_id text NOT NULL, campus_id text NOT NULL, resource_id text NOT NULL,
  map_version bigint NOT NULL, from_id text NOT NULL, to_id text NOT NULL,
  step_free boolean NOT NULL, is_open boolean NOT NULL, CHECK (from_id <> to_id),
  PRIMARY KEY (tenant_id,campus_id,resource_id,map_version,from_id,to_id),
  FOREIGN KEY (tenant_id,campus_id,resource_id,map_version,from_id) REFERENCES workplace_locations,
  FOREIGN KEY (tenant_id,campus_id,resource_id,map_version,to_id) REFERENCES workplace_locations
);

-- Food and Runner receive an approved reference, never an employee directory.
CREATE TABLE workplace_delivery_destinations (
  tenant_id text NOT NULL, campus_id text NOT NULL, resource_id text NOT NULL,
  destination_id text NOT NULL, version bigint NOT NULL CHECK (version > 0),
  employee_id text NOT NULL, label_cipher bytea NOT NULL, active boolean NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id,campus_id,destination_id)
);
CREATE INDEX workplace_employee_desks ON workplace_delivery_destinations
  (tenant_id,campus_id,resource_id,employee_id,destination_id) WHERE active;

CREATE TABLE workplace_requests (
  tenant_id text NOT NULL, campus_id text NOT NULL, resource_id text NOT NULL,
  id text NOT NULL, version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  requester_id text NOT NULL, request_ref text NOT NULL, location_id text NOT NULL,
  title_cipher bytea NOT NULL, details_cipher bytea NOT NULL,
  priority text NOT NULL CHECK (priority IN ('URGENT','HIGH','NORMAL','LOW')),
  state text NOT NULL CHECK (state IN ('OPEN','ASSIGNED','IN_PROGRESS','CLOSED')),
  assignee_id text, progress_cipher bytea, resolution_cipher bytea, proof_ref text,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  due_at timestamptz NOT NULL, closed_at timestamptz,
  PRIMARY KEY (tenant_id,campus_id,resource_id,id),
  UNIQUE (tenant_id,campus_id,requester_id,request_ref),
  CHECK (due_at >= created_at AND updated_at >= created_at),
  CHECK ((state = 'OPEN') = (assignee_id IS NULL)),
  CHECK ((state IN ('IN_PROGRESS','CLOSED')) = (progress_cipher IS NOT NULL)),
  CHECK ((state = 'CLOSED') = (closed_at IS NOT NULL)),
  CHECK ((state = 'CLOSED') = (resolution_cipher IS NOT NULL)),
  CHECK ((state = 'CLOSED') = (proof_ref IS NOT NULL)),
  CHECK (length(proof_ref) > 0 AND length(resolution_cipher) > 0)
);
CREATE INDEX workplace_personal_jobs ON workplace_requests (tenant_id,campus_id,resource_id,requester_id,updated_at,id);
CREATE INDEX workplace_open_jobs ON workplace_requests (tenant_id,campus_id,resource_id,due_at,id) WHERE state <> 'CLOSED';
CREATE INDEX workplace_assigned_jobs ON workplace_requests (tenant_id,campus_id,resource_id,assignee_id,
  (CASE priority WHEN 'URGENT' THEN 1 WHEN 'HIGH' THEN 2 WHEN 'NORMAL' THEN 3 ELSE 4 END),due_at,id)
  WHERE state <> 'CLOSED';

CREATE TABLE workplace_items (
  tenant_id text NOT NULL, campus_id text NOT NULL, resource_id text NOT NULL,
  id text NOT NULL, version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  reporter_id text NOT NULL, report_ref text NOT NULL, location_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('LOST','FOUND')),
  category_cipher bytea NOT NULL, description_cipher bytea NOT NULL,
  state text NOT NULL CHECK (state IN ('REPORTED','HELD','TRANSFER_PENDING','RETURNED')),
  custodian_id text, custody_shift_id text, recipient_id text, updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id,campus_id,resource_id,id),
  UNIQUE (tenant_id,campus_id,reporter_id,report_ref),
  UNIQUE (tenant_id,campus_id,resource_id,id,kind),
  CHECK (kind = 'FOUND' OR state = 'REPORTED'),
  CHECK ((state = 'REPORTED') = (custodian_id IS NULL)),
  CHECK ((state = 'REPORTED') = (custody_shift_id IS NULL)),
  CHECK ((state = 'TRANSFER_PENDING') = (recipient_id IS NOT NULL)),
  CHECK (custodian_id <> recipient_id)
);
CREATE INDEX workplace_desk_items ON workplace_items (tenant_id,campus_id,resource_id,state,updated_at,id);

CREATE TABLE workplace_claims (
  tenant_id text NOT NULL, campus_id text NOT NULL, resource_id text NOT NULL,
  id text NOT NULL, version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  item_id text NOT NULL, item_kind text NOT NULL DEFAULT 'FOUND' CHECK (item_kind = 'FOUND'),
  claimant_id text NOT NULL, ownership_cipher bytea NOT NULL, evidence_ref text,
  state text NOT NULL CHECK (state IN ('SUBMITTED','DENIED','VERIFIED','RETURNED')),
  reviewer_id text, decision_ref text, returned_by text, receipt_ref text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id,campus_id,resource_id,id),
  FOREIGN KEY (tenant_id,campus_id,resource_id,item_id,item_kind)
    REFERENCES workplace_items (tenant_id,campus_id,resource_id,id,kind),
  UNIQUE (tenant_id,campus_id,resource_id,item_id,claimant_id),
  UNIQUE (tenant_id,campus_id,receipt_ref),
  CHECK ((state = 'SUBMITTED') = (reviewer_id IS NULL)),
  CHECK ((state = 'SUBMITTED') = (decision_ref IS NULL)),
  CHECK ((state = 'RETURNED') = (returned_by IS NOT NULL)),
  CHECK ((state = 'RETURNED') = (receipt_ref IS NOT NULL)),
  CHECK (claimant_id <> reviewer_id AND claimant_id <> returned_by),
  CHECK (length(decision_ref) > 0 AND length(receipt_ref) > 0)
);
CREATE UNIQUE INDEX workplace_one_winner ON workplace_claims (tenant_id,campus_id,resource_id,item_id)
  WHERE state IN ('VERIFIED','RETURNED');
CREATE INDEX workplace_claim_queue ON workplace_claims (tenant_id,campus_id,resource_id,state,updated_at,id);
CREATE INDEX workplace_own_claims ON workplace_claims (tenant_id,campus_id,resource_id,claimant_id,updated_at,id);

-- One aggregate and append-only sequence for chat and tickets. Sequence equals
-- the case version committed by the opening, reply or resolution command.
CREATE TABLE workplace_help_cases (
  tenant_id text NOT NULL, campus_id text NOT NULL, resource_id text NOT NULL,
  id text NOT NULL, version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  requester_id text NOT NULL, case_ref text NOT NULL, subject_cipher bytea NOT NULL,
  channel text NOT NULL CHECK (channel IN ('CHAT','TICKET')),
  state text NOT NULL CHECK (state IN ('OPEN','RESOLVED')),
  resolved_by text, updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id,campus_id,resource_id,id),
  UNIQUE (tenant_id,campus_id,requester_id,case_ref),
  CHECK ((state = 'RESOLVED') = (resolved_by IS NOT NULL))
);
CREATE INDEX workplace_help_queue ON workplace_help_cases (tenant_id,campus_id,resource_id,state,updated_at,id);
CREATE INDEX workplace_own_cases ON workplace_help_cases (tenant_id,campus_id,resource_id,requester_id,updated_at,id);

CREATE TABLE workplace_help_messages (
  tenant_id text NOT NULL, campus_id text NOT NULL, resource_id text NOT NULL,
  case_id text NOT NULL, sequence bigint NOT NULL CHECK (sequence > 0), id text NOT NULL,
  sender_id text NOT NULL, sender text NOT NULL CHECK (sender IN ('REQUESTER','LOBBY')),
  body_cipher bytea NOT NULL CHECK (length(body_cipher) > 0), sent_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id,campus_id,resource_id,case_id,sequence),
  UNIQUE (tenant_id,campus_id,resource_id,case_id,id),
  FOREIGN KEY (tenant_id,campus_id,resource_id,case_id) REFERENCES workplace_help_cases
);

-- Publish all runs atomically. A collision on the next version rejects a stale edit.
CREATE TABLE workplace_timetables (
  tenant_id text NOT NULL, campus_id text NOT NULL, resource_id text NOT NULL CHECK (resource_id = campus_id),
  id text NOT NULL, version bigint NOT NULL CHECK (version > 0),
  line_name text NOT NULL CHECK (length(line_name) BETWEEN 1 AND 120),
  published_at timestamptz NOT NULL DEFAULT now(), publisher_id text NOT NULL,
  PRIMARY KEY (tenant_id,campus_id,resource_id,id,version)
);
CREATE TABLE workplace_shuttle_stops (
  tenant_id text NOT NULL, campus_id text NOT NULL, resource_id text NOT NULL,
  timetable_id text NOT NULL, version bigint NOT NULL, run_id text NOT NULL,
  position smallint NOT NULL CHECK (position BETWEEN 1 AND 40),
  location_id text NOT NULL, departure_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id,campus_id,resource_id,timetable_id,version,run_id,position),
  FOREIGN KEY (tenant_id,campus_id,resource_id,timetable_id,version) REFERENCES workplace_timetables
);
CREATE INDEX workplace_departures ON workplace_shuttle_stops (tenant_id,campus_id,resource_id,departure_at);

-- Application writes also predicate on expectedVersion and the old state.
-- Enforce a single step and stable identity even for an incorrectly formed update.
CREATE FUNCTION workplace_transition() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER AS $$
BEGIN
  IF NEW.version <> OLD.version + 1 OR NEW.id <> OLD.id THEN
    RAISE EXCEPTION 'invalid record revision' USING ERRCODE = '23514';
  END IF;
  CASE TG_TABLE_NAME
    WHEN 'workplace_requests' THEN
      IF (NEW.requester_id, NEW.request_ref, NEW.location_id) <> (OLD.requester_id, OLD.request_ref, OLD.location_id)
         OR (NEW.state = 'CLOSED' AND OLD.state <> 'IN_PROGRESS') THEN
        RAISE EXCEPTION 'invalid request transition' USING ERRCODE = '23514';
      END IF;
    WHEN 'workplace_items' THEN
      IF (NEW.reporter_id, NEW.report_ref, NEW.kind) <> (OLD.reporter_id, OLD.report_ref, OLD.kind)
         OR (OLD.state = 'HELD' AND NEW.state NOT IN ('TRANSFER_PENDING','RETURNED'))
         OR (OLD.state IN ('REPORTED','TRANSFER_PENDING') AND NEW.state <> 'HELD') THEN
        RAISE EXCEPTION 'invalid custody transition' USING ERRCODE = '23514';
      END IF;
    WHEN 'workplace_claims' THEN
      IF (NEW.claimant_id, NEW.item_id) <> (OLD.claimant_id, OLD.item_id)
         OR (OLD.state = 'SUBMITTED' AND NEW.state NOT IN ('VERIFIED','DENIED'))
         OR (OLD.state = 'VERIFIED' AND (NEW.state <> 'RETURNED'
            OR (NEW.reviewer_id, NEW.decision_ref) IS DISTINCT FROM (OLD.reviewer_id, OLD.decision_ref))) THEN
        RAISE EXCEPTION 'invalid claim transition' USING ERRCODE = '23514';
      END IF;
    WHEN 'workplace_help_cases' THEN
      IF (NEW.requester_id, NEW.case_ref, NEW.channel) <> (OLD.requester_id, OLD.case_ref, OLD.channel) THEN
        RAISE EXCEPTION 'invalid help case transition' USING ERRCODE = '23514';
      END IF;
  END CASE;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION workplace_transition() FROM PUBLIC;
CREATE TRIGGER request_transition BEFORE UPDATE ON workplace_requests FOR EACH ROW EXECUTE FUNCTION workplace_transition();
CREATE TRIGGER custody_transition BEFORE UPDATE ON workplace_items FOR EACH ROW EXECUTE FUNCTION workplace_transition();
CREATE TRIGGER claim_transition BEFORE UPDATE ON workplace_claims FOR EACH ROW EXECUTE FUNCTION workplace_transition();
CREATE TRIGGER case_transition BEFORE UPDATE ON workplace_help_cases FOR EACH ROW EXECUTE FUNCTION workplace_transition();

-- A receipt and a physical handover must commit together under the same custody.
CREATE FUNCTION workplace_check_return() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE found_item text;
BEGIN
  IF TG_TABLE_NAME = 'workplace_items' THEN found_item := NEW.id;
  ELSE found_item := NEW.item_id;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM workplace_items i JOIN workplace_claims c
      ON (i.tenant_id,i.campus_id,i.resource_id,i.id) = (c.tenant_id,c.campus_id,c.resource_id,c.item_id)
    WHERE (i.tenant_id,i.campus_id,i.resource_id,i.id) = (NEW.tenant_id,NEW.campus_id,NEW.resource_id,found_item)
      AND i.state = 'RETURNED' AND c.state = 'RETURNED' AND c.returned_by = i.custodian_id
      AND i.custody_shift_id = current_setting('app.shift_id',true)
  ) THEN
    RAISE EXCEPTION 'incomplete item return' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION workplace_check_return() FROM PUBLIC;
CREATE CONSTRAINT TRIGGER item_return AFTER UPDATE ON workplace_items DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (NEW.state = 'RETURNED') EXECUTE FUNCTION workplace_check_return();
CREATE CONSTRAINT TRIGGER claim_return AFTER UPDATE ON workplace_claims DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (NEW.state = 'RETURNED') EXECUTE FUNCTION workplace_check_return();

-- On each table a restrictive scope policy intersects the allowed actions below.
ALTER TABLE workplace_maps ENABLE ROW LEVEL SECURITY;
ALTER TABLE workplace_maps FORCE ROW LEVEL SECURITY;
CREATE POLICY scope ON workplace_maps AS RESTRICTIVE
  USING (workplace_scope(tenant_id,campus_id,resource_id)) WITH CHECK (workplace_scope(tenant_id,campus_id,resource_id));
CREATE POLICY read_map ON workplace_maps FOR SELECT
  USING (active AND current_setting('app.role',true) IN ('employee','visitor'));
CREATE POLICY approve_map ON workplace_maps FOR ALL
  USING (current_setting('app.role',true) = 'site-admin') WITH CHECK (current_setting('app.role',true) = 'site-admin');

ALTER TABLE workplace_locations ENABLE ROW LEVEL SECURITY;
ALTER TABLE workplace_locations FORCE ROW LEVEL SECURITY;
CREATE POLICY scope ON workplace_locations AS RESTRICTIVE
  USING (workplace_scope(tenant_id,campus_id,resource_id)) WITH CHECK (workplace_scope(tenant_id,campus_id,resource_id));
CREATE POLICY read_locations ON workplace_locations FOR SELECT
  USING (EXISTS (SELECT 1 FROM workplace_maps m WHERE m.version = map_version AND m.active));
CREATE POLICY add_locations ON workplace_locations FOR INSERT
  WITH CHECK (current_setting('app.role',true) = 'site-admin');

ALTER TABLE workplace_edges ENABLE ROW LEVEL SECURITY;
ALTER TABLE workplace_edges FORCE ROW LEVEL SECURITY;
CREATE POLICY scope ON workplace_edges AS RESTRICTIVE
  USING (workplace_scope(tenant_id,campus_id,resource_id)) WITH CHECK (workplace_scope(tenant_id,campus_id,resource_id));
CREATE POLICY read_edges ON workplace_edges FOR SELECT
  USING (is_open AND EXISTS (SELECT 1 FROM workplace_maps m WHERE m.version = map_version AND m.active));
CREATE POLICY add_edges ON workplace_edges FOR INSERT
  WITH CHECK (current_setting('app.role',true) = 'site-admin');

ALTER TABLE workplace_delivery_destinations ENABLE ROW LEVEL SECURITY;
ALTER TABLE workplace_delivery_destinations FORCE ROW LEVEL SECURITY;
CREATE POLICY scope ON workplace_delivery_destinations AS RESTRICTIVE
  USING (workplace_scope(tenant_id,campus_id,resource_id)) WITH CHECK (workplace_scope(tenant_id,campus_id,resource_id));
CREATE POLICY view_desks ON workplace_delivery_destinations FOR SELECT USING (
  current_setting('app.role',true) = 'employee' AND active AND employee_id = current_setting('app.actor_id',true));
CREATE POLICY manage_desks ON workplace_delivery_destinations FOR ALL
  USING (current_setting('app.role',true) = 'site-admin') WITH CHECK (current_setting('app.role',true) = 'site-admin');

ALTER TABLE workplace_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE workplace_requests FORCE ROW LEVEL SECURITY;
CREATE POLICY scope ON workplace_requests AS RESTRICTIVE
  USING (workplace_scope(tenant_id,campus_id,resource_id)) WITH CHECK (workplace_scope(tenant_id,campus_id,resource_id));
CREATE POLICY view_requests ON workplace_requests FOR SELECT USING (
  current_setting('app.role',true) = 'lobby-manager'
  OR (current_setting('app.role',true) IN ('employee','tenant-admin') AND requester_id = current_setting('app.actor_id',true))
  OR (current_setting('app.role',true) = 'facilities' AND assignee_id = current_setting('app.actor_id',true)));
CREATE POLICY open_request ON workplace_requests FOR INSERT WITH CHECK (
  current_setting('app.role',true) IN ('employee','tenant-admin') AND requester_id = current_setting('app.actor_id',true)
  AND state = 'OPEN' AND version = 1);
CREATE POLICY assign_request ON workplace_requests FOR UPDATE
  USING (current_setting('app.role',true) = 'lobby-manager' AND state <> 'CLOSED')
  WITH CHECK (current_setting('app.role',true) = 'lobby-manager' AND state = 'ASSIGNED');
CREATE POLICY work_request ON workplace_requests FOR UPDATE
  USING (current_setting('app.role',true) = 'facilities' AND assignee_id = current_setting('app.actor_id',true)
    AND state IN ('ASSIGNED','IN_PROGRESS'))
  WITH CHECK (current_setting('app.role',true) = 'facilities' AND assignee_id = current_setting('app.actor_id',true)
    AND state IN ('IN_PROGRESS','CLOSED'));

ALTER TABLE workplace_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE workplace_items FORCE ROW LEVEL SECURITY;
CREATE POLICY scope ON workplace_items AS RESTRICTIVE
  USING (workplace_scope(tenant_id,campus_id,resource_id)) WITH CHECK (workplace_scope(tenant_id,campus_id,resource_id));
CREATE POLICY view_items ON workplace_items FOR SELECT USING (
  current_setting('app.role',true) IN ('guard','reception')
  OR (current_setting('app.role',true) IN ('employee','visitor') AND reporter_id = current_setting('app.actor_id',true)));
CREATE POLICY report_item ON workplace_items FOR INSERT WITH CHECK (
  current_setting('app.role',true) IN ('guard','reception','employee','visitor')
  AND reporter_id = current_setting('app.actor_id',true) AND state = 'REPORTED' AND version = 1);
CREATE POLICY hold_item ON workplace_items FOR UPDATE USING (
  current_setting('app.role',true) IN ('guard','reception') AND kind = 'FOUND' AND
  (state = 'REPORTED' OR (state = 'TRANSFER_PENDING' AND recipient_id = current_setting('app.actor_id',true))
    OR (state = 'HELD' AND custodian_id = current_setting('app.actor_id',true) AND custody_shift_id = current_setting('app.shift_id',true))))
  WITH CHECK (current_setting('app.role',true) IN ('guard','reception') AND kind = 'FOUND'
    AND custodian_id = current_setting('app.actor_id',true) AND custody_shift_id = current_setting('app.shift_id',true));

ALTER TABLE workplace_claims ENABLE ROW LEVEL SECURITY;
ALTER TABLE workplace_claims FORCE ROW LEVEL SECURITY;
CREATE POLICY scope ON workplace_claims AS RESTRICTIVE
  USING (workplace_scope(tenant_id,campus_id,resource_id)) WITH CHECK (workplace_scope(tenant_id,campus_id,resource_id));
CREATE POLICY view_claims ON workplace_claims FOR SELECT USING (
  current_setting('app.role',true) IN ('guard','reception')
  OR (current_setting('app.role',true) IN ('employee','visitor') AND claimant_id = current_setting('app.actor_id',true)));
CREATE POLICY file_claim ON workplace_claims FOR INSERT WITH CHECK (
  current_setting('app.role',true) IN ('employee','visitor') AND claimant_id = current_setting('app.actor_id',true)
  AND state = 'SUBMITTED' AND version = 1);
CREATE POLICY decide_claim ON workplace_claims FOR UPDATE USING (
  current_setting('app.role',true) IN ('guard','reception') AND state IN ('SUBMITTED','VERIFIED'))
  WITH CHECK (current_setting('app.role',true) IN ('guard','reception') AND
    ((state IN ('DENIED','VERIFIED') AND reviewer_id = current_setting('app.actor_id',true))
      OR (state = 'RETURNED' AND returned_by = current_setting('app.actor_id',true))));

ALTER TABLE workplace_help_cases ENABLE ROW LEVEL SECURITY;
ALTER TABLE workplace_help_cases FORCE ROW LEVEL SECURITY;
CREATE POLICY scope ON workplace_help_cases AS RESTRICTIVE
  USING (workplace_scope(tenant_id,campus_id,resource_id)) WITH CHECK (workplace_scope(tenant_id,campus_id,resource_id));
CREATE POLICY view_cases ON workplace_help_cases FOR SELECT USING (
  current_setting('app.role',true) = 'lobby-manager'
  OR (current_setting('app.role',true) IN ('employee','tenant-admin') AND requester_id = current_setting('app.actor_id',true)));
CREATE POLICY open_case ON workplace_help_cases FOR INSERT WITH CHECK (
  current_setting('app.role',true) IN ('employee','tenant-admin') AND requester_id = current_setting('app.actor_id',true)
  AND state = 'OPEN' AND version = 1);
CREATE POLICY update_case ON workplace_help_cases FOR UPDATE USING (
  state = 'OPEN' AND (current_setting('app.role',true) = 'lobby-manager'
    OR (current_setting('app.role',true) IN ('employee','tenant-admin') AND requester_id = current_setting('app.actor_id',true))))
  WITH CHECK ((current_setting('app.role',true) = 'lobby-manager'
      AND (state = 'OPEN' OR resolved_by = current_setting('app.actor_id',true)))
    OR (current_setting('app.role',true) IN ('employee','tenant-admin')
      AND state = 'OPEN' AND requester_id = current_setting('app.actor_id',true)));

ALTER TABLE workplace_help_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE workplace_help_messages FORCE ROW LEVEL SECURITY;
CREATE POLICY scope ON workplace_help_messages AS RESTRICTIVE
  USING (workplace_scope(tenant_id,campus_id,resource_id)) WITH CHECK (workplace_scope(tenant_id,campus_id,resource_id));
CREATE POLICY view_history ON workplace_help_messages FOR SELECT
  USING (EXISTS (SELECT 1 FROM workplace_help_cases h WHERE h.id = case_id));
CREATE POLICY append_message ON workplace_help_messages FOR INSERT WITH CHECK (
  sender_id = current_setting('app.actor_id',true)
  AND ((sender = 'LOBBY' AND current_setting('app.role',true) = 'lobby-manager')
    OR (sender = 'REQUESTER' AND current_setting('app.role',true) IN ('employee','tenant-admin')))
  AND EXISTS (SELECT 1 FROM workplace_help_cases h WHERE h.id = case_id AND h.version = sequence
    AND (h.state = 'OPEN' OR h.resolved_by = current_setting('app.actor_id',true))));

ALTER TABLE workplace_timetables ENABLE ROW LEVEL SECURITY;
ALTER TABLE workplace_timetables FORCE ROW LEVEL SECURITY;
CREATE POLICY scope ON workplace_timetables AS RESTRICTIVE
  USING (workplace_scope(tenant_id,campus_id,resource_id)) WITH CHECK (workplace_scope(tenant_id,campus_id,resource_id));
CREATE POLICY view_timetables ON workplace_timetables FOR SELECT
  USING (current_setting('app.role',true) IN ('site-admin','employee'));
CREATE POLICY publish_timetable ON workplace_timetables FOR INSERT
  WITH CHECK (current_setting('app.role',true) = 'site-admin' AND publisher_id = current_setting('app.actor_id',true));

ALTER TABLE workplace_shuttle_stops ENABLE ROW LEVEL SECURITY;
ALTER TABLE workplace_shuttle_stops FORCE ROW LEVEL SECURITY;
CREATE POLICY scope ON workplace_shuttle_stops AS RESTRICTIVE
  USING (workplace_scope(tenant_id,campus_id,resource_id)) WITH CHECK (workplace_scope(tenant_id,campus_id,resource_id));
CREATE POLICY view_departures ON workplace_shuttle_stops FOR SELECT
  USING (current_setting('app.role',true) IN ('site-admin','employee'));
CREATE POLICY publish_departures ON workplace_shuttle_stops FOR INSERT
  WITH CHECK (current_setting('app.role',true) = 'site-admin');
