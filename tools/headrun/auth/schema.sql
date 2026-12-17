-- Fresh, private pilot database. Apply transactionally as the migration owner.
-- The separate application login must not own this schema or bypass RLS.
CREATE SCHEMA pilot_auth;
REVOKE ALL ON SCHEMA pilot_auth FROM PUBLIC;
GRANT USAGE ON SCHEMA pilot_auth TO rmz_pilot_runtime;

-- Keep the original invitation alongside independently verified members.
CREATE TABLE pilot_auth.accounts (
  tenant text NOT NULL DEFAULT current_setting('app.tenant_id') CHECK (tenant = 'headrun'),
  campus text NOT NULL DEFAULT current_setting('app.campus_id'),
  subject text NOT NULL DEFAULT current_setting('app.actor_id'),
  registered_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  disabled boolean NOT NULL DEFAULT false,
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  PRIMARY KEY (tenant, campus, subject)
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

-- Rate limits and registration are scoped to the subject. Credentials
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

-- Wave 3A additions. Also applied by the in-place upgrade job.
-- A replacement address or host key must still conflict with the original
-- invitation, even after disablement. One separately provisioned Tenant
-- administrator can enrol only through that privileged portal.
CREATE UNIQUE INDEX accounts_one_invitation ON pilot_auth.accounts (tenant, campus)
  WHERE subject COLLATE "C" !~ '^(member|tenant)-[0-9a-f]{64}$';
CREATE UNIQUE INDEX accounts_one_tenant_admin ON pilot_auth.accounts (tenant, campus)
  WHERE subject COLLATE "C" ~ '^tenant-[0-9a-f]{64}$';
ALTER POLICY registration_only ON pilot_auth.accounts WITH CHECK (
  (current_setting('app.resource_id', true) = 'customer'
    AND current_setting('app.role', true) = 'employee'
    AND subject COLLATE "C" !~ '^tenant-[0-9a-f]{64}$')
  OR (current_setting('app.resource_id', true) = 'tenant'
    AND current_setting('app.role', true) = 'tenant-admin'
    AND subject COLLATE "C" ~ '^tenant-[0-9a-f]{64}$')
);

-- Keep a full assignment history. A new revision records each change,
-- including revocation and subsequent reassignment to a different employee.
CREATE TABLE pilot_auth.staff_assignments (
  tenant text NOT NULL DEFAULT current_setting('app.tenant_id') CHECK (tenant = 'headrun'),
  campus text NOT NULL DEFAULT current_setting('app.campus_id') CHECK (campus = 'headrun-pilot'),
  slot_id text NOT NULL,
  revision integer NOT NULL CHECK (revision > 0),
  portal text NOT NULL,
  role_name text NOT NULL,
  resource text NOT NULL,
  employee_ref uuid NOT NULL,
  employee_principal uuid NOT NULL,
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  revoked boolean NOT NULL,
  operation_id uuid NOT NULL,
  admin_session_id uuid NOT NULL,
  changed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant, campus, slot_id, revision),
  UNIQUE (tenant, campus, operation_id),
  CHECK (ends_at > starts_at AND ends_at <= starts_at + interval '12 hours'),
  CHECK ((portal, role_name, resource) IN (
    ('security','guard','gate-a'), ('parking-valet','parking','parking-a'),
    ('parking-valet','valet','parking-a'), ('delivery-runner','runner','outlet-a'),
    ('facilities','facilities','tower-a'), ('front-office','reception','desk-a'),
    ('front-office','lobby-manager','tower-a'), ('partner','outlet','outlet-a'),
    ('partner','organiser','organiser-a')
  )),
  CHECK (slot_id = 'pilot-' || role_name || '-' || resource OR (
    role_name IN ('valet','runner','reception') AND slot_id = 'pilot-' || role_name || '-b-' || resource
  ))
);
ALTER TABLE pilot_auth.staff_assignments ENABLE ROW LEVEL SECURITY;
ALTER TABLE pilot_auth.staff_assignments FORCE ROW LEVEL SECURITY;
CREATE POLICY site_admin ON pilot_auth.staff_assignments TO rmz_pilot_runtime
  USING (
    tenant = current_setting('app.tenant_id', true) AND campus = current_setting('app.campus_id', true)
    AND current_setting('app.role', true) = 'site-admin' AND current_setting('app.resource_id', true) = 'admin'
    AND current_setting('app.actor_id', true) COLLATE "C" ~ '^[0-9a-f]{64}$'
    AND current_setting('app.grant_id', true) COLLATE "C" ~ '^[0-9a-f]{64}$'
  );
CREATE POLICY staff_reader ON pilot_auth.staff_assignments FOR SELECT TO rmz_pilot_runtime
  USING (
    tenant = current_setting('app.tenant_id', true) AND campus = current_setting('app.campus_id', true)
    AND current_setting('app.role', true) = 'staff-reader' AND current_setting('app.resource_id', true) = 'staff'
    AND current_setting('app.actor_id', true) = 'pilot-staff' AND current_setting('app.grant_id', true) = 'pilot-staff'
  );
CREATE POLICY authenticated_admin ON pilot_auth.staff_assignments AS RESTRICTIVE
  FOR INSERT TO rmz_pilot_runtime WITH CHECK (EXISTS (
    SELECT 1 FROM pilot_auth.sessions s JOIN pilot_auth.accounts a USING (tenant, campus, subject, revision)
    WHERE s.session_id = staff_assignments.admin_session_id
      AND s.tenant = staff_assignments.tenant AND s.campus = staff_assignments.campus
      AND s.subject = current_setting('app.actor_id', true) AND s.binding = current_setting('app.grant_id', true)
      AND s.portal = 'admin' AND s.role_name = 'site-admin' AND s.principal = 'pilot-administrator'
      AND s.mfa_verified AND NOT a.disabled AND NOT s.revoked
      AND s.expires_at > clock_timestamp() AND s.idle_until > clock_timestamp()
  ));
GRANT SELECT, INSERT (tenant, campus, slot_id, revision, portal, role_name, resource, employee_ref,
  employee_principal, starts_at, ends_at, revoked, operation_id, admin_session_id)
  ON pilot_auth.staff_assignments TO rmz_pilot_runtime;

-- One keyed invitation per visit member. Reissue replaces its proof and
-- session state without ever recovering a prior plaintext credential.
CREATE TABLE pilot_auth.guest_links (
  tenant text NOT NULL DEFAULT current_setting('app.tenant_id') CHECK (tenant = 'headrun'),
  campus text NOT NULL DEFAULT current_setting('app.campus_id') CHECK (campus = 'headrun-pilot'),
  subject text NOT NULL DEFAULT current_setting('app.actor_id') CHECK (subject COLLATE "C" ~ '^[0-9a-f]{64}$'),
  portal text NOT NULL DEFAULT current_setting('app.resource_id') CHECK (portal = 'visitor'),
  role_name text NOT NULL DEFAULT current_setting('app.role') CHECK (role_name = 'visitor'),
  binding text NOT NULL DEFAULT current_setting('app.grant_id') CHECK (binding = 'guest-link'),
  proof_hash text NOT NULL CHECK (proof_hash COLLATE "C" ~ '^[0-9a-f]{64}$'),
  assignment jsonb NOT NULL,
  expires_at timestamptz NOT NULL,
  session_id uuid UNIQUE,
  credential_hash text CHECK (credential_hash COLLATE "C" ~ '^[0-9a-f]{64}$'),
  idle_until timestamptz,
  revoked boolean NOT NULL DEFAULT false,
  consumed_at timestamptz,
  PRIMARY KEY (tenant, campus, subject),
  -- A closed object of opaque references and version/time numbers only.
  CHECK ((jsonb_typeof(assignment) = 'object'
    AND assignment - ARRAY['tenant','campus','guestId','visitId','memberId','hostId','grantId',
      'entitlementId','meetingPlaceId','grantVersion','memberVersion','start','end'] = '{}'::jsonb
    AND assignment->>'tenant' = tenant AND assignment->>'campus' = campus
    AND jsonb_typeof(assignment->'grantVersion') = 'number' AND jsonb_typeof(assignment->'memberVersion') = 'number'
    AND jsonb_typeof(assignment->'start') = 'number' AND jsonb_typeof(assignment->'end') = 'number'
    AND jsonb_typeof(assignment->'guestId') = 'string' AND jsonb_typeof(assignment->'visitId') = 'string'
    AND jsonb_typeof(assignment->'memberId') = 'string' AND jsonb_typeof(assignment->'hostId') = 'string'
    AND jsonb_typeof(assignment->'grantId') = 'string' AND jsonb_typeof(assignment->'entitlementId') = 'string'
    AND jsonb_typeof(assignment->'meetingPlaceId') = 'string'
    AND (assignment->>'guestId') COLLATE "C" ~ '^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$'
    AND (assignment->>'visitId') COLLATE "C" ~ '^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$'
    AND (assignment->>'memberId') COLLATE "C" ~ '^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$'
    AND (assignment->>'hostId') COLLATE "C" ~ '^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$'
    AND (assignment->>'grantId') COLLATE "C" ~ '^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$'
    AND (assignment->>'entitlementId') COLLATE "C" ~ '^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$'
    AND (assignment->>'meetingPlaceId') COLLATE "C" ~ '^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$') IS TRUE),
  CHECK (num_nonnulls(session_id, credential_hash, idle_until, consumed_at) IN (0,4))
);
ALTER TABLE pilot_auth.guest_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE pilot_auth.guest_links FORCE ROW LEVEL SECURITY;
CREATE POLICY guest_link ON pilot_auth.guest_links TO rmz_pilot_runtime
  USING (
    tenant = current_setting('app.tenant_id', true) AND campus = current_setting('app.campus_id', true)
    AND subject = current_setting('app.actor_id', true) AND portal = current_setting('app.resource_id', true)
    AND role_name = current_setting('app.role', true) AND binding = current_setting('app.grant_id', true)
  );
GRANT SELECT, INSERT, UPDATE (proof_hash, assignment, expires_at, session_id, credential_hash, idle_until, revoked, consumed_at)
  ON pilot_auth.guest_links TO rmz_pilot_runtime;

-- Encrypted repair evidence. The service separately verifies the request
-- before releasing any attachment to a reader other than its uploader.
CREATE TABLE pilot_auth.repair_photos (
  tenant text NOT NULL CHECK (tenant = 'headrun'),
  campus text NOT NULL CHECK (campus = 'headrun-pilot'),
  resource text NOT NULL CHECK (resource = 'tower-a'),
  principal text NOT NULL CHECK (principal COLLATE "C" ~ '^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$'),
  role_name text NOT NULL,
  grant_id text NOT NULL CHECK (grant_id COLLATE "C" ~ '^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$'),
  grant_version integer NOT NULL CHECK (grant_version > 0),
  session_id uuid NOT NULL,
  reference text PRIMARY KEY CHECK (reference COLLATE "C" ~ '^photo-[0-9a-f]{64}$'),
  record_id text NOT NULL CHECK (record_id COLLATE "C" ~ '^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$'),
  expected_version integer,
  purpose text NOT NULL,
  payload bytea NOT NULL CHECK (octet_length(payload) BETWEEN 29 AND 2097180),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT now() + interval '24 hours',
  CHECK (expires_at > created_at AND expires_at <= created_at + interval '24 hours'),
  CHECK ((purpose = 'REQUEST_PHOTO' AND role_name IN ('employee','tenant-admin') AND expected_version IS NULL)
    OR (purpose = 'REPAIR_PHOTO' AND role_name = 'facilities' AND expected_version IS NOT NULL AND expected_version > 0))
);
CREATE INDEX ON pilot_auth.repair_photos (expires_at);
CREATE INDEX ON pilot_auth.repair_photos (principal);
ALTER TABLE pilot_auth.repair_photos ENABLE ROW LEVEL SECURITY;
ALTER TABLE pilot_auth.repair_photos FORCE ROW LEVEL SECURITY;
CREATE POLICY photo_scope ON pilot_auth.repair_photos AS RESTRICTIVE TO rmz_pilot_runtime
  USING (
    tenant = current_setting('app.tenant_id', true) AND campus = current_setting('app.campus_id', true)
    AND resource = current_setting('app.resource_id', true)
    AND nullif(current_setting('app.actor_id', true), '') IS NOT NULL
    AND nullif(current_setting('app.grant_id', true), '') IS NOT NULL
    AND nullif(current_setting('app.grant_version', true), '') IS NOT NULL
  );
CREATE POLICY photo_upload ON pilot_auth.repair_photos FOR INSERT TO rmz_pilot_runtime
  WITH CHECK (
    principal = current_setting('app.actor_id', true) AND role_name = current_setting('app.role', true)
    AND grant_id = current_setting('app.grant_id', true) AND grant_version::text = current_setting('app.grant_version', true)
    AND session_id::text = current_setting('pilot.photo_session', true)
    AND reference = current_setting('pilot.photo_ref', true)
  );
CREATE POLICY photo_lookup ON pilot_auth.repair_photos FOR SELECT TO rmz_pilot_runtime
  USING (
    expires_at > statement_timestamp()
    AND current_setting('app.role', true) IN ('employee','tenant-admin','facilities')
    AND (reference = current_setting('pilot.photo_ref', true)
      OR (current_setting('pilot.photo_ref', true) = '$quota' AND principal = current_setting('app.actor_id', true)))
  );
CREATE POLICY expired_photos ON pilot_auth.repair_photos TO rmz_pilot_runtime
  USING (
    current_setting('app.role', true) = 'photo-cleanup' AND current_setting('app.actor_id', true) = 'photo-cleanup'
    AND expires_at <= statement_timestamp()
  ) WITH CHECK (false);
GRANT SELECT, DELETE, INSERT (tenant, campus, resource, principal, role_name, grant_id, grant_version, session_id,
  reference, record_id, expected_version, purpose, payload) ON pilot_auth.repair_photos TO rmz_pilot_runtime;
