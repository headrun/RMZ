-- Installed after 000, 001 and 002 on the private Events writer.
-- All underlying FORCE RLS policies, triggers, keys and checks in 001 stay in force.
GRANT SELECT, INSERT (tenant_id, campus_id, organiser_id, version, active)
  ON event_organisers TO rmz_runtime;
GRANT SELECT, INSERT (tenant_id, campus_id, organiser_id, terms_id, version, effective_at,
                     rules_id, partner_share_bps, due_basis, delay_days)
  ON event_terms TO rmz_runtime;
GRANT SELECT, INSERT (tenant_id, campus_id, organiser_id, event_id, event_ref, title, venue_id,
                     door_ids, capacity, price_paise, sales_open_at, sales_close_at,
                     admission_opens_at, admission_closes_at, starts_at, ends_at),
      UPDATE (version, cancelled_at)
  ON campus_events TO rmz_runtime;
GRANT SELECT, INSERT (tenant_id, campus_id, organiser_id, registration_id, event_id, person_id,
                     employment_id, grant_id, grant_version, seat, price_paise, hold_until, state, funding),
      UPDATE (version, state, funding, obligation_id, terms_id, terms_version, scan_id, validation_id,
              door_id, operator_id, shift_id)
  ON event_registrations TO rmz_runtime;
