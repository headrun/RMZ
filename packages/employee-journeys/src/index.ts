import type { Input } from '@rmz/contracts';
import { commerce } from './commerce.ts';
import { safety } from './safety.ts';
import { check, findAcrossPages, PendingAction, verifiedContext, type Context, type EmployeeOptions, type Pending } from './scope.ts';
import { parcels, visitors } from './visitors.ts';
import { notifications } from './notifications.ts';
import { workplace } from './workplace.ts';
import { community } from './community.ts';

export { employeeSignIn, PendingAction, type Binding, type ResourceBinding, type EmployeeOptions, type Pending,
  type SignInReceipt } from './scope.ts';
export { canConfirmEv, canControlEv, canFundEv } from './charging.ts';

/** One verified employment on one campus. Do not persist the returned controller. */
export async function openEmployee(options: EmployeeOptions): Promise<Employee> {
  return controller(await verifiedContext(options), options);
}

function controller(ctx: Context, options: EmployeeOptions): Employee {
  return {
    ...journeys(ctx, options),
    async rebind(next: EmployeeOptions) {
      // A new S01-authorised resource set needs new SDK clients and fresh query state.
      ctx.assertActive();
      await ctx.close();
      return controller(await verifiedContext(next, ctx.identity), next);
    },
  };
}

function journeys(ctx: Context, options: EmployeeOptions) {
  const ownGrant = ctx.identity.grantId;
  const access = safety(ctx, options);
  const services = commerce(ctx, options);
  const assistance = workplace(ctx, options);
  const campus = community(ctx, options);
  const invitations = visitors(ctx);
  const deliveries = parcels(ctx);
  const push = notifications(ctx);

  function openHint(input: Input<'resolveNotificationHint'>,
    visitWindow?: Pick<Input<'listExpectedVisitors'>, 'from' | 'until'>) {
    return push.resolve(input, async ({ target, targetId: id }) => {
      switch (target) {
        case 'ORDER': return { target, record: await services.cafeteria.order(id) };
        case 'BOOKING': return { target, record: await services.bookings.booking(id) };
        case 'INCIDENT': return { target, record: await access.incident(id) };
        case 'REPAIR': return { target, record: await assistance.actions.request(id) };
        case 'PARCEL': return { target, record: await deliveries.detail(id) };
        case 'NOTICE': {
          const page = await access.alerts({ broadcastId: id });
          check(page.alerts.length === 1, 'NOT_FOUND');
          return { target, record: page.alerts[0] };
        }
        case 'VISIT': {
          check(visitWindow, 'INVALID_INPUT');
          const page = await invitations.list({ ...visitWindow, visitId: id });
          check(page.visits.length === 1, 'NOT_FOUND');
          return { target, record: page.visits[0], nextCursor: page.nextCursor };
        }
      }
    });
  }

  async function privacyStatus(id: string) {
    const record = await ctx.read('getIdentityPrivacy', { id });
    check(record.requestId === id);
    return record;
  }

  async function recover(reference: Pending) {
    const ref = Object.freeze({ ...reference });
    ctx.validateReference(ref);
    const id = ref.operationId;
    const settle = async () => {
      const journal = options.journal;
      check(journal, 'UNAVAILABLE');
      ctx.validateReference(ref);
      await ctx.live(() => journal.settle(ref));
    };
    switch (ref.operation) {
      case 'updateNotificationPreferences':
      case 'markNotificationsRead': {
        const { outcome } = await ctx.lookup(ref, 'getNotificationOperation', { id, operation: ref.operation });
        if (outcome.status !== 'COMMITTED') return outcome;
        check(outcome.id === id && ref.businessId === ref.resource);
        const settings = ref.operation === 'updateNotificationPreferences';
        check(ctx.resourceFor(settings ? 'getNotificationPreferences' : 'listActivityNotifications') === ref.resource);
        const current = settings ? await push.inbox.preferences() : await push.inbox.activity();
        if ('version' in current) check(current.version >= outcome.version, 'VERSION_CONFLICT');
        await settle();
        return current;
      }
      case 'bindNotificationDevice':
      case 'revokeNotificationDevice': {
        const record = await push.status(ref.businessId);
        if (ref.operation === 'bindNotificationDevice' || record.state !== 'ACTIVE') await settle();
        return record;
      }
      case 'createServiceRequest':
      case 'reportWorkplaceItem':
      case 'createItemClaim':
      case 'openHelpCase':
      case 'replyToHelpCase':
        return assistance.recover(ref);
      case 'registerForEvent':
      case 'cancelEventRegistration':
      case 'submitSurveyResponse':
      case 'submitRating':
        return campus.recover(ref);
      case 'setConsentChoice':
      case 'requestAccessReview':
      case 'requestIdentityPrivacy': {
        if (ref.operation === 'requestAccessReview') check(ref.businessId === ownGrant);
        const result = await ctx.lookup(ref, 'getIdentityOperation', { id });
        check(result.operationId === id);
        if (result.state === 'REJECTED') await settle();
        if (result.state !== 'COMMITTED') return result;
        if (ref.operation === 'requestAccessReview') {
          const { review } = await access.reviewStatus();
          // Only the latest case is visible. A later request cannot acknowledge this one.
          if (!review || review.caseId !== result.resultRef) throw new PendingAction(ref);
          check(review.version >= result.version, 'VERSION_CONFLICT');
          await settle();
          return review;
        }
        if (!result.resultRef) return result;
        if (ref.operation === 'requestIdentityPrivacy') {
          const record = await privacyStatus(result.resultRef);
          check(record.version >= result.version, 'VERSION_CONFLICT');
          await settle();
          return record;
        }
        check(result.resultRef === ref.businessId);
        const cursors = new Set<string>();
        let cursor: string | undefined;
        do {
          const page = await ctx.read('getConsentChoices', { cursor });
          const choice = page.choices.find(item => item.purposeId === result.resultRef);
          if (choice) {
            check(choice.version >= result.version, 'VERSION_CONFLICT');
            await settle();
            return choice;
          }
          cursor = page.nextCursor;
          if (cursor) {
            check(!cursors.has(cursor));
            cursors.add(cursor);
          }
        } while (cursor);
        return result;
      }
      case 'createIncident':
        return access.recoverIncident(ref);
      case 'acknowledgeCampusAlert': {
        const outcome = await ctx.lookup(ref, 'getAccessOperationStatus', { id });
        check(outcome.operationId === id);
        if (outcome.status === 'COMMITTED') check(outcome.resultId === ref.businessId);
        if (outcome.status === 'COMMITTED' || outcome.status === 'REJECTED') await settle();
        return outcome;
      }
      case 'createVisit':
      case 'reissueVisitMember':
      case 'preapproveVehicleVisit':
      case 'revokeVehiclePreapproval':
      case 'decideParcelRelease':
      case 'requestParcelPickupCode':
      case 'revokeVisitMember': {
        const { outcome } = await ctx.lookup(ref, 'getVisitorOperationStatus', { id });
        if (outcome.state === 'COMMITTED' && ref.operation !== 'preapproveVehicleVisit' && ref.operation !== 'createVisit') {
          check(outcome.resultId === ref.businessId);
          if (ref.operation === 'decideParcelRelease' || ref.operation === 'requestParcelPickupCode') {
            const record = await deliveries.detail(ref.businessId);
            check(record.version >= outcome.version, 'VERSION_CONFLICT');
            await settle();
            return record;
          }
        }
        if (outcome.state !== 'REVIEW') await settle();
        return outcome;
      }
      case 'reserveEvSlot':
      case 'reconcileEvSession':
      case 'requestValetDropoff':
      case 'confirmEvReservation':
      case 'cancelEvReservation':
      case 'requestValetReturn': {
        const result = await ctx.lookup(ref, 'getMobilityOperation', { id });
        check(result.id === id);
        if (result.result.state === 'COMMITTED') {
          const { entityId, version } = result.result;
          if (ref.operation === 'requestValetDropoff') {
            const dropoff = await findAcrossPages(async cursor => {
              const page = await ctx.lookup(ref, 'listValetDropoffs', { cursor });
              return { match: page.dropoffs.find(row => row.id === entityId), nextCursor: page.nextCursor };
            });
            check(dropoff, 'NOT_FOUND');
            check(dropoff.vehicleId === ref.businessId);
            check(dropoff.version >= version, 'VERSION_CONFLICT');
            await settle();
            return dropoff;
          }
          if (ref.operation !== 'reserveEvSlot') check(entityId === ref.businessId);
          const record = ref.operation === 'requestValetReturn' ? await services.mobility.parking(entityId) :
            await services.mobility.ev.reservation(entityId);
          if (ref.operation === 'reserveEvSlot') check('slotId' in record && record.slotId === ref.businessId);
          check(record.version >= version, 'VERSION_CONFLICT');
          await settle();
          return record;
        }
        if (result.result.state === 'NOT_RECEIVED') await settle();
        return result.result;
      }
      case 'placeFoodOrder': {
        const result = await ctx.lookup(ref, 'getFoodOperation', { id });
        check(result.operationId === id);
        if (result.outcome !== 'COMMITTED') return result;
        const record = await services.cafeteria.order(result.resourceId);
        await settle();
        return record;
      }
      case 'createPaymentIntent':
      case 'startPaymentAttempt': {
        const result = await ctx.lookup(ref, 'getFinanceOperation', { id });
        if (result.status !== 'COMMITTED' || !result.resultId) return result;
        // Finance returns an attempt ID for a start, but the intent is read by obligation.
        const starting = ref.operation === 'startPaymentAttempt';
        const obligationId = starting ? ref.businessId : result.resultId;
        const record = await ctx.read('getPaymentIntent', { id: obligationId }, ref.payer);
        check(record.sourceType === ref.payer && record.obligationId === obligationId && (starting
          ? record.latestAttempt?.attemptId === result.resultId : record.sourceId === ref.businessId));
        await settle();
        return record;
      }
      case 'createBookingHold':
      case 'confirmBooking':
      case 'cancelBooking': {
        const record = await services.bookings.booking(ref.businessId);
        check(record.owner === 'PLATFORM');
        if (ref.operation === 'createBookingHold') check(record.slotId === ref.slotId);
        if (ref.operation === 'createBookingHold' || (ref.operation === 'confirmBooking' && record.state === 'CONFIRMED') ||
            (ref.operation === 'cancelBooking' && record.state === 'CANCELLED')) await settle();
        return record;
      }
    }
  }

  return {
    ...services,
    access,
    workplace: assistance.actions,
    community: campus.actions,
    visitors: invitations,
    parcels: deliveries,
    notifications: { ...push.inbox, bind: push.bind, status: push.status, revoke: push.revoke, open: openHint },
    verificationLevel: ctx.level,
    home: campus.actions.publications.feed,
    privacy: {
      choices: (page: Input<'getConsentChoices'> = {}) => ctx.read('getConsentChoices', page),
      choose(input: Input<'setConsentChoice'>) {
        const { id, decision, noticeVersion } = input;
        return ctx.withReference('setConsentChoice', id, input, receipt => {
          check(receipt.purposeId === id && receipt.noticeVersion === noticeVersion && receipt.decision === decision);
          return receipt;
        });
      },
      request: (input: Input<'requestIdentityPrivacy'>) => ctx.reserve('requestIdentityPrivacy', ownGrant, input),
      status: privacyStatus,
    },
    recover, signal: ctx.signal, close: ctx.close, guard: ctx.guard, signOut: ctx.signOut,
  };
}

export type Employee = ReturnType<typeof journeys> & { rebind: (next: EmployeeOptions) => Promise<Employee> };
