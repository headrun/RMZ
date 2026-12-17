import { id, operations, type Authority, type OperationName } from '@rmz/contracts';
import { ServiceError } from '@rmz/service-runtime';
import { domain as notifications } from '@rmz/contracts/notifications';
import type { CampusOptions, CampusPersistence, FixtureContext } from '../runtime/types.ts';
import { activitySource } from './community/activity.ts';
import { contentOptions, seedBulletin } from './community/content.ts';
import { PilotWarehouse, reportingOptions, type Simulation } from './community/reports.ts';
import type { Owners } from './community/summaries.ts';
import { atSite, primaryEmployee } from './community/scope.ts';

type Owned = 'content-and-community' | 'notifications' | 'reporting';

export async function beforeReport({ reporting }: Pick<CampusOptions, 'reporting'>,
  actor: Authority, operation: OperationName, input: Record<string, unknown>) {
  if (!operations[operation].permission.startsWith('reporting.') ||
      operation === 'recordClientInteraction' || operation === 'getClientInteraction') return;
  const source = reporting.bigQuery;
  if (!(source instanceof PilotWarehouse)) throw new ServiceError('UNAVAILABLE');
  try {
    await source.refresh(reporting, actor, operation, input);
  } catch (error) {
    if (error instanceof ServiceError) throw error;
    throw new ServiceError('UNAVAILABLE');
  }
}

export function communityOptions(context: FixtureContext, simulation?: Simulation) {
  const source = new PilotWarehouse(context, simulation);
  return {
    'content-and-community': contentOptions(context, value => source.ownsEvent(value), value => source.ownsRatingEvent(value)),
    reporting: reportingOptions(context, source),
    notifications: {
      active: (actor, operation) => primaryEmployee(context, actor) && Object.hasOwn(notifications.operations, operation) &&
        actor.permissions.includes('notifications.' + operation) &&
        context.assigned(actor, 'notifications.' + operation),
      activity: activitySource(context),
      preferenceResource(intent) {
        if (!atSite(intent)) return;
        const grant = context.employee?.(intent.recipientId);
        if (grant && atSite(grant) && grant.principal === intent.recipientId && grant.role === 'employee' &&
            !grant.shiftId && context.assigned(grant, operations.getNotificationPreferences.permission)) {
          return grant.resource;
        }
      },
      // The web pilot has neither device attestations nor an outbound channel.
      // Never treat a client reference or an arrival event as delivery evidence.
      verifyRegistration: () => undefined,
      resolveIntent: () => undefined,
      isEligible: () => false,
      resolveHostAlert: () => undefined,
    },
  } satisfies Pick<CampusOptions, Owned>;
}

export async function seedCommunity(options: Pick<CampusOptions, Owned>, persistence: Pick<CampusPersistence, Owned> & Partial<Owners>,
  eventId?: string, paidEventId?: string, activeEventId?: string) {
  const source = options.reporting.bigQuery;
  if (!(source instanceof PilotWarehouse)) throw new Error('Expected the private pilot warehouse');
  const events = [...new Set([eventId, paidEventId, activeEventId].flatMap(value =>
    value === undefined ? [] : [id.parse(value)]))];
  const now = Date.now();
  const publicationId = await seedBulletin(options['content-and-community'], persistence['content-and-community'],
    now, activeEventId ?? eventId);
  await source.seed(options.reporting, persistence, now, publicationId, events);
  return { publicationId };
}
