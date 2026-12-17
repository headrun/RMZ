import { performance } from 'node:perf_hooks';
import { domain } from '@rmz/contracts/bookings';
import { ServiceError, type DurableContext } from '@rmz/service-runtime';
import type { LegacyCase, LoadedBookings } from './index.ts';
import { key, provision, visit, type Allocation, type Booking, type Reservation, type Slot, type SlotView } from './inventory.ts';

interface SlotRow {
  slot_id: string; resource_id: string; kind: SlotView['kind']; label: string;
  starts_at: Date; ends_at: Date; first_unit: number; tenant_quota: number; physical_capacity: number;
  allocation: Allocation['allocation']; evidence_id: string; verified_until: Date; proof_valid: boolean;
  availability: SlotView['availability']; price_paise: string | null; version: string;
}
interface BookingRow {
  booking_id: string; member_id: string; employment_id: string; slot_id: string; unit_ordinal: number;
  grant_id: string; grant_version: string; version: string; owner: Booking['owner']; state: Booking['state'];
  legacy_revision: string; legacy_verified_at: Date; legacy_case_id: string | null;
  recovery: string; expires_at: Date; obligation_id: string | null; reason: string | null;
}
type Observation = { obligationId: string; version: number };

function scopeOf(state: DurableContext) {
  const { tenant, campus, resource } = state.actor;
  return { tenant, campus, resource };
}

function must(condition: unknown): asserts condition {
  if (!condition) throw new ServiceError('UNAVAILABLE');
}

export function sqlError(error: unknown): never {
  const db = error as { code?: string; message?: string };
  if (['23505','23P01'].includes(db?.code ?? '')) throw new ServiceError('CONFLICT');
  if (db?.code === '23514' && db.message?.includes('hold')) throw new ServiceError('EXPIRED');
  if (db?.code === '42501') throw new ServiceError('FORBIDDEN');
  throw error;
}

// A separate verified inventory worker owns allocation. A legacy worker imports existing
// reservations only after the corresponding immutable physical slices have been reserved.
export async function install(state: DurableContext, input: readonly Allocation[]) {
  const { client, actor } = state;
  const { tenant, campus, resource } = scopeOf(state);
  const scoped = input.filter(a => a.tenant === tenant && a.campus === campus && a.resource === resource);
  if (scoped.length !== input.length) throw new ServiceError('FORBIDDEN');
  const { slots, reservations } = provision(scoped);
  try {
    for (const { allocation: a, proof } of slots.values()) {
      const s = a.slot;
      if (actor.role === 'booking-inventory') {
        const inserted = await client.query(`INSERT INTO booking_slots
          (tenant_id,campus_id,tower_id,slot_id,resource_id,kind,label,starts_at,ends_at,first_unit,
           tenant_quota,physical_capacity,owner,allocation,evidence_id,verified_until,proof_valid,price_paise)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
          ON CONFLICT (tenant_id,campus_id,slot_id) DO NOTHING`,
        [tenant,campus,resource,s.slotId,s.resourceId,s.kind,s.label,s.startsAt,s.endsAt,a.firstUnit,
          a.quota,a.capacity,a.allocation === 'LEGACY' ? 'LEGACY' : 'PLATFORM',a.allocation,a.evidenceId,
          a.verifiedUntil,proof,a.allocation === 'LEGACY' ? null : s.pricePaise]);
        if (!inserted.rowCount) {
          // Never reset a paused, exhausted or withdrawn slice when a seed is replayed.
          const existing = await client.query(`SELECT 1 FROM booking_slots WHERE slot_id=$1 AND resource_id=$2
            AND starts_at=$3 AND ends_at=$4 AND first_unit=$5 AND tenant_quota=$6 AND physical_capacity=$7
            AND allocation=$8 AND evidence_id=$9 AND kind=$10 AND price_paise IS NOT DISTINCT FROM $11`,
          [s.slotId,s.resourceId,s.startsAt,s.endsAt,a.firstUnit,a.quota,a.capacity,a.allocation,a.evidenceId,
            s.kind,a.allocation === 'LEGACY' ? null : s.pricePaise]);
          if (!existing.rowCount) throw new ServiceError('CONFLICT');
        } else if (s.availability === 'PUBLISHED') {
          if (!proof) throw new ServiceError('CONFLICT');
          await client.query("UPDATE booking_slots SET availability='PUBLISHED',version=version+1 WHERE slot_id=$1", [s.slotId]);
        }
        continue;
      }
      if (actor.role !== 'booking-legacy' || a.allocation !== 'LEGACY') throw new ServiceError('FORBIDDEN');
      const verified = await client.query(`SELECT 1 FROM booking_slots WHERE slot_id=$1 AND resource_id=$2
        AND owner='LEGACY' AND starts_at=$3 AND ends_at=$4 AND tenant_quota=$5 AND evidence_id=$6`,
      [s.slotId,s.resourceId,s.startsAt,s.endsAt,a.quota,a.evidenceId]);
      if (!verified.rowCount) throw new ServiceError('CONFLICT');
      let ordinal = 0;
      for (const row of a.records) {
        const r = reservations.get(key(a, row.bookingId));
        must(r?.value.owner === 'LEGACY');
        const { bookingId, version, verifiedAt, state: status } = r.value;
        const result = await client.query(`INSERT INTO booking_reservations
          (tenant_id,campus_id,tower_id,booking_id,member_id,employment_id,slot_id,owner,tenant_quota,
           unit_ordinal,state,legacy_ref,legacy_verified_at,legacy_revision,reason)
          VALUES ($1,$2,$3,$4,$5,$6,$7,'LEGACY',$8,$9,$10,$4,$11,$12,$13)
          ON CONFLICT (tenant_id,campus_id,booking_id) DO NOTHING`,
        [tenant,campus,resource,bookingId,r.principal,r.employmentId,s.slotId,a.quota,
          status === 'CONFIRMED' ? ++ordinal : 1,status,verifiedAt,version,status === 'CANCELLED' ? 'CANCELLED' : null]);
        if (!result.rowCount) {
          const same = await client.query(`SELECT 1 FROM booking_reservations WHERE booking_id=$1
            AND slot_id=$2 AND member_id=$3 AND employment_id=$4 AND legacy_ref=$1`,
          [bookingId,s.slotId,r.principal,r.employmentId]);
          if (!same.rowCount) throw new ServiceError('CONFLICT');
        }
      }
    }
  } catch (error) { sqlError(error); }
}

function slotFrom(state: DurableContext, row: SlotRow): Slot {
  const data = {
    ...scopeOf(state), firstUnit: row.first_unit, capacity: row.physical_capacity, quota: row.tenant_quota,
    evidenceId: row.evidence_id, verifiedUntil: row.verified_until.toISOString(),
    slot: {
      slotId: row.slot_id, resourceId: row.resource_id, kind: row.kind, label: row.label,
      startsAt: row.starts_at.toISOString(), endsAt: row.ends_at.toISOString(),
      availability: row.availability, pricePaise: Number(row.price_paise), version: Number(row.version),
    },
  };
  const allocation: Allocation = row.allocation === 'LEGACY' ? { ...data, allocation: 'LEGACY', records: [] }
    : row.allocation === 'SYNCED' ? { ...data, allocation: 'SYNCED', syncHealthy: row.proof_valid }
    : { ...data, allocation: 'DEDICATED', blockedInLegacy: row.proof_valid };
  return { allocation, claims: new Set(), otherUnits: new Set(), proof: row.proof_valid };
}

function reservationFrom(slot: Slot, row: BookingRow, observation?: Observation): Reservation {
  const { tenant, campus, resource } = slot.allocation;
  const base = visit(slot, row.booking_id, Number(row.version));
  const fields = row.owner === 'LEGACY'
    ? { verifiedAt: row.legacy_verified_at.toISOString(), version: Number(row.legacy_revision) }
    : { pricePaise: slot.allocation.slot.pricePaise,
      ...(row.state === 'HELD' ? { expiresAt: row.expires_at.toISOString() }
        : row.state === 'CONFIRMED' ? { obligationId: row.obligation_id }
        : row.state === 'FULFILLED' ? {} : { recovery: row.recovery }) };
  const { booking } = domain.operations.getBooking.output.parse({
    booking: { ...base, ...fields, owner: row.owner, state: row.state },
  });
  must(!observation || !row.obligation_id || row.obligation_id === observation.obligationId);
  return {
    slot, principal: row.member_id, employmentId: row.employment_id, value: booking,
    grant: row.owner === 'PLATFORM' ? { tenant, campus, resource, role: 'employee', principal: row.member_id,
      grantId: row.grant_id, grantVersion: Number(row.grant_version) } : undefined,
    obligationId: row.obligation_id ?? observation?.obligationId, paymentVersion: observation?.version,
  };
}

export async function load(state: DurableContext) {
  const { actor, client } = state;
  const loaded: LoadedBookings = { state, slots: new Map(), reservations: new Map(), legacyCases: new Map() };
  const { slots, reservations, legacyCases } = loaded;
  const observations = state.map<string, Observation>('bookingFundingVersions');
  const slotRows = await client.query<SlotRow>('SELECT * FROM booking_slots');
  for (const row of slotRows.rows) slots.set(key(actor, row.slot_id), slotFrom(state, row));
  const occupied = await client.query<{ slot_id: string; unit_ordinal: number }>(
    'SELECT slot_id, unit_ordinal FROM booking_occupied_units');
  for (const claim of occupied.rows) {
    const slot = slots.get(key(actor, claim.slot_id));
    must(slot);
    slot.otherUnits?.add(claim.unit_ordinal);
  }
  const originals = new Map<string, BookingRow>();
  if (actor.role !== 'booking-inventory' && actor.role !== 'site-admin') {
    const rows = await client.query<BookingRow>('SELECT * FROM booking_reservations');
    for (const row of rows.rows) {
      const slot = slots.get(key(actor, row.slot_id));
      must(slot);
      const k = key(actor, row.booking_id);
      const r = reservationFrom(slot, row, observations.get(k));
      if (row.state === 'HELD' || row.state === 'CONFIRMED') {
        slot.claims.add(row.booking_id);
        if (row.owner === 'PLATFORM' && actor.role !== 'lobby-manager') must(slot.otherUnits?.delete(row.unit_ordinal));
        if (row.legacy_case_id) legacyCases.set(k, { ...scopeOf(state), bookingId: row.booking_id, caseId: row.legacy_case_id });
      }
      originals.set(k, row);
      reservations.set(k, r);
    }
  }
  // Clock and elapsed time come from the live transaction, independent of client clocks and fixtures.
  const time = await client.query<{ now: Date }>('SELECT clock_timestamp() AS now');
  const base = time.rows[0].now.getTime();
  const started = performance.now();
  const now = () => base + Math.floor(performance.now() - started);

  state.beforeCommit(async () => {
    try {
      for (const row of slotRows.rows) {
        const slot = slots.get(key(actor, row.slot_id));
        must(slot);
        const changed = slot.allocation.slot;
        if (changed.version === Number(row.version)) continue;
        const result = await client.query(`UPDATE booking_slots SET availability=$1,
          verified_until=CASE WHEN $2::boolean THEN verified_until ELSE least(verified_until,clock_timestamp()) END,
          version=version+1 WHERE slot_id=$3 AND version=$4`,
        [slot.proof ? changed.availability : 'PAUSED',slot.proof,row.slot_id,row.version]);
        if (!result.rowCount) throw new ServiceError('VERSION_CONFLICT');
      }
      // Apply all releases first. A single command may expire an old hold and acquire its replacement.
      for (const [k, row] of originals) {
        const r = reservations.get(k);
        must(r);
        if (r.obligationId && r.paymentVersion !== undefined) {
          observations.set(k, { obligationId: r.obligationId, version: r.paymentVersion });
        }
        await updateExisting(state, r, row, legacyCases.get(k));
      }
      for (const [k, r] of reservations) {
        if (!originals.has(k)) await insertHold(state, r, originals);
      }
    } catch (error) { sqlError(error); }
  });
  return { loaded, now };
}

async function insertHold(state: DurableContext, r: Reservation, originals: Map<string, BookingRow>) {
  const { value, slot, grant } = r;
  must(value.state === 'HELD' && grant);
  const used = new Set(slot.otherUnits);
  for (const ref of slot.claims) {
    const old = originals.get(key(grant, ref));
    if (old) used.add(old.unit_ordinal);
  }
  let unit = 1;
  while (used.has(unit)) unit++;
  if (unit > slot.allocation.quota) throw new ServiceError('CONFLICT');
  await state.client.query(`INSERT INTO booking_reservations
    (tenant_id,campus_id,tower_id,booking_id,member_id,employment_id,grant_id,grant_version,slot_id,
     owner,tenant_quota,unit_ordinal,state,expires_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'PLATFORM',$10,$11,'HELD',$12)`,
  [grant.tenant,grant.campus,grant.resource,value.bookingId,r.principal,r.employmentId,
    grant.grantId,grant.grantVersion,value.slotId,slot.allocation.quota,unit,value.expiresAt]);
}

async function updateExisting(state: DurableContext, r: Reservation, row: BookingRow, pending?: LegacyCase) {
  const v = r.value;
  const changed = v.owner === 'LEGACY' ? v.version !== Number(row.legacy_revision)
    || (!!pending && !row.legacy_case_id) : v.version !== Number(row.version);
  if (!changed) return;
  const reason = row.reason ?? r.reason ?? (v.state === 'CANCELLED' ? 'CANCELLED' : null);
  const result = await state.client.query(`UPDATE booking_reservations SET
    state=$1, obligation_id=$2, recovery=$3, reason=$4, legacy_verified_at=$5, legacy_revision=$6,
    legacy_case_id=coalesce(legacy_case_id,$7), version=version+1
    WHERE booking_id=$8 AND version=$9 AND state=$10`,
  [v.state,r.obligationId ?? null,'recovery' in v ? v.recovery : 'NONE_DUE',reason,
    v.owner === 'LEGACY' ? v.verifiedAt : null,v.owner === 'LEGACY' ? v.version : null,
    pending?.caseId ?? null,v.bookingId,row.version,row.state]);
  if (result.rowCount !== 1) throw new ServiceError('VERSION_CONFLICT');
}
