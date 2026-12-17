-- Private PostgreSQL 16 database. The migration role owns these objects.
-- Runtime identities have explicit privileges and no ownership or BYPASSRLS.
CREATE TABLE content_publications (
  tenant_id text NOT NULL,
  campus_id text NOT NULL,
  id text NOT NULL,
  publication_key text NOT NULL,
  owner_role text NOT NULL CHECK (owner_role IN ('content','outlet')),
  owner_resource_id text NOT NULL,
  grant_id text NOT NULL,
  grant_version bigint NOT NULL CHECK (grant_version >= 0),
  title text NOT NULL CHECK (length(btrim(title)) BETWEEN 1 AND 140),
  content jsonb NOT NULL CHECK (jsonb_typeof(content) = 'object'),
  kind text GENERATED ALWAYS AS (content->>'kind') STORED NOT NULL,
  state text NOT NULL DEFAULT 'DRAFT' CHECK (state IN ('DRAFT','SCHEDULED','LIVE','WITHDRAWN')),
  starts_at timestamptz,
  ends_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (tenant_id, campus_id, id),
  UNIQUE (tenant_id, campus_id, owner_role, owner_resource_id, publication_key),
  CHECK (kind IN ('HOME','NEWS','ANNOUNCEMENT','BANNER','LISTING','OFFER','PAID_PLACEMENT','GALLERY','POLL','SURVEY')),
  CHECK (owner_role <> 'outlet' OR (kind = 'OFFER'
    AND content #>> '{sponsor,kind}' = 'OUTLET'
    AND content #>> '{sponsor,outletId}' = owner_resource_id) IS TRUE),
  CHECK ((starts_at IS NULL AND ends_at IS NULL AND state IN ('DRAFT','WITHDRAWN'))
    OR (starts_at IS NOT NULL AND ends_at IS NOT NULL AND starts_at < ends_at AND state <> 'DRAFT'))
);
CREATE INDEX content_active ON content_publications (tenant_id, campus_id, kind, starts_at DESC, id)
  INCLUDE (ends_at, version) WHERE state = 'LIVE';
CREATE INDEX content_outlet_offers ON content_publications
  (tenant_id, campus_id, (content #>> '{sponsor,outletId}'), ends_at) WHERE kind = 'OFFER' AND state = 'LIVE';
CREATE INDEX content_activation ON content_publications (tenant_id, campus_id, owner_resource_id, starts_at)
  WHERE state = 'SCHEDULED';
CREATE INDEX content_expiration ON content_publications (tenant_id, campus_id, owner_resource_id, ends_at)
  WHERE state IN ('LIVE','SCHEDULED');

-- Validate transitions even when a scheduled task races an editor.
CREATE FUNCTION guard_content_transition() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.state <> 'DRAFT' OR NEW.version <> 1 THEN
      RAISE EXCEPTION 'publication must start as a draft' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF (NEW.tenant_id, NEW.campus_id, NEW.id, NEW.publication_key, NEW.owner_role, NEW.owner_resource_id,
      NEW.created_at, NEW.content->>'kind') IS DISTINCT FROM
     (OLD.tenant_id, OLD.campus_id, OLD.id, OLD.publication_key, OLD.owner_role, OLD.owner_resource_id,
      OLD.created_at, OLD.content->>'kind')
     OR NEW.version <> OLD.version + 1 OR OLD.state = 'WITHDRAWN'
     OR (NEW.state = 'DRAFT' AND OLD.state <> 'DRAFT')
     OR (OLD.state = 'LIVE' AND NEW.state NOT IN ('LIVE','WITHDRAWN'))
     OR (OLD.state = 'LIVE' AND OLD.content->>'kind' IN ('POLL','SURVEY') AND NEW.content <> OLD.content)
     OR (OLD.state = 'LIVE' AND (NEW.starts_at, NEW.ends_at) IS DISTINCT FROM (OLD.starts_at, OLD.ends_at))
     OR (NEW.state = 'SCHEDULED' AND NEW.starts_at <= statement_timestamp())
     OR (NEW.state = 'LIVE' AND NOT (NEW.starts_at <= statement_timestamp() AND statement_timestamp() < NEW.ends_at))
     OR (NEW.state = 'WITHDRAWN' AND (NEW.content, NEW.title, NEW.starts_at, NEW.ends_at)
         IS DISTINCT FROM (OLD.content, OLD.title, OLD.starts_at, OLD.ends_at)) THEN
    RAISE EXCEPTION 'invalid publication transition' USING ERRCODE = '23514';
  END IF;
  IF current_setting('app.role', true) = 'content-scheduler' AND (
    (NEW.content, NEW.title, NEW.starts_at, NEW.ends_at, NEW.grant_id, NEW.grant_version)
      IS DISTINCT FROM (OLD.content, OLD.title, OLD.starts_at, OLD.ends_at, OLD.grant_id, OLD.grant_version)
    OR NOT ((OLD.state = 'SCHEDULED' AND NEW.state = 'LIVE')
        OR (OLD.state IN ('SCHEDULED','LIVE') AND NEW.state = 'WITHDRAWN' AND OLD.ends_at <= statement_timestamp()))
  ) THEN
    RAISE EXCEPTION 'not a due publication job' USING ERRCODE = '23514';
  END IF;
  NEW.updated_at := statement_timestamp();
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION guard_content_transition() FROM PUBLIC;
CREATE TRIGGER guard_content_transition BEFORE INSERT OR UPDATE ON content_publications
  FOR EACH ROW EXECUTE FUNCTION guard_content_transition();

CREATE TABLE content_responses (
  tenant_id text NOT NULL,
  campus_id text NOT NULL,
  id text NOT NULL,
  publication_id text NOT NULL,
  publication_version bigint NOT NULL CHECK (publication_version > 0),
  actor_id text NOT NULL,
  answers jsonb NOT NULL CHECK (jsonb_typeof(answers) = 'array' AND jsonb_array_length(answers) BETWEEN 1 AND 20),
  version bigint NOT NULL DEFAULT 1 CHECK (version = 1),
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (tenant_id, campus_id, id),
  UNIQUE (tenant_id, campus_id, publication_id, actor_id),
  FOREIGN KEY (tenant_id, campus_id, publication_id) REFERENCES content_publications (tenant_id, campus_id, id)
);

CREATE TABLE content_ratings (
  tenant_id text NOT NULL,
  campus_id text NOT NULL,
  id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('OUTLET','EVENT','SERVICE')),
  subject_id text NOT NULL,
  evidence_id text NOT NULL,
  actor_id text NOT NULL,
  recipient_resource_id text NOT NULL,
  lobby_resource_id text,
  score smallint NOT NULL CHECK (score BETWEEN 1 AND 5),
  version bigint NOT NULL DEFAULT 1 CHECK (version = 1),
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (tenant_id, campus_id, id),
  UNIQUE (tenant_id, campus_id, kind, evidence_id),
  CHECK ((kind = 'SERVICE') = (lobby_resource_id IS NOT NULL)),
  CHECK (kind <> 'OUTLET' OR recipient_resource_id = subject_id),
  CHECK (kind <> 'SERVICE' OR subject_id = evidence_id)
);
CREATE INDEX content_rating_summary ON content_ratings
  (tenant_id, campus_id, kind, subject_id, recipient_resource_id) INCLUDE (score);
CREATE INDEX content_lobby_summary ON content_ratings
  (tenant_id, campus_id, lobby_resource_id, subject_id) INCLUDE (score) WHERE kind = 'SERVICE';

-- Restrictive scope is ANDed with every role-specific policy, including inserts and post-update rows.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['content_publications','content_responses','content_ratings'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($policy$
      CREATE POLICY content_scope ON %I AS RESTRICTIVE FOR ALL USING (
        tenant_id = nullif(current_setting('app.tenant_id', true), '')
        AND campus_id = nullif(current_setting('app.campus_id', true), '')
        AND tenant_id ~ '^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$'
        AND campus_id ~ '^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$'
        AND nullif(current_setting('app.actor_id', true), '') ~ '^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$'
        AND nullif(current_setting('app.resource_id', true), '') ~ '^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$'
      )
    $policy$, t);
  END LOOP;
END;
$$;

CREATE POLICY read_publication ON content_publications FOR SELECT USING (
  (owner_resource_id = current_setting('app.resource_id', true)
    AND current_setting('app.role', true) IN (owner_role,'content-scheduler'))
  OR (current_setting('app.role', true) = 'site-admin' AND owner_role = 'content'
    AND owner_resource_id = current_setting('app.resource_id', true))
  OR (state = 'LIVE' AND starts_at <= statement_timestamp() AND statement_timestamp() < ends_at AND (
    current_setting('app.role', true) = 'employee'
    OR (current_setting('app.role', true) = 'tenant-admin'
      AND kind IN ('OFFER','PAID_PLACEMENT','NEWS','ANNOUNCEMENT','POLL','SURVEY','GALLERY'))
    OR (current_setting('app.role', true) = 'site-admin' AND kind = 'LISTING')
    OR (current_setting('app.role', true) = 'outlet' AND kind = 'LISTING'
      AND content->>'outletId' = current_setting('app.resource_id', true))
  ))
);
CREATE POLICY add_publication ON content_publications FOR INSERT WITH CHECK (
  owner_role = current_setting('app.role', true) AND owner_resource_id = current_setting('app.resource_id', true)
);
CREATE POLICY change_publication ON content_publications FOR UPDATE USING (
  owner_resource_id = current_setting('app.resource_id', true)
  AND current_setting('app.role', true) IN (owner_role,'content-scheduler')
);

CREATE POLICY respond ON content_responses FOR INSERT WITH CHECK (
  current_setting('app.role', true) = 'employee' AND actor_id = current_setting('app.actor_id', true)
  AND EXISTS (
    SELECT 1 FROM content_publications p
    WHERE (p.tenant_id, p.campus_id, p.id, p.version) =
          (content_responses.tenant_id, content_responses.campus_id, publication_id, publication_version)
      AND p.kind IN ('POLL','SURVEY') AND p.state = 'LIVE'
  )
);
CREATE POLICY read_response ON content_responses FOR SELECT USING (
  (current_setting('app.role', true) = 'employee' AND actor_id = current_setting('app.actor_id', true))
  OR (current_setting('app.role', true) = 'content' AND EXISTS (
    SELECT 1 FROM content_publications p
    WHERE (p.tenant_id, p.campus_id, p.id) =
          (content_responses.tenant_id, content_responses.campus_id, publication_id)
  ))
);
CREATE POLICY rate ON content_ratings FOR INSERT WITH CHECK (
  actor_id = current_setting('app.actor_id', true) AND (
    current_setting('app.role', true) = 'employee'
    OR (current_setting('app.role', true) = 'tenant-admin' AND kind = 'SERVICE')
  )
);
CREATE POLICY read_rating ON content_ratings FOR SELECT USING (
  (current_setting('app.role', true) IN ('employee','tenant-admin') AND actor_id = current_setting('app.actor_id', true))
  OR (recipient_resource_id = current_setting('app.resource_id', true) AND (
    (kind = 'OUTLET' AND current_setting('app.role', true) = 'outlet')
    OR (kind = 'EVENT' AND current_setting('app.role', true) = 'organiser')
  ))
  OR (kind = 'SERVICE' AND nullif(current_setting('app.shift_id', true), '') ~ '^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$' AND (
    (current_setting('app.role', true) = 'facilities' AND recipient_resource_id = current_setting('app.resource_id', true))
    OR (current_setting('app.role', true) = 'lobby-manager' AND lobby_resource_id = current_setting('app.resource_id', true))
  ))
);
