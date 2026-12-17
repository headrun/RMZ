import { randomUUID } from 'node:crypto';
import { operations, type Authority, type OperationName } from '@rmz/contracts';
import { ApiError, createApiClient } from '../../../packages/api-clients/src/index.ts';
import type { Security } from './authorization.ts';
import type { CampusRequest, CampusResponse, CampusSession, FixtureContext } from './types.ts';

type Dispatch = (session: CampusSession, input: CampusRequest) => Promise<CampusResponse>;

const inbox = new Set<OperationName>(['listMyFoodOrders', 'listMyBookings', 'listExpectedVisitors', 'listParcels',
  'listServiceRequests', 'listMyEventRegistrations', 'getHome', 'listIncidentAlerts', 'getIncident']);
const reports = new Set<string>(['getScopedReport', 'requestReportExport', 'getReportExport', 'getOutletBenefits',
  'claimReportDownload', 'downloadReportExport']);
const reportSources = new Set<OperationName>(['getSecurityOverview', 'getDailyReconciliation', 'getOrganiserEventSales',
  'listOutletOrders']);

function permits(context: FixtureContext, actor: Authority, origin: string, resource: string, operation: OperationName) {
  if (reports.has(origin)) return actor.resource === resource && reportSources.has(operation);
  if (actor.role === 'employee' && actor.resource === context.employee?.(actor.principal)?.resource) {
    if (origin === 'listActivityNotifications' || origin === 'markNotificationsRead') return inbox.has(operation);
    return origin === 'submitRating' && (operation === 'getFoodOrder' || operation === 'getEventRegistration' ||
      operation === 'getServiceRequest');
  }
  if (resource !== 'tower-a' || actor.resource !== resource || operation !== 'getServiceRequest') return false;
  return origin === 'submitRating' && actor.role === 'tenant-admin' ||
    origin === 'getRatingSummary' && (actor.role === 'facilities' || actor.role === 'lobby-manager');
}

// Use a new request frame for the target owner. Neither the caller's service
// token nor a resource identifier supplied in a rating can confer new rights.
export function memberReader(security: Security, dispatch: Dispatch): NonNullable<FixtureContext['readForMember']> {
  return async (actor, resource, operation, input) => {
    const frame = security.requests.getStore();
    const source = frame?.call;
    if (!frame || !source || !security.context.current(actor) || !Object.hasOwn(operations, operation) ||
      operations[operation].method !== 'GET' || !permits(security.context, actor, source.operation, resource, operation)) return;
    const permission = source.domain + '.' + source.operation;
    const { session, signal } = frame;
    const { rows } = await security.select(session, signal);
    const target = rows.find(({ authority: other }) => other.principal === actor.principal && other.role === actor.role &&
      other.shiftId === actor.shiftId && other.tenant === actor.tenant && other.campus === actor.campus &&
      other.sessionId === actor.sessionId && other.resource === resource &&
      other.permissions.includes(operations[operation].permission));
    if (!target || !await security.verify(actor, permission, signal)) return;
    const { authority } = target;
    const client = createApiClient({
      authority, correlationId: randomUUID,
      async transport(request) {
        const headers = { ...request.headers, 'x-rmz-grant-id': authority.grantId, 'x-rmz-session-id': session.sessionId };
        const response = await dispatch(session, { ...request, headers });
        return { status: response.status, headers: response.headers, body: response.body && JSON.parse(response.body) };
      },
    });
    try {
      const value = await client.call(operation, input, { signal });
      if (await security.verify(actor, permission, signal)) return value;
    } catch (error) {
      if (error instanceof ApiError && (error.code === 'FORBIDDEN' || error.code === 'NOT_FOUND') &&
        (source.operation === 'submitRating' || source.operation === 'getRatingSummary')) return;
      throw error;
    } finally {
      client.close();
    }
  };
}
