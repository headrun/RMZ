import { domain } from '@rmz/contracts/mobility';
import type { Authority } from '@rmz/contracts/core';
import { definePostgresService, defineService, type GatewayCall, type PersistenceOptions } from '@rmz/service-runtime';
import { close, evHandlers, expire } from './ev.ts';
import { guestOwns, guestProofs, guestSite, proofReader, visitorAccess } from './guest.ts';
import { parkingHandlers } from './parking.ts';
import { loadFacility } from './records.ts';
import { at, businessKey, requireThat, Store, type Actions, type Options, type Payment, type Scope } from './model.ts';

export type { Inventory, Options, Payment, MeterEvidence, Scope } from './model.ts';
export { meteredCharge } from './ev.ts';
export type {
  ActiveParkingQuery, ActiveVisit, OutstandingParkingQuery, ParkingFundingQuery, VisitorAccess,
} from './guest.ts';

export function createService(options: Options = {}) {
  return localService(options, new Store(options));
}

function localService(options: Options, store: Store) {
  const handlers = {
    ...parkingHandlers(store),
    ...evHandlers(store),
    getMobilityOperation({ id }, ctx) {
      const site = store.site(ctx, ['employee', 'visitor', 'valet', 'parking', 'tenant-admin', 'site-admin'], id);
      const actor = ctx.authority;
      const submissions = site.operations.get(id);
      if (!submissions) {
        const missing = options.verifiedMissing?.(actor, id);
        return { id, result: { state: missing ? 'NOT_RECEIVED' : 'REVIEW' } };
      }
      const authorised = submissions.filter(op => {
        const original = op.principal === actor.principal && op.role === actor.role &&
          op.grantId === actor.grantId && op.shiftId === actor.shiftId;
        if (actor.role === 'visitor') {
          const ticket = site.parking.get(op.entityId);
          if (!original || op.operation !== 'requestValetReturn' || !ticket ||
            !guestOwns(ticket, visitorAccess(options, actor, store.now()), store.now())) return false;
        }
        return actor.permissions.includes('mobility.' + op.operation) &&
          (original || options.canRecover?.(actor, id, op.principal)) &&
          options.current?.(actor, op.operation, op.entityId);
      });
      requireThat(authorised.length, 'FORBIDDEN');
      if (authorised.length !== 1) return { id, result: { state: 'REVIEW' } };
      const [op] = authorised;
      return { id, result: { state: 'COMMITTED', entityId: op.entityId, version: op.version } };
    },
  } satisfies Actions;
  const service = defineService(domain, handlers);

  // Only the private connector and reconciliation worker call these ingress
  // functions. They never accept browser-supplied payment or physical evidence.
  return {
    ...guestProofs(store),
    async dispatch(call: GatewayCall) {
      if (call?.authority) {
        requireThat(options.current, 'UNAVAILABLE');
        const target = typeof call.input?.id === 'string' ? call.input.id : undefined;
        requireThat(options.current(call.authority, call.operation, target), 'FORBIDDEN');
        // Local replay may bypass the handler entirely.
        if (call.authority.role === 'visitor') guestSite(store, call.authority, call.operation, target);
      }
      return service.dispatch(call);
    },

    work(scope: Scope) {
      return structuredClone([...store.facility(scope).work.values()]);
    },

    expireHolds(scope: Scope) {
      const site = store.facility(scope);
      for (const record of site.ev.values()) expire(store, site, record);
    },

    applyFunding(scope: Scope, payment: Payment) {
      const site = store.facility(scope);
      const ev = payment.source === 'EV' ? site.ev.get(payment.id) : undefined;
      const parking = payment.source === 'PARKING' ? site.parking.get(payment.id) : undefined;
      const view = ev?.view ?? parking?.view;
      requireThat(view, 'NOT_FOUND');
      const previous = view.settlement;
      requireThat(previous.obligationId === payment.obligationId && previous.state !== 'UNPRICED' &&
        previous.cashPaise === payment.cashPaise);
      if (ev?.view.billing === 'METERED') {
        requireThat(ev.view.state === 'COMPLETED' && ev.invoiceId && ev.view.reading?.runningPaise === previous.feePaise &&
          previous.benefitPaise === 0 && payment.state !== 'UNPAID');
      }
      if (ev) expire(store, site, ev);
      if (payment.state === previous.state) {
        if (payment.state === 'SETTLED') requireThat(previous.state === 'SETTLED' && payment.receiptId === previous.receiptId);
        return;
      }
      if (payment.state === 'UNPAID' && ['REQUESTED', 'ESCALATED'].includes(previous.state)) return;
      requireThat(previous.state !== 'REVERSED' &&
        (payment.state === 'REVERSED' ? previous.state === 'SETTLED' : previous.state !== 'SETTLED'));
      const { obligationId, feePaise, benefitPaise, cashPaise } = previous;
      const amounts = { obligationId, feePaise, benefitPaise, cashPaise };
      if (payment.state === 'SETTLED') {
        requireThat(payment.receiptId);
        view.settlement = { ...amounts, state: 'SETTLED', receiptId: payment.receiptId };
        if (parking?.view.state === 'EXIT_REQUESTED') site.authorise(parking.view);
        if (ev && ['CANCELLED', 'EXPIRED'].includes(ev.view.state)) site.action('reverse', view);
      } else if (payment.state === 'UNPAID' && parking && ['EXIT_AUTHORISED', 'EXITED'].includes(parking.view.state)) {
        view.settlement = { ...amounts, state: 'REQUESTED' };
        site.action('request-payment', view);
      } else {
        view.settlement = { ...amounts, state: payment.state };
        if (ev?.view.state === 'HELD') {
          close(store, site, ev.view, 'CANCELLED');
          return;
        }
      }
      view.version++;
    },

    confirmDeparture(scope: Scope, sessionId: string) {
      const site = store.facility(scope);
      const record = site.parking.get(sessionId);
      requireThat(record, 'NOT_FOUND');
      if (record.view.state === 'EXITED') return;
      requireThat(record.view.state === 'EXIT_AUTHORISED' && !record.valet);
      const bay = site.bays.find(item => item.id === record.view.bayId)!;
      record.view.state = 'EXITED';
      record.view.exitedAt = at(store.now());
      record.view.version++;
      bay.occupied = false;
      bay.version++;
      site.version++;
      store.activeCars.delete(businessKey(scope.campus, record.vehicle.id));
    },

    escalateUnpaid(scope: Scope, sessionId: string) {
      const site = store.facility(scope);
      const view = site.parking.get(sessionId)?.view;
      requireThat(view, 'NOT_FOUND');
      if (view.settlement.state === 'ESCALATED') return;
      requireThat(view.settlement.state === 'REQUESTED');
      view.settlement.state = 'ESCALATED';
      view.version++;
      site.action('escalate', view);
    },
  };
}

export function createPostgresService(options: Options, persistence: PersistenceOptions) {
  const service = definePostgresService(domain, persistence, state => {
    const repository = loadFacility(options, state);
    const instance = localService(repository.local, repository.store);
    const { actor } = state;
    const worker = actor.role === 'mobility-worker';
    if (worker && state.permission === 'mobility.worker') state.beforeCommit(() => repository.save());

    function recheckGuest(operation: string, target?: string) {
      if (actor.role !== 'visitor') return;
      state.beforeCommit(async () => {
        requireThat(options.current?.(actor, operation, target), 'FORBIDDEN');
        guestSite(repository.store, actor, operation, target);
      });
    }

    return {
      ...guestProofs(repository.store, state),
      async dispatch(call: GatewayCall) {
        requireThat(!worker && state.permission === 'mobility.' + call.operation &&
          !proofReader(actor, state.permission), 'FORBIDDEN');
        const { operationId, correlationId } = call;
        recheckGuest(call.operation, typeof call.input.id === 'string' ? call.input.id : undefined);
        if (call.operation === 'listEvSlots') await repository.prepareAvailability();
        const result = await instance.dispatch(call).catch(error => {
          // Only deliberate refusals reach beforeCommit. Preserve a failed
          // verification counter or a hold that expired during this command.
          if (repository.initialized) state.beforeCommit(() => repository.save({ operationId, correlationId }));
          throw error;
        });
        // A competing tenant may win a claim. The savepoint removes all other
        // claims in this batch, but the denied command still gets its receipt.
        await repository.save({ operationId, correlationId });
        return result;
      },
      checkReplay(call: GatewayCall, result: unknown) {
        const original = call.input.id;
        const entity = result && typeof result === 'object' && 'id' in result ? result.id : original;
        const target = typeof entity === 'string' ? entity : undefined;
        requireThat(options.current?.(actor, call.operation, target), 'FORBIDDEN');
        recheckGuest(call.operation, target);
        if (actor.role === 'valet' && target && call.operation !== 'returnValetVehicle') {
          const valet = repository.site.parking.get(target)?.valet;
          requireThat(valet && valet.duty.principal === actor.principal &&
            valet.duty.shiftId === actor.shiftId, 'FORBIDDEN');
        }
        if (call.operation === 'identifyParkingVehicle') {
          const response = domain.operations.identifyParkingVehicle.output.parse(result);
          repository.store.active(repository.site, response.vehicleId);
        }
        if (target && (call.operation === 'reserveEvSlot' || call.operation === 'confirmEvReservation')) {
          const reservation = repository.site.ev.get(target);
          requireThat(reservation?.vehicle.owner === actor.principal, 'FORBIDDEN');
          repository.store.active(repository.site, reservation.vehicle.id);
        }
      },
      work(scope: Scope) {
        repository.verifiedWorker(scope);
        return instance.work(scope);
      },
      // Used for invitation discovery only. Every action against a candidate
      // still requires current visit or outstanding-work evidence.
      visitParking(scope: Scope, member: { visitId: string; memberId: string; entitlementId: string; holder: string }) {
        repository.verifiedWorker(scope);
        const resolved = (record: { view: { state: string; settlement: { state: string } } }) =>
          Number(record.view.state === 'EXITED' && record.view.settlement.state === 'SETTLED');
        return [...repository.site.parking.values()].filter(({ visit }) => visit &&
          visit.visitId === member.visitId && visit.memberId === member.memberId &&
          visit.entitlementId === member.entitlementId && visit.holder === member.holder)
          .sort((a, b) => resolved(b) - resolved(a) || a.view.enteredAt.localeCompare(b.view.enteredAt) ||
            a.view.id.localeCompare(b.view.id))
          .map(({ view: { id, version } }) => ({ id, version }));
      },
      parkingCharge(scope: Scope, id: string) {
        repository.verifiedWorker(scope);
        const ticket = repository.site.parking.get(id);
        requireThat(ticket && ticket.view.settlement.state !== 'UNPRICED', 'NOT_FOUND');
        const { view, visit, vehicle } = ticket;
        return structuredClone({ view, visit, owner: vehicle.owner });
      },
      pendingPins(scope: Scope) {
        repository.verifiedWorker(scope);
        return repository.queuedPins();
      },
      claimValetPin: repository.claimPin,
      expireHolds(scope: Scope) {
        repository.verifiedWorker(scope);
        instance.expireHolds(scope);
      },
      applyFunding(scope: Scope, payment: Payment) {
        repository.verifiedWorker(scope);
        instance.applyFunding(scope, payment);
      },
      confirmDeparture(scope: Scope, id: string) {
        repository.verifiedWorker(scope);
        instance.confirmDeparture(scope, id);
      },
      escalateUnpaid(scope: Scope, id: string) {
        repository.verifiedWorker(scope);
        instance.escalateUnpaid(scope, id);
      },
    };
  }, {
    checkReplay: (instance, call, result) => instance.checkReplay(call, result),
    // A rejected PIN can only advance this challenge's failure counter.
    // Expiry frees the hold and may queue its one compensation.
    keepRefusal: (call, code) =>
      (call.operation === 'returnValetVehicle' && code === 'FORBIDDEN') ||
      (call.operation === 'confirmEvReservation' && code === 'EXPIRED'),
  });
  type Worker = Parameters<typeof service.run>[2];
  return {
    dispatch: service.dispatch,
    async run<T>(actor: Authority, permission: string, work: (...args: Parameters<Worker>) => T | Promise<T>) {
      requireThat((actor.role === 'mobility-worker' && permission === 'mobility.worker') ||
        proofReader(actor, permission), 'FORBIDDEN');
      return service.run(actor, permission, work);
    },
  };
}
