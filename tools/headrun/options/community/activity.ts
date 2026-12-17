import type { Authority } from '@rmz/contracts';
import { ServiceError } from '@rmz/service-runtime';
import type { CampusOptions, FixtureContext } from '../../runtime/types.ts';
import { dayMs, outlet, primaryEmployee, site } from './scope.ts';

type Source = NonNullable<CampusOptions['notifications']['activity']>;
type Item = Awaited<ReturnType<Source>>[number];
const tower = 'tower-a';

function status(value: string) {
  return value.toLowerCase().replaceAll('_', ' ');
}

// No speculative history, invitation contents, pass data, codes, contact
// details or addresses. The caller resolves each target with its own grant.
export function activitySource(context: FixtureContext): Source {
  return async (actor: Authority) => {
    const read = context.readForMember;
    if (!read) throw new ServiceError('UNAVAILABLE');
    if (!primaryEmployee(context, actor)) throw new ServiceError('FORBIDDEN');
    const employment = actor.resource;
    const now = Date.now();
    const [incidents, orders, visits, parcels, bookings, repairs, registrations, home] = await Promise.all([
      read(actor, employment, 'listIncidentAlerts', {}),
      read(actor, outlet, 'listMyFoodOrders', {}),
      read(actor, tower, 'listExpectedVisitors', {
        from: new Date(now - 7 * dayMs).toISOString(), until: new Date(now + dayMs).toISOString(),
      }),
      read(actor, 'desk-a', 'listParcels', {}),
      read(actor, tower, 'listMyBookings', {}),
      read(actor, tower, 'listServiceRequests', { openOnly: false }),
      read(actor, employment, 'listMyEventRegistrations', {}),
      read(actor, employment, 'getHome', {}),
    ]);
    if (!incidents || !orders || !visits || !parcels || !bookings || !repairs || !registrations || !home) {
      throw new ServiceError('UNAVAILABLE');
    }
    const items: Item[] = [];
    function add(target: Item['target'], targetId: string, version: number, title: string) {
      items.push({ ...site, principal: actor.principal, role: actor.role, resource: actor.resource,
        target, targetId, version, title });
    }
    for (const alert of incidents.alerts) {
      add('INCIDENT', alert.incidentId, alert.version, 'Test SOS · ' + status(alert.state));
    }
    for (const order of orders.items) {
      if (order.outletId !== outlet) throw new ServiceError('FORBIDDEN');
      add('ORDER', order.orderId, order.version, order.reviewOpen ? 'Order under review' : 'Order · ' + status(order.status));
    }
    for (const visit of visits.visits) {
      if (visit.hostId !== actor.principal) throw new ServiceError('FORBIDDEN');
      if (visit.arrivalCount > 0) {
        add('VISIT', visit.id, visit.version, visit.arrivalCount === 1 ? 'A guest arrived' : visit.arrivalCount + ' guests arrived');
      }
    }
    for (const parcel of parcels.parcels) {
      if (parcel.state !== 'DRAFT') {
        add('PARCEL', parcel.id, parcel.version, parcel.state === 'COLLECTED' ? 'Parcel collected' : 'Parcel waiting');
      }
    }
    for (const booking of bookings.items) {
      add('BOOKING', booking.bookingId, booking.version, 'Booking · ' + status(booking.state));
    }
    for (const repair of repairs.requests) {
      if (repair.towerId !== tower) throw new ServiceError('FORBIDDEN');
      add('REPAIR', repair.id, repair.version, 'Service request · ' + status(repair.state));
    }
    for (const entry of registrations.items) {
      add('EVENT', entry.id, entry.version, 'Event registration · ' + status(entry.state));
    }
    for (const post of home.items) {
      if (['NEWS', 'ANNOUNCEMENT', 'POLL', 'SURVEY', 'GALLERY'].includes(post.content.kind)) {
        add('NOTICE', post.id, post.version, post.title);
      }
    }
    if (!primaryEmployee(context, actor)) throw new ServiceError('FORBIDDEN');
    return items;
  };
}
