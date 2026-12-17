import type { z } from 'zod';
import { pos } from '../../../../specs/integrations/commerce/contract.ts';
import type { OutletPosProvider } from '../../../../specs/integrations/commerce/contract.ts';
import { boundary, journal, key, requireThat, reserve, same, unknownOutcome } from './boundary.ts';
import type { Settings } from './boundary.ts';

type Ticket = z.infer<typeof pos.lookup.input>;
type Status = z.infer<typeof pos.lookup.output>;
type Order = z.infer<typeof pos.submit.input>;
type Cancel = z.infer<typeof pos.cancel.input>;
type Menu = z.infer<typeof pos.menu.output>;
type Entry = {
  order: Order;
  status: Status;
  attempts: number;
  lookedUp: number;
  deadline: number;
  cancellation?: Cancel;
};
export function posJournal() {
  return {
    ...journal(),
    orders: new Map<string, Entry>(),
    references: new Map<string, string>(),
    events: new Map<string, Status>(),
    menus: new Map<string, Menu>(),
  };
}
type State = ReturnType<typeof posJournal>;
export type PosSettings = Settings<typeof pos, State> & { maxMenuAgeMs: number };
export function createPosAdapter(options: PosSettings): OutletPosProvider {
  return posAdapter(options, false);
}

export function posAdapter(options: PosSettings, simulation: boolean): OutletPosProvider {
  const { repository, now, maxMenuAgeMs } = options;
  requireThat(Number.isSafeInteger(maxMenuAgeMs) && maxMenuAgeMs > 0, 'INVALID_INPUT');
  const b = boundary(pos, options, 'food-ordering', simulation, (state, ref): string | undefined => {
    const id = state.references.get(key(b.merchant, 'reference', ref));
    return id && same(state.orders.get(id)?.order.route, b.route) ? id : undefined;
  });
  const index = (t: Ticket) => key(b.scope, t.orderId);
  const load = (state: State, t: Ticket) => {
    const row = state.orders.get(index(t));
    requireThat(row && same(row.order.route, t.route) && row.order.posReference === t.posReference, 'NOT_FOUND');
    return row;
  };

  async function menu(route: Menu['route']) {
    const value = await b.send('menu', route);
    const age = now() - Date.parse(value.asOf);
    requireThat(same(value.route, route) && age >= 0 && age <= maxMenuAgeMs, 'UNAVAILABLE');
    return repository.atomic(state => {
      const prior = state.menus.get(key(route));
      if (prior) requireThat(value.version > prior.version
        || (value.version === prior.version && same(value.items, prior.items)), 'VERSION_CONFLICT');
      state.menus.set(key(route), value);
      return value;
    });
  }

  function save(t: Ticket, status: Status, lookupAttempt?: number) {
    return repository.atomic(state => {
      const row = load(state, t);
      if (status.status === 'UNKNOWN') {
        if (row.status.status === 'UNKNOWN' && lookupAttempt === row.attempts) row.lookedUp = lookupAttempt;
        return unknownOutcome;
      }
      requireThat(status.orderId === t.orderId && status.posReference === t.posReference && same(status.route, t.route));
      const event = key(b.merchant, status.eventId);
      const priorEvent = state.events.get(event);
      requireThat(!priorEvent || same(priorEvent, status));
      const prior = row.status;
      if (prior.status !== 'UNKNOWN') {
        requireThat(!prior.posOrderId || prior.posOrderId === status.posOrderId);
        if (['REJECTED', 'CANCELLED', 'PICKED_UP'].includes(prior.status)) {
          requireThat(prior.status === status.status);
          return prior;
        }
        const steps = ['ACCEPTED', 'PREPARING', 'READY', 'PICKED_UP'];
        if (steps.includes(status.status) && steps.indexOf(status.status) < steps.indexOf(prior.status)) return prior;
      }
      if (status.posOrderId) {
        const provider = key(b.merchant, 'ticket', status.posOrderId);
        requireThat(!state.references.has(provider) || state.references.get(provider) === index(t));
        state.references.set(provider, index(t));
      }
      state.events.set(event, status);
      row.status = status;
      return status;
    });
  }

  return {
    capabilities: b.operation('capabilities', async () => b.policy),
    menu: b.operation('menu', menu),
    submit: b.operation('submit', async (order, ctx, check) => {
      // A replay of a committed sale does not depend on today's catalogue.
      const existing = await repository.atomic(state => state.orders.has(index(order)));
      if (!existing) await menu(order.route);
      const replay = await repository.atomic(state => {
        const fresh = reserve(state, ctx, 'submit', order);
        const row = state.orders.get(index(order));
        if (row) {
          requireThat(same(row.order, order), 'IDEMPOTENCY_CONFLICT');
          if (row.status.status !== 'UNKNOWN' || !fresh) return row.status;
          if (row.cancellation || !b.policy.preventsDuplicates || row.lookedUp !== row.attempts
            || row.attempts > b.policy.retryLimit || now() >= row.deadline) return unknownOutcome;
          row.attempts++;
          return;
        }
        const current = state.menus.get(key(order.route));
        requireThat(current?.version === order.menuVersion && now() - Date.parse(current.asOf) <= maxMenuAgeMs,
          'VERSION_CONFLICT');
        for (const line of order.lines) {
          const item = current.items.find(i => i.sku === line.sku);
          requireThat(item && item.stock >= line.quantity && item.pricePaise === line.pricePaise, 'VERSION_CONFLICT');
        }
        for (const ref of [key(b.merchant, 'reference', order.posReference), key(b.scope, 'funding', order.obligationId)]) {
          requireThat(!state.references.has(ref));
          state.references.set(ref, index(order));
        }
        state.orders.set(index(order), {
          order, status: unknownOutcome, attempts: 1, lookedUp: 0, deadline: now() + b.policy.reviewAfterMs,
        });
      });
      if (replay) return replay;
      await check();
      try { return await save(order, await b.send('submit', order)); }
      catch { return unknownOutcome; }
    }),
    lookup: b.operation('lookup', async ticket => {
      requireThat(b.policy.lookup === 'ORIGINAL_REFERENCE', 'UNKNOWN_OUTCOME');
      const attempt = await repository.atomic(state => load(state, ticket).attempts);
      return save(ticket, await b.send('lookup', ticket), attempt);
    }),
    cancel: b.operation('cancel', async (cancel, ctx, check) => {
      const replay = await repository.atomic(state => {
        reserve(state, ctx, 'cancel', cancel);
        const row = load(state, cancel);
        if (row.cancellation) {
          requireThat(same(row.cancellation, cancel), 'IDEMPOTENCY_CONFLICT');
          return row.status.status === 'CANCELLED' ? row.status : unknownOutcome;
        }
        requireThat(b.policy.cancellation === 'UNTIL_READY'
          && ['ACCEPTED', 'PREPARING'].includes(row.status.status), 'FORBIDDEN');
        row.cancellation = cancel;
      });
      if (replay) return replay;
      await check();
      try { return await save(cancel, await b.send('cancel', cancel)); }
      catch { return unknownOutcome; }
    }),
    receiveCallback: b.receiveCallback,
  };
}
