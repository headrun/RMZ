-- PostgreSQL 16, private Identity database. Apply inside the migration transaction.
-- Only the internal credential service can enter this reserved scope. It contains
-- no tenant directory, membership list, addresses or tenant-facing rights.
CREATE TABLE identity_accounts (
  tenant_id text NOT NULL CHECK (tenant_id = 'identity-vault'),
  campus_id text NOT NULL CHECK (campus_id = 'identity-vault'),
  principal_id text NOT NULL,
  account_key bytea UNIQUE CHECK (octet_length(account_key) = 32),
  grant_count integer NOT NULL DEFAULT 0 CHECK (grant_count >= 0),
  admin_count integer NOT NULL DEFAULT 0 CHECK (admin_count BETWEEN 0 AND grant_count),
  password_salt bytea UNIQUE CHECK (octet_length(password_salt) = 32),
  password_digest bytea CHECK (octet_length(password_digest) = 32),
  seed_ciphertext bytea,
  seed_fingerprint bytea UNIQUE CHECK (octet_length(seed_fingerprint) = 32),
  last_totp_step bigint NOT NULL DEFAULT -1,
  otp_generation bigint NOT NULL DEFAULT 0 CHECK (otp_generation >= 0),
  code_generation bigint NOT NULL DEFAULT 0 CHECK (code_generation >= 0),
  sends timestamptz[] NOT NULL DEFAULT '{}' CHECK (cardinality(sends) <= 3),
  failures timestamptz[] NOT NULL DEFAULT '{}' CHECK (cardinality(failures) <= 5),
  created_at timestamptz NOT NULL DEFAULT now(),
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (tenant_id, campus_id, principal_id),
  CHECK (admin_count = 0 OR (password_salt IS NOT NULL AND password_digest IS NOT NULL
    AND seed_ciphertext IS NOT NULL AND seed_fingerprint IS NOT NULL))
);

CREATE TABLE identity_sessions (
  tenant_id text NOT NULL, campus_id text NOT NULL, principal_id text NOT NULL,
  session_id text NOT NULL, verifier bytea NOT NULL UNIQUE CHECK (octet_length(verifier) = 32),
  method text NOT NULL CHECK (method IN ('ADMIN', 'OTP', 'CODE', 'VISITOR')),
  created_at timestamptz NOT NULL DEFAULT now(), idle_until timestamptz NOT NULL,
  expires_at timestamptz NOT NULL, revoked_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (tenant_id, campus_id, principal_id, session_id),
  FOREIGN KEY (tenant_id, campus_id, principal_id) REFERENCES identity_accounts,
  CHECK (created_at < idle_until AND idle_until <= expires_at
    AND expires_at <= created_at + interval '8 hours')
);
CREATE INDEX identity_session_expiry ON identity_sessions (idle_until) WHERE revoked_at IS NULL;

CREATE TABLE identity_sites (
  tenant_id text NOT NULL CHECK (tenant_id <> 'identity-vault'),
  campus_id text NOT NULL CHECK (campus_id <> 'identity-vault'),
  registration_ref text NOT NULL, appointment_id text NOT NULL,
  first_admin_ref text NOT NULL, appointment_state text NOT NULL DEFAULT 'PENDING_MFA'
    CHECK (appointment_state IN ('PENDING_MFA', 'ACCEPTED', 'CANCELLED')),
  verified_domain_ref text,
  created_at timestamptz NOT NULL DEFAULT now(), version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (tenant_id, campus_id), UNIQUE (campus_id, registration_ref)
);

CREATE TYPE identity_role AS ENUM ('employee', 'visitor', 'tenant-admin', 'site-admin',
  'guard', 'supervisor', 'parking', 'valet', 'runner', 'facilities', 'reception',
  'lobby-manager', 'content', 'finance', 'outlet', 'organiser');

CREATE TABLE identity_rules (
  tenant_id text NOT NULL, campus_id text NOT NULL, target_role identity_role NOT NULL,
  permission text NOT NULL CHECK (permission <> ''), minimum_level smallint NOT NULL CHECK (minimum_level BETWEEN 1 AND 3),
  created_at timestamptz NOT NULL DEFAULT now(), version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (tenant_id, campus_id, target_role, permission),
  FOREIGN KEY (tenant_id, campus_id) REFERENCES identity_sites,
  CHECK (target_role NOT IN ('site-admin', 'tenant-admin') OR minimum_level = 3)
);

-- A membership binds the stable account ID to one employment or independent assignment.
CREATE TABLE identity_memberships (
  tenant_id text NOT NULL, campus_id text NOT NULL, membership_id text NOT NULL, principal_id text NOT NULL,
  source text NOT NULL CHECK (source IN ('CODES', 'INDIVIDUAL', 'BULK', 'DOMAIN', 'ADMIN', 'OPERATOR', 'VISITOR')),
  source_ref text NOT NULL, invitation_id text, employee_key bytea,
  state text NOT NULL CHECK (state IN ('PENDING', 'ACTIVE', 'REJECTED', 'OFFBOARDED')),
  verified_level smallint CHECK (verified_level BETWEEN 1 AND 3),
  created_at timestamptz NOT NULL DEFAULT now(), version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (tenant_id, campus_id, membership_id),
  UNIQUE (tenant_id, campus_id, membership_id, principal_id),
  UNIQUE (tenant_id, campus_id, source_ref), UNIQUE (tenant_id, campus_id, invitation_id),
  FOREIGN KEY (tenant_id, campus_id) REFERENCES identity_sites,
  CHECK (source <> 'CODES' OR employee_key IS NULL),
  CHECK (state <> 'ACTIVE' OR verified_level IS NOT NULL)
);
CREATE UNIQUE INDEX identity_employee_key ON identity_memberships (tenant_id, campus_id, employee_key)
  WHERE state IN ('PENDING', 'ACTIVE') AND employee_key IS NOT NULL;
CREATE UNIQUE INDEX identity_one_employment ON identity_memberships (tenant_id, campus_id, principal_id)
  WHERE state IN ('PENDING', 'ACTIVE') AND source IN ('CODES', 'INDIVIDUAL', 'BULK', 'DOMAIN');
CREATE INDEX identity_person ON identity_memberships (tenant_id, campus_id, principal_id, state);

CREATE TABLE identity_grants (
  tenant_id text NOT NULL, campus_id text NOT NULL, grant_id text NOT NULL,
  principal_id text NOT NULL, membership_id text NOT NULL,
  assignment_ref text NOT NULL, role identity_role NOT NULL, resource_id text NOT NULL,
  level smallint NOT NULL CHECK (level BETWEEN 1 AND 3),
  shift_id text, starts_at timestamptz NOT NULL, ends_at timestamptz, revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (tenant_id, campus_id, grant_id), UNIQUE (tenant_id, campus_id, assignment_ref),
  UNIQUE (tenant_id, campus_id, shift_id),
  FOREIGN KEY (tenant_id, campus_id, membership_id, principal_id)
    REFERENCES identity_memberships (tenant_id, campus_id, membership_id, principal_id),
  CHECK (role NOT IN ('site-admin', 'tenant-admin') OR level = 3),
  CHECK (role NOT IN ('guard', 'supervisor', 'parking', 'valet', 'runner', 'facilities', 'reception', 'lobby-manager')
    OR (shift_id IS NOT NULL AND ends_at IS NOT NULL)),
  CHECK (shift_id IS NULL OR ends_at IS NOT NULL),
  CHECK (ends_at IS NULL OR ends_at > starts_at)
);
CREATE UNIQUE INDEX identity_open_duty ON identity_grants (tenant_id, campus_id, principal_id, role, resource_id)
  WHERE revoked_at IS NULL AND shift_id IS NULL;
CREATE INDEX identity_duty_lookup ON identity_grants (tenant_id, campus_id, principal_id, role, resource_id, starts_at)
  WHERE revoked_at IS NULL;
CREATE INDEX identity_membership_grants ON identity_grants (tenant_id, campus_id, membership_id);

CREATE TABLE identity_challenges (
  tenant_id text NOT NULL, campus_id text NOT NULL, challenge_id text NOT NULL, principal_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('OTP', 'CODE', 'VISITOR')),
  generation bigint NOT NULL CHECK (generation >= 0), intent_ref text NOT NULL,
  verifier bytea NOT NULL CHECK (octet_length(verifier) = 32),
  state text NOT NULL CHECK (state IN ('DISPATCHING', 'READY', 'USED', 'INVALID')),
  created_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (tenant_id, campus_id, challenge_id), UNIQUE (tenant_id, campus_id, kind, verifier),
  FOREIGN KEY (tenant_id, campus_id) REFERENCES identity_sites,
  CHECK (created_at < expires_at AND expires_at <= created_at +
    CASE WHEN kind = 'OTP' THEN interval '5 minutes' ELSE interval '10 minutes' END)
);
CREATE UNIQUE INDEX identity_challenge_active ON identity_challenges (tenant_id, campus_id, principal_id, kind)
  WHERE state IN ('DISPATCHING', 'READY');
CREATE INDEX identity_challenge_expiry ON identity_challenges (expires_at) WHERE state IN ('DISPATCHING', 'READY');

CREATE TABLE identity_imports (
  tenant_id text NOT NULL, campus_id text NOT NULL, import_id text NOT NULL, batch_ref text NOT NULL,
  source text NOT NULL CHECK (source IN ('INDIVIDUAL', 'BULK', 'CODES')),
  state text NOT NULL DEFAULT 'REVIEW' CHECK (state IN ('REVIEW', 'COMMITTED')),
  created_at timestamptz NOT NULL DEFAULT now(), version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (tenant_id, campus_id, import_id), UNIQUE (tenant_id, campus_id, batch_ref),
  UNIQUE (tenant_id, campus_id, import_id, source), FOREIGN KEY (tenant_id, campus_id) REFERENCES identity_sites
);
CREATE TABLE identity_import_rows (
  tenant_id text NOT NULL, campus_id text NOT NULL, import_id text NOT NULL, row_id text NOT NULL,
  source text NOT NULL, position integer NOT NULL CHECK (position BETWEEN 1 AND 4000),
  encrypted_cells bytea, issue text CHECK (issue IN ('INVALID', 'DUPLICATE', 'REVIEW')),
  skipped boolean NOT NULL DEFAULT false, membership_id text,
  created_at timestamptz NOT NULL DEFAULT now(), version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (tenant_id, campus_id, import_id, row_id), UNIQUE (tenant_id, campus_id, import_id, position),
  FOREIGN KEY (tenant_id, campus_id, import_id, source) REFERENCES identity_imports (tenant_id, campus_id, import_id, source),
  FOREIGN KEY (tenant_id, campus_id, membership_id) REFERENCES identity_memberships,
  CHECK (source <> 'CODES' OR encrypted_cells IS NULL),
  CHECK (source <> 'INDIVIDUAL' OR position = 1),
  CHECK (membership_id IS NULL OR (issue IS NULL AND NOT skipped))
);

CREATE TABLE identity_reviews (
  tenant_id text NOT NULL, campus_id text NOT NULL, case_id text NOT NULL,
  membership_id text NOT NULL, reason text NOT NULL CHECK (reason IN ('DOMAIN', 'AMBIGUOUS', 'LEVEL')),
  evidence_ref text NOT NULL, decided_by text,
  state text NOT NULL DEFAULT 'REVIEW' CHECK (state IN ('REVIEW', 'APPROVED', 'REJECTED')),
  created_at timestamptz NOT NULL DEFAULT now(), version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (tenant_id, campus_id, case_id),
  FOREIGN KEY (tenant_id, campus_id, membership_id) REFERENCES identity_memberships,
  CHECK ((state = 'REVIEW') = (decided_by IS NULL))
);
CREATE INDEX identity_pending_review ON identity_reviews (tenant_id, campus_id, created_at, case_id) WHERE state = 'REVIEW';

-- Identity-only envelope-encrypted fields. IDs may refer to unregistered guests.
CREATE TABLE identity_profiles (
  tenant_id text NOT NULL, campus_id text NOT NULL, principal_id text NOT NULL,
  encrypted_fields bytea NOT NULL, key_ref text NOT NULL, contact_key bytea, erase_after timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (tenant_id, campus_id, principal_id), FOREIGN KEY (tenant_id, campus_id) REFERENCES identity_sites
);
CREATE INDEX identity_contact_lookup ON identity_profiles (tenant_id, campus_id, contact_key);
CREATE TABLE identity_guest_links (
  tenant_id text NOT NULL, campus_id text NOT NULL, host_id text NOT NULL, guest_id text NOT NULL,
  principal_id text NOT NULL, expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (tenant_id, campus_id, guest_id), UNIQUE (tenant_id, campus_id, host_id, principal_id),
  FOREIGN KEY (tenant_id, campus_id, principal_id) REFERENCES identity_profiles ON DELETE CASCADE,
  CHECK (expires_at > created_at)
);
CREATE INDEX identity_recent_guests ON identity_guest_links (tenant_id, campus_id, host_id, expires_at);

CREATE TABLE identity_notices (
  tenant_id text NOT NULL, campus_id text NOT NULL, purpose_id text NOT NULL,
  title text NOT NULL, notice_text text NOT NULL, retired_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (tenant_id, campus_id, purpose_id, version), FOREIGN KEY (tenant_id, campus_id) REFERENCES identity_sites
);
CREATE UNIQUE INDEX identity_current_notice ON identity_notices (tenant_id, campus_id, purpose_id) WHERE retired_at IS NULL;
CREATE TABLE identity_choices (
  tenant_id text NOT NULL, campus_id text NOT NULL, principal_id text NOT NULL, purpose_id text NOT NULL,
  notice_version bigint NOT NULL, decision text NOT NULL CHECK (decision IN ('ACCEPTED', 'DECLINED', 'WITHDRAWN')),
  created_at timestamptz NOT NULL DEFAULT now(), version bigint NOT NULL CHECK (version > 0),
  PRIMARY KEY (tenant_id, campus_id, principal_id, purpose_id, version),
  FOREIGN KEY (tenant_id, campus_id, purpose_id, notice_version) REFERENCES identity_notices
);

CREATE TABLE identity_privacy_requests (
  tenant_id text NOT NULL, campus_id text NOT NULL, request_id text NOT NULL, principal_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('ACCESS', 'CORRECTION', 'ERASURE', 'WITHDRAWAL')),
  evidence_ref text, result_ref text,
  state text NOT NULL CHECK (state IN ('REQUESTED', 'PROCESSING', 'RESTRICTED', 'COMPLETED')),
  created_at timestamptz NOT NULL DEFAULT now(), version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (tenant_id, campus_id, request_id), FOREIGN KEY (tenant_id, campus_id) REFERENCES identity_sites,
  CHECK (state <> 'COMPLETED' OR result_ref IS NOT NULL)
);
CREATE INDEX identity_privacy_status ON identity_privacy_requests (tenant_id, campus_id, principal_id, state);
CREATE TABLE identity_privacy_receipts (
  tenant_id text NOT NULL, campus_id text NOT NULL, request_id text NOT NULL,
  destination_id text NOT NULL, receipt_ref text, received_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (tenant_id, campus_id, request_id, destination_id),
  FOREIGN KEY (tenant_id, campus_id, request_id) REFERENCES identity_privacy_requests,
  CHECK ((receipt_ref IS NULL) = (received_at IS NULL))
);

CREATE TABLE identity_revocations (
  tenant_id text NOT NULL, campus_id text NOT NULL, case_id text NOT NULL,
  membership_id text, grant_id text, legacy_proof_ref text,
  cancellations text NOT NULL CHECK (cancellations IN ('PENDING', 'VERIFIED', 'NOT_APPLICABLE')),
  inventory text NOT NULL CHECK (inventory IN ('PENDING', 'VERIFIED', 'NOT_APPLICABLE')),
  created_at timestamptz NOT NULL DEFAULT now(), version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (tenant_id, campus_id, case_id),
  UNIQUE (tenant_id, campus_id, membership_id), UNIQUE (tenant_id, campus_id, grant_id),
  FOREIGN KEY (tenant_id, campus_id, membership_id) REFERENCES identity_memberships,
  FOREIGN KEY (tenant_id, campus_id, grant_id) REFERENCES identity_grants,
  CHECK (num_nonnulls(membership_id, grant_id) = 1)
);
CREATE INDEX identity_pending_denials ON identity_revocations (tenant_id, campus_id, created_at)
  WHERE legacy_proof_ref IS NULL OR cancellations = 'PENDING' OR inventory = 'PENDING';

-- Apply the same restrictive scope to every allow policy, including maintenance.
-- Privileged roles below are private operations set only by the trusted transaction helper.
DO $scope$
DECLARE
  relation_name text;
  predicate constant text := $predicate$
    tenant_id = nullif(current_setting('app.tenant_id', true),'')
    AND campus_id = nullif(current_setting('app.campus_id', true),'')
    AND nullif(current_setting('app.actor_id', true),'') IS NOT NULL
    AND nullif(current_setting('app.resource_id', true),'') IS NOT NULL
    AND nullif(current_setting('app.role', true),'') IS NOT NULL
  $predicate$;
BEGIN
  FOREACH relation_name IN ARRAY ARRAY[
    'identity_accounts', 'identity_sessions', 'identity_sites', 'identity_rules', 'identity_memberships',
    'identity_grants', 'identity_challenges', 'identity_imports', 'identity_import_rows', 'identity_reviews',
    'identity_profiles', 'identity_guest_links', 'identity_notices', 'identity_choices',
    'identity_privacy_requests', 'identity_privacy_receipts', 'identity_revocations'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', relation_name);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', relation_name);
    EXECUTE format('CREATE POLICY exact_scope ON %I AS RESTRICTIVE USING (%s) WITH CHECK (%s)',
      relation_name, predicate, predicate);
  END LOOP;
  FOREACH relation_name IN ARRAY ARRAY['identity_accounts', 'identity_sessions', 'identity_challenges', 'identity_profiles'] LOOP
    EXECUTE format($sql$CREATE POLICY private_account ON %I
      USING (current_setting('app.role',true) = 'identity-auth'
        AND principal_id = nullif(current_setting('app.resource_id',true),''))$sql$, relation_name);
  END LOOP;
  FOREACH relation_name IN ARRAY ARRAY['identity_sites', 'identity_rules', 'identity_memberships', 'identity_grants',
      'identity_imports', 'identity_import_rows', 'identity_reviews', 'identity_revocations'] LOOP
    EXECUTE format($sql$CREATE POLICY scoped_administration ON %I
      USING (current_setting('app.role',true) = 'identity-provision'
        AND tenant_id = nullif(current_setting('app.resource_id',true),''))$sql$, relation_name);
  END LOOP;
END
$scope$;

-- Lookup-only roles have column grants for handles, never secrets or profile ciphertext.
CREATE POLICY find_challenge ON identity_challenges FOR SELECT
  USING (current_setting('app.role',true) = 'identity-challenge'
    AND CASE WHEN kind = 'CODE' THEN encode(verifier,'hex') ELSE challenge_id END
      = nullif(current_setting('app.resource_id',true),''));
CREATE POLICY find_contact ON identity_profiles FOR SELECT
  USING (current_setting('app.role',true) = 'identity-lookup'
    AND encode(contact_key,'hex') = nullif(current_setting('app.resource_id',true),''));
CREATE POLICY find_account ON identity_accounts FOR SELECT
  USING (current_setting('app.role',true) = 'identity-lookup'
    AND encode(account_key,'hex') = nullif(current_setting('app.resource_id',true),''));
CREATE INDEX identity_code_lookup ON identity_challenges (tenant_id, campus_id,
  (CASE WHEN kind = 'CODE' THEN encode(verifier,'hex') ELSE challenge_id END));
CREATE INDEX identity_contact_digest ON identity_profiles (tenant_id, campus_id, encode(contact_key,'hex'));
CREATE INDEX identity_account_digest ON identity_accounts (encode(account_key,'hex'));

-- Personal records belong to the actor. The separate resource identifies their
-- employment, visitor member or administrative tenant, never a substitute actor.
-- Grant only the membership columns needed for this check to the runtime role.
CREATE POLICY active_personal_membership ON identity_memberships FOR SELECT
  USING (principal_id = nullif(current_setting('app.actor_id',true),'') AND state = 'ACTIVE'
    AND CASE current_setting('app.role',true)
      WHEN 'employee' THEN source IN ('INDIVIDUAL','BULK','DOMAIN','CODES')
        AND membership_id = nullif(current_setting('app.resource_id',true),'')
      WHEN 'visitor' THEN source = 'VISITOR'
        AND membership_id = nullif(current_setting('app.resource_id',true),'')
      WHEN 'tenant-admin' THEN source = 'ADMIN' AND tenant_id = nullif(current_setting('app.resource_id',true),'')
      ELSE false END);
CREATE POLICY current_duty ON identity_grants FOR SELECT
  USING (principal_id = nullif(current_setting('app.actor_id',true),'')
    AND role::text = nullif(current_setting('app.role',true),'')
    AND resource_id = nullif(current_setting('app.resource_id',true),'')
    AND grant_id = nullif(current_setting('app.grant_id',true),'')
    AND version::text = nullif(current_setting('app.grant_version',true),'')
    AND shift_id IS NOT DISTINCT FROM nullif(current_setting('app.shift_id',true),'')
    AND starts_at <= statement_timestamp() AND (ends_at IS NULL OR statement_timestamp() < ends_at)
    AND revoked_at IS NULL
    AND (role NOT IN ('employee','visitor','tenant-admin') OR EXISTS (
      SELECT FROM identity_memberships m WHERE m.tenant_id = identity_grants.tenant_id
        AND m.campus_id = identity_grants.campus_id AND m.principal_id = identity_grants.principal_id
        AND m.membership_id = identity_grants.membership_id)));
-- The following EXISTS checks are invoker reads subject to both exact_scope
-- and current_duty. Each role list excludes the private provisioning policy.
CREATE POLICY own_guest_links ON identity_guest_links
  USING (host_id = nullif(current_setting('app.actor_id',true),'')
    AND current_setting('app.role',true) IN ('employee', 'tenant-admin')
    AND EXISTS (SELECT FROM identity_grants));
CREATE POLICY maintain_notices ON identity_notices
  USING (current_setting('app.role',true) = 'identity-privacy'
    AND purpose_id = nullif(current_setting('app.resource_id',true),''));
CREATE POLICY published_notices ON identity_notices FOR SELECT
  USING (retired_at IS NULL AND current_setting('app.role',true) IN ('employee', 'visitor')
    AND EXISTS (SELECT FROM identity_grants));
CREATE POLICY read_choices ON identity_choices FOR SELECT
  USING (principal_id = nullif(current_setting('app.actor_id',true),'')
    AND current_setting('app.role',true) IN ('employee', 'visitor')
    AND EXISTS (SELECT FROM identity_grants));
CREATE POLICY append_choices ON identity_choices FOR INSERT
  WITH CHECK (principal_id = nullif(current_setting('app.actor_id',true),'')
    AND current_setting('app.role',true) IN ('employee', 'visitor')
    AND EXISTS (SELECT FROM identity_grants));
CREATE POLICY process_choices ON identity_choices FOR SELECT
  USING (current_setting('app.role',true) = 'identity-privacy'
    AND principal_id = nullif(current_setting('app.resource_id',true),''));
CREATE POLICY erase_expired_choices ON identity_choices FOR DELETE
  USING (current_setting('app.role',true) = 'identity-erasure'
    AND principal_id = nullif(current_setting('app.resource_id',true),''));
CREATE POLICY own_requests ON identity_privacy_requests FOR SELECT
  USING (principal_id = nullif(current_setting('app.actor_id',true),'')
    AND current_setting('app.role',true) IN ('employee', 'visitor')
    AND EXISTS (SELECT FROM identity_grants));
CREATE POLICY process_requests ON identity_privacy_requests
  USING (current_setting('app.role',true) = 'identity-privacy'
    AND principal_id = nullif(current_setting('app.resource_id',true),''));
CREATE POLICY process_receipts ON identity_privacy_receipts
  USING (current_setting('app.role',true) = 'identity-privacy'
    AND request_id = nullif(current_setting('app.resource_id',true),''));
