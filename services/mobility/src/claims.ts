import type { PoolClient } from '@rmz/db-core';
import { requireThat, type Facility, type Store } from './model.ts';

type Kind = 'BAY' | 'VEHICLE' | 'PASSAGE' | 'SLOT' | 'METER_SESSION' | 'RECEIPT' | 'INVOICE' | 'OBLIGATION';
type Claim = { kind: Kind; claim_id: string; source_id: string };
export type Claims = Map<string, Claim>;

// The primary key spans tenants. Always acquire keys in a stable order.
export function claims(store: Store, site: Facility): Claims {
  const rows: Claims = new Map();
  function add(kind: Kind, id: string, source: string) {
    const key = JSON.stringify([kind, id]);
    requireThat(!rows.has(key));
    rows.set(key, { kind, claim_id: id, source_id: source });
  }
  for (const { view, vehicle } of site.parking.values()) {
    if (view.state !== 'EXITED') {
      add('BAY', view.bayId, view.id);
      add('VEHICLE', vehicle.id, view.id);
    }
  }
  for (const { view, invoiceId } of site.ev.values()) {
    if (view.state !== 'EXPIRED' && view.state !== 'CANCELLED') add('SLOT', view.slotId, view.id);
    if (view.reading) add('METER_SESSION', view.reading.providerSessionId, view.id);
    if (invoiceId) add('INVOICE', invoiceId, view.id);
  }
  for (const { view } of [...site.parking.values(), ...site.ev.values()]) {
    add('OBLIGATION', view.settlement.obligationId, view.id);
    if (view.settlement.state === 'SETTLED') add('RECEIPT', view.settlement.receiptId, view.id);
  }
  for (const passage of store.passages) {
    const [, id] = JSON.parse(passage) as [string, string];
    add('PASSAGE', id, id);
  }
  return rows;
}

async function insert(client: PoolClient, rows: Claim[]) {
  const result = await client.query<{ claim_id: string }>(
    `INSERT INTO mobility_claims(kind, claim_id, source_id)
       SELECT kind, claim_id, source_id FROM jsonb_to_recordset($1::jsonb)
         AS r(kind text, claim_id text, source_id text)
       ORDER BY kind, claim_id
       ON CONFLICT DO NOTHING RETURNING claim_id`, [JSON.stringify(rows)]);
  return result.rows.map(row => row.claim_id);
}

// Probe only authorised schedule IDs. An inserted probe means free. Roll back
// all probes before returning, without changing RLS or reading foreign rows.
export async function unavailableSlots(client: PoolClient, ids: string[]) {
  const unavailable = new Set(ids);
  if (!ids.length) return unavailable;
  await client.query('SAVEPOINT mobility_free');
  const free = await insert(client, ids.map(id => ({ kind: 'SLOT', claim_id: id, source_id: id })));
  await client.query('ROLLBACK TO SAVEPOINT mobility_free');
  await client.query('RELEASE SAVEPOINT mobility_free');
  for (const id of free) unavailable.delete(id);
  return unavailable;
}

export async function reconcileClaims(client: PoolClient, previous: Claims, next: Claims) {
  const remove = [...previous].filter(([key, row]) => next.get(key)?.source_id !== row.source_id &&
    ['SLOT', 'BAY', 'VEHICLE'].includes(row.kind)).map(([, row]) => row);
  const add = [...next].filter(([key, row]) => previous.get(key)?.source_id !== row.source_id).map(([, row]) => row);
  if (!remove.length && !add.length) return;
  await client.query('SAVEPOINT mobility_claim');
  if (remove.length) {
    const deleted = await client.query(
      `DELETE FROM mobility_claims c USING jsonb_to_recordset($1::jsonb)
          AS r(kind text, claim_id text, source_id text)
        WHERE (c.kind, c.claim_id, c.source_id) = (r.kind, r.claim_id, r.source_id)`, [JSON.stringify(remove)]);
    requireThat(deleted.rowCount === remove.length, 'UNAVAILABLE');
  }
  if (add.length && (await insert(client, add)).length !== add.length) {
    // Business denials keep their receipt. Undo the other claims in this batch
    // before the shared runtime commits that denial.
    await client.query('ROLLBACK TO SAVEPOINT mobility_claim');
    await client.query('RELEASE SAVEPOINT mobility_claim');
    requireThat(false);
  }
  await client.query('RELEASE SAVEPOINT mobility_claim');
}
