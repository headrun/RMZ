-- PostgreSQL 16, private Payments database. Apply once in a migration transaction.
-- The common migration owns request outcomes, audit, inbox and outbox.
CREATE DOMAIN finance_paise AS bigint CHECK (VALUE BETWEEN 0 AND 9007199254740991);

CREATE TABLE finance_terms (
  tenant_id text NOT NULL, campus_id text NOT NULL, partner_id text NOT NULL,
  partner_kind text NOT NULL CHECK (partner_kind IN ('OUTLET','ORGANISER')),
  terms_id text NOT NULL, version bigint NOT NULL CHECK (version > 0),
  effective_at timestamptz NOT NULL, approval_id text NOT NULL, rules_id text NOT NULL,
  partner_share_bps integer NOT NULL CHECK (partner_share_bps BETWEEN 0 AND 10000),
  due_basis text NOT NULL CHECK (due_basis IN ('FULFILMENT','POST_EVENT')),
  delay_days integer NOT NULL CHECK (delay_days >= 0),
  CHECK (due_basis <> 'POST_EVENT' OR partner_kind = 'ORGANISER'),
  PRIMARY KEY (tenant_id,campus_id,terms_id),
  UNIQUE (tenant_id,campus_id,partner_kind,partner_id,version),
  UNIQUE (tenant_id,campus_id,partner_kind,partner_id,effective_at),
  UNIQUE (tenant_id,campus_id,partner_kind,partner_id,terms_id),
  UNIQUE (tenant_id,campus_id,approval_id)
);

CREATE TABLE payment_obligations (
  tenant_id text NOT NULL, campus_id text NOT NULL, obligation_id text NOT NULL,
  source_type text NOT NULL CHECK (source_type IN ('PARKING','EV','FOOD','BOOKING','EVENT')),
  source_id text NOT NULL, payer_id text NOT NULL, resource_id text NOT NULL,
  price_snapshot_id text NOT NULL, terms_id text, partner_kind text, partner_id text,
  gross_paise finance_paise NOT NULL, discount_paise finance_paise NOT NULL,
  benefit_paise finance_paise NOT NULL, cash_due_paise finance_paise NOT NULL,
  status text NOT NULL CHECK (status IN ('OPEN','PENDING','CONFIRMED','COMMITTED',
    'REVERSING','PARTIALLY_REVERSED','REVERSED','EXPIRED','REJECTED','REVIEW')),
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (gross_paise = discount_paise + benefit_paise + cash_due_paise),
  CHECK (num_nonnulls(terms_id,partner_kind,partner_id) IN (0,3)),
  FOREIGN KEY (tenant_id,campus_id,partner_kind,partner_id,terms_id)
    REFERENCES finance_terms (tenant_id,campus_id,partner_kind,partner_id,terms_id),
  PRIMARY KEY (tenant_id,campus_id,obligation_id),
  UNIQUE (tenant_id,campus_id,source_type,source_id),
  UNIQUE (tenant_id,campus_id,obligation_id,cash_due_paise),
  UNIQUE (tenant_id,campus_id,obligation_id,partner_kind,partner_id,terms_id)
);
CREATE INDEX obligations_by_payer ON payment_obligations (tenant_id,campus_id,payer_id,created_at);

CREATE TABLE payment_attempts (
  tenant_id text NOT NULL, campus_id text NOT NULL, attempt_id text NOT NULL, obligation_id text NOT NULL,
  method text NOT NULL CHECK (method IN ('UPI','CARD','MEAL_CARD','FASTAG','HOST_BILLING')),
  amount_paise finance_paise NOT NULL CHECK (amount_paise > 0),
  reserved_refund_paise finance_paise NOT NULL DEFAULT 0 CHECK (reserved_refund_paise <= amount_paise),
  status text NOT NULL CHECK (status IN ('RESERVED','PENDING','DECLINED','FAILED','CAPTURED','BILLED','EXTRA_CAPTURE')),
  account_id text NOT NULL, provider_ref text, capture_id text,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0), created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((status IN ('CAPTURED','EXTRA_CAPTURE')) = (capture_id IS NOT NULL)),
  CHECK (status <> 'BILLED' OR (method = 'HOST_BILLING' AND provider_ref IS NOT NULL)),
  CHECK (method <> 'HOST_BILLING' OR capture_id IS NULL),
  CHECK (reserved_refund_paise = 0 OR status IN ('CAPTURED','EXTRA_CAPTURE')),
  PRIMARY KEY (tenant_id,campus_id,attempt_id),
  UNIQUE (tenant_id,campus_id,obligation_id,attempt_id),
  UNIQUE (tenant_id,campus_id,account_id,capture_id),
  FOREIGN KEY (tenant_id,campus_id,obligation_id,amount_paise)
    REFERENCES payment_obligations (tenant_id,campus_id,obligation_id,cash_due_paise)
);
-- A successful collection occupies the slot even after a reversal.
CREATE UNIQUE INDEX one_collection ON payment_attempts (tenant_id,campus_id,obligation_id)
  WHERE status IN ('RESERVED','PENDING','CAPTURED','BILLED');

CREATE TABLE funding_confirmations (
  tenant_id text NOT NULL, campus_id text NOT NULL, obligation_id text NOT NULL,
  receipt_id text NOT NULL, attempt_id text, cash_due_paise finance_paise NOT NULL,
  version bigint NOT NULL CHECK (version > 0), confirmed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id,campus_id,obligation_id),
  UNIQUE (tenant_id,campus_id,receipt_id),
  CHECK ((cash_due_paise = 0) = (attempt_id IS NULL)),
  FOREIGN KEY (tenant_id,campus_id,obligation_id,cash_due_paise)
    REFERENCES payment_obligations (tenant_id,campus_id,obligation_id,cash_due_paise),
  FOREIGN KEY (tenant_id,campus_id,obligation_id,attempt_id)
    REFERENCES payment_attempts (tenant_id,campus_id,obligation_id,attempt_id)
);

CREATE TABLE funding_decisions (
  tenant_id text NOT NULL, campus_id text NOT NULL, obligation_id text NOT NULL,
  decision_id text NOT NULL, version bigint NOT NULL CHECK (version > 0),
  decision text NOT NULL CHECK (decision IN ('POS_ACCEPTED','POS_REJECTED','COMMITTED','EXPIRED','REJECTED','CANCELLED')),
  decided_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id,campus_id,obligation_id,decision_id),
  FOREIGN KEY (tenant_id,campus_id,obligation_id) REFERENCES payment_obligations
);
CREATE UNIQUE INDEX one_fulfilment_decision ON funding_decisions (tenant_id,campus_id,obligation_id)
  WHERE decision <> 'CANCELLED';

CREATE TABLE payment_refunds (
  tenant_id text NOT NULL, campus_id text NOT NULL, refund_id text NOT NULL,
  obligation_id text NOT NULL, adjustment_id text NOT NULL, attempt_id text, provider_ref text,
  cash_paise finance_paise NOT NULL, benefit_paise finance_paise NOT NULL,
  points_restored bigint NOT NULL DEFAULT 0 CHECK (points_restored >= 0),
  points_reversed bigint NOT NULL DEFAULT 0 CHECK (points_reversed >= 0),
  status text NOT NULL CHECK (status IN ('RESERVED','PENDING','REVERSED','REVIEW')),
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0), created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id,campus_id,refund_id),
  UNIQUE (tenant_id,campus_id,obligation_id,adjustment_id),
  CHECK ((cash_paise = 0) = (attempt_id IS NULL)),
  FOREIGN KEY (tenant_id,campus_id,obligation_id) REFERENCES payment_obligations,
  FOREIGN KEY (tenant_id,campus_id,obligation_id,attempt_id)
    REFERENCES payment_attempts (tenant_id,campus_id,obligation_id,attempt_id)
);

CREATE TABLE finance_vouchers (
  tenant_id text NOT NULL, campus_id text NOT NULL, voucher_id text NOT NULL,
  issuance_id text NOT NULL, beneficiary_id text NOT NULL, resource_id text NOT NULL,
  use_for text NOT NULL CHECK (use_for IN ('FOOD','PARKING','BOOKING')),
  schedule_id text NOT NULL, rules_id text NOT NULL, valid_from timestamptz NOT NULL, expires_at timestamptz NOT NULL,
  -- 10000 means free use. The rules identify the funder and whether it is reimbursable.
  basis_points integer NOT NULL CHECK (basis_points BETWEEN 1 AND 10000),
  max_uses bigint NOT NULL CHECK (max_uses > 0),
  allocated_uses bigint NOT NULL DEFAULT 0 CHECK (allocated_uses BETWEEN 0 AND max_uses),
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0), CHECK (valid_from < expires_at),
  PRIMARY KEY (tenant_id,campus_id,voucher_id),
  UNIQUE (tenant_id,campus_id,issuance_id),
  UNIQUE (tenant_id,campus_id,beneficiary_id,voucher_id)
);

CREATE TABLE benefit_redemptions (
  tenant_id text NOT NULL, campus_id text NOT NULL, obligation_id text NOT NULL,
  redemption_id text NOT NULL, beneficiary_id text NOT NULL, voucher_id text,
  points bigint NOT NULL DEFAULT 0 CHECK (points >= 0), rules_id text NOT NULL,
  status text NOT NULL CHECK (status IN ('RESERVED','CONSUMED','RELEASED','RESTORED','CORRECTION')),
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0), created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id,campus_id,redemption_id),
  UNIQUE (tenant_id,campus_id,obligation_id),
  CHECK (voucher_id IS NOT NULL OR points > 0),
  FOREIGN KEY (tenant_id,campus_id,obligation_id) REFERENCES payment_obligations,
  FOREIGN KEY (tenant_id,campus_id,beneficiary_id,voucher_id)
    REFERENCES finance_vouchers (tenant_id,campus_id,beneficiary_id,voucher_id)
);

CREATE TABLE reward_entries (
  tenant_id text NOT NULL, campus_id text NOT NULL, beneficiary_id text NOT NULL,
  effect_id text NOT NULL, kind text NOT NULL CHECK (kind IN ('EARN','SPEND','RESTORE','REVERSE')),
  points bigint NOT NULL CHECK (points > 0), rules_id text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id,campus_id,beneficiary_id,effect_id,kind)
);
CREATE INDEX reserved_points ON benefit_redemptions (tenant_id,campus_id,beneficiary_id) WHERE status = 'RESERVED';

CREATE TABLE finance_payouts (
  tenant_id text NOT NULL, campus_id text NOT NULL, payout_id text NOT NULL, obligation_id text NOT NULL,
  partner_kind text NOT NULL, partner_id text NOT NULL, terms_id text NOT NULL, due_at timestamptz NOT NULL,
  payable_paise finance_paise NOT NULL, held_paise finance_paise NOT NULL DEFAULT 0,
  instructed_paise finance_paise NOT NULL DEFAULT 0, settled_paise finance_paise NOT NULL DEFAULT 0,
  adjusted_paise finance_paise NOT NULL DEFAULT 0, settled_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  CHECK (held_paise + instructed_paise + adjusted_paise <= payable_paise),
  CHECK (settled_paise <= instructed_paise),
  PRIMARY KEY (tenant_id,campus_id,payout_id),
  UNIQUE (tenant_id,campus_id,obligation_id),
  FOREIGN KEY (tenant_id,campus_id,obligation_id) REFERENCES funding_confirmations,
  FOREIGN KEY (tenant_id,campus_id,obligation_id,partner_kind,partner_id,terms_id)
    REFERENCES payment_obligations (tenant_id,campus_id,obligation_id,partner_kind,partner_id,terms_id)
);
CREATE INDEX partner_due ON finance_payouts (tenant_id,campus_id,partner_kind,partner_id,due_at,payout_id);

CREATE TABLE payout_disputes (
  tenant_id text NOT NULL, campus_id text NOT NULL, dispute_id text NOT NULL, payout_id text NOT NULL,
  evidence_id text NOT NULL, contested_paise finance_paise NOT NULL CHECK (contested_paise > 0),
  status text NOT NULL CHECK (status IN ('HELD','RELEASED','ADJUSTED')), resolution_id text,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0), opened_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((status = 'HELD') = (resolution_id IS NULL)),
  PRIMARY KEY (tenant_id,campus_id,dispute_id),
  UNIQUE (tenant_id,campus_id,payout_id,evidence_id),
  FOREIGN KEY (tenant_id,campus_id,payout_id) REFERENCES finance_payouts
);

CREATE TABLE payout_transfers (
  tenant_id text NOT NULL, campus_id text NOT NULL, transfer_id text NOT NULL, payout_id text NOT NULL,
  instruction_id text NOT NULL, amount_paise finance_paise NOT NULL CHECK (amount_paise > 0),
  status text NOT NULL CHECK (status IN ('RESERVED','PENDING','SENT','FAILED','SETTLED','REVIEW')),
  account_id text NOT NULL, provider_ref text, settlement_id text, bank_ref text, settled_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0), created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (status <> 'SETTLED' OR num_nonnulls(provider_ref,settlement_id,bank_ref,settled_at) = 4),
  PRIMARY KEY (tenant_id,campus_id,transfer_id),
  UNIQUE (tenant_id,campus_id,payout_id,instruction_id),
  UNIQUE (tenant_id,campus_id,account_id,provider_ref),
  FOREIGN KEY (tenant_id,campus_id,payout_id) REFERENCES finance_payouts
);

-- Every row is a balanced debit / credit pair. A journal can contain multiple legs.
CREATE TABLE finance_entries (
  tenant_id text NOT NULL, campus_id text NOT NULL, obligation_id text NOT NULL,
  journal_id text NOT NULL, leg_no integer NOT NULL CHECK (leg_no > 0),
  debit_account text NOT NULL, credit_account text NOT NULL, amount_paise finance_paise NOT NULL CHECK (amount_paise > 0),
  reference_id text NOT NULL, reverses_journal_id text, reverses_leg_no integer,
  posted_at timestamptz NOT NULL DEFAULT now(),
  CHECK (debit_account <> credit_account AND debit_account <> '' AND credit_account <> ''),
  CHECK ((reverses_journal_id IS NULL) = (reverses_leg_no IS NULL)),
  CHECK (reverses_journal_id <> journal_id),
  PRIMARY KEY (tenant_id,campus_id,obligation_id,journal_id,leg_no),
  FOREIGN KEY (tenant_id,campus_id,obligation_id) REFERENCES payment_obligations,
  FOREIGN KEY (tenant_id,campus_id,obligation_id,reverses_journal_id,reverses_leg_no) REFERENCES finance_entries
);
CREATE INDEX finance_entries_day ON finance_entries (tenant_id,campus_id,posted_at);

CREATE TABLE finance_cases (
  tenant_id text NOT NULL, campus_id text NOT NULL, case_id text NOT NULL, obligation_id text NOT NULL,
  category text NOT NULL CHECK (category IN ('UNPAID','PENDING','DISPUTE','UNEXPLAINED')),
  amount_paise finance_paise NOT NULL, opened_at timestamptz NOT NULL DEFAULT now(), settlement_date date,
  status text NOT NULL CHECK (status IN ('OPEN','DOCUMENTED','RESOLVED')),
  evidence_id text, owner_id text, next_action text, next_action_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  CHECK (status <> 'DOCUMENTED' OR (category <> 'UNEXPLAINED' AND num_nonnulls(evidence_id,owner_id,next_action,next_action_at) = 4)),
  CHECK (status <> 'RESOLVED' OR evidence_id IS NOT NULL),
  CHECK (next_action IN ('CHECK_PROVIDER','REQUEST_PAYMENT','FINANCE_REVIEW')),
  PRIMARY KEY (tenant_id,campus_id,case_id),
  FOREIGN KEY (tenant_id,campus_id,obligation_id) REFERENCES payment_obligations
);
CREATE INDEX open_finance_cases ON finance_cases (tenant_id,campus_id,opened_at,case_id) WHERE status <> 'RESOLVED';

CREATE TABLE finance_days (
  tenant_id text NOT NULL, campus_id text NOT NULL, business_day date NOT NULL,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  closed_at timestamptz, report_id text, CHECK ((closed_at IS NULL) = (report_id IS NULL)),
  PRIMARY KEY (tenant_id,campus_id,business_day)
);

-- Reject premature or repeated confirmation, even if the caller has a receipt ID.
CREATE FUNCTION guard_funding_confirmation() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public AS $$
BEGIN
  PERFORM 1 FROM payment_obligations
    WHERE (tenant_id,campus_id,obligation_id) = (NEW.tenant_id,NEW.campus_id,NEW.obligation_id)
      AND status IN ('OPEN','PENDING') FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'obligation closed' USING ERRCODE = '23514'; END IF;
  IF NEW.attempt_id IS NOT NULL THEN
    PERFORM 1 FROM payment_attempts
      WHERE (tenant_id,campus_id,obligation_id,attempt_id) =
        (NEW.tenant_id,NEW.campus_id,NEW.obligation_id,NEW.attempt_id)
        AND status IN ('CAPTURED','BILLED') FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'unverified collection' USING ERRCODE = '23514'; END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER verify_funding BEFORE INSERT ON funding_confirmations
  FOR EACH ROW EXECUTE FUNCTION guard_funding_confirmation();

-- AFTER INSERT means a deduplicated INSERT ... ON CONFLICT DO NOTHING reserves nothing.
-- The parent UPDATE serialises concurrent claims. Capacity checks roll back the whole statement.
CREATE FUNCTION reserve_finance_amount() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public AS $$
BEGIN
  IF TG_TABLE_NAME = 'payment_refunds' THEN
    IF NEW.cash_paise = 0 THEN RETURN NULL; END IF;
    UPDATE payment_attempts SET reserved_refund_paise = reserved_refund_paise + NEW.cash_paise,
      version = version + 1
      WHERE (tenant_id,campus_id,obligation_id,attempt_id) =
        (NEW.tenant_id,NEW.campus_id,NEW.obligation_id,NEW.attempt_id)
        AND status IN ('CAPTURED','EXTRA_CAPTURE');
  ELSIF TG_TABLE_NAME = 'payout_transfers' THEN
    UPDATE finance_payouts SET instructed_paise = instructed_paise + NEW.amount_paise,
      version = version + 1
      WHERE (tenant_id,campus_id,payout_id) = (NEW.tenant_id,NEW.campus_id,NEW.payout_id)
        AND due_at <= clock_timestamp() AND NEW.status = 'RESERVED';
  ELSIF TG_OP = 'INSERT' THEN
    UPDATE finance_payouts SET held_paise = held_paise + NEW.contested_paise,
      version = version + 1
      WHERE (tenant_id,campus_id,payout_id) = (NEW.tenant_id,NEW.campus_id,NEW.payout_id)
        AND NEW.status = 'HELD';
  ELSE
    UPDATE finance_payouts SET held_paise = held_paise - OLD.contested_paise,
      adjusted_paise = adjusted_paise + CASE WHEN NEW.status = 'ADJUSTED' THEN OLD.contested_paise ELSE 0 END,
      version = version + 1
      WHERE (tenant_id,campus_id,payout_id) = (OLD.tenant_id,OLD.campus_id,OLD.payout_id)
        AND OLD.status = 'HELD' AND NEW.status IN ('RELEASED','ADJUSTED');
  END IF;
  IF NOT FOUND THEN RAISE EXCEPTION 'invalid financial instruction' USING ERRCODE = '23514'; END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER reserve_refund AFTER INSERT ON payment_refunds
  FOR EACH ROW EXECUTE FUNCTION reserve_finance_amount();
CREATE TRIGGER reserve_transfer AFTER INSERT ON payout_transfers
  FOR EACH ROW EXECUTE FUNCTION reserve_finance_amount();
CREATE TRIGGER apply_dispute AFTER INSERT OR UPDATE ON payout_disputes
  FOR EACH ROW EXECUTE FUNCTION reserve_finance_amount();

-- Close also requires the service's serializable match against source, provider and bank records.
CREATE FUNCTION guard_finance_close() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.closed_at IS NOT NULL THEN
    RAISE EXCEPTION 'day already closed' USING ERRCODE = '23514';
  END IF;
  IF NEW.closed_at IS NOT NULL AND EXISTS (
    SELECT 1 FROM finance_cases
    WHERE (tenant_id,campus_id) = (NEW.tenant_id,NEW.campus_id) AND status = 'OPEN'
      AND opened_at < ((NEW.business_day + 1)::timestamp AT TIME ZONE 'Asia/Kolkata')
  ) THEN RAISE EXCEPTION 'unresolved day' USING ERRCODE = '23514'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER verify_close BEFORE INSERT OR UPDATE ON finance_days
  FOR EACH ROW EXECUTE FUNCTION guard_finance_close();

-- Only listed fields of mutable rows can change. Immutable rows accept inserts only.
CREATE FUNCTION protect_finance_record() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND TG_NARGS > 0 THEN
    IF TG_TABLE_NAME = 'payment_attempts' THEN
      IF (OLD.status IN ('CAPTURED','BILLED','EXTRA_CAPTURE') AND
          (NEW.status,NEW.capture_id,NEW.provider_ref) IS DISTINCT FROM (OLD.status,OLD.capture_id,OLD.provider_ref))
        OR NEW.reserved_refund_paise < OLD.reserved_refund_paise THEN
        RAISE EXCEPTION 'verified collection or reservation changed' USING ERRCODE = '23514';
      END IF;
    ELSIF TG_TABLE_NAME = 'payment_obligations' THEN
      IF OLD.status IN ('EXPIRED','REJECTED','REVERSED') AND NEW.status NOT IN ('REVERSING','REVERSED','REVIEW') THEN
        RAISE EXCEPTION 'closed obligation' USING ERRCODE = '23514';
      END IF;
    END IF;
    IF NEW.version = OLD.version + 1 AND
       (to_jsonb(NEW) - TG_ARGV - 'version') = (to_jsonb(OLD) - TG_ARGV - 'version') THEN
      RETURN NEW;
    END IF;
  END IF;
  RAISE EXCEPTION 'immutable finance record or invalid version' USING ERRCODE = '23514';
END $$;

-- Tenant and campus remain restrictive for every role, including background jobs.
-- Only the verified Payments service can write. Portal reads use additional narrow policies.
DO $$
DECLARE
  t text;
  mutable text;
BEGIN
  FOR t, mutable IN SELECT * FROM (VALUES
    ('finance_terms',''),
    ('payment_obligations','status'),
    ('payment_attempts','status,provider_ref,capture_id,reserved_refund_paise'),
    ('funding_confirmations',''),
    ('funding_decisions',''),
    ('payment_refunds','status,provider_ref,points_restored,points_reversed'),
    ('finance_vouchers','allocated_uses'),
    ('benefit_redemptions','status'),
    ('reward_entries',''),
    ('finance_payouts','held_paise,instructed_paise,adjusted_paise,settled_paise,settled_at'),
    ('payout_disputes','status,resolution_id'),
    ('payout_transfers','status,provider_ref,settlement_id,bank_ref,settled_at'),
    ('finance_entries',''),
    ('finance_cases','status,settlement_date,evidence_id,owner_id,next_action,next_action_at'),
    ('finance_days','closed_at,report_id')
  ) AS tables(name,fields) LOOP
    EXECUTE format('REVOKE ALL ON %I FROM PUBLIC',t);
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',t);
    EXECUTE format($policy$
      CREATE POLICY finance_scope ON %I AS RESTRICTIVE FOR ALL USING (
        tenant_id = nullif(current_setting('app.tenant_id', true),'') AND
        campus_id = nullif(current_setting('app.campus_id', true),'') AND
        nullif(current_setting('app.actor_id', true),'') ~ '^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$' AND
        nullif(current_setting('app.resource_id', true),'') ~ '^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$' AND
        tenant_id ~ '^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$' AND campus_id ~ '^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$'
      )$policy$,t);
    -- The restrictive scope's USING predicate also checks inserted and updated rows.
    EXECUTE format($policy$
      CREATE POLICY finance_service ON %I FOR ALL USING (
        nullif(current_setting('app.role', true),'') = 'payments-worker' AND
        campus_id = nullif(current_setting('app.resource_id', true),'')
      ) WITH CHECK (
        nullif(current_setting('app.role', true),'') = 'payments-worker' AND
        campus_id = nullif(current_setting('app.resource_id', true),'')
      )$policy$,t);
    EXECUTE format($policy$
      CREATE POLICY finance_read ON %I FOR SELECT USING (
        nullif(current_setting('app.role', true),'') = 'finance' AND
        campus_id = nullif(current_setting('app.resource_id', true),'')
      )$policy$,t);
    EXECUTE format('CREATE TRIGGER protect_record BEFORE UPDATE OR DELETE ON %I
      FOR EACH ROW EXECUTE FUNCTION protect_finance_record(%s)', t,
      coalesce((SELECT string_agg(quote_literal(field),',') FROM unnest(string_to_array(mutable,',')) AS field),''));
    EXECUTE format('CREATE TRIGGER deny_truncate BEFORE TRUNCATE ON %I
      FOR EACH STATEMENT EXECUTE FUNCTION protect_finance_record()',t);
  END LOOP;
END $$;
CREATE POLICY own_partner_terms ON finance_terms FOR SELECT USING (
  lower(partner_kind) = nullif(current_setting('app.role', true),'') AND
  partner_id = nullif(current_setting('app.resource_id', true),'')
);
CREATE POLICY own_partner_payouts ON finance_payouts FOR SELECT USING (
  lower(partner_kind) = nullif(current_setting('app.role', true),'') AND
  partner_id = nullif(current_setting('app.resource_id', true),'')
);
CREATE POLICY own_payment ON payment_obligations FOR SELECT USING (
  nullif(current_setting('app.role', true),'') IN ('employee','visitor') AND
  payer_id = nullif(current_setting('app.actor_id', true),'') AND
  resource_id = nullif(current_setting('app.resource_id', true),'')
);
REVOKE ALL ON FUNCTION guard_finance_close(), protect_finance_record(), reserve_finance_amount(), guard_funding_confirmation() FROM PUBLIC;
