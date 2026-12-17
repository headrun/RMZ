import { ApiError } from '@rmz/api-clients';
import { operations, type Input, type Output } from '@rmz/contracts';
import { check, type Context, type EmployeeOptions, type Pending } from './scope.ts';

type Publication = Output<'getPublication'>;
type Registration = Output<'getEventRegistration'>;

function label(item: Publication) {
  return { ...item, placementLabel: item.content.kind === 'PAID_PLACEMENT' ? 'Paid placement' : undefined };
}

export function community(ctx: Context, options: EmployeeOptions) {
  // Keep only revision floors. A late list response cannot revive a withdrawn
  // detail, and no copy of the publication survives the query session.
  const revisions = new Map<string, { version: number; hidden: boolean }>();
  const reading = new Set<string>();
  ctx.signal.addEventListener('abort', () => { revisions.clear(); reading.clear(); }, { once: true });

  function visible(item: Pick<Publication, 'startsAt' | 'endsAt'>) {
    const now = ctx.now();
    return Date.parse(item.startsAt) <= now && now < Date.parse(item.endsAt);
  }

  function current(item: Publication) {
    const known = revisions.get(item.id);
    if (!visible(item) || known?.hidden || (known && item.version < known.version)) return false;
    revisions.set(item.id, { version: item.version, hidden: false });
    return true;
  }

  // A withdrawal hint may precede even the first page or detail response.
  function invalidate(id: string) {
    ctx.assertActive();
    revisions.set(id, { version: revisions.get(id)?.version ?? 0, hidden: true });
  }

  async function detail(id: string) {
    const atStart = revisions.get(id);
    // A refresh during an older read would reuse its pending SDK response.
    if (atStart?.hidden && reading.has(id)) return null;
    reading.add(id);
    try {
      const item = await ctx.read('getPublication', { id });
      check(item.id === id);
      // Only a fresh detail read started after invalidation can restore a newer revision.
      if (atStart?.hidden && atStart === revisions.get(id) && item.version > atStart.version && visible(item)) {
        atStart.hidden = false;
      }
      return current(item) ? label(item) : null;
    } catch (error) {
      // A withdrawn publication disappears on refresh. Never restore a cached draft.
      if (error instanceof ApiError && ['NOT_FOUND', 'EXPIRED', 'FORBIDDEN'].includes(error.code)) {
        invalidate(id);
        if (error.code !== 'FORBIDDEN') return null;
      }
      throw error;
    } finally { reading.delete(id); }
  }

  const retail = {
    async listings(page: Input<'listRetailListings'> = {}) {
      const result = await ctx.read('listRetailListings', page);
      return { ...result, items: result.items.filter(current).map(row => ({
        ...row, openNow: row.openNow && row.content.hours.some(visible),
      })) };
    },
    async offers(input: Input<'listActiveOffers'> = {}) {
      const { outletId } = input;
      const result = await ctx.read('listActiveOffers', input);
      return { ...result, items: result.items.filter(row => (!outletId ||
        (row.content.sponsor.kind === 'OUTLET' && row.content.sponsor.outletId === outletId)) && current(row)) };
    },
  };

  const publications = {
    async feed(page: Input<'getHome'> = {}) {
      const result = await ctx.read('getHome', page);
      check(Date.parse(result.refreshAt) > ctx.now(), 'EXPIRED');
      return { ...result, items: result.items.filter(current).map(label) };
    },
    detail, invalidate,
    respond(input: Input<'submitSurveyResponse'>) {
      return ctx.exclusive('response:' + input.id, async () => {
        // Capture the reviewed choices before the asynchronous revision check.
        const parsed = operations.submitSurveyResponse.input.safeParse(input);
        check(parsed.success, 'INVALID_INPUT');
        const { id, expectedVersion, answers } = parsed.data;
        const item = await detail(id);
        check(item, 'NOT_FOUND');
        check(item.version === expectedVersion, 'VERSION_CONFLICT');
        const post = item.content;
        check(post.kind === 'POLL' || post.kind === 'SURVEY', 'INVALID_INPUT');
        const questions = post.kind === 'POLL' ? [post.question] : post.questions;
        const chosen = new Map(answers.map(a => [a.questionId, a.choiceId]));
        check(answers.length === questions.length && chosen.size === questions.length &&
          questions.every(q => q.choices.some(c => c.choiceId === chosen.get(q.questionId))), 'INVALID_INPUT');
        return ctx.reserve('submitSurveyResponse', id, parsed.data);
      });
    },
  };

  async function registration(id: string) {
    const record = await ctx.read('getEventRegistration', { id });
    check(record.id === id);
    return record;
  }

  async function readback(receipt: Registration, eventId: string) {
    check(receipt.eventId === eventId);
    const current = await registration(receipt.id);
    check(current.eventId === eventId && current.pricePaise === receipt.pricePaise);
    check(current.version >= receipt.version, 'VERSION_CONFLICT');
    if (current.version === receipt.version) {
      check(current.state === receipt.state && current.funding === receipt.funding &&
        current.holdUntil === receipt.holdUntil, 'VERSION_CONFLICT');
    }
    return current;
  }

  const events = {
    async list(page: Input<'listCampusEvents'> = {}) {
      const result = await ctx.read('listCampusEvents', page);
      return { ...result, items: result.items.filter(item =>
        item.state === 'PUBLISHED' && ctx.now() < Date.parse(item.endsAt)) };
    },
    history: (page: Input<'listMyEventRegistrations'> = {}) => ctx.read('listMyEventRegistrations', page),
    registration,
    // Only the assigned door can validate the shared campus pass and admit a holder.
    async ticket(eventId: string, registrationId: string) {
      const current = await registration(registrationId);
      check(current.eventId === eventId);
      check(current.state === 'CONFIRMED' && current.funding === 'CONFIRMED', 'CONFLICT');
      return current;
    },
    register({ eventId, expectedVersion }: Input<'registerForEvent'>) {
      return ctx.exclusive('register:' + eventId, () =>
        ctx.withReference('registerForEvent', eventId, { eventId, expectedVersion },
          receipt => readback(receipt, eventId)));
    },
    cancel({ id, expectedVersion }: Input<'cancelEventRegistration'>) {
      return ctx.exclusive('cancel-registration:' + id, async () => {
        const current = await registration(id);
        check(current.version === expectedVersion, 'VERSION_CONFLICT');
        check(current.state === 'HELD' || current.state === 'CONFIRMED', 'CONFLICT');
        if (current.state === 'HELD') check(Date.parse(current.holdUntil) > ctx.now(), 'EXPIRED');
        return ctx.withReference('cancelEventRegistration', id, { id, expectedVersion }, async receipt => {
          check(receipt.id === id && receipt.state === 'CANCELLED' && receipt.version > expectedVersion);
          const result = await readback(receipt, current.eventId);
          check(result.state === 'CANCELLED');
          return result;
        });
      });
    },
  };

  const feedback = {
    submit({ kind, evidenceId, score, comment }: Input<'submitRating'>) {
      return ctx.exclusive('rating:' + evidenceId, async () => {
        // The owner confirms the evidence. The ratings writer resolves the recipient.
        if (kind === 'EVENT') {
          const ticket = await registration(evidenceId);
          check(ticket.state === 'ADMITTED', 'CONFLICT');
        } else if (kind === 'OUTLET') {
          const order = await ctx.read('getFoodOrder', { id: evidenceId });
          check(order.orderId === evidenceId);
          check(!order.reviewOpen && (order.status === 'COLLECTED' || order.status === 'DELIVERED'), 'CONFLICT');
        } else {
          check(kind === 'SERVICE', 'INVALID_INPUT');
          const repair = await ctx.read('getServiceRequest', { id: evidenceId });
          check(repair.id === evidenceId);
          check(repair.state === 'CLOSED', 'CONFLICT');
        }
        return ctx.reserve('submitRating', evidenceId, { kind, evidenceId, score, comment });
      });
    },
  };

  async function recover(ref: Pending) {
    ctx.validateReference(ref);
    const journal = options.journal;
    check(journal, 'UNAVAILABLE');
    const { operation, operationId: id, businessId } = ref;
    if (operation === 'submitRating' || operation === 'submitSurveyResponse') {
      const { outcome } = await ctx.lookup(ref, 'getContentOperation', { id, operation });
      if (outcome.status === 'COMMITTED') await ctx.live(() => journal.settle(ref));
      return outcome;
    }
    check(operation === 'registerForEvent' || operation === 'cancelEventRegistration');
    const status = await ctx.lookup(ref, 'getEventOperation', { id, operation });
    check(status.id === id && status.outcome.status !== 'SCANNED');
    const { outcome } = status;
    if (outcome.status !== 'COMMITTED') return outcome;
    if (operation === 'cancelEventRegistration') check(outcome.resourceId === businessId);
    const result = await registration(outcome.resourceId);
    check(result.version >= outcome.version, 'VERSION_CONFLICT');
    if (operation === 'registerForEvent') check(result.eventId === businessId);
    else check(result.state === 'CANCELLED', 'CONFLICT');
    await ctx.live(() => journal.settle(ref));
    return result;
  }

  return { actions: { retail, events, feedback, publications }, recover };
}
