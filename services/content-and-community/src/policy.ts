import { createHmac, randomBytes } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Authority, Input, Output } from '@rmz/contracts';
import { ServiceError } from '@rmz/service-runtime';

export type Site = Pick<Authority, 'tenant' | 'campus'>;
export type Publisher = Pick<Authority, 'tenant' | 'campus' | 'principal' | 'role' | 'resource' | 'grantId' | 'grantVersion' | 'shiftId'>;
export type Draft = Input<'createPublication'>['draft'];
export type Window = NonNullable<Output<'previewPublication'>['schedule']>;
type Action = Output<'getHome'>['actions'][number];
export type Activity = Site & {
  principal: string;
  kind: Exclude<Action['kind'], 'ORDER_FOOD' | 'BOOK_AMENITY'>;
  referenceId: string;
};

export const sameSite = (a: Site, b: Site) => a.tenant === b.tenant && a.campus === b.campus;
export const key = (...parts: unknown[]) => JSON.stringify(parts);
export const publisher = ({ tenant, campus, principal, role, resource, grantId, grantVersion, shiftId }: Authority): Publisher =>
  ({ tenant, campus, principal, role, resource, grantId, grantVersion, shiftId });

export function allow(actor: Authority, ...roles: string[]) {
  if (!roles.includes(actor.role)) throw new ServiceError('FORBIDDEN');
}

export function invalid(condition: boolean) {
  if (condition) throw new ServiceError('INVALID_INPUT');
}

export function checkWindow({ startsAt, endsAt }: Window) {
  invalid(!(Date.parse(startsAt) < Date.parse(endsAt)));
}

export function questions(content: Draft['content']) {
  if (content.kind === 'POLL') return [content.question];
  if (content.kind === 'SURVEY') return content.questions;
  throw new ServiceError('INVALID_INPUT');
}

export function validateDraft({ content, title }: Draft, actor: Authority, frozen?: Draft) {
  if (actor.role === 'outlet' && (content.kind !== 'OFFER' || content.sponsor.kind !== 'OUTLET'
    || content.sponsor.outletId !== actor.resource)) throw new ServiceError('FORBIDDEN');
  invalid(!title.trim());
  if (content.kind === 'LISTING') {
    invalid(!content.locationLabel.trim());
    let previousEnd = -Infinity;
    for (const hours of [...content.hours].sort((a, b) => Date.parse(a.startsAt) - Date.parse(b.startsAt))) {
      checkWindow(hours);
      invalid(Date.parse(hours.startsAt) < previousEnd);
      previousEnd = Date.parse(hours.endsAt);
    }
  } else if (content.kind === 'SURVEY' || content.kind === 'POLL') {
    if (frozen && !isDeepStrictEqual(frozen.content, content)) throw new ServiceError('CONFLICT');
    const all = questions(content);
    invalid(new Set(all.map(q => q.questionId)).size !== all.length);
    for (const { prompt, choices } of all) {
      invalid(!prompt.trim() || choices.some(c => !c.label.trim())
        || new Set(choices.map(c => c.choiceId)).size !== choices.length);
    }
  } else if (content.kind === 'GALLERY') {
    invalid(content.photos.some(p => !p.alt.trim()));
  } else if ('creative' in content) {
    invalid(!content.creative.alt.trim());
  } else if ('body' in content) {
    invalid(!content.body.trim());
  } else {
    invalid(!content.terms.trim());
  }
}

const activityPermissions = {
  GATE_STATUS: 'access-and-safety.listMyCampusEntries',
  VISITOR_STATUS: 'visitors-and-parcels.getVisitorItinerary',
  TRACK_ORDER: 'food-ordering.getFoodOrder',
  VIEW_BOOKING: 'bookings.getBooking',
};

export function homeActions(actor: Authority, activities: readonly Activity[], now: number): Action[] {
  const actions: Action[] = activities
    .filter(a => sameSite(actor, a) && actor.principal === a.principal
      && actor.permissions.includes(activityPermissions[a.kind]))
    .map(({ kind, referenceId }) => ({ kind, referenceId }));
  const hourIST = new Date(now + 330 * 60_000).getUTCHours();
  if (hourIST >= 11 && hourIST < 15 && actor.permissions.includes('food-ordering.listCampusOutlets')) {
    actions.push({ kind: 'ORDER_FOOD' });
  }
  if (actor.permissions.includes('bookings.listBookingSlots')) actions.push({ kind: 'BOOK_AMENITY' });
  return actions.slice(0, 12);
}

/** An old or foreign cursor cannot skip entries in a different result set. */
export function createPager(secret: Uint8Array = randomBytes(32)) {
  function sign(...values: unknown[]) {
    return createHmac('sha256', secret).update(key(...values)).digest('hex');
  }
  return function page<T extends { id: string; version: number; openNow?: boolean }>(
    actor: Authority, operation: string, rows: T[], cursor?: string, filter?: string | Action[],
  ) {
    const snapshot = sign(publisher(actor), actor.sessionId, operation, filter, rows.map(r => [r.id, r.version, r.openNow]));
    const cursorFor = (position: number) => String(position) + '.' + sign(snapshot, position);
    const start = cursor === undefined ? 0 : Number(cursor.split('.')[0]);
    if (cursor !== undefined && (!Number.isSafeInteger(start) || start < 1
      || cursor !== cursorFor(start))) throw new ServiceError('VERSION_CONFLICT');
    const end = start + 20;
    return { snapshot, page: { items: rows.slice(start, end), ...(end < rows.length ? { nextCursor: cursorFor(end) } : {}) } };
  };
}
