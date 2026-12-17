import { randomUUID } from 'node:crypto';
import type { Authority, Input, Output } from '@rmz/contracts';
import { domain } from '@rmz/contracts/content-and-community';
import { envelope, version } from '@rmz/contracts/core';
import {
  definePostgresService, defineService, ServiceError, type Context, type GatewayCall, type Handlers,
  type PersistenceOptions,
} from '@rmz/service-runtime';
import {
  allow, checkWindow, createPager, homeActions, invalid, key, publisher, questions, validateDraft,
  type Activity, type Draft, type Publisher, type Site,
} from './policy.ts';
import { createRatings, type RatingSources } from './ratings.ts';
import { createRepository, schedulePermission, type Publication, type Repository } from './storage.ts';
export { schedulePermission } from './storage.ts';

export interface ContentOptions extends RatingSources {
  now?: () => number;
  /** Must confirm current grant version, duty and permission on the writer before queued activation. */
  publisherActive?: (publisher: Publisher) => boolean;
  /** Resolve scoped location, sponsor, campaign and private asset rights for this operation. */
  referencesAllowed?: (actor: Publisher, draft: Draft, intent: 'PUBLISH' | 'READ') => boolean;
  activities?: (actor: Publisher) => readonly Activity[];
}

type Receipt = Output<'submitRating'>;
type Command = Input<'getContentOperation'>['operation'];
type Withdrawal = ReturnType<typeof envelope.parse>;
type Catalog = {
  posts: Map<string, Publication>;
  businessKeys: Set<string>;
  withdrawals: Withdrawal[];
};

// A failed lookup supplies no permission or live data. One unavailable source
// must not keep the scheduler from expiring other items in this campus.
function lookup<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch {
    return undefined;
  }
}

function status({ id, version, state }: Publication) {
  return { id, version, state };
}

function operationKey(actor: Authority, operation: string, id: string) {
  const { tenant, campus, principal, role, resource, grantId } = actor;
  return key(tenant, campus, principal, grantId, role, resource, operation, id);
}

function checkVersion(post: Publication, expected: number) {
  if (post.version !== expected) throw new ServiceError('VERSION_CONFLICT');
  if (post.state === 'WITHDRAWN') throw new ServiceError('EXPIRED');
}

function withdraw(catalog: Catalog, post: Publication, now: number, ctx?: Context) {
  const data = domain.emits['content.withdrawn'].parse({ publicationId: post.id });
  const event = envelope.parse({
    specversion: '1.0', id: randomUUID(), source: '/services/' + domain.name,
    type: 'content.withdrawn', subject: post.id, time: new Date(now).toISOString(),
    datacontenttype: 'application/json', tenantid: post.owner.tenant, campusid: post.owner.campus,
    entityversion: post.version + 1, correlationid: ctx?.correlationId ?? post.correlationId,
    causationid: ctx?.operationId ?? post.cause, schemaversion: version, data,
  });
  post.state = 'WITHDRAWN';
  post.version++;
  catalog.withdrawals.push(event);
  return event;
}

function build(options: ContentOptions, repo?: Repository) {
  const now = options.now ?? Date.now;
  const ratings = createRatings(options, repo?.state);
  const page = createPager(repo?.state.secret('content-cursors-v1'));
  const catalogs = new Map<string, Catalog>();
  type Outcome = Receipt & { grantVersion: number; shiftId?: string };
  const receipts = repo?.state.map<string, Outcome>('contentReceipts') ?? new Map<string, Outcome>();

  function catalog({ tenant, campus }: Site) {
    const scope = key(tenant, campus);
    let found = catalogs.get(scope);
    if (!found) {
      found = { posts: repo?.posts ?? new Map(), businessKeys: new Set(), withdrawals: [] };
      catalogs.set(scope, found);
    }
    return found;
  }

  function committed<T extends Receipt>(ctx: Context, result: T): T {
    const { authority, operation, operationId } = ctx;
    const { grantVersion, shiftId } = authority;
    receipts.set(operationKey(authority, operation, operationId!), {
      id: result.id, version: result.version, grantVersion, shiftId,
    });
    return result;
  }

  function approved(actor: Publisher, draft: Draft, intent: 'PUBLISH' | 'READ') {
    if (!['GALLERY', 'LISTING', 'OFFER', 'PAID_PLACEMENT', 'BANNER'].includes(draft.content.kind)) return true;
    return lookup(() => options.referencesAllowed?.(structuredClone(actor), structuredClone(draft), intent));
  }

  function requireApproval(actor: Authority, draft: Draft, frozen?: Draft) {
    validateDraft(draft, actor, frozen);
    const permitted = approved(publisher(actor), draft, 'PUBLISH');
    if (permitted !== true) throw new ServiceError(permitted === false ? 'INVALID_INPUT' : 'UNAVAILABLE');
  }

  function advance(store: Catalog, post: Publication, time: number) {
    if (post.state === 'WITHDRAWN' || !post.schedule) return;
    if (Date.parse(post.schedule.endsAt) <= time) {
      withdraw(store, post, time);
    } else if (post.state === 'SCHEDULED' && Date.parse(post.schedule.startsAt) <= time) {
      const eligible = () => lookup(() => options.publisherActive?.({ ...post.owner })) === true
        && approved(post.owner, post.draft, 'PUBLISH') === true;
      if (!eligible()) return 'BLOCKED';
      repo?.state.beforeCommit(async () => {
        if (!eligible()) throw new ServiceError('FORBIDDEN');
      });
      post.state = 'LIVE';
      post.version++;
    }
  }

  function owned(ctx: Context, id: string) {
    const { authority: actor, operation } = ctx;
    const preview = operation === 'previewPublication';
    allow(actor, ...(preview ? ['content', 'outlet', 'site-admin'] : ['content', 'outlet']));
    const store = catalog(actor);
    const post = store.posts.get(id);
    const role = actor.role === 'site-admin' ? 'content' : actor.role;
    if (!post || post.owner.resource !== actor.resource || post.owner.role !== role) {
      throw new ServiceError('NOT_FOUND');
    }
    if (!repo) advance(store, post, now());
    if (repo && post.schedule && now() >= Date.parse(post.schedule.endsAt) && operation !== 'withdrawPublication'
      && operation !== 'getSurveyResults') throw new ServiceError('EXPIRED');
    return post;
  }

  function visible(ctx: Context, time: number, id?: string) {
    const store = catalog(ctx);
    const actor = ctx.authority;
    const rows: Output<'getPublication'>[] = [];
    for (const post of store.posts.values()) {
      if (id && post.id !== id) continue;
      if (!repo) advance(store, post, time);
      if (post.state !== 'LIVE' || !post.schedule || Date.parse(post.schedule.startsAt) > time
        || time >= Date.parse(post.schedule.endsAt)) continue;
      const { content } = post.draft;
      if (actor.role === 'tenant-admin' && ['LISTING', 'HOME', 'BANNER'].includes(content.kind)) continue;
      if (actor.role === 'outlet' && (content.kind !== 'LISTING' || content.outletId !== actor.resource)) continue;
      if (actor.role === 'site-admin' && content.kind !== 'LISTING') continue;
      if (approved(publisher(actor), post.draft, 'READ') !== true) continue;
      rows.push({ id: post.id, version: post.version, ...post.schedule, ...post.draft });
    }
    return rows.sort((a, b) => Number(a.content.kind === 'PAID_PLACEMENT') - Number(b.content.kind === 'PAID_PLACEMENT')
      || Date.parse(b.startsAt) - Date.parse(a.startsAt) || a.id.localeCompare(b.id));
  }

  const handlers = {
    getHome({ cursor }, ctx) {
      allow(ctx.authority, 'employee');
      const time = now();
      const activities = lookup(() => options.activities?.(publisher(ctx.authority))) ?? [];
      const actions = homeActions(ctx.authority, activities, time);
      const rows = visible(ctx, time);
      const result = page(ctx.authority, ctx.operation, rows, cursor, actions);
      let refresh = time - time % 60_000 + 60_000;
      for (const post of catalog(ctx).posts.values()) {
        if (post.state === 'WITHDRAWN' || !post.schedule) continue;
        const boundary = Date.parse(post.state === 'SCHEDULED' ? post.schedule.startsAt : post.schedule.endsAt);
        if (boundary > time) refresh = Math.min(refresh, boundary);
      }
      return { ...result.page, snapshot: result.snapshot, actions, refreshAt: new Date(refresh).toISOString() };
    },
    listRetailListings({ cursor }, ctx) {
      allow(ctx.authority, 'employee', 'site-admin', 'outlet');
      const time = now();
      const rows = visible(ctx, time).flatMap(row => {
        if (row.content.kind !== 'LISTING') return [];
        const openNow = row.content.hours.some(h => Date.parse(h.startsAt) <= time && time < Date.parse(h.endsAt));
        return [{ ...row, openNow }];
      });
      return page(ctx.authority, ctx.operation, rows, cursor).page;
    },
    listActiveOffers({ outletId, cursor }, ctx) {
      allow(ctx.authority, 'employee', 'tenant-admin');
      const rows = visible(ctx, now()).filter(({ content }) => content.kind === 'OFFER'
        && (!outletId || (content.sponsor.kind === 'OUTLET' && content.sponsor.outletId === outletId)));
      return page(ctx.authority, ctx.operation, rows, cursor, outletId).page;
    },
    getPublication({ id }, ctx) {
      allow(ctx.authority, 'employee', 'tenant-admin');
      const [row] = visible(ctx, now(), id);
      if (!row) throw new ServiceError('NOT_FOUND');
      return row;
    },
    async createPublication({ publicationKey, draft }, ctx) {
      const actor = ctx.authority;
      allow(actor, 'content', 'outlet');
      requireApproval(actor, draft);
      const store = catalog(ctx);
      const businessKey = key(actor.role, actor.resource, publicationKey);
      if (store.businessKeys.has(businessKey)) throw new ServiceError('CONFLICT');
      const post: Publication = {
        id: randomUUID(), version: 1, state: 'DRAFT', draft, schedule: null, owner: publisher(actor),
        correlationId: ctx.correlationId, cause: ctx.operationId!, votes: new Map(),
      };
      if (repo) await repo.insert(post, publicationKey);
      store.posts.set(post.id, post);
      store.businessKeys.add(businessKey);
      return committed(ctx, status(post));
    },
    previewPublication({ id }, ctx) {
      const post = owned(ctx, id);
      if (post.state === 'WITHDRAWN') throw new ServiceError('EXPIRED');
      if (approved(publisher(ctx.authority), post.draft, 'READ') !== true) throw new ServiceError('NOT_FOUND');
      return { ...status(post), draft: post.draft, schedule: post.schedule };
    },
    async revisePublication({ id, expectedVersion, draft }, ctx) {
      const post = owned(ctx, id);
      checkVersion(post, expectedVersion);
      invalid(draft.content.kind !== post.draft.content.kind);
      requireApproval(ctx.authority, draft, post.state === 'LIVE' ? post.draft : undefined);
      if (post.state === 'SCHEDULED' && !ctx.authority.permissions.includes(domain.operations.schedulePublication.permission)) {
        throw new ServiceError('FORBIDDEN');
      }
      post.draft = draft;
      post.owner = publisher(ctx.authority);
      post.correlationId = ctx.correlationId;
      post.cause = ctx.operationId!;
      post.version++;
      if (repo) await repo.save(post);
      return committed(ctx, status(post));
    },
    async schedulePublication({ id, expectedVersion, ...schedule }, ctx) {
      const post = owned(ctx, id);
      checkVersion(post, expectedVersion);
      if (post.state === 'LIVE') throw new ServiceError('CONFLICT');
      checkWindow(schedule);
      const time = now();
      if (Date.parse(schedule.endsAt) <= time) throw new ServiceError('EXPIRED');
      const future = Date.parse(schedule.startsAt) > time;
      if (future && !options.publisherActive) throw new ServiceError('UNAVAILABLE');
      requireApproval(ctx.authority, post.draft);
      post.owner = publisher(ctx.authority);
      post.schedule = schedule;
      post.state = future ? 'SCHEDULED' : 'LIVE';
      post.correlationId = ctx.correlationId;
      post.cause = ctx.operationId!;
      post.version++;
      if (repo) await repo.save(post);
      return committed(ctx, status(post));
    },
    async withdrawPublication({ id, expectedVersion }, ctx) {
      const post = owned(ctx, id);
      checkVersion(post, expectedVersion);
      const event = withdraw(catalog(ctx), post, now(), ctx);
      if (repo) {
        await repo.save(post);
        repo.state.publish(event, post.id);
      }
      return committed(ctx, status(post));
    },
    async submitSurveyResponse({ id, expectedVersion, answers }, ctx) {
      allow(ctx.authority, 'employee');
      const store = catalog(ctx);
      const post = store.posts.get(id);
      if (!post) throw new ServiceError('NOT_FOUND');
      const time = now();
      if (!repo) advance(store, post, time);
      if (post.state !== 'LIVE' || !post.schedule || Date.parse(post.schedule.startsAt) > time
        || time >= Date.parse(post.schedule.endsAt)) {
        throw new ServiceError('NOT_FOUND');
      }
      checkVersion(post, expectedVersion);
      const prompts = questions(post.draft.content);
      invalid(answers.length !== prompts.length || prompts.some(q => {
        const answer = answers.find(a => a.questionId === q.questionId);
        return !answer || !q.choices.some(c => c.choiceId === answer.choiceId);
      }));
      if (post.votes.has(ctx.authority.principal)) throw new ServiceError('CONFLICT');
      const result = { id: randomUUID(), version: 1 };
      if (repo) await repo.vote(post, result.id, answers);
      post.votes.set(ctx.authority.principal, answers);
      return committed(ctx, result);
    },
    getSurveyResults({ id }, ctx) {
      allow(ctx.authority, 'content');
      const post = owned(ctx, id);
      const totals = new Map<string, number>();
      for (const votes of post.votes.values()) {
        for (const answer of votes) {
          const ref = key(answer.questionId, answer.choiceId);
          totals.set(ref, (totals.get(ref) ?? 0) + 1);
        }
      }
      const counts = questions(post.draft.content).flatMap(({ questionId, choices }) =>
        choices.map(({ choiceId }) => ({ questionId, choiceId, count: totals.get(key(questionId, choiceId)) ?? 0 })));
      return { id, version: post.version, responses: post.votes.size, counts };
    },
    async submitRating(input, ctx) {
      const result = { id: randomUUID(), version: 1 };
      await ratings.submit(ctx.authority, input, result.id);
      return committed(ctx, result);
    },
    getRatingSummary(input, ctx) {
      return ratings.summary(ctx.authority, input);
    },
    async getContentOperation({ id, operation }, { authority: actor }) {
      if (!actor.permissions.includes(domain.operations[operation].permission)) throw new ServiceError('FORBIDDEN');
      const roles: Record<Command, string[]> = {
        createPublication: ['content', 'outlet'], revisePublication: ['content', 'outlet'],
        schedulePublication: ['content', 'outlet'], withdrawPublication: ['content', 'outlet'],
        submitSurveyResponse: ['employee'], submitRating: ['employee', 'tenant-admin'],
      };
      allow(actor, ...roles[operation]);
      // Let an already queued synchronous command finish before returning MISSING.
      await Promise.resolve();
      const record = receipts.get(operationKey(actor, operation, id));
      if (!record) return { outcome: { status: 'MISSING' } };
      if (actor.grantVersion !== record.grantVersion || actor.shiftId !== record.shiftId) throw new ServiceError('FORBIDDEN');
      return { outcome: { status: 'COMMITTED', id: record.id, version: record.version } };
    },
  } satisfies Handlers<typeof domain>;

  return {
    ...defineService(domain, handlers),
    /** Trusted worker hooks only. Neither method is a public gateway operation. */
    runDue(site: Site) {
      const store = catalog(site);
      const time = now();
      const blocked: string[] = [];
      for (const post of store.posts.values()) {
        if (advance(store, post, time) === 'BLOCKED') blocked.push(post.id);
      }
      return { blocked };
    },
    withdrawals(site: Site) {
      return structuredClone(catalog(site).withdrawals);
    },
  };
}

/** A fresh, instance-local store for explicit local exercises. */
export function createService(options: ContentOptions = {}) {
  return build(options);
}

/** One new repository and domain instance per verified transaction. */
export function createPostgresService(options: ContentOptions, persistence: PersistenceOptions) {
  const service = definePostgresService(domain, persistence, state => {
    const repo = createRepository(state);
    const instance = build(options, repo);
    return {
      async dispatch(call: GatewayCall) {
        await repo.prepare(call);
        return instance.dispatch(call);
      },
      async runDue(site: Site) {
        await repo.loadDue(site);
        const prior = new Map(Array.from(repo.posts, ([id, post]) => [id, post.version]));
        const result = instance.runDue(site);
        for (const post of repo.posts.values()) {
          if (prior.get(post.id) !== post.version) await repo.save(post);
        }
        for (const event of instance.withdrawals(site)) state.publish(event, event.subject);
        return result;
      },
    };
  }, {
    async checkReplay(_service, call, _value, state) {
      if (call.operation === 'submitRating') {
        await createRatings(options).authorize(state.actor, domain.operations.submitRating.input.parse(call.input));
      }
    },
  });
  const run: typeof service.run = async (actor, permission, work) => {
    if (permission !== schedulePermission || actor.role !== 'content-scheduler') throw new ServiceError('FORBIDDEN');
    return service.run(actor, permission, work);
  };
  return { dispatch: service.dispatch, run };
}
