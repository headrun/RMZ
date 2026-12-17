import { isDeepStrictEqual } from 'node:util';
import type { Output } from '@rmz/contracts';
import type { DurableContext } from '@rmz/service-runtime';
import { requireThat, sameSite, siteKey, type EventRecord, type Partner, type Ticket } from './model.ts';

type Terms = Output<'getPartnerTerms'>;
type Admission = { scanId: string; validationId: string; doorId: string; expiresAt: string };

// The encrypted records and these constraint-bearing rows have a single writer.
// Capture each transition, including expiry followed by late funding, in order.
export function createProjection(state: DurableContext, events: Map<string, EventRecord>) {
  const { actor, client } = state;
  const agreements = state.map<string, Terms>('agreements');
  const changes: { organiser: string; apply: () => Promise<void> }[] = [];

  function enqueue(scope: Partner, apply: () => Promise<void>, eventId?: string) {
    requireThat(sameSite(actor, scope) && state.service === 'events', 'FORBIDDEN');
    if (actor.role === 'lobby-manager') requireThat(actor.shiftId && actor.resource === eventId, 'FORBIDDEN');
    else if (actor.role !== 'employee') requireThat(actor.resource === scope.organiserId, 'FORBIDDEN');
    changes.push({ organiser: scope.organiserId, apply });
  }

  state.beforeCommit(async () => {
    if (!changes.length) return;
    let current: string | undefined;
    for (const { organiser, apply } of changes) {
      if (current !== organiser) {
        // The resource is from an authorised event, never a client-supplied role.
        // Retain the initiating actor, grant, shift and site for the admission trigger.
        const binding = await client.query(`
          SELECT set_config('app.role','events-worker',true), set_config('app.resource_id',$1,true)
            FROM rmz_repository_roles
           WHERE role_name = current_user AND service_id = 'events'
             AND current_setting('app.service_id') = service_id
             AND current_setting('app.tenant_id') = $2 AND current_setting('app.campus_id') = $3
             AND current_setting('app.actor_id') = $4`, [organiser, actor.tenant, actor.campus, actor.principal]);
        requireThat(binding.rowCount === 1, 'FORBIDDEN');
        current = organiser;
      }
      await apply();
    }
    // On error the entire scoped transaction rolls back. On success the common
    // outbox and audit must see the real caller's original assignment.
    await client.query("SELECT set_config('app.role',$1,true), set_config('app.resource_id',$2,true)",
      [actor.role, actor.resource]);
  });

  function terms(scope: Partner, approved: Terms) {
    const key = siteKey(scope, scope.organiserId, approved.termsId, String(approved.version));
    const saved = agreements.get(key);
    if (saved) {
      requireThat(isDeepStrictEqual(saved, approved), 'CONFLICT');
      return;
    }
    const prefix = [scope.tenant, scope.campus, scope.organiserId];
    enqueue(scope, async () => {
      await client.query(`INSERT INTO event_organisers (tenant_id,campus_id,organiser_id,version,active)
        VALUES ($1,$2,$3,1,true) ON CONFLICT DO NOTHING`, prefix);
      const result = await client.query(`INSERT INTO event_terms
        (tenant_id,campus_id,organiser_id,terms_id,version,effective_at,rules_id,partner_share_bps,due_basis,delay_days)
        SELECT tenant_id,campus_id,organiser_id,$4,$5,$6,$7,$8,$9,$10 FROM event_organisers
         WHERE (tenant_id,campus_id,organiser_id)=($1,$2,$3) AND active`,
      [...prefix, approved.termsId, approved.version, approved.effectiveAt, approved.rulesId,
        approved.partnerShareBps, approved.dueBasis, approved.delayDays]);
      requireThat(result.rowCount === 1, 'FORBIDDEN');
    });
    agreements.set(key, approved);
  }

  function listing(event: EventRecord) {
    const { listing: row, tenant, campus, organiserId, eventRef } = event;
    const prefix = [tenant, campus, organiserId, row.id];
    enqueue(event, async () => {
      const result = row.state === 'PUBLISHED'
        ? await client.query(`INSERT INTO campus_events
           (tenant_id,campus_id,organiser_id,event_id,event_ref,title,venue_id,door_ids,capacity,price_paise,
            sales_open_at,sales_close_at,admission_opens_at,admission_closes_at,starts_at,ends_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
        [...prefix, eventRef, row.title, row.venueId, row.doorIds, row.capacity, row.pricePaise,
          row.salesOpenAt, row.salesCloseAt, row.admissionOpensAt, row.admissionClosesAt, row.startsAt, row.endsAt])
        : await client.query(`UPDATE campus_events SET version=version+1,cancelled_at=clock_timestamp()
           WHERE (tenant_id,campus_id,organiser_id,event_id)=($1,$2,$3,$4) AND version=1`, prefix);
      requireThat(result.rowCount === 1, 'CONFLICT');
    });
  }

  function ticket(ticket: Ticket, admission?: Admission) {
    const { owner, view, employmentId, seat, obligationId, receipt } = ticket;
    const event = events.get(siteKey(owner, view.eventId));
    requireThat(event, 'UNAVAILABLE');
    const open = event.listing.state === 'PUBLISHED';
    const prefix = [event.tenant, event.campus, event.organiserId, view.eventId];
    enqueue(event, async () => {
      // Cancellation already acquired the exclusive lock. A cancelled event is immutable.
      if (open) {
        const lock = await client.query(`SELECT event_id FROM campus_events
          WHERE (tenant_id,campus_id,organiser_id,event_id)=($1,$2,$3,$4) AND cancelled_at IS NULL FOR UPDATE`, prefix);
        requireThat(lock.rowCount === 1, 'CONFLICT');
      }
      const result = view.version === 1
        ? await client.query(`INSERT INTO event_registrations
           (tenant_id,campus_id,organiser_id,event_id,registration_id,person_id,employment_id,grant_id,
            grant_version,seat,price_paise,hold_until,state,funding)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
        [...prefix, view.id, owner.principal, employmentId, owner.grantId, owner.grantVersion,
          seat, view.pricePaise, view.holdUntil, view.state, view.funding])
        : await client.query(`UPDATE event_registrations SET version=version+1,state=$7,funding=$8,
           obligation_id=$9,terms_id=$10,terms_version=$11,scan_id=coalesce($12,scan_id),
           validation_id=coalesce($13,validation_id),door_id=coalesce($14,door_id),
           operator_id=coalesce($15,operator_id),shift_id=coalesce($16,shift_id)
           WHERE (tenant_id,campus_id,organiser_id,event_id,registration_id,version)=($1,$2,$3,$4,$5,$6)
             AND ($17::timestamptz IS NULL OR clock_timestamp() < $17)`,
        [...prefix, view.id, view.version - 1, view.state, view.funding, obligationId,
          receipt?.terms.termsId, receipt?.terms.version, admission?.scanId, admission?.validationId,
          admission?.doorId, admission && actor.principal, admission && actor.shiftId, admission?.expiresAt]);
      requireThat(result.rowCount === 1, 'CONFLICT');
    }, view.eventId);
  }
  return { listing, terms, ticket };
}
