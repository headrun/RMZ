import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { operations, type Authority, type Input } from '@rmz/contracts';
import { ServiceError } from '@rmz/service-runtime';
import { createPostgresService } from '../../../../services/content-and-community/src/index.ts';
import type { CampusOptions, CampusPersistence, FixtureContext } from '../../runtime/types.ts';
import { atSite, dayMs, ist, organiser, outlet, primaryEmployee, seedActor, seedVerifier, site } from './scope.ts';

type Content = CampusOptions['content-and-community'];
type Draft = Input<'createPublication'>['draft'];
const locationId = 'tower-a';
const locationLabel = 'Tower A · Ground floor';

const gallery = [
  { assetId: 'pilot-campus', alt: 'A tree-lined path between the campus buildings' },
  { assetId: 'pilot-event', alt: 'An outdoor gathering in the courtyard' },
  { assetId: 'pilot-coffee', alt: 'A cup of hot coffee at the campus café' },
];

// Only the local browser harness opts in. These rows have no campaign
// transport or billing and cannot be published from an interactive session.
const browserCatalogues = new WeakSet<Content>();
const syntheticCampaign = {
  title: 'Coffee tasting at the courtyard',
  content: { kind: 'PAID_PLACEMENT', campaignId: 'sample-coffee-campaign',
    sponsor: { kind: 'BRAND', brandId: 'sample-roaster' }, creative: gallery[2] },
} satisfies Draft;
const syntheticOffer = {
  title: 'Sample roaster tasting',
  content: { kind: 'OFFER', sponsor: { kind: 'BRAND', brandId: 'sample-roaster' },
    terms: 'One tasting per employee at the courtyard stall.' },
} satisfies Draft;

function browserReference(draft: Draft) {
  const { content } = draft;
  return isDeepStrictEqual(draft, syntheticCampaign) || isDeepStrictEqual(draft, syntheticOffer) ||
    (content.kind === 'LISTING' && content.format === 'POP_UP' && content.outletId === 'sample-stall' &&
      content.locationId === locationId && content.locationLabel === locationLabel &&
      draft.title === 'Courtyard roasting stall');
}

function approvedReference({ content }: Draft, ownsEvent: (id: string) => boolean) {
  if (content.kind === 'LISTING') {
    return content.outletId === outlet && content.locationId === locationId && content.locationLabel === locationLabel;
  }
  if (content.kind === 'GALLERY') {
    return ownsEvent(content.eventId) && new Set(content.photos.map(photo => photo.assetId)).size === content.photos.length &&
      content.photos.every(photo => gallery.some(asset => asset.assetId === photo.assetId && asset.alt === photo.alt));
  }
  // No private media, paid campaigns or third-party brands have been approved.
  return content.kind === 'OFFER' && content.sponsor.kind === 'OUTLET' && content.sponsor.outletId === outlet;
}

export function contentOptions(context: FixtureContext, ownsEvent: (id: string) => boolean,
  ownsRatingEvent: (id: string) => Promise<boolean>): Content {
  const { assigned } = context;
  const mayPublish: Content['publisherActive'] = actor => atSite(actor) &&
    ((actor.role === 'content' && actor.resource === site.tenant) ||
      (actor.role === 'outlet' && actor.resource === outlet)) &&
    assigned(actor, operations.schedulePublication.permission);

  // Resolve only authenticated, requester-scoped projections. Never interpret a
  // client-supplied receipt or a registration alone as completed work.
  async function evidence(actor: Authority, kind: Input<'submitRating'>['kind'], evidenceId: string) {
    const read = context.readForMember;
    if (!read) return;
    const result = { ...site, requester: actor.principal, kind, evidenceId };
    const employee = primaryEmployee(context, actor);
    if (kind === 'SERVICE' && (employee || (actor.role === 'tenant-admin' && actor.resource === locationId))) {
      const request = await read(actor, locationId, 'getServiceRequest', { id: evidenceId });
      if (request?.id === evidenceId && request.towerId === locationId) {
        return { ...result, status: request.state, subjectId: request.id };
      }
    }
    if (kind === 'OUTLET' && employee) {
      const order = await read(actor, outlet, 'getFoodOrder', { id: evidenceId });
      if (order?.orderId === evidenceId && order.outletId === outlet && !order.reviewOpen) {
        return { ...result, status: order.status, subjectId: outlet };
      }
    }
    if (kind === 'EVENT' && employee) {
      const entry = await read(actor, actor.resource, 'getEventRegistration', { id: evidenceId });
      if (entry?.id === evidenceId && await ownsRatingEvent(entry.eventId)) {
        return { ...result, status: entry.state, subjectId: entry.eventId };
      }
    }
  }
  const options: Content = {
    publisherActive: mayPublish,
    referencesAllowed(actor, draft, intent) {
      if (!atSite(actor) || !assigned(actor)) return false;
      if (browserCatalogues.has(options) && browserReference(draft)) {
        return intent === 'READ' && actor.role === 'employee';
      }
      if (!approvedReference(draft, ownsEvent)) return false;
      if (intent === 'PUBLISH') return (actor.role === 'content' && actor.resource === site.tenant) ||
        (actor.role === 'outlet' && actor.resource === outlet && draft.content.kind === 'OFFER');
      if (actor.role === 'outlet') return actor.resource === outlet;
      return ['employee', 'tenant-admin', 'site-admin', 'content'].includes(actor.role);
    },
    // Home's standard actions are derived from the actor's own permissions.
    activities: () => [],
    evidence(scope, kind, evidenceId, actor) {
      if (!actor || !atSite(scope) || !atSite(actor) || !context.current(actor) ||
        !assigned(actor, operations.submitRating.permission)) return;
      return evidence(actor, kind, evidenceId);
    },
    target(scope, kind, id, actor, proof) {
      if (!atSite(scope)) return;
      if (kind === 'OUTLET' && id === outlet) return { ...site, kind, id, recipient: outlet };
      if (kind === 'EVENT' && actor && atSite(actor) && context.current(actor) &&
        (proof?.subjectId === id && primaryEmployee(context, actor) || actor.role === 'organiser' &&
          actor.resource === organiser && assigned(actor, operations.getRatingSummary.permission))) {
        return ownsRatingEvent(id).then(allowed => allowed ? { ...site, kind, id, recipient: organiser } : undefined);
      }
      if (kind !== 'SERVICE' || !actor || !atSite(actor) || !context.current(actor)) return;
      const target = { ...site, kind, id, recipient: locationId, lobbyTower: locationId };
      if (proof && proof.subjectId === id && proof.requester === actor.principal && proof.status === 'CLOSED') return target;
      if (actor.resource !== locationId || !actor.shiftId || !['facilities', 'lobby-manager'].includes(actor.role) ||
        !assigned(actor, operations.getRatingSummary.permission)) return;
      return context.readForMember?.(actor, locationId, 'getServiceRequest', { id }).then(request =>
        request?.id === id && request.towerId === locationId && request.state === 'CLOSED' ? target : undefined);
    },
  };
  if (process.env.NODE_ENV === 'test' && context.testScenarios) browserCatalogues.add(options);
  return options;
}

function bulletin(week: Pick<Input<'schedulePublication'>, 'startsAt' | 'endsAt'>, eventId?: string) {
  return {
    placement: syntheticCampaign,
    tasting: syntheticOffer,
    stall: {
      title: 'Courtyard roasting stall',
      content: { kind: 'LISTING', outletId: 'sample-stall', format: 'POP_UP', locationId, locationLabel, hours: [week] },
    },
    ...(eventId && { gallery: {
      title: 'Around the courtyard · Pilot gallery',
      content: { kind: 'GALLERY', eventId, photos: gallery },
    } }),
    poll: {
      title: 'Help plan the next courtyard session',
      content: { kind: 'POLL', question: {
        questionId: 'activity', prompt: 'Which activity would you join after work?', choices: [
          { choiceId: 'music', label: 'Acoustic music' },
          { choiceId: 'games', label: 'Board games' },
          { choiceId: 'garden', label: 'A gardening workshop' },
        ],
      } },
    },
    survey: {
      title: 'Shape your lunch break',
      content: { kind: 'SURVEY', questions: [
        { questionId: 'lunch-activity', prompt: 'Which activity would you enjoy at lunch?', choices: [
          { choiceId: 'walk', label: 'A guided walk' },
          { choiceId: 'workshop', label: 'A short workshop' },
          { choiceId: 'reading', label: 'A quiet reading break' },
        ] },
        { questionId: 'lunch-venue', prompt: 'Where should we host it?', choices: [
          { choiceId: 'courtyard', label: 'The courtyard' },
          { choiceId: 'lounge', label: 'The indoor lounge' },
          { choiceId: 'garden', label: 'The roof garden' },
        ] },
      ] },
    },
    notice: {
      title: 'Find your way around Tower A',
      content: { kind: 'ANNOUNCEMENT', body: 'The welcome desk and Courtyard Café are on the ground floor. Follow the signs from the main lobby.' },
    },
    offer: {
      title: 'Bring your own cup',
      content: { kind: 'OFFER', sponsor: { kind: 'OUTLET', outletId: outlet },
        terms: 'Show this offer at Courtyard Café for ₹10 off a hot drink in a reusable cup. Pilot only. One drink per visit.' },
    },
    listing: {
      title: 'Courtyard Café',
      // The synthetic S06 counter accepts orders throughout this pilot week.
      content: { kind: 'LISTING', outletId: outlet, format: 'RETAIL', locationId, locationLabel, hours: [week] },
    },
  } satisfies Record<string, Draft>;
}

export async function seedBulletin(options: Content, persistence: CampusPersistence['content-and-community'],
  now: number, eventId?: string) {
  const authority = seedActor('content', site.tenant, operations.createPublication.permission,
    operations.schedulePublication.permission, operations.getContentOperation.permission, operations.revisePublication.permission);
  const service = createPostgresService({
    ...options,
    referencesAllowed: (actor, draft, intent) => intent === 'PUBLISH' && atSite(actor) &&
      actor.principal === authority.principal && (approvedReference(draft, id => id === eventId) ||
        browserCatalogues.has(options) && browserReference(draft)),
  }, { ...persistence, verify: seedVerifier(authority) });

  // One immutable set of command inputs per IST week. Reopening the same week
  // reuses receipts and cannot overwrite an editor's changes or restore a withdrawal.
  const local = new Date(now + ist);
  const start = Math.floor((now + ist) / dayMs) * dayMs - ist - ((local.getUTCDay() + 6) % 7) * dayMs;
  const period = new Date(start + ist).toISOString().slice(0, 10);
  const request = { ...site, authority, domain: 'content-and-community' };
  const week = { startsAt: new Date(start).toISOString(), endsAt: new Date(start + 7 * dayMs).toISOString() };
  const posts = bulletin(week, eventId);
  async function publish(name: keyof typeof posts) {
    const draftInput = posts[name];
    if (!draftInput) throw new Error('Missing pilot publication');
    const edition = name === 'gallery' ? '-' + createHash('sha256').update(eventId!).digest('hex') : '';
    const key = 'headrun-community-v1-' + period + '-' + name + edition;
    // Preserve the publication key and the original 08:00–20:00 command's receipt.
    // A new installation creates the 24-hour listing directly under a distinct command ID.
    const prior = name === 'listing' ? operations.getContentOperation.output.parse(await service.dispatch({
      ...request, operation: 'getContentOperation', correlationId: randomUUID(),
      input: { id: key + '-create', operation: 'createPublication' },
    })).outcome : undefined;
    if (prior?.status === 'PENDING') throw new Error('Pilot listing creation is pending');
    const input: Input<'createPublication'> = { publicationKey: key, draft: draftInput };
    const draft = prior?.status === 'COMMITTED' ? prior : operations.createPublication.output.parse(await service.dispatch({
      ...request, operation: 'createPublication', input, correlationId: randomUUID(),
      operationId: key + (name === 'listing' ? '-create-24h' : '-create'),
    }));
    const schedule: Input<'schedulePublication'> = { id: draft.id, expectedVersion: draft.version, ...week };
    const published = operations.schedulePublication.output.parse(await service.dispatch({
      ...request, operation: 'schedulePublication', input: schedule, correlationId: randomUUID(), operationId: key + '-schedule',
    }));
    if (prior?.status === 'COMMITTED') {
      // Only revise the exact version originally scheduled by this seed. A later
      // editorial change or withdrawal takes precedence, including during a restart.
      try {
        await service.dispatch({
          ...request, operation: 'revisePublication', correlationId: randomUUID(), operationId: key + '-revise-24h',
          input: { id: published.id, expectedVersion: published.version, draft: draftInput },
        });
      } catch (error) {
        if (!(error instanceof ServiceError) || (error.code !== 'VERSION_CONFLICT' && error.code !== 'EXPIRED')) throw error;
      }
    }
    return draft.id;
  }
  const publicationId = await publish('poll');
  await publish('survey');
  await publish('notice');
  await publish('offer');
  await publish('listing');
  if (browserCatalogues.has(options)) {
    await publish('stall');
    await publish('placement');
    await publish('tasting');
  }
  if (posts.gallery) await publish('gallery');
  return publicationId;
}
