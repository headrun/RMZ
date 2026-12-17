-- Install with the delivery baseline, before admitting orders. An existing deployment
-- needs a verified Food destination and live grant backfill before adding NOT NULL.
ALTER TABLE delivery_jobs
  ADD COLUMN destination_id text NOT NULL CHECK (destination_id <> ''),
  ADD COLUMN runner_grant_version bigint CHECK (runner_grant_version BETWEEN 0 AND 9007199254740991),
  ADD COLUMN incoming_grant_id text CHECK (incoming_grant_id <> ''),
  ADD COLUMN incoming_grant_version bigint CHECK (incoming_grant_version BETWEEN 0 AND 9007199254740991),
  ADD CHECK ((runner_id IS NULL) = (runner_grant_version IS NULL)),
  ADD CHECK ((incoming_runner_id IS NULL) = (incoming_grant_id IS NULL)),
  ADD CHECK ((incoming_runner_id IS NULL) = (incoming_grant_version IS NULL));

-- The original scope checks the outlet, authenticated principal and shift. Bind the
-- exact current authority for the old and new rows, including a transfer recipient.
CREATE POLICY delivery_grant ON delivery_jobs AS RESTRICTIVE FOR ALL USING (
  CASE nullif(current_setting('app.role', true), '')
    WHEN 'runner' THEN state = 'AVAILABLE' OR (
      runner_id = nullif(current_setting('app.actor_id', true), '')
      AND runner_shift_id = nullif(current_setting('app.shift_id', true), '')
      AND runner_grant_id = nullif(current_setting('app.grant_id', true), '')
      AND runner_grant_version::text = nullif(current_setting('app.grant_version', true), '')
    ) OR (
      incoming_runner_id = nullif(current_setting('app.actor_id', true), '')
      AND incoming_shift_id = nullif(current_setting('app.shift_id', true), '')
      AND incoming_grant_id = nullif(current_setting('app.grant_id', true), '')
      AND incoming_grant_version::text = nullif(current_setting('app.grant_version', true), '')
    )
    WHEN 'outlet' THEN nullif(current_setting('app.shift_id', true), '') IS NOT NULL
    WHEN 'employee' THEN true
    WHEN 'delivery-worker' THEN true
    ELSE false
  END
);

CREATE FUNCTION guard_delivery_grant() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog AS $$
BEGIN
  IF OLD.state = 'TRANSFER_PENDING' AND NEW.state = 'PICKED_UP' THEN
    IF (NEW.runner_grant_id, NEW.runner_grant_version)
       IS DISTINCT FROM (OLD.incoming_grant_id, OLD.incoming_grant_version) THEN
      RAISE EXCEPTION 'transfer grant mismatch' USING ERRCODE = '42501';
    END IF;
  ELSIF OLD.runner_id IS NOT NULL AND NEW.runner_id IS NOT NULL
      AND OLD.runner_grant_version IS DISTINCT FROM NEW.runner_grant_version THEN
    RAISE EXCEPTION 'implicit grant change' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER delivery_grant BEFORE UPDATE ON delivery_jobs
  FOR EACH ROW EXECUTE FUNCTION guard_delivery_grant();
REVOKE ALL ON FUNCTION guard_delivery_grant() FROM PUBLIC;

GRANT SELECT, INSERT ON delivery_jobs TO rmz_runtime;
GRANT UPDATE (state, version, runner_id, runner_shift_id, runner_grant_id, runner_grant_version,
              incoming_runner_id, incoming_shift_id, incoming_grant_id, incoming_grant_version,
              failure_reason) ON delivery_jobs TO rmz_runtime;
