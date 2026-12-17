-- Private PostgreSQL 16 database. Shared inbox, idempotency, audit and outbox are installed separately.
CREATE TABLE notification_templates (
  tenant_id text NOT NULL, campus_id text NOT NULL, resource_id text NOT NULL,
  id text NOT NULL, version bigint NOT NULL CHECK (version > 0),
  channel text NOT NULL CHECK (channel IN ('SMS','EMAIL','PUSH','WHATSAPP')),
  purpose text NOT NULL CHECK (purpose <> ''),
  sender_ref text NOT NULL CHECK (sender_ref <> ''),
  approval_ref text NOT NULL CHECK (approval_ref <> ''),
  approved_at timestamptz NOT NULL, retired_at timestamptz,
  PRIMARY KEY (tenant_id, campus_id, resource_id, id, version),
  UNIQUE (tenant_id, campus_id, resource_id, id, version, channel, purpose),
  CHECK (retired_at IS NULL OR retired_at >= approved_at)
);

CREATE TABLE notification_bindings (
  tenant_id text NOT NULL, campus_id text NOT NULL, resource_id text NOT NULL,
  id text NOT NULL, actor_id text NOT NULL, role_id text NOT NULL, shift_id text,
  grant_id text NOT NULL, grant_version bigint NOT NULL CHECK (grant_version >= 0),
  session_id text NOT NULL, installation_id text NOT NULL,
  app text NOT NULL CHECK (app IN ('employee','security','parking-valet','delivery-runner','facilities','front-office')),
  platform text NOT NULL CHECK (platform IN ('IOS','ANDROID')),
  token_ref text, created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL, revoked_at timestamptz,
  version bigint NOT NULL DEFAULT 1,
  PRIMARY KEY (tenant_id, campus_id, id),
  UNIQUE (tenant_id, campus_id, resource_id, id, actor_id),
  CHECK (expires_at > created_at),
  CHECK ((app = 'employee' AND shift_id IS NULL) OR
         (app <> 'employee' AND shift_id IS NOT NULL AND shift_id <> '')),
  CHECK ((revoked_at IS NULL AND version = 1 AND token_ref IS NOT NULL AND token_ref <> '') OR
         (revoked_at IS NOT NULL AND revoked_at >= created_at AND version = 2 AND token_ref IS NULL))
);
CREATE UNIQUE INDEX notification_active_installation
  ON notification_bindings (tenant_id, campus_id, app, installation_id) WHERE revoked_at IS NULL;
CREATE INDEX notification_grant_cleanup
  ON notification_bindings (tenant_id, campus_id, grant_id, session_id) WHERE revoked_at IS NULL;

CREATE TABLE notification_messages (
  tenant_id text NOT NULL, campus_id text NOT NULL, resource_id text NOT NULL,
  id text NOT NULL, source_service text NOT NULL, purpose text NOT NULL,
  business_key text NOT NULL CHECK (business_key <> ''),
  provider_key text NOT NULL CHECK (provider_key <> ''),
  origin_grant_id text NOT NULL, origin_grant_version bigint NOT NULL CHECK (origin_grant_version >= 0),
  recipient_id text NOT NULL, recipient_role text NOT NULL, shift_id text,
  visit_id text, member_id text,
  state text NOT NULL CHECK (state IN
    ('QUEUED','DISPATCHING','UNKNOWN','ACCEPTED','DELIVERED','RETRY_WAIT','FAILED','SUPPRESSED')),
  recorded_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL,
  next_attempt_at timestamptz, version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (tenant_id, campus_id, id),
  UNIQUE (tenant_id, campus_id, source_service, purpose, business_key),
  UNIQUE (tenant_id, campus_id, provider_key),
  UNIQUE (tenant_id, campus_id, resource_id, id, recipient_id, purpose),
  CHECK (expires_at > recorded_at),
  CHECK ((state = 'RETRY_WAIT') = (next_attempt_at IS NOT NULL)),
  CHECK (next_attempt_at IS NULL OR next_attempt_at < expires_at),
  CHECK ((purpose = 'HOST_ARRIVAL' AND source_service = 'visitors-and-parcels' AND
          visit_id IS NOT NULL AND member_id IS NOT NULL) OR
         (purpose <> 'HOST_ARRIVAL' AND visit_id IS NULL AND member_id IS NULL))
);
CREATE UNIQUE INDEX notification_host_once
  ON notification_messages (tenant_id, campus_id, visit_id, member_id, recipient_id)
  WHERE purpose = 'HOST_ARRIVAL';
CREATE INDEX notification_due
  ON notification_messages (tenant_id, campus_id, resource_id, state, next_attempt_at, recorded_at)
  WHERE state IN ('QUEUED','RETRY_WAIT','DISPATCHING','UNKNOWN','ACCEPTED');

CREATE TABLE notification_attempts (
  tenant_id text NOT NULL, campus_id text NOT NULL, resource_id text NOT NULL,
  notification_id text NOT NULL, id text NOT NULL, ordinal integer NOT NULL CHECK (ordinal > 0),
  recipient_id text NOT NULL, purpose text NOT NULL, channel text NOT NULL,
  template_id text NOT NULL, template_version bigint NOT NULL,
  provider_account_id text NOT NULL, interface_version text NOT NULL CHECK (interface_version <> ''),
  environment text NOT NULL CHECK (environment IN ('SIMULATION','SANDBOX','LIVE')),
  binding_id text, hint_id text,
  outcome text NOT NULL CHECK (outcome IN
    ('DISPATCHING','UNKNOWN','ACCEPTED','DELIVERED','RETRYABLE_FAILURE','PERMANENT_FAILURE')),
  created_at timestamptz NOT NULL DEFAULT now(), version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (tenant_id, campus_id, id),
  UNIQUE (tenant_id, campus_id, notification_id, ordinal),
  UNIQUE (tenant_id, campus_id, resource_id, notification_id, id),
  UNIQUE (tenant_id, campus_id, hint_id),
  FOREIGN KEY (tenant_id, campus_id, resource_id, notification_id, recipient_id, purpose)
    REFERENCES notification_messages (tenant_id, campus_id, resource_id, id, recipient_id, purpose),
  FOREIGN KEY (tenant_id, campus_id, resource_id, template_id, template_version, channel, purpose)
    REFERENCES notification_templates (tenant_id, campus_id, resource_id, id, version, channel, purpose),
  FOREIGN KEY (tenant_id, campus_id, resource_id, binding_id, recipient_id)
    REFERENCES notification_bindings (tenant_id, campus_id, resource_id, id, actor_id),
  CHECK ((channel = 'PUSH' AND binding_id IS NOT NULL AND hint_id IS NOT NULL) OR
         (channel <> 'PUSH' AND binding_id IS NULL AND hint_id IS NULL))
);
-- Only proved non-delivery releases the slot, including for a different channel.
CREATE UNIQUE INDEX notification_one_live_attempt
  ON notification_attempts (tenant_id, campus_id, notification_id)
  WHERE outcome IN ('DISPATCHING','UNKNOWN','ACCEPTED','DELIVERED');

-- An out-of-order callback cannot reopen a settled attempt. Append late evidence separately.
CREATE FUNCTION guard_notification_attempt() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.outcome IN ('DELIVERED','RETRYABLE_FAILURE','PERMANENT_FAILURE')
    OR (OLD.outcome = 'ACCEPTED' AND NEW.outcome NOT IN ('DELIVERED','PERMANENT_FAILURE'))
    OR NEW.outcome IN ('DISPATCHING', OLD.outcome)
    OR NEW.version <> OLD.version + 1 THEN
    RAISE EXCEPTION 'Invalid notification attempt transition' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION guard_notification_attempt() FROM PUBLIC;
CREATE TRIGGER validate_notification_attempt BEFORE UPDATE ON notification_attempts
  FOR EACH ROW EXECUTE FUNCTION guard_notification_attempt();

CREATE TABLE notification_receipts (
  tenant_id text NOT NULL, campus_id text NOT NULL, resource_id text NOT NULL,
  id text NOT NULL, notification_id text NOT NULL, attempt_id text NOT NULL,
  outcome text NOT NULL CHECK (outcome IN
    ('UNKNOWN','ACCEPTED','DELIVERED','RETRYABLE_FAILURE','PERMANENT_FAILURE')),
  observed_at timestamptz NOT NULL, recorded_at timestamptz NOT NULL DEFAULT now(),
  version bigint NOT NULL DEFAULT 1 CHECK (version = 1),
  PRIMARY KEY (tenant_id, campus_id, id),
  FOREIGN KEY (tenant_id, campus_id, resource_id, notification_id, attempt_id)
    REFERENCES notification_attempts (tenant_id, campus_id, resource_id, notification_id, id)
);
CREATE INDEX notification_receipt_history
  ON notification_receipts (tenant_id, campus_id, notification_id, attempt_id, recorded_at);

-- A transaction-local verified worker context is mandatory for all mutations.
-- With an ALL policy PostgreSQL applies USING to writes as WITH CHECK too.
ALTER TABLE notification_templates ENABLE ROW LEVEL SECURITY;
ALTER TABLE notification_templates FORCE ROW LEVEL SECURITY;
CREATE POLICY template_worker ON notification_templates USING (
  tenant_id = nullif(current_setting('app.tenant_id', true),'') AND
  campus_id = nullif(current_setting('app.campus_id', true),'') AND
  resource_id = nullif(current_setting('app.resource_id', true),'') AND
  nullif(current_setting('app.actor_id', true),'') IS NOT NULL AND
  current_setting('app.role', true) = 'notification-worker'
);

ALTER TABLE notification_bindings ENABLE ROW LEVEL SECURITY;
ALTER TABLE notification_bindings FORCE ROW LEVEL SECURITY;
CREATE POLICY binding_worker ON notification_bindings USING (
  tenant_id = nullif(current_setting('app.tenant_id', true),'') AND
  campus_id = nullif(current_setting('app.campus_id', true),'') AND
  resource_id = nullif(current_setting('app.resource_id', true),'') AND
  nullif(current_setting('app.actor_id', true),'') IS NOT NULL AND
  current_setting('app.role', true) = 'notification-worker'
);
CREATE POLICY binding_owner ON notification_bindings FOR SELECT USING (
  tenant_id = nullif(current_setting('app.tenant_id', true),'') AND
  campus_id = nullif(current_setting('app.campus_id', true),'') AND
  resource_id = nullif(current_setting('app.resource_id', true),'') AND
  actor_id = nullif(current_setting('app.actor_id', true),'') AND
  role_id = nullif(current_setting('app.role', true),'') AND
  shift_id IS NOT DISTINCT FROM nullif(current_setting('app.shift_id', true),'')
);

ALTER TABLE notification_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE notification_messages FORCE ROW LEVEL SECURITY;
CREATE POLICY message_worker ON notification_messages USING (
  tenant_id = nullif(current_setting('app.tenant_id', true),'') AND
  campus_id = nullif(current_setting('app.campus_id', true),'') AND
  resource_id = nullif(current_setting('app.resource_id', true),'') AND
  nullif(current_setting('app.actor_id', true),'') IS NOT NULL AND
  current_setting('app.role', true) = 'notification-worker'
);
CREATE POLICY message_recipient ON notification_messages FOR SELECT USING (
  tenant_id = nullif(current_setting('app.tenant_id', true),'') AND
  campus_id = nullif(current_setting('app.campus_id', true),'') AND
  resource_id = nullif(current_setting('app.resource_id', true),'') AND
  recipient_id = nullif(current_setting('app.actor_id', true),'') AND
  recipient_role = nullif(current_setting('app.role', true),'') AND
  shift_id IS NOT DISTINCT FROM nullif(current_setting('app.shift_id', true),'')
);

ALTER TABLE notification_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE notification_attempts FORCE ROW LEVEL SECURITY;
CREATE POLICY attempt_worker ON notification_attempts USING (
  tenant_id = nullif(current_setting('app.tenant_id', true),'') AND
  campus_id = nullif(current_setting('app.campus_id', true),'') AND
  resource_id = nullif(current_setting('app.resource_id', true),'') AND
  nullif(current_setting('app.actor_id', true),'') IS NOT NULL AND
  current_setting('app.role', true) = 'notification-worker'
);

ALTER TABLE notification_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE notification_receipts FORCE ROW LEVEL SECURITY;
CREATE POLICY receipt_read ON notification_receipts FOR SELECT USING (
  tenant_id = nullif(current_setting('app.tenant_id', true),'') AND
  campus_id = nullif(current_setting('app.campus_id', true),'') AND
  resource_id = nullif(current_setting('app.resource_id', true),'') AND
  nullif(current_setting('app.actor_id', true),'') IS NOT NULL AND
  current_setting('app.role', true) = 'notification-worker'
);
CREATE POLICY receipt_insert ON notification_receipts FOR INSERT WITH CHECK (
  tenant_id = nullif(current_setting('app.tenant_id', true),'') AND
  campus_id = nullif(current_setting('app.campus_id', true),'') AND
  resource_id = nullif(current_setting('app.resource_id', true),'') AND
  nullif(current_setting('app.actor_id', true),'') IS NOT NULL AND
  current_setting('app.role', true) = 'notification-worker'
);
