import { createHash } from 'node:crypto';
import type { DurableContext } from '@rmz/service-runtime';
import type { Cart, Order, Outlet, OutletConfig } from './model.ts';

const connectorId = ({ route: r }: OutletConfig) => createHash('sha256')
  .update(JSON.stringify([r.vendor, r.interfaceVersion, r.accountId, r.locationId, r.environment])).digest('hex');

/** Enforce the relational constraints in the same transaction as the encrypted private records. */
export function relational(state: DurableContext) {
  const { tenant, campus, resource } = state.actor;
  const scope = [tenant, campus, resource];
  const writes: { sql: string; args: unknown[] }[] = [];
  function selectOutlet(cart: Cart, shop: Outlet, operation: 'quoteFoodCart' | 'placeFoodOrder') {
    if (state.actor.role !== 'visitor') return;
    const { owner, quote } = cart;
    const { tenantId, campusId, outletId } = shop.route;
    if (state.permission !== 'food-ordering.' + operation || writes.length ||
        !('memberId' in owner) || owner.role !== 'visitor' || owner.memberId !== resource ||
        owner.principal !== state.actor.principal || owner.grantId !== state.actor.grantId ||
        owner.grantVersion !== state.actor.grantVersion || tenantId !== tenant || campusId !== campus ||
        !outletId || outletId !== quote.outletId) throw new Error('Invalid Food outlet projection');
    scope[2] = outletId;
  }
  function write(sql: string, ...values: unknown[]) {
    writes.push({ sql, args: [...scope, ...values] });
  }
  const scopeWhere = 'tenant_id = $1 AND campus_id = $2 AND outlet_id = $3';
  function menu(shop: Outlet) {
    const current = shop.menu!;
    write(`INSERT INTO food_outlets (tenant_id,campus_id,outlet_id,name,connector_id,source_revision,is_open,synced_at,version)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$6)
       ON CONFLICT (tenant_id,campus_id,outlet_id) DO UPDATE SET name=excluded.name, is_open=excluded.is_open,
         source_revision=excluded.source_revision, synced_at=excluded.synced_at, version=excluded.version
       WHERE food_outlets.source_revision < excluded.source_revision AND food_outlets.connector_id=excluded.connector_id`,
      shop.name, connectorId(shop), current.version, shop.open, current.asOf);
    for (const i of current.items) {
      write(`INSERT INTO food_menu_items (tenant_id,campus_id,outlet_id,sku,name,price_paise,allocated,menu_version)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
        ON CONFLICT (tenant_id,campus_id,outlet_id,sku) DO UPDATE SET name=excluded.name,
          price_paise=excluded.price_paise, allocated=excluded.allocated, menu_version=excluded.menu_version,
          version=food_menu_items.version+1 WHERE food_menu_items.menu_version < excluded.menu_version`,
        i.sku, i.name, i.pricePaise, i.stock, current.version);
    }
  }
  function refresh(shop: Outlet, asOf: string) {
    write(`UPDATE food_outlets SET synced_at=$4 WHERE ${scopeWhere} AND source_revision=$5
      AND connector_id=$6 AND synced_at=$7`, asOf, shop.menu!.version, connectorId(shop), shop.menu!.asOf);
  }
  function quote(cart: Cart, shop: Outlet) {
    selectOutlet(cart, shop, 'quoteFoodCart');
    const { owner, quote: q } = cart;
    const guest = 'visitId' in owner;
    write(`INSERT INTO food_carts (tenant_id,campus_id,outlet_id,cart_id,customer_id,grant_id,grant_version,
      channel,visit_id,member_id,menu_version,gross_paise,expires_at) VALUES
      ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
      q.cartId, owner.principal, owner.grantId, owner.grantVersion, guest ? 'VISITOR_WEB' : 'EMPLOYEE',
      guest ? owner.visitId : null, guest ? owner.memberId : null, q.menuVersion, q.grossPaise, q.expiresAt);
    for (const l of q.lines) {
      write(`INSERT INTO food_cart_lines (tenant_id,campus_id,outlet_id,cart_id,sku,quantity,price_paise)
        SELECT $1,$2,$3,$4,sku,$6,price_paise FROM food_menu_items
        WHERE ${scopeWhere} AND sku=$5 AND price_paise=$7 AND menu_version=$8 AND allocated-held >= $6`,
        q.cartId, l.sku, l.quantity, l.pricePaise, q.menuVersion);
    }
  }
  function place(o: Order, shop: Outlet) {
    selectOutlet(o.cart, shop, 'placeFoodOrder');
    const { quote: q, owner } = o.cart;
    for (const l of [...q.lines].sort((a, b) => a.sku.localeCompare(b.sku))) {
      write(`UPDATE food_menu_items SET held=held+$5,version=version+1 WHERE ${scopeWhere}
        AND sku=$4 AND allocated-held >= $5 AND price_paise=$6 AND menu_version=$7`,
        l.sku, l.quantity, l.pricePaise, q.menuVersion);
    }
    write(`INSERT INTO food_orders (tenant_id,campus_id,outlet_id,order_id,cart_id,customer_id,channel,
      fulfilment,destination_id,hold_expires_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      o.summary.orderId, q.cartId, owner.principal, owner.role === 'visitor' ? 'VISITOR_WEB' : 'EMPLOYEE',
      o.summary.fulfilment, o.destinationId ?? null, q.expiresAt);
  }
  function move(o: Order, prior: Order['summary']['status']) {
    const { orderId, status, reviewOpen, version } = o.summary;
    // Failed compensation remains an encrypted recovery case. A terminal sale is immutable.
    if (['REJECTED','EXPIRED','CANCELLED','DELIVERED','COLLECTED'].includes(prior)) return;
    const pickup = status === 'READY' && o.summary.fulfilment === 'PICKUP';
    const bound = ['EXPIRED','CANCELLED','AWAITING_FUNDING'].includes(status) ? null : o.obligationId;
    write(`UPDATE food_orders SET status=$5, obligation_id=$6, review_open=$7, code_key_id=$8,
      code_expires_at=$9, collection_operation_id=$10, delivery_id=$11, completed_at=$12, version=version+1
      WHERE ${scopeWhere} AND order_id=$4 AND version=$13 AND status=$14`,
      orderId, status, bound, reviewOpen, pickup ? 'pickup-v1' : null, pickup ? o.pickupExpiresAt : null,
      o.collectionOperationId ?? null, o.deliveryId ?? null, o.completedAt ?? null, version - 1, prior);
    if (prior !== status && ['ACCEPTED','REJECTED','EXPIRED','CANCELLED'].includes(status)) {
      for (const l of o.cart.quote.lines) {
        write(`UPDATE food_menu_items SET held=held-$5, allocated=allocated-$6,version=version+1
          WHERE ${scopeWhere} AND sku=$4 AND held >= $5`, l.sku, l.quantity, status === 'ACCEPTED' ? l.quantity : 0);
      }
    }
    if (prior === 'POS_PENDING' && status !== prior && o.posOrderId) {
      write(`UPDATE food_pos_submissions SET pos_order_id=$5, version=version+1, next_check_at=NULL
        WHERE ${scopeWhere} AND order_id=$4`, orderId, o.posOrderId);
    }
  }
  function dispatch(o: Order, shop: Outlet) {
    if (o.attempts === 1) {
      const p = o.policy!;
      write(`INSERT INTO food_pos_submissions (tenant_id,campus_id,outlet_id,order_id,connector_id,
        supports_lookup,deduplicates,retry_limit,review_at,next_check_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,now())`, o.summary.orderId, connectorId(shop),
        p.lookup === 'ORIGINAL_REFERENCE', p.preventsDuplicates, p.retryLimit, new Date(o.reviewAt!).toISOString());
    } else {
      write(`UPDATE food_pos_submissions SET lookup_for_attempt=attempts,version=version+1
        WHERE ${scopeWhere} AND order_id=$4 AND attempts=$5`, o.summary.orderId, o.attempts - 1);
      write(`UPDATE food_pos_submissions SET attempts=attempts+1,version=version+1,next_check_at=now()
        WHERE ${scopeWhere} AND order_id=$4 AND attempts=$5`, o.summary.orderId, o.attempts - 1);
    }
  }
  async function flush() {
    // RLS addresses physical stock by outlet. Limit this delegation to the authorised
    // outlet projection. Retain the caller role, grant and member-bound receipt.
    const delegated = scope[2] !== resource;
    const project = (target: string) =>
      state.client.query("SELECT set_config('app.resource_id', $1, true)", [target]);
    if (delegated) await project(scope[2]);
    try {
      for (const { sql, args } of writes.splice(0)) {
        const result = await state.client.query(sql, args);
        if (result.rowCount !== 1) throw new Error('Food relational conflict');
      }
    } finally {
      if (delegated) await project(resource);
    }
  }
  return { menu, refresh, quote, place, move, dispatch, flush };
}
