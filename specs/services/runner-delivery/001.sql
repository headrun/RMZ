-- Private runner-delivery database. Common inbox, outbox, audit and replay tables are shared DDL.
CREATE TABLE delivery_jobs (
  tenant_id text NOT NULL,
  campus_id text NOT NULL,
  delivery_id text NOT NULL,
  order_id text NOT NULL,
  outlet_id text NOT NULL,
  customer_id text NOT NULL,
  food_version bigint NOT NULL CHECK (food_version BETWEEN 0 AND 9007199254740991),
  state text NOT NULL DEFAULT 'AVAILABLE'
    CHECK (state IN ('AVAILABLE','ASSIGNED','PICKED_UP','TRANSFER_PENDING','HANDOVER_FAILED','DELIVERED')),
  runner_id text,
  runner_shift_id text,
  runner_grant_id text,
  incoming_runner_id text,
  incoming_shift_id text,
  failure_reason text CHECK (failure_reason IN ('RECIPIENT_UNAVAILABLE','DESK_INACCESSIBLE','TRANSFER_FAILED')),
  version bigint NOT NULL DEFAULT 1 CHECK (version BETWEEN 1 AND 9007199254740991),
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  picked_up_at timestamptz,
  completed_at timestamptz,
  PRIMARY KEY (tenant_id, campus_id, delivery_id),
  UNIQUE (tenant_id, campus_id, order_id),
  CHECK (tenant_id <> '' AND campus_id <> '' AND outlet_id <> '' AND order_id <> ''
         AND customer_id <> '' AND delivery_id <> ''),
  CHECK (runner_id <> '' AND runner_shift_id <> '' AND runner_grant_id <> ''
         AND incoming_runner_id <> '' AND incoming_shift_id <> ''),
  CHECK ((state <> 'AVAILABLE') = (runner_id IS NOT NULL)),
  CHECK ((runner_id IS NULL) = (runner_shift_id IS NULL)),
  CHECK ((runner_id IS NULL) = (runner_grant_id IS NULL)),
  CHECK ((state = 'TRANSFER_PENDING') = (incoming_runner_id IS NOT NULL)),
  CHECK ((incoming_runner_id IS NULL) = (incoming_shift_id IS NULL)),
  CHECK (incoming_runner_id <> runner_id AND incoming_shift_id <> runner_shift_id),
  CHECK ((state = 'HANDOVER_FAILED') = (failure_reason IS NOT NULL)),
  CHECK ((state NOT IN ('AVAILABLE','ASSIGNED')) = (picked_up_at IS NOT NULL)),
  CHECK ((state = 'DELIVERED') = (completed_at IS NOT NULL)),
  CHECK (created_at <= updated_at AND created_at <= picked_up_at AND picked_up_at <= updated_at
         AND completed_at = updated_at)
);

-- A canonical principal may have several grants. Outstanding custody blocks every other claim.
CREATE UNIQUE INDEX delivery_one_active_runner ON delivery_jobs (runner_id)
  WHERE runner_id IS NOT NULL AND state <> 'DELIVERED';
CREATE INDEX delivery_queue ON delivery_jobs (tenant_id, campus_id, outlet_id, created_at, delivery_id)
  WHERE state = 'AVAILABLE';
CREATE INDEX delivery_incoming ON delivery_jobs (tenant_id, campus_id, incoming_runner_id, incoming_shift_id)
  WHERE state = 'TRANSFER_PENDING';
CREATE INDEX delivery_exceptions ON delivery_jobs (tenant_id, campus_id, outlet_id, updated_at)
  WHERE state IN ('TRANSFER_PENDING','HANDOVER_FAILED');

ALTER TABLE delivery_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE delivery_jobs FORCE ROW LEVEL SECURITY;

-- A restrictive ALL policy applies the same predicate to both old and new rows.
CREATE POLICY delivery_scope ON delivery_jobs AS RESTRICTIVE FOR ALL USING (
  tenant_id = nullif(current_setting('app.tenant_id', true),'')
  AND campus_id = nullif(current_setting('app.campus_id', true),'')
  AND nullif(current_setting('app.actor_id', true),'') IS NOT NULL
  AND CASE nullif(current_setting('app.role', true),'')
    WHEN 'employee' THEN order_id = nullif(current_setting('app.resource_id', true),'')
      AND customer_id = nullif(current_setting('app.actor_id', true),'')
    WHEN 'runner' THEN outlet_id = nullif(current_setting('app.resource_id', true),'')
      AND nullif(current_setting('app.shift_id', true),'') IS NOT NULL
      AND (state = 'AVAILABLE'
        OR (runner_id = nullif(current_setting('app.actor_id', true),'')
          AND runner_shift_id = nullif(current_setting('app.shift_id', true),''))
        OR (incoming_runner_id = nullif(current_setting('app.actor_id', true),'')
          AND incoming_shift_id = nullif(current_setting('app.shift_id', true),'')))
    WHEN 'outlet' THEN outlet_id = nullif(current_setting('app.resource_id', true),'')
    WHEN 'delivery-worker' THEN outlet_id = nullif(current_setting('app.resource_id', true),'')
    ELSE false
  END
);
CREATE POLICY delivery_read ON delivery_jobs FOR SELECT USING (
  nullif(current_setting('app.role', true),'') IN ('employee','runner','outlet','delivery-worker')
);
CREATE POLICY delivery_ready ON delivery_jobs FOR INSERT WITH CHECK (
  nullif(current_setting('app.role', true),'') = 'delivery-worker' AND state = 'AVAILABLE' AND version = 1
);
CREATE POLICY delivery_change ON delivery_jobs FOR UPDATE USING (
  nullif(current_setting('app.role', true),'') IN ('runner','delivery-worker') AND state <> 'DELIVERED'
) WITH CHECK (nullif(current_setting('app.role', true),'') IN ('runner','delivery-worker'));

-- The application also predicates each UPDATE on expectedVersion and checks exactly one affected row.
CREATE FUNCTION guard_delivery_change() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog AS $$
DECLARE
  actor text := nullif(current_setting('app.actor_id', true),'');
  duty text := nullif(current_setting('app.shift_id', true),'');
  role_name text := nullif(current_setting('app.role', true),'');
  accepting boolean := OLD.state = 'TRANSFER_PENDING' AND NEW.state = 'PICKED_UP';
BEGIN
  IF (NEW.tenant_id, NEW.campus_id, NEW.delivery_id, NEW.order_id, NEW.outlet_id,
      NEW.customer_id, NEW.food_version, NEW.created_at)
     IS DISTINCT FROM
     (OLD.tenant_id, OLD.campus_id, OLD.delivery_id, OLD.order_id, OLD.outlet_id,
      OLD.customer_id, OLD.food_version, OLD.created_at)
     OR NEW.version IS DISTINCT FROM OLD.version + 1 THEN
    RAISE EXCEPTION 'invalid delivery revision or identity' USING ERRCODE = '23514';
  END IF;

  IF NOT (CASE OLD.state
    WHEN 'AVAILABLE' THEN NEW.state = 'ASSIGNED'
    WHEN 'ASSIGNED' THEN NEW.state IN ('AVAILABLE','PICKED_UP')
    WHEN 'PICKED_UP' THEN NEW.state IN ('TRANSFER_PENDING','HANDOVER_FAILED','DELIVERED')
    WHEN 'HANDOVER_FAILED' THEN NEW.state IN ('TRANSFER_PENDING','HANDOVER_FAILED','DELIVERED')
    WHEN 'TRANSFER_PENDING' THEN NEW.state = 'PICKED_UP'
      OR (NEW.state = 'HANDOVER_FAILED' AND NEW.failure_reason IS NOT DISTINCT FROM 'TRANSFER_FAILED')
    ELSE false
  END) THEN
    RAISE EXCEPTION 'invalid delivery transition' USING ERRCODE = '23514';
  END IF;

  IF OLD.state = 'AVAILABLE' OR accepting THEN
    IF role_name IS DISTINCT FROM 'runner' OR (NEW.runner_id, NEW.runner_shift_id) IS DISTINCT FROM (actor, duty)
       OR (accepting AND (actor, duty) IS DISTINCT FROM (OLD.incoming_runner_id, OLD.incoming_shift_id)) THEN
      RAISE EXCEPTION 'runner acceptance required' USING ERRCODE = '42501';
    END IF;
  ELSE
    -- A scoped recovery worker can release an unpicked job or initiate/flag a handover.
    IF NOT ((role_name = 'runner' AND (actor, duty) IS NOT DISTINCT FROM (OLD.runner_id, OLD.runner_shift_id))
         OR (role_name = 'delivery-worker' AND NEW.state IN ('AVAILABLE','TRANSFER_PENDING','HANDOVER_FAILED'))) THEN
      RAISE EXCEPTION 'current custodian required' USING ERRCODE = '42501';
    END IF;
    IF NEW.state <> 'AVAILABLE' AND (NEW.runner_id, NEW.runner_shift_id, NEW.runner_grant_id)
       IS DISTINCT FROM (OLD.runner_id, OLD.runner_shift_id, OLD.runner_grant_id) THEN
      RAISE EXCEPTION 'implicit custody change' USING ERRCODE = '23514';
    END IF;
  END IF;

  NEW.updated_at := clock_timestamp();
  NEW.picked_up_at := CASE WHEN OLD.state = 'ASSIGNED' AND NEW.state = 'PICKED_UP'
    THEN NEW.updated_at ELSE OLD.picked_up_at END;
  NEW.completed_at := CASE WHEN NEW.state = 'DELIVERED' THEN NEW.updated_at END;
  RETURN NEW;
END;
$$;
CREATE TRIGGER delivery_change BEFORE UPDATE ON delivery_jobs
  FOR EACH ROW EXECUTE FUNCTION guard_delivery_change();
REVOKE ALL ON FUNCTION guard_delivery_change() FROM PUBLIC;
REVOKE ALL ON delivery_jobs FROM PUBLIC;
