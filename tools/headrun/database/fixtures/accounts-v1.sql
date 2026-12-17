-- Fresh, private pilot database. Apply transactionally as the migration owner.
-- The separate application login must not own this schema or bypass RLS.
CREATE SCHEMA pilot_auth;
REVOKE ALL ON SCHEMA pilot_auth FROM PUBLIC;
GRANT USAGE ON SCHEMA pilot_auth TO rmz_pilot_runtime;

-- One invited tester per campus. Changing the email or signing key must never
-- silently re-enrol a replacement identity or reactivate a disabled account.
CREATE TABLE pilot_auth.accounts (
  tenant text NOT NULL DEFAULT current_setting('app.tenant_id') CHECK (tenant = 'headrun'),
  campus text NOT NULL DEFAULT current_setting('app.campus_id'),
  subject text NOT NULL DEFAULT current_setting('app.actor_id'),
  registered_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  disabled boolean NOT NULL DEFAULT false,
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  PRIMARY KEY (tenant, campus)
);

-- An explicit owner-only disable/re-enable cycle retires old sessions and
-- outstanding challenges permanently, including across process restarts.
CREATE FUNCTION pilot_auth.fence_access() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.disabled IS DISTINCT FROM NEW.disabled THEN
    NEW.revision := OLD.revision + 1;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER fence_access BEFORE UPDATE OF disabled ON pilot_auth.accounts
  FOR EACH ROW EXECUTE FUNCTION pilot_auth.fence_access();

CREATE TABLE pilot_auth.limits (
  tenant text NOT NULL DEFAULT current_setting('app.tenant_id'),
  campus text NOT NULL DEFAULT current_setting('app.campus_id'),
  subject text NOT NULL DEFAULT current_setting('app.actor_id'),
  bucket text NOT NULL,
  events bigint[] NOT NULL,
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (tenant, campus, subject, bucket)
);
CREATE INDEX ON pilot_auth.limits (expires_at);

CREATE TABLE pilot_auth.challenges (
  tenant text NOT NULL DEFAULT current_setting('app.tenant_id'),
  campus text NOT NULL DEFAULT current_setting('app.campus_id'),
  subject text NOT NULL DEFAULT current_setting('app.actor_id'),
  portal text NOT NULL DEFAULT current_setting('app.resource_id'),
  role_name text NOT NULL DEFAULT current_setting('app.role'),
  binding text NOT NULL DEFAULT current_setting('app.grant_id'),
  revision integer NOT NULL,
  intent text NOT NULL CHECK (intent IN ('register', 'login')),
  delivery_id uuid NOT NULL,
  browser_hash text NOT NULL,
  verifier bytea,
  identity_challenge uuid,
  verifying boolean NOT NULL DEFAULT false,
  delivered boolean NOT NULL DEFAULT false,
  issued_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL DEFAULT clock_timestamp() + interval '5 minutes',
  PRIMARY KEY (tenant, campus, subject, portal, role_name, binding)
);

-- A replacement login rotates the credential and public ID in one commit.
CREATE TABLE pilot_auth.sessions (
  tenant text NOT NULL DEFAULT current_setting('app.tenant_id'),
  campus text NOT NULL DEFAULT current_setting('app.campus_id'),
  subject text NOT NULL DEFAULT current_setting('app.actor_id'),
  portal text NOT NULL DEFAULT current_setting('app.resource_id'),
  role_name text NOT NULL DEFAULT current_setting('app.role'),
  binding text NOT NULL DEFAULT current_setting('app.grant_id'),
  revision integer NOT NULL,
  session_id uuid NOT NULL UNIQUE,
  principal text NOT NULL,
  revoked boolean NOT NULL DEFAULT false,
  credential_hash text NOT NULL,
  mfa_verified boolean NOT NULL,
  expires_at timestamptz NOT NULL DEFAULT clock_timestamp() + interval '8 hours',
  idle_until timestamptz NOT NULL DEFAULT clock_timestamp() + interval '15 minutes',
  PRIMARY KEY (tenant, campus, subject, portal, role_name, binding)
);

-- Shared rate limits and registration are scoped to the tester. Credentials
-- additionally require the exact server-provisioned portal, role and grant.
DO $$
DECLARE
  item text;
  policy text;
BEGIN
  FOREACH item IN ARRAY ARRAY['accounts','limits','challenges','sessions'] LOOP
    policy := $p$
      tenant = 'headrun' AND tenant = current_setting('app.tenant_id', true)
      AND campus = nullif(current_setting('app.campus_id', true), '')
      AND subject = nullif(current_setting('app.actor_id', true), '')
    $p$;
    IF item IN ('challenges', 'sessions') THEN
      policy := policy || $p$
        AND portal = nullif(current_setting('app.resource_id', true), '')
        AND role_name = nullif(current_setting('app.role', true), '')
        AND binding = nullif(current_setting('app.grant_id', true), '')
      $p$;
    END IF;
    EXECUTE format('ALTER TABLE pilot_auth.%I ENABLE ROW LEVEL SECURITY', item);
    EXECUTE format('ALTER TABLE pilot_auth.%I FORCE ROW LEVEL SECURITY', item);
    EXECUTE format('CREATE POLICY runtime ON pilot_auth.%I TO rmz_pilot_runtime
      USING (%s) WITH CHECK (%s)', item, policy, policy);
  END LOOP;
END $$;
CREATE POLICY registration_only ON pilot_auth.accounts AS RESTRICTIVE
  FOR INSERT TO rmz_pilot_runtime WITH CHECK (
    current_setting('app.resource_id', true) = 'customer'
    AND current_setting('app.role', true) = 'employee'
  );
CREATE POLICY owner_access ON pilot_auth.accounts TO CURRENT_USER USING (
  tenant = current_setting('app.tenant_id', true)
  AND campus = nullif(current_setting('app.campus_id', true), '')
);
GRANT SELECT, INSERT (subject), UPDATE (subject) ON pilot_auth.accounts TO rmz_pilot_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON pilot_auth.limits, pilot_auth.challenges,
  pilot_auth.sessions TO rmz_pilot_runtime;

-- One exact, non-bearer session ID can be looked up by the internal BFF.
-- The application checks its current grant mapping again before authorising.
CREATE POLICY session_lookup ON pilot_auth.sessions FOR SELECT TO rmz_pilot_runtime
  USING (
    tenant = 'headrun' AND tenant = current_setting('app.tenant_id', true)
    AND campus = nullif(current_setting('app.campus_id', true), '')
    AND subject = nullif(current_setting('app.actor_id', true), '')
    AND session_id::text = nullif(current_setting('pilot.session_lookup', true), '')
  );
