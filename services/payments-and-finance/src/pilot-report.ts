import type { Authority } from '@rmz/contracts/core';
import { withScope, type Pool, type PoolClient } from '@rmz/db-core';
import { ServiceError } from '@rmz/service-runtime';
import { amount, requireState } from './model.ts';

// Bind the verified S08 application login for a single read-only projection.
// No encrypted account records, contacts, bank references or payment handles
// enter the reporting path. S08's FORCE RLS remains active on every table.
async function read<T>(pool: Pool, worker: Authority, query: (client: PoolClient) => Promise<T>) {
  requireState(worker.role === 'payments-worker' && worker.resource === worker.campus &&
    worker.permissions.includes('payments-and-finance.lookup'), 'FORBIDDEN');
  return withScope(pool, worker, async client => {
    const binding = await client.query(`
      SELECT set_config('app.service_id',service_id,true),set_config('app.repository',current_user,true)
      FROM rmz_repository_roles WHERE role_name=current_user AND current_user=session_user
        AND service_id='payments-and-finance'`);
    requireState(binding.rowCount === 1, 'FORBIDDEN');
    return query(client);
  });
}

export function voucherRedemptions(pool: Pool, worker: Authority, from: Date, until: Date) {
  return read(pool, worker, async client => {
    const { rows: [row] } = await client.query<{ uses: number }>(
      `SELECT count(*)::int AS uses FROM (
        SELECT 1 FROM benefit_redemptions b
          JOIN funding_confirmations c USING (tenant_id,campus_id,obligation_id)
          JOIN payment_obligations o USING (tenant_id,campus_id,obligation_id)
        WHERE b.tenant_id=$1 AND b.campus_id=$2 AND b.status='CONSUMED' AND b.voucher_id IS NOT NULL
          AND o.status IN ('COMMITTED','PARTIALLY_REVERSED') AND c.confirmed_at >= $3 AND c.confirmed_at < $4
        LIMIT 1001) AS used`, [worker.tenant, worker.campus, from, until]);
    if (row.uses > 1000) throw new ServiceError('RATE_LIMITED');
    return row.uses;
  });
}

type Order = { orderId: string; grossPaise: number };
type Row = {
  source_id: string; gross_paise: string; status: string; refunded: string; paid: string;
  discount_paise: string; benefit_paise: string; points: string; voucher: boolean; consumed: boolean;
};

// Food supplies only the IDs and prices of its accepted orders in this interval.
// Reconcile all of them against the matching partner's committed ledger rows.
export async function outletLedger(pool: Pool, worker: Authority, outlet: string,
  orders: readonly Order[], paisePerPoint: number) {
  if (orders.length > 500) throw new ServiceError('RATE_LIMITED');
  const prices = new Map(orders.map(o => [o.orderId, o.grossPaise]));
  requireState(prices.size === orders.length, 'UNAVAILABLE');
  return read(pool, worker, async client => {
    const { rows } = await client.query<Row>(
      `SELECT o.source_id,o.gross_paise,o.status,o.discount_paise,o.benefit_paise,
          coalesce(b.points,0) AS points,b.voucher_id IS NOT NULL AS voucher,b.status='CONSUMED' AS consumed,
          coalesce(p.settled_paise,0) AS paid,coalesce((
            SELECT sum(r.cash_paise) FROM payment_refunds r
            WHERE r.tenant_id=o.tenant_id AND r.campus_id=o.campus_id AND r.obligation_id=o.obligation_id
              AND r.status='REVERSED' AND r.attempt_id=c.attempt_id),0) AS refunded
       FROM payment_obligations o
       JOIN funding_confirmations c USING (tenant_id,campus_id,obligation_id)
       LEFT JOIN benefit_redemptions b USING (tenant_id,campus_id,obligation_id)
       LEFT JOIN finance_payouts p USING (tenant_id,campus_id,obligation_id)
       WHERE o.tenant_id=$1 AND o.campus_id=$2 AND o.partner_kind='OUTLET' AND o.partner_id=$3
         AND o.source_type='FOOD' AND o.source_id=ANY($4::text[])
       ORDER BY o.source_id`, [worker.tenant, worker.campus, outlet, [...prices.keys()]]);
    requireState(rows.length === prices.size, 'UNAVAILABLE');
    let salesPaise = 0, refundsPaise = 0, payoutsPaise = 0;
    const benefits: { discount: number; voucher: number; points: number; value: number }[] = [];
    for (const row of rows) {
      const gross = amount(Number(row.gross_paise));
      requireState(gross === prices.get(row.source_id) &&
        ['COMMITTED', 'PARTIALLY_REVERSED', 'REVERSED'].includes(row.status), 'UNAVAILABLE');
      salesPaise += gross;
      refundsPaise += amount(Number(row.refunded));
      payoutsPaise += amount(Number(row.paid));
      if (row.status === 'REVERSED') continue;
      const points = amount(Number(row.points));
      const value = amount(points * paisePerPoint);
      const discount = amount(Number(row.discount_paise));
      const voucher = amount(Number(row.benefit_paise) - value);
      requireState(!(discount || voucher || points) || row.consumed, 'UNAVAILABLE');
      requireState(!(discount || voucher) || row.voucher, 'UNAVAILABLE');
      if (discount || voucher || points) benefits.push({ discount, voucher, points, value });
    }
    return { salesPaise, refundsPaise, payoutsPaise, benefits };
  });
}
