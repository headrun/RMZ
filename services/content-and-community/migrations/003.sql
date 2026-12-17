-- Apply after the service's 001.sql and shared repository setup. Existing data
-- needs a verified publisher and original command references before cutover.
ALTER TABLE content_publications
  ADD COLUMN publisher_id text NOT NULL CHECK (publisher_id ~ '^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$'),
  ADD COLUMN publisher_shift_id text CHECK (publisher_shift_id ~ '^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$'),
  ADD COLUMN correlation_id text NOT NULL CHECK (correlation_id ~ '^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$'),
  ADD COLUMN cause_id text NOT NULL CHECK (cause_id ~ '^[A-Za-z0-9][A-Za-z0-9._~-]{21,127}$');

-- The scheduler and withdrawal path cannot change the originating grant.
CREATE FUNCTION guard_content_attribution() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND (current_setting('app.role', true) = 'content-scheduler' OR NEW.state = 'WITHDRAWN') THEN
    IF (OLD.publisher_id, OLD.publisher_shift_id, OLD.grant_id, OLD.grant_version, OLD.correlation_id, OLD.cause_id)
      IS DISTINCT FROM
       (NEW.publisher_id, NEW.publisher_shift_id, NEW.grant_id, NEW.grant_version, NEW.correlation_id, NEW.cause_id)
    THEN RAISE EXCEPTION 'immutable publisher' USING ERRCODE = '42501';
    END IF;
  ELSIF NEW.publisher_id IS DISTINCT FROM nullif(current_setting('app.actor_id', true), '')
    OR NEW.publisher_shift_id IS DISTINCT FROM nullif(current_setting('app.shift_id', true), '')
    OR NEW.grant_id IS DISTINCT FROM nullif(current_setting('app.grant_id', true), '')
    OR NEW.grant_version::text IS DISTINCT FROM nullif(current_setting('app.grant_version', true), '') THEN
    RAISE EXCEPTION 'unverified publisher' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION guard_content_attribution() FROM PUBLIC;
CREATE TRIGGER guard_content_attribution BEFORE INSERT OR UPDATE ON content_publications
  FOR EACH ROW EXECUTE FUNCTION guard_content_attribution();

GRANT SELECT, INSERT, UPDATE ON content_publications TO rmz_runtime;
GRANT SELECT, INSERT ON content_responses, content_ratings TO rmz_runtime;
