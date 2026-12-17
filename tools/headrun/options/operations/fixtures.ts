import { createHmac, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { operations, type Authority, type Input } from '@rmz/contracts';
import { createPostgresService as access } from '../../../../services/access-and-safety/src/index.ts';
import { createPostgresService as visitors } from '../../../../services/visitors-and-parcels/src/index.ts';
import { createPostgresService as workplace } from '../../../../services/workplace-services/src/index.ts';
import type { CampusOptions, CampusPersistence, FixtureContext } from '../../runtime/types.ts';
import { assignment, iso, site } from './site.ts';

type Owners = 'access-and-safety' | 'workplace-services' | 'visitors-and-parcels';
const reception = assignment('reception', 'desk-a', 'shift-reception');
const recipient = assignment('employee', 'desk-a');
const employee = assignment('employee', 'employment-headrun');
const guard = assignment('guard', 'gate-a', 'shift-guard');

/** Server-private pilot fixtures only. Repeated cold starts reuse the original
 * operations. They cannot undo a return, collect a parcel or confirm delivery. */
export async function seedOperationsFixtures(
  options: Pick<CampusOptions, Owners>, persistence: Pick<CampusPersistence, Owners>, assigned: FixtureContext['assigned'],
) {
  const now = options['access-and-safety'].now?.() ?? Date.now();
  const day = iso(now + 330 * 60_000).slice(0, 10);
  function reference(service: Owners, purpose: string) {
    return createHmac('sha256', persistence[service].key).update('pilot/v1/' + purpose + '/' + day).digest('hex');
  }

  if (process.env.NODE_ENV === 'test' && process.env.RMZ_E2E_FIXTURES === '1' &&
      process.env.RMZ_E2E_FIRST_SCAN === '1' && assigned(guard, operations.checkInVisitor.permission)) {
    const domain = 'visitors-and-parcels';
    const permission = domain + '.seedDirectEntry';
    const worker: Authority = {
      ...assignment('visit-worker', reception.resource), sessionId: randomUUID(), permissions: [permission],
    };
    const service = visitors(options[domain], {
      ...persistence[domain],
      verify: (actor, action) => action === permission && isDeepStrictEqual(worker, actor),
    });
    await service.run(worker, permission, visits => visits.seedDirectEntry({
      ...site, gateId: guard.resource, readerId: guard.resource,
    }));
  }

  if (assigned(recipient, operations.createItemClaim.permission)) {
    const domain = 'workplace-services';
    const ref = reference(domain, 'employee-found');
    const permissions: string[] = [operations.reportWorkplaceItem.permission, operations.acceptItemCustody.permission,
      operations.getWorkplaceItem.permission];
    const authority: Authority = { ...reception, permissions, sessionId: 'found-' + ref };
    const isCurrent = (actor: Authority) => isDeepStrictEqual(actor, authority)
      && permissions.every(p => assigned(reception, p)) && assigned(recipient, operations.createItemClaim.permission);
    const service = workplace({
      ...options[domain], isCurrent,
      matchRecipient: actor => isCurrent(actor) ? recipient.principal : undefined,
    }, { ...persistence[domain], verify: (actor, permission) => permissions.includes(permission) && isCurrent(actor) });
    const input: Input<'reportWorkplaceItem'> = {
      reportRef: ref, kind: 'FOUND', locationId: 'lobby-a', category: 'Notebook',
      description: 'Pilot notebook with a green ribbon on the back cover',
    };
    const report = operations.reportWorkplaceItem.output.parse(await service.dispatch({
      ...site, authority, domain, operation: 'reportWorkplaceItem', input,
      operationId: 'found-' + ref, correlationId: randomUUID(),
    }));
    const current = operations.getWorkplaceItem.output.parse(await service.dispatch({
      ...site, authority, domain, operation: 'getWorkplaceItem', input: { id: report.id }, correlationId: randomUUID(),
    }));
    if (current.state === 'REPORTED') {
      await service.dispatch({
        ...site, authority, domain, operation: 'acceptItemCustody', input: { id: report.id, expectedVersion: report.version },
        operationId: 'held-' + ref, correlationId: randomUUID(),
      });
    }
  }

  if (assigned(recipient, operations.listParcels.permission) && assigned(reception, operations.logParcel.permission)) {
    const domain = 'visitors-and-parcels';
    const ref = reference(domain, 'parcel');
    const permission = operations.logParcel.permission;
    const authority: Authority = { ...reception, permissions: [permission], sessionId: 'parcel-' + ref };
    const active = (actor: Authority, action: string) => isDeepStrictEqual(actor, authority)
      && action === 'logParcel' && assigned(reception, permission);
    const service = visitors({ ...options[domain], active }, {
      ...persistence[domain], verify: (actor, action) => action === permission && active(actor, 'logParcel'),
    });
    await service.dispatch({
      ...site, authority, domain, operation: 'logParcel', operationId: 'receive-' + ref, correlationId: randomUUID(),
      input: { consignmentId: ref, recipientId: recipient.principal, locationId: reception.resource, action: 'RECEIVE' },
    });
  }

  if (assigned(employee, operations.listCampusAlerts.permission)) {
    const domain = 'access-and-safety';
    const permission = operations.createEmergencyBroadcast.permission;
    const authority: Authority = {
      ...assignment('site-admin', site.campus), sessionId: 'exercise-' + day, permissions: [permission],
    };
    const active = (actor: Authority, action: string) => isDeepStrictEqual(actor, authority)
      && action === 'createEmergencyBroadcast' && assigned(employee, operations.listCampusAlerts.permission);
    const input: Input<'createEmergencyBroadcast'> = {
      campaignId: 'pilot-drill-' + day, kind: 'DRILL', templateId: 'pilot-attendance', templateVersion: 1,
    };
    const service = access({
      ...options[domain], active,
      campaign: (actor, approval) => active(actor, 'createEmergencyBroadcast') && isDeepStrictEqual(approval, input) ? {
        ...input, expiresAt: iso(Date.parse(day + 'T00:00:00+05:30') + 86_400_000),
        message: 'Pilot drill only. Acknowledge this practice notice. No emergency response is requested.',
        recipients: [employee, guard].filter(row => assigned(row, operations.listCampusAlerts.permission))
          .map(({ principal }) => ({ ...site, principal, cohort: 'PILOT' as const })),
      } : undefined,
    }, { ...persistence[domain], verify: (actor, action) => action === permission && active(actor, 'createEmergencyBroadcast') });
    await service.dispatch({
      ...site, authority, domain, operation: 'createEmergencyBroadcast', input,
      operationId: input.campaignId, correlationId: randomUUID(),
    });
  }
}
