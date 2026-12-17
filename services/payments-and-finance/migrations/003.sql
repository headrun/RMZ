-- Every key here is an opaque service or provider reference. The full records are
-- separately encrypted in rmz_records. The original actor remains bound throughout.
CREATE UNIQUE INDEX payment_provider_effect ON payment_attempts (account_id,provider_ref)
  WHERE status IN ('CAPTURED','EXTRA_CAPTURE','BILLED');
ALTER TABLE payment_refunds ADD COLUMN account_id text;
ALTER TABLE payment_refunds ADD CONSTRAINT refund_provider_account
  CHECK (provider_ref IS NULL OR account_id IS NOT NULL);
CREATE UNIQUE INDEX payment_refund_effect ON payment_refunds (account_id,provider_ref) WHERE provider_ref IS NOT NULL;
CREATE UNIQUE INDEX payout_provider_effect ON payout_transfers (account_id,provider_ref) WHERE provider_ref IS NOT NULL;
CREATE UNIQUE INDEX one_settlement_movement ON payout_transfers (account_id,settlement_id,bank_ref) WHERE status = 'SETTLED';
CREATE UNIQUE INDEX one_posting_per_effect ON finance_entries
  (tenant_id,campus_id,obligation_id,reference_id,debit_account,credit_account);

-- Restrict all finance tables to the registered, non-owner application login.
DO $scope$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'finance_terms','payment_obligations','payment_attempts','funding_confirmations','funding_decisions',
    'payment_refunds','finance_vouchers','benefit_redemptions','reward_entries','finance_payouts',
    'payout_disputes','payout_transfers','finance_entries','finance_cases','finance_days'
  ] LOOP
    EXECUTE format($sql$
      CREATE POLICY finance_repository ON %I AS RESTRICTIVE FOR ALL TO rmz_runtime USING (
        current_user = session_user AND current_user::text = nullif(current_setting('app.repository',true),'')
        AND nullif(current_setting('app.service_id',true),'') = 'payments-and-finance'
        AND nullif(current_setting('app.grant_id',true),'') IS NOT NULL
        AND nullif(current_setting('app.grant_version',true),'') IS NOT NULL
        AND EXISTS (SELECT FROM rmz_repository_roles
          WHERE role_name = current_user AND service_id = 'payments-and-finance')
      )$sql$,t);
  END LOOP;
END $scope$;

-- The customer may open or retry only their own source. Only its trusted owner can
-- attest a decision. Source checks on the children use this same scoped parent.
CREATE POLICY authorised_obligation ON payment_obligations FOR ALL TO rmz_runtime USING (
  (current_setting('app.role',true) IN ('employee','visitor')
    AND payer_id = current_setting('app.actor_id',true) AND resource_id = current_setting('app.resource_id',true))
  OR (current_setting('app.role',true) = 'finance' AND campus_id = current_setting('app.resource_id',true))
  OR (source_id = current_setting('app.resource_id',true)
    AND current_setting('app.role',true) = CASE source_type WHEN 'FOOD' THEN 'food-ordering'
      WHEN 'BOOKING' THEN 'bookings' WHEN 'EVENT' THEN 'events' ELSE 'mobility' END)
);

DO $linked$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['payment_attempts','payment_refunds','funding_confirmations',
    'funding_decisions','finance_entries','finance_cases','benefit_redemptions','finance_payouts'] LOOP
    EXECUTE format($sql$
      CREATE POLICY linked_obligation ON %1$I FOR ALL TO rmz_runtime USING (
        EXISTS (SELECT FROM payment_obligations o WHERE
          (o.tenant_id,o.campus_id,o.obligation_id) = (%1$I.tenant_id,%1$I.campus_id,%1$I.obligation_id))
      )$sql$,t);
  END LOOP;
END $linked$;

CREATE POLICY approved_terms ON finance_terms FOR INSERT TO rmz_runtime WITH CHECK (
  current_setting('app.role',true) = 'finance' AND campus_id = current_setting('app.resource_id',true)
);
CREATE POLICY authorised_voucher ON finance_vouchers FOR ALL TO rmz_runtime USING (
  (current_setting('app.role',true) = 'tenant-admin' AND campus_id = current_setting('app.resource_id',true))
  OR (current_setting('app.role',true) = 'employee' AND beneficiary_id = current_setting('app.actor_id',true)
      AND resource_id = current_setting('app.resource_id',true))
  OR EXISTS (SELECT FROM benefit_redemptions r WHERE (r.tenant_id,r.campus_id,r.voucher_id) =
    (finance_vouchers.tenant_id,finance_vouchers.campus_id,finance_vouchers.voucher_id))
);
CREATE POLICY payout_owner ON finance_payouts FOR UPDATE TO rmz_runtime USING (
  lower(partner_kind) = current_setting('app.role',true) AND partner_id = current_setting('app.resource_id',true)
);
CREATE POLICY scoped_dispute ON payout_disputes FOR ALL TO rmz_runtime USING (
  EXISTS (SELECT FROM finance_payouts p WHERE (p.tenant_id,p.campus_id,p.payout_id) =
    (payout_disputes.tenant_id,payout_disputes.campus_id,payout_disputes.payout_id))
);
CREATE POLICY own_dispute_case ON finance_cases FOR INSERT TO rmz_runtime WITH CHECK (
  category = 'DISPUTE' AND status = 'OPEN' AND EXISTS (SELECT FROM finance_payouts p
    WHERE (p.tenant_id,p.campus_id,p.obligation_id) = (finance_cases.tenant_id,finance_cases.campus_id,finance_cases.obligation_id))
);
CREATE POLICY close_day ON finance_days FOR ALL TO rmz_runtime USING (
  current_setting('app.role',true) = 'finance' AND campus_id = current_setting('app.resource_id',true)
);
CREATE POLICY points_owner ON reward_entries FOR INSERT TO rmz_runtime WITH CHECK (
  EXISTS (SELECT FROM payment_obligations o WHERE (o.tenant_id,o.campus_id,o.obligation_id,o.payer_id) =
    (reward_entries.tenant_id,reward_entries.campus_id,reward_entries.effect_id,reward_entries.beneficiary_id))
);

GRANT SELECT, INSERT ON finance_terms,payment_obligations,payment_attempts,funding_confirmations,
  funding_decisions,payment_refunds,finance_vouchers,benefit_redemptions,reward_entries,
  finance_payouts,payout_disputes,payout_transfers,finance_entries,finance_cases,finance_days TO rmz_runtime;
GRANT UPDATE(status,version) ON payment_obligations,benefit_redemptions TO rmz_runtime;
GRANT UPDATE(status,version,provider_ref,capture_id,reserved_refund_paise) ON payment_attempts TO rmz_runtime;
GRANT UPDATE(status,version,provider_ref,points_restored,points_reversed) ON payment_refunds TO rmz_runtime;
GRANT UPDATE(version,allocated_uses) ON finance_vouchers TO rmz_runtime;
GRANT UPDATE(version,held_paise,instructed_paise,settled_paise,adjusted_paise,settled_at) ON finance_payouts TO rmz_runtime;
GRANT UPDATE(version,status,resolution_id) ON payout_disputes TO rmz_runtime;
GRANT UPDATE(version,status,provider_ref,settlement_id,bank_ref,settled_at) ON payout_transfers TO rmz_runtime;
GRANT UPDATE(version,status,settlement_date,evidence_id,owner_id,next_action,next_action_at) ON finance_cases TO rmz_runtime;

CREATE TABLE payment_host_corrections (
  tenant_id text NOT NULL, campus_id text NOT NULL, attempt_id text NOT NULL,
  account_id text NOT NULL, provider_ref text NOT NULL,
  PRIMARY KEY (account_id,provider_ref), UNIQUE (tenant_id,campus_id,attempt_id),
  FOREIGN KEY (tenant_id,campus_id,attempt_id) REFERENCES payment_attempts
);
ALTER TABLE payment_host_corrections ENABLE ROW LEVEL SECURITY;
ALTER TABLE payment_host_corrections FORCE ROW LEVEL SECURITY;
REVOKE ALL ON payment_host_corrections FROM PUBLIC;
CREATE POLICY verified_correction ON payment_host_corrections FOR INSERT TO rmz_runtime
WITH CHECK (current_setting('app.role',true)='payments-worker' AND EXISTS (
  SELECT FROM payment_attempts a WHERE (a.tenant_id,a.campus_id,a.attempt_id,a.account_id) =
    (payment_host_corrections.tenant_id,payment_host_corrections.campus_id,
     payment_host_corrections.attempt_id,payment_host_corrections.account_id)
    AND a.method='HOST_BILLING' AND a.status IN ('DECLINED','FAILED')
));
GRANT INSERT ON payment_host_corrections TO rmz_runtime;

-- No runtime deletion in this domain. Immutable encrypted records and their SQL
-- counterparts have the same retention boundary, even after a receipt is replayed.
REVOKE DELETE ON rmz_records FROM rmz_runtime;
CREATE POLICY immutable_finance_documents ON rmz_records AS RESTRICTIVE FOR UPDATE TO rmz_runtime
  USING (collection NOT IN ('entries','decisions','terms','approvals','captures','events','refs','issued','claims'));

-- Restrict the existing linked policies by action. Direct end-user grants can reserve
-- a pending attempt or initial zero receipt. Verification requires the worker.
CREATE POLICY pending_only ON payment_attempts AS RESTRICTIVE FOR INSERT TO rmz_runtime WITH CHECK (
  current_setting('app.role',true) = 'payments-worker'
  OR (status = 'PENDING' AND provider_ref IS NULL AND capture_id IS NULL)
);
CREATE POLICY trusted_attempt_changes ON payment_attempts AS RESTRICTIVE FOR UPDATE TO rmz_runtime USING (
  current_setting('app.role',true)='payments-worker'
  OR (pg_trigger_depth() > 0 AND current_setting('app.role',true) IN
    ('finance','food-ordering','events','bookings','mobility'))
);
CREATE POLICY verified_or_free ON funding_confirmations AS RESTRICTIVE FOR INSERT TO rmz_runtime WITH CHECK (
  current_setting('app.role',true) = 'payments-worker' OR cash_due_paise = 0
);
CREATE POLICY confirmed_by_source ON funding_decisions AS RESTRICTIVE FOR INSERT TO rmz_runtime WITH CHECK (
  current_setting('app.role',true) IN ('payments-worker','food-ordering','events','bookings','mobility')
);
CREATE POLICY verified_refunds ON payment_refunds AS RESTRICTIVE FOR ALL TO rmz_runtime USING (
  current_setting('app.role',true) IN ('payments-worker','finance','food-ordering','events','bookings','mobility')
);
CREATE POLICY restricted_posting ON finance_entries AS RESTRICTIVE FOR ALL TO rmz_runtime USING (
  current_setting('app.role',true) IN ('payments-worker','finance','food-ordering','events','bookings','mobility')
  OR (current_setting('app.role',true)='employee' AND debit_account='benefits' AND credit_account='clearing')
);
CREATE POLICY restricted_payout ON finance_payouts AS RESTRICTIVE FOR ALL TO rmz_runtime USING (
  current_setting('app.role',true) IN ('payments-worker','finance','food-ordering','events','bookings','mobility','outlet','organiser')
);
CREATE POLICY authorised_hold_change ON payout_disputes AS RESTRICTIVE FOR UPDATE TO rmz_runtime USING (
  current_setting('app.role',true) = 'finance'
);
CREATE POLICY verified_refund_update ON payment_refunds AS RESTRICTIVE FOR UPDATE TO rmz_runtime
  USING (current_setting('app.role',true)='payments-worker' AND status <> 'REVERSED')
  WITH CHECK (current_setting('app.role',true)='payments-worker');
CREATE POLICY immutable_settlement ON payout_transfers AS RESTRICTIVE FOR UPDATE TO rmz_runtime
  USING (status <> 'SETTLED') WITH CHECK (current_setting('app.role',true)='payments-worker');
