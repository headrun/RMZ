import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { authority, envelope, id as identifier, version, type Authority } from '@rmz/contracts/core';
import { domain } from '@rmz/contracts/workplace-services';
import {
  definePostgresService, defineService, ServiceError, type Context, type DurableContext,
  type GatewayCall, type Handlers, type PersistenceOptions,
} from '@rmz/service-runtime';
import { findRoute, sameArea, type ApprovedMap, type Boundary, type Result } from './routing.ts';
import { createAccess, type AccessOptions } from './access.ts';
import { award, release, resourceMap } from './persistence.ts';
import { catalogue, type Destination } from './catalogue.ts';
import { employeeMatching, grantRef, type ItemReport as Report, type MatchingOptions } from './employee-match.ts';
import {
  openedVisit, openGuestClaim, outstandingProof, sameVisit, validVisitor,
  type Filing, type OutstandingClaimRequest, type VisitorAccess,
} from './guest-claim.ts';

export type { ApprovedMap, Place } from './routing.ts';
export type { OutstandingClaimRequest, VisitorAccess } from './guest-claim.ts';

type Request = Result<'createServiceRequest'>;
type Item = Result<'reportWorkplaceItem'>;
type Claim = Result<'createItemClaim'>;
type Help = Result<'openHelpCase'>;
type Message = Result<'getHelpHistory'>['messages'][number];
type Timetable = Result<'publishShuttleTimetable'>;
// A match requires a fresh decision by the submitting receptionist. Never hand it over as a draft.
const draftForm = domain.operations.reportWorkplaceItem.input.omit({ matchedLostReportId: true })
  .partial({ category: true, description: true });
interface ReportDraft {
  form: ReturnType<typeof draftForm.parse>;
  version: number;
  savedBy: string;
  updatedAt: string;
}
interface Evidence {
  purpose: 'REPAIR' | 'OWNERSHIP' | 'VERIFY' | 'DENY' | 'RETURN' | 'REQUEST_PHOTO' | 'ITEM_PHOTO' | 'REPAIR_PHOTO';
  recordId: string;
  reference: string;
  claimantId?: string;
}

// Trusted inputs only. Never infer graph entitlement, staff eligibility,
// evidence validity, guest status or service levels from a request body.
export interface WorkplaceOptions extends AccessOptions, MatchingOptions {
  now?: () => number;
  approvedMap?: (actor: Authority) => ApprovedMap | undefined;
  deliveryDestinations?: (actor: Authority) => readonly Destination[];
  visitorAccess?: (actor: Authority) => VisitorAccess | undefined | Promise<VisitorAccess | undefined>;
  targetMinutes?: (actor: Authority, priority: Request['priority']) => number;
  eligibleStaff?: (actor: Authority, targetId: string, duty: 'FACILITIES' | 'CUSTODY') => boolean;
  evidence?: (actor: Authority, evidence: Evidence) => boolean;
  /** Only a trusted intake may link a found item to a specific employee. */
  matchRecipient?: (actor: Authority, item: Item) => string | undefined;
  matchedItem?: (actor: Authority, itemId: string, recipient?: string) => boolean;
}

interface Job {
  record: Result<'getServiceRequest'>;
  requester: string;
  openedAt: number;
  proofRef?: string;
}
interface Thread {
  record: Help;
  requester: string;
}
interface Receipt {
  actor: string;
  role: string;
  operation: string;
  recordId: string;
  version: number;
  correlationId: string;
  at: string;
}
class Area {
  readonly jobs: Map<string, Job>;
  readonly reports: Map<string, Report>;
  readonly drafts: Map<string, ReportDraft>;
  readonly claims: Map<string, Filing>;
  readonly cases: Map<string, Thread>;
  readonly messages: Map<string, { caseId: string; message: Message }>;
  readonly timetables: Map<string, Timetable>;
  readonly outcomes: Map<string, Receipt[]>;
  private readonly revisions: Map<string, number>;
  private readonly origins = new Map<string, Receipt | null>();

  constructor(db?: DurableContext) {
    this.jobs = resourceMap(db, 'Jobs');
    this.reports = resourceMap(db, 'Reports');
    this.drafts = resourceMap(db, 'Drafts');
    this.claims = resourceMap(db, 'Claims');
    this.cases = resourceMap(db, 'Cases');
    this.messages = resourceMap(db, 'Messages');
    this.timetables = resourceMap(db, 'Timetables');
    this.outcomes = resourceMap(db, 'Outcomes');
    this.revisions = resourceMap(db, 'Revisions');
    for (const receipts of this.outcomes.values()) for (const receipt of receipts) this.indexOrigin(receipt);
    // Claim and conversation links are IDs. Never rely on shared object
    // references surviving encryption, process restart or another worker.
    for (const { record } of this.claims.values()) {
      const item = this.reports.get(record.itemId);
      if (item?.record.kind !== 'FOUND' || (record.state === 'RETURNED' && item.record.state !== 'RETURNED')) {
        throw new ServiceError('UNAVAILABLE');
      }
    }
  }

  get generation() { return this.revisions.get('area') ?? 0; }
  set generation(value: number) { this.revisions.set('area', value); }

  // The original service receipt records the filing role even on older rows.
  // A person may also work at this desk. Neither their principal alone nor
  // an ambiguous or missing receipt makes a staff report a personal one.
  indexOrigin(receipt: Receipt) {
    if (receipt.operation === 'reportWorkplaceItem' || receipt.operation === 'createItemClaim') {
      this.origins.set(receipt.recordId, this.origins.has(receipt.recordId) ? null : receipt);
    }
  }

  filedBy(actor: Authority, operation: 'reportWorkplaceItem' | 'createItemClaim', id: string, principal: string) {
    const origin = this.origins.get(id);
    return actor.principal === principal && origin?.operation === operation &&
      origin.actor === actor.principal && origin.role === actor.role;
  }

  history(thread: Thread) {
    const rows = [...this.messages.values()].filter(row => row.caseId === thread.record.id)
      .map(row => row.message).sort((a, b) => a.sequence - b.sequence);
    if (rows.length !== thread.record.version || rows.some((row, index) => row.sequence !== index + 1)) {
      throw new ServiceError('UNAVAILABLE');
    }
    return rows;
  }

  append(caseId: string, message: Message) {
    const key = JSON.stringify([caseId, message.id]);
    check(!this.messages.has(key));
    this.messages.set(key, { caseId, message });
  }
}

const operational = new Set(['facilities', 'lobby-manager', 'guard', 'reception']);
const subscribers = ['employee', 'tenant-admin'];
const desk = ['guard', 'reception'];
const owners = ['employee', 'visitor'];
const priorities = ['URGENT', 'HIGH', 'NORMAL', 'LOW'];
function requireRole(actor: Authority, ...roles: string[]) {
  if (!roles.includes(actor.role) || (operational.has(actor.role) && !actor.shiftId)) {
    throw new ServiceError('FORBIDDEN');
  }
}
function requireDependency<T>(value: T | undefined): T {
  if (value === undefined) throw new ServiceError('UNAVAILABLE');
  return value;
}
function allow(verified: boolean | undefined) {
  if (requireDependency(verified) !== true) throw new ServiceError('FORBIDDEN');
}
function lookup<T>(records: Map<string, T>, id: string): T {
  const value = records.get(id);
  if (!value) throw new ServiceError('NOT_FOUND');
  return value;
}
function compare(actual: number, expected: number) {
  if (actual !== expected) throw new ServiceError('VERSION_CONFLICT');
}
function check(condition: boolean) {
  if (!condition) throw new ServiceError('CONFLICT');
}
function canSeeJob(job: Job, actor: Authority) {
  if (actor.role === 'facilities') return actor.principal === job.record.assigneeId;
  return actor.role === 'lobby-manager' || job.requester === actor.principal;
}
function itemSummary({ id, version, kind, category, locationId, state }: Report['record']): Item {
  return { id, version, kind, category, locationId, state };
}
function claimSummary({ id, version, itemId, state, updatedAt }: Filing['record']): Claim {
  return { id, version, itemId, state, updatedAt };
}
function holds(report: Report, actor: Authority) {
  return report.custody?.principal === actor.principal && report.custody.shift === actor.shiftId
    && report.custody.grantId === actor.grantId && report.custody.grantVersion === actor.grantVersion
    && report.custody.role === actor.role;
}

export function createService(options: WorkplaceOptions = {}, db?: DurableContext) {
  const access = createAccess(options, db);
  const snapshots = db && catalogue(db);
  const now = options.now ?? Date.now;
  const instant = () => new Date(now()).toISOString();
  const areas = new Map<string, Area>();
  const businessKeys = db?.set<string>('workplaceBusiness') ?? new Set<string>();
  const pending = new Map<string, number>();
  const review = new Set<string>();
  const secret = db?.secret('workplaceCursors') ?? randomBytes(32);
  type Closure = { area: string; event: ReturnType<typeof envelope.parse> };
  const outbox = db?.list<Closure>('workplaceClosures') ?? [];
  const areaKey = ({ tenant, campus, resource }: Boundary) => JSON.stringify([tenant, campus, resource]);
  if (db) areas.set(areaKey(db.actor), new Area(db));
  const matching = employeeMatching(options, access, db, source => areas.get(areaKey(source))?.reports, businessKeys);
  // A status reference is a lookup key only. An unresolved operation can be
  // inspected by its actor. Handover of a committed receipt is checked below.
  const lookupKey = (actor: Authority, id: string) => JSON.stringify([areaKey(actor), actor.role, actor.principal, id]);

  function area({ authority }: Context, ...roles: string[]) {
    access.check(authority);
    requireRole(authority, ...roles);
    const key = areaKey(authority);
    if (!areas.has(key)) areas.set(key, new Area());
    return areas.get(key)!;
  }
  function approved(actor: Authority) {
    const map = requireDependency(options.approvedMap ? options.approvedMap(actor) : snapshots?.currentMap(actor));
    allow(sameArea(actor, map));
    return map;
  }
  function checkTower(actor: Authority, locationId: string) {
    allow(approved(actor).locations.some(p => p.id === locationId && p.buildingId === actor.resource));
  }
  async function visitorGrant(actor: Authority) {
    const read = requireDependency(options.visitorAccess);
    let grant: VisitorAccess | undefined;
    try { grant = structuredClone(await read(structuredClone(actor))); }
    catch { throw new ServiceError('UNAVAILABLE'); }
    const current = validVisitor(actor, grant, now());
    db?.beforeCommit(async () => { validVisitor(actor, current, now()); });
    return current;
  }
  function dueAt(actor: Authority, opened: number, priority: Request['priority']) {
    const minutes = requireDependency(options.targetMinutes?.(actor, priority));
    const time = new Date(opened + minutes * 60_000);
    if (!(minutes > 0) || !Number.isFinite(time.getTime())) throw new ServiceError('UNAVAILABLE');
    return time.toISOString();
  }
  function summary({ id, version, locationId, towerId, title, priority, state, dueAt, updatedAt }: Job['record']): Request {
    return { id, version, locationId, towerId, title, priority, state, dueAt, updatedAt,
      overdue: state !== 'CLOSED' && now() > Date.parse(dueAt) };
  }
  function reserve(actor: Authority, kind: string, ...parts: string[]) {
    const key = JSON.stringify([actor.tenant, actor.campus, kind, ...parts]);
    check(!businessKeys.has(key));
    businessKeys.add(key);
  }
  function deskReportKey(actor: Authority, reportRef: string) {
    return JSON.stringify([actor.tenant, actor.campus, 'deskReport', actor.resource, reportRef]);
  }
  async function draftArea(input: Authority, action: string) {
    requireRole(input, ...desk);
    const actor = await access.worker(input, action, input.role);
    const key = areaKey(actor);
    if (!areas.has(key)) areas.set(key, new Area());
    return { actor, drafts: areas.get(key)!.drafts };
  }
  function committed<T extends { id: string; version: number }>(state: Area, ctx: Context, row: T): T {
    const { operationId, operation, authority: { role, principal } } = ctx;
    const receipts = state.outcomes.get(operationId!) ?? [];
    const receipt = { actor: principal, role, operation, recordId: row.id, version: row.version,
      correlationId: ctx.correlationId, at: instant() };
    receipts.push(receipt);
    state.indexOrigin(receipt);
    state.outcomes.set(operationId!, receipts);
    state.generation++;
    return row;
  }
  function page<T>(ctx: Context, input: { cursor?: string }, rows: T[], generation: number | string) {
    const { cursor, ...query } = input;
    const { principal, grantId, grantVersion, role, shiftId } = ctx.authority;
    const token = (index: number) => index + '.' + createHmac('sha256', secret)
      .update(JSON.stringify([areaKey(ctx.authority), principal, role, shiftId, grantId, grantVersion,
        ctx.operation, query, generation, index])).digest('base64url');
    const start = cursor ? Number(cursor.split('.')[0]) : 0;
    if (cursor && (!Number.isSafeInteger(start) || start < 0 || cursor !== token(start))) throw new ServiceError('EXPIRED');
    const end = start + 25;
    return { rows: rows.slice(start, end), nextCursor: end < rows.length ? token(end) : null };
  }
  function reply(ctx: Context, input: { id: string; expectedVersion: number; messageRef: string }, body: string, resolve: boolean) {
    const state = area(ctx, ...(resolve ? [] : subscribers), 'lobby-manager');
    const thread = lookup(state.cases, input.id);
    const { principal, role } = ctx.authority;
    const staff = role === 'lobby-manager';
    allow(staff || principal === thread.requester);
    compare(thread.record.version, input.expectedVersion);
    check(thread.record.state === 'OPEN');
    state.history(thread);
    const updatedAt = instant();
    state.append(input.id, { id: input.messageRef, sequence: input.expectedVersion + 1,
      sender: staff ? 'LOBBY' : 'REQUESTER', body, sentAt: updatedAt });
    thread.record = { ...thread.record, version: input.expectedVersion + 1, updatedAt, state: resolve ? 'RESOLVED' : 'OPEN' };
    return committed(state, ctx, thread.record);
  }

  const handlers = {
    async listWayfindingLocations(input, ctx) {
      requireRole(ctx.authority, ...owners);
      const map = approved(ctx.authority);
      const locations = map.locations.filter(p => (!input.buildingId || input.buildingId === p.buildingId)
        && (!input.floorId || input.floorId === p.floorId));
      const result = page(ctx, input, locations, map.version);
      return { locations: result.rows, nextCursor: result.nextCursor, mapVersion: map.version };
    },
    async getIndoorRoute(input, ctx) {
      requireRole(ctx.authority, ...owners);
      return findRoute(approved(ctx.authority), input);
    },
    async listDeliveryDestinations(input, ctx) {
      const actor = ctx.authority;
      requireRole(actor, 'employee');
      const desks = requireDependency(options.deliveryDestinations ? options.deliveryDestinations(actor) : snapshots?.desks())
        .filter(d => sameArea(actor, d) && d.active && d.employeeId === actor.principal)
        .map(({ destinationId, label }) => ({ destinationId, label }));
      const result = page(ctx, input, desks, JSON.stringify(desks));
      return { destinations: result.rows, nextCursor: result.nextCursor };
    },
    async createServiceRequest(input, ctx) {
      const state = area(ctx, ...subscribers);
      const actor = ctx.authority;
      checkTower(actor, input.locationId);
      if (input.photoRef) allow(options.evidence?.(actor, {
        purpose: 'REQUEST_PHOTO', recordId: input.requestRef, reference: input.photoRef,
      }));
      const openedAt = now();
      const record: Job['record'] = {
        id: randomUUID(), version: 1, title: input.title, locationId: input.locationId,
        towerId: actor.resource, priority: 'NORMAL', state: 'OPEN', overdue: false, updatedAt: instant(),
        dueAt: dueAt(actor, openedAt, 'NORMAL'), details: input.details, assigneeId: null, progress: null, resolution: null,
        ...(input.photoRef && { photoRef: input.photoRef }),
      };
      reserve(actor, 'request', actor.principal, input.requestRef);
      state.jobs.set(record.id, { record, requester: actor.principal, openedAt });
      return committed(state, ctx, summary(record));
    },
    async listServiceRequests(input, ctx) {
      const state = area(ctx, ...subscribers, 'lobby-manager', 'facilities');
      const jobs = [...state.jobs.values()].filter(job => canSeeJob(job, ctx.authority)
        && (!input.openOnly || job.record.state !== 'CLOSED')).map(job => summary(job.record));
      jobs.sort((a, b) => Number(a.state === 'CLOSED') - Number(b.state === 'CLOSED')
        || priorities.indexOf(a.priority) - priorities.indexOf(b.priority)
        || a.dueAt.localeCompare(b.dueAt) || a.id.localeCompare(b.id));
      const result = page(ctx, input, jobs, state.generation);
      return { requests: result.rows, nextCursor: result.nextCursor };
    },
    async getServiceRequest({ id }, ctx) {
      const job = lookup(area(ctx, ...subscribers, 'lobby-manager', 'facilities').jobs, id);
      allow(canSeeJob(job, ctx.authority));
      return { ...job.record, ...summary(job.record) };
    },
    async assignServiceRequest(input, ctx) {
      const state = area(ctx, 'lobby-manager');
      const job = lookup(state.jobs, input.id);
      compare(job.record.version, input.expectedVersion);
      check(job.record.state !== 'CLOSED' && job.record.assigneeId !== input.assigneeId);
      allow(options.eligibleStaff?.(ctx.authority, input.assigneeId, 'FACILITIES'));
      job.record = { ...job.record, version: input.expectedVersion + 1, assigneeId: input.assigneeId,
        state: 'ASSIGNED', progress: null, priority: input.priority, updatedAt: instant(),
        dueAt: dueAt(ctx.authority, job.openedAt, input.priority) };
      return committed(state, ctx, summary(job.record));
    },
    async updateRepairProgress(input, ctx) {
      const state = area(ctx, 'facilities');
      const job = lookup(state.jobs, input.id);
      allow(canSeeJob(job, ctx.authority));
      compare(job.record.version, input.expectedVersion);
      check(job.record.state === 'ASSIGNED' || job.record.state === 'IN_PROGRESS');
      job.record = { ...job.record, version: input.expectedVersion + 1, state: 'IN_PROGRESS',
        progress: input.progress, updatedAt: instant() };
      return committed(state, ctx, summary(job.record));
    },
    async closeRepair(input, ctx) {
      const state = area(ctx, 'facilities');
      const job = lookup(state.jobs, input.id);
      allow(canSeeJob(job, ctx.authority));
      compare(job.record.version, input.expectedVersion);
      check(job.record.state === 'IN_PROGRESS');
      allow(options.evidence?.(ctx.authority, { purpose: 'REPAIR', recordId: input.id, reference: input.proofRef }));
      if (input.repairPhotoRef) allow(options.evidence?.(ctx.authority, {
        purpose: 'REPAIR_PHOTO', recordId: input.id, reference: input.repairPhotoRef,
      }));
      const updatedAt = instant();
      const event = envelope.parse({
        specversion: '1.0', id: randomUUID(), type: 'repair.closed', source: '/services/' + domain.name, subject: input.id,
        tenantid: ctx.tenant, campusid: ctx.campus, time: updatedAt, entityversion: input.expectedVersion + 1,
        correlationid: ctx.correlationId, causationid: ctx.operationId, schemaversion: version, datacontenttype: 'application/json',
        data: domain.emits['repair.closed'].parse({ requestId: input.id, requesterId: job.requester }),
      });
      job.record = { ...job.record, version: input.expectedVersion + 1, state: 'CLOSED', resolution: input.resolution, updatedAt,
        ...(input.repairPhotoRef && { repairPhotoRef: input.repairPhotoRef }) };
      job.proofRef = input.proofRef;
      db?.publish(event, input.id);
      outbox.push({ area: areaKey(ctx.authority), event });
      return committed(state, ctx, summary(job.record));
    },
    async reportWorkplaceItem(input, ctx) {
      const state = area(ctx, ...owners, ...desk);
      const actor = ctx.authority;
      checkTower(actor, input.locationId);
      const { reportRef, matchedLostReportId, ...fields } = input;
      if (matchedLostReportId !== undefined) allow(actor.role === 'reception' && fields.kind === 'FOUND');
      if (input.photoRef) allow(options.evidence?.(actor, {
        purpose: 'ITEM_PHOTO', recordId: reportRef, reference: input.photoRef,
      }));
      const record: Report['record'] = { ...fields, id: randomUUID(), version: 1, state: 'REPORTED' };
      const selected = matchedLostReportId === undefined ? undefined : matching.select(actor, matchedLostReportId);
      const matchRecipient = selected ? selected.matchRecipient : desk.includes(actor.role) && record.kind === 'FOUND'
        ? options.matchRecipient?.(actor, itemSummary(record)) : undefined;
      if (matchRecipient !== undefined) allow(identifier.safeParse(matchRecipient).success);
      if (desk.includes(actor.role)) {
        const draft = state.drafts.get(reportRef);
        if (draft) check(Object.entries(draft.form).every(([key, value]) => input[key as keyof typeof input] === value));
        const key = deskReportKey(actor, reportRef);
        check(!businessKeys.has(key));
        if (selected) {
          check(!businessKeys.has(selected.key));
          businessKeys.add(selected.key);
        }
        businessKeys.add(key);
        state.drafts.delete(reportRef);
      } else reserve(actor, 'report', actor.principal, reportRef);
      state.reports.set(record.id, {
        record, reporter: actor.principal, ...(matchRecipient && { matchRecipient }),
        ...(selected && { employeeMatch: selected.employeeMatch }),
        ...(actor.role === 'employee' && !actor.shiftId && fields.kind === 'LOST' && { lostGrant: grantRef(actor) }),
      });
      return committed(state, ctx, itemSummary(record));
    },
    async listWorkplaceItems(input, ctx) {
      const state = area(ctx, ...owners, ...desk);
      const actor = ctx.authority;
      const items: Result<'listWorkplaceItems'>['items'] = [];
      for (const report of state.reports.values()) {
        const { record, reporter, matchRecipient } = report;
        if (desk.includes(actor.role)) items.push({
          ...itemSummary(record),
          ...((record.state === 'HELD' || record.state === 'TRANSFER_PENDING') && {
            mine: holds(report, actor), awaitingMe: report.recipient === actor.principal,
          }),
        });
        else if (state.filedBy(actor, 'reportWorkplaceItem', record.id, reporter)) items.push(itemSummary(record));
        else if (actor.role === 'employee' && matchRecipient === actor.principal && record.kind === 'FOUND'
          && record.state === 'HELD' && matching.active(actor, report)
          && options.matchedItem?.(actor, record.id, matchRecipient) === true) {
          // Never project the desk's description, evidence or claimant identity to a possible match.
          items.push({ ...itemSummary(record), matched: true });
        }
      }
      for (const lost of matching.available(actor)) items.push(itemSummary(lost));
      // Changes in the originating tower or the eligible directory can alter a
      // page without a desk write. Bind the cursor to the exact visible rows.
      const generation = JSON.stringify([state.generation, items.map(row => row.id)]);
      const result = page(ctx, input, items, generation);
      return { items: result.rows, nextCursor: result.nextCursor };
    },
    async getWorkplaceItem({ id }, ctx) {
      const state = area(ctx, ...owners, ...desk);
      const report = lookup(state.reports, id);
      allow(desk.includes(ctx.authority.role) || state.filedBy(ctx.authority, 'reportWorkplaceItem', id, report.reporter));
      return report.record;
    },
    async acceptItemCustody(input, ctx) {
      const state = area(ctx, ...desk);
      const item = lookup(state.reports, input.id);
      const { principal, shiftId, grantId, grantVersion, role } = ctx.authority;
      compare(item.record.version, input.expectedVersion);
      check(item.record.kind === 'FOUND' && ['REPORTED', 'TRANSFER_PENDING'].includes(item.record.state));
      if (item.record.state === 'TRANSFER_PENDING') allow(item.recipient === principal);
      item.custody = { principal, shift: shiftId!, grantId, grantVersion, role };
      delete item.recipient;
      item.record = { ...item.record, version: input.expectedVersion + 1, state: 'HELD' };
      return committed(state, ctx, itemSummary(item.record));
    },
    async offerItemCustody(input, ctx) {
      const state = area(ctx, ...desk);
      const item = lookup(state.reports, input.id);
      allow(holds(item, ctx.authority) && ctx.authority.principal !== input.recipientId);
      compare(item.record.version, input.expectedVersion);
      check(item.record.state === 'HELD');
      allow(options.eligibleStaff?.(ctx.authority, input.recipientId, 'CUSTODY'));
      item.recipient = input.recipientId;
      item.record = { ...item.record, version: input.expectedVersion + 1, state: 'TRANSFER_PENDING' };
      return committed(state, ctx, itemSummary(item.record));
    },
    async createItemClaim(input, ctx) {
      const actor = ctx.authority;
      // Check again at the write, after the local journal reservation. The
      // reader must bind this exact session and tower to a live guest visit.
      const guest = actor.role === 'visitor' ? await visitorGrant(actor) : undefined;
      const state = area(ctx, ...owners);
      const recipient = state.reports.get(input.itemId)?.matchRecipient;
      allow(!recipient || (actor.role === 'employee' && actor.principal === recipient));
      allow(options.matchedItem?.(actor, input.itemId, recipient));
      const item = lookup(state.reports, input.itemId);
      allow(matching.active(actor, item));
      check(item.record.state === 'HELD' && ![...state.claims.values()].some(c =>
        c.record.itemId === input.itemId && c.record.state === 'VERIFIED'));
      if (input.evidenceRef) allow(options.evidence?.(actor, {
        purpose: 'OWNERSHIP', recordId: input.itemId, reference: input.evidenceRef, claimantId: actor.principal,
      }));
      const record: Filing['record'] = { ...input, id: randomUUID(), version: 1, state: 'SUBMITTED', updatedAt: instant() };
      const visit = guest && openedVisit(actor, guest, record.updatedAt);
      reserve(actor, 'claim', actor.principal, input.itemId);
      state.claims.set(record.id, { record, claimant: actor.principal, ...(visit ? { visit } : {}) });
      return committed(state, ctx, claimSummary(record));
    },
    async listItemClaims(input, ctx) {
      const guest = ctx.authority.role === 'visitor' ? await visitorGrant(ctx.authority) : undefined;
      allow(!guest || guest.kind === 'ACTIVE');
      const state = area(ctx, ...owners, ...desk);
      const claims = [...state.claims.values()]
        .filter(c => desk.includes(ctx.authority.role) || (guest ? sameVisit(c, guest) :
          !c.visit && state.filedBy(ctx.authority, 'createItemClaim', c.record.id, c.claimant) &&
            matching.active(ctx.authority, lookup(state.reports, c.record.itemId))))
        .map(c => claimSummary(c.record));
      const result = page(ctx, input, claims, state.generation);
      return { claims: result.rows, nextCursor: result.nextCursor };
    },
    async getItemClaim({ id }, ctx) {
      const actor = ctx.authority;
      const guest = actor.role === 'visitor' ? await visitorGrant(actor) : undefined;
      allow(guest?.kind !== 'CLAIM' || guest.claimId === id);
      const state = area(ctx, ...owners, ...desk);
      const filing = lookup(state.claims, id);
      if (guest?.kind === 'CLAIM') {
        const item = state.reports.get(filing.record.itemId);
        const live = () => allow(filing.record.version === guest.version &&
          !!openGuestClaim(filing, item?.record, guest, id, now()));
        live();
        db?.beforeCommit(async () => live());
        // The existing detail schema requires a non-empty ownership field.
        // No private text or evidence reference survives a status-only read.
        return { ...claimSummary(filing.record), ownership: 'Withheld' };
      }
      allow(desk.includes(actor.role) || (guest ? sameVisit(filing, guest) :
        !filing.visit && state.filedBy(actor, 'createItemClaim', id, filing.claimant) &&
          matching.active(actor, lookup(state.reports, filing.record.itemId))));
      return filing.record;
    },
    async reviewItemClaim(input, ctx) {
      const state = area(ctx, ...desk);
      const filing = lookup(state.claims, input.id);
      const actor = ctx.authority;
      allow(filing.claimant !== actor.principal);
      compare(filing.record.version, input.expectedVersion);
      check(filing.record.state === 'SUBMITTED');
      const { itemId } = filing.record;
      allow(matching.active(actor, lookup(state.reports, itemId)));
      if (input.decision === 'VERIFY') {
        check(lookup(state.reports, itemId).record.state === 'HELD'
          && ![...state.claims.values()].some(c => c.record.itemId === itemId && c.record.state === 'VERIFIED'));
      }
      allow(options.evidence?.(actor, { purpose: input.decision, recordId: input.id,
        reference: input.decisionRef, claimantId: filing.claimant }));
      if (db && input.decision === 'VERIFY') await award(db, itemId, input.id);
      filing.record = { ...filing.record, version: input.expectedVersion + 1, updatedAt: instant(),
        state: input.decision === 'VERIFY' ? 'VERIFIED' : 'DENIED' };
      filing.decision = { actor: actor.principal, ref: input.decisionRef };
      return committed(state, ctx, claimSummary(filing.record));
    },
    async recordItemReturn(input, ctx) {
      const state = area(ctx, ...desk);
      const filing = lookup(state.claims, input.id);
      const item = lookup(state.reports, filing.record.itemId);
      const actor = ctx.authority;
      allow(holds(item, actor) && actor.principal !== filing.claimant);
      allow(matching.active(actor, item));
      compare(filing.record.version, input.expectedVersion);
      compare(item.record.version, input.expectedItemVersion);
      check(item.record.state === 'HELD' && filing.record.state === 'VERIFIED');
      allow(options.evidence?.(actor, { purpose: 'RETURN', recordId: input.id,
        reference: input.receiptRef, claimantId: filing.claimant }));
      const updatedAt = instant();
      check(!businessKeys.has(JSON.stringify([actor.tenant, actor.campus, 'receipt', input.receiptRef])));
      if (db) await release(db, item.record.id, filing.record.id, input.receiptRef);
      reserve(actor, 'receipt', input.receiptRef);
      item.record = { ...item.record, state: 'RETURNED', version: input.expectedItemVersion + 1 };
      filing.record = { ...filing.record, state: 'RETURNED', version: input.expectedVersion + 1, updatedAt };
      filing.receipt = { actor: actor.principal, ref: input.receiptRef };
      return committed(state, ctx, claimSummary(filing.record));
    },
    async openHelpCase(input, ctx) {
      const state = area(ctx, ...subscribers);
      const actor = ctx.authority;
      const updatedAt = instant();
      const record: Help = { id: randomUUID(), version: 1, state: 'OPEN', subject: input.subject,
        channel: input.channel, updatedAt };
      reserve(actor, 'case', actor.principal, input.caseRef);
      state.cases.set(record.id, { record, requester: actor.principal });
      state.append(record.id, { id: randomUUID(), sender: 'REQUESTER', sequence: 1, body: input.body, sentAt: updatedAt });
      return committed(state, ctx, record);
    },
    async listHelpCases(input, ctx) {
      const state = area(ctx, ...subscribers, 'lobby-manager');
      const cases = [...state.cases.values()]
        .filter(thread => ctx.authority.role === 'lobby-manager' || thread.requester === ctx.authority.principal)
        .map(thread => thread.record);
      const result = page(ctx, input, cases, state.generation);
      return { cases: result.rows, nextCursor: result.nextCursor };
    },
    async getHelpHistory(input, ctx) {
      const state = area(ctx, ...subscribers, 'lobby-manager');
      const thread = lookup(state.cases, input.id);
      allow(ctx.authority.role === 'lobby-manager' || thread.requester === ctx.authority.principal);
      const result = page(ctx, input, state.history(thread), thread.record.version);
      return { helpCase: thread.record, messages: result.rows, nextCursor: result.nextCursor };
    },
    async replyToHelpCase(input, ctx) {
      return reply(ctx, input, input.body, false);
    },
    async resolveHelpCase(input, ctx) {
      return reply(ctx, input, input.resolution, true);
    },
    async publishShuttleTimetable(input, ctx) {
      const state = area(ctx, 'site-admin');
      allow(ctx.authority.resource === ctx.campus);
      compare(state.timetables.get(input.id)?.version ?? 0, input.expectedVersion);
      const stops = new Set(approved(ctx.authority).locations.filter(p => p.kind === 'STOP').map(p => p.id));
      const runs = new Set<string>();
      for (const run of input.runs) {
        if (runs.has(run.runId)) throw new ServiceError('INVALID_INPUT');
        runs.add(run.runId);
        let last = -Infinity;
        for (const stop of run.stops) {
          allow(stops.has(stop.locationId));
          const time = Date.parse(stop.departureAt);
          if (!(time > last)) throw new ServiceError('INVALID_INPUT');
          last = time;
        }
      }
      const timetable = { id: input.id, version: input.expectedVersion + 1,
        lineName: input.lineName, runs: input.runs, publishedAt: instant() };
      state.timetables.set(input.id, timetable);
      return committed(state, ctx, timetable);
    },
    async listShuttleTimetables(input, ctx) {
      const state = area(ctx, 'employee', 'site-admin');
      allow(ctx.authority.resource === ctx.campus);
      const result = page(ctx, input, [...state.timetables.values()], state.generation);
      return { timetables: result.rows, nextCursor: result.nextCursor };
    },
    async getWorkplaceOperation({ id }, ctx) {
      const actor = ctx.authority;
      const state = area(ctx, ...subscribers, ...desk, 'visitor', 'facilities', 'lobby-manager', 'site-admin');
      const visible = (state.outcomes.get(id) ?? []).filter(receipt => {
        if (!actor.permissions.includes(domain.name + '.' + receipt.operation)) return false;
        if (actor.role === 'facilities') return state.jobs.get(receipt.recordId)?.record.assigneeId === actor.principal;
        if (desk.includes(actor.role)) return desk.includes(receipt.role);
        if (actor.role === 'lobby-manager') return receipt.role === actor.role;
        return receipt.actor === actor.principal && receipt.role === actor.role;
      });
      const key = lookupKey(actor, id);
      if (review.has(key) || visible.length > 1) return { result: { state: 'REVIEW' } };
      if (pending.has(key)) return { result: { state: 'PENDING' } };
      if (visible.length === 0) return { result: { state: 'MISSING' } };
      const { recordId, version } = visible[0];
      return { result: { state: 'COMMITTED', recordId, version } };
    },
  } satisfies Handlers<typeof domain>;

  const runtime = defineService(domain, handlers);
  async function revalidate(call: GatewayCall, actor: Authority) {
    allow(actor.tenant === call.tenant && actor.campus === call.campus);
    await access.current(actor);
    // Claim reads check the exact member and item in their non-replayable handlers.
    if (actor.role === 'visitor' && call.operation !== 'getItemClaim' && call.operation !== 'listItemClaims') {
      allow((await visitorGrant(actor)).kind === 'ACTIVE');
    }
    if (actor.role === 'facilities' && (call.operation === 'closeRepair' || call.operation === 'updateRepairProgress')) {
      const job = areas.get(areaKey(actor))?.jobs.get(String(call.input?.id));
      if (job) allow(canSeeJob(job, actor));
    }
    // Both the local journal and durable receipt path can return a result
    // without running the handler. Recheck the original employee binding.
    if (call.operationId && ['reportWorkplaceItem', 'createItemClaim', 'reviewItemClaim', 'recordItemReturn']
      .includes(call.operation)) {
      const state = areas.get(areaKey(actor));
      const prior = state?.outcomes.get(call.operationId)?.find(r =>
        r.operation === call.operation && r.actor === actor.principal && r.role === actor.role);
      if (state && prior) {
        const report = prior.operation === 'reportWorkplaceItem';
        const id = report ? prior.recordId : lookup(state.claims, prior.recordId).record.itemId;
        const item = lookup(state.reports, id);
        if (report && item.employeeMatch && typeof call.input?.matchedLostReportId === 'string') {
          const selected = matching.select(actor, call.input.matchedLostReportId);
          allow(item.matchRecipient === selected.matchRecipient);
        }
        allow(matching.active(actor, item));
      }
    }
  }
  return {
    async checkReplay(call: GatewayCall) {
      const actor = authority.parse(call.authority);
      await revalidate(call, actor);
      const state = areas.get(areaKey(actor));
      if (!state || !state.outcomes.get(call.operationId!)?.some(r =>
        r.actor === actor.principal && r.operation === call.operation && r.role === actor.role)) {
        throw new ServiceError('UNAVAILABLE');
      }
      if (call.operation === 'acceptItemCustody' || call.operation === 'offerItemCustody') {
        allow(holds(lookup(state.reports, String(call.input.id)), actor));
      }
    },
    async dispatch(call: GatewayCall) {
      // The gateway checks the current grant before every call, including
      // journal hits. Recheck mutable visitor and assignment scope here too.
      const parsed = authority.safeParse(call?.authority);
      if (!parsed.success) return runtime.dispatch(call);
      const actor = parsed.data;
      await revalidate(call, actor);
      const request = { ...call, authority: actor };
      if (!call.operationId || !Object.hasOwn(domain.operations, call.operation)
        || domain.operations[call.operation as keyof typeof domain.operations].method !== 'POST') {
        return runtime.dispatch(request);
      }
      const key = lookupKey(actor, call.operationId);
      pending.set(key, (pending.get(key) ?? 0) + 1);
      try {
        return await runtime.dispatch(request);
      } catch (error) {
        if (error instanceof ServiceError && error.code === 'UNKNOWN_OUTCOME') review.add(key);
        throw error;
      } finally {
        const remaining = pending.get(key)! - 1;
        if (remaining) pending.set(key, remaining);
        else pending.delete(key);
      }
    },
    consume: access.consume,
    async publishWorkplaceMap(map: ApprovedMap, worker: Authority) {
      const actor = await access.worker(worker, 'publishWorkplaceMap', 'site-admin');
      return requireDependency(snapshots).publishMap(actor, map);
    },
    async publishDeliveryDesks(rows: readonly Destination[], expectedVersion: number, worker: Authority) {
      const actor = await access.worker(worker, 'publishDeliveryDesks', 'site-admin');
      return requireDependency(snapshots).publishDesks(actor, rows, expectedVersion);
    },
    // Explicit server saves only. Handover grants access to the saved version
    // in the same tower. No operator token or unsaved client state is copied.
    async saveReportDraft(input: unknown, expectedVersion: number, worker: Authority) {
      const { actor, drafts } = await draftArea(worker, 'saveReportDraft');
      const parsed = draftForm.safeParse(input);
      if (!parsed.success) throw new ServiceError('INVALID_INPUT');
      const form = parsed.data;
      checkTower(actor, form.locationId);
      if (form.photoRef) allow(options.evidence?.(actor, {
        purpose: 'ITEM_PHOTO', recordId: form.reportRef, reference: form.photoRef,
      }));
      check(!businessKeys.has(deskReportKey(actor, form.reportRef)));
      compare(drafts.get(form.reportRef)?.version ?? 0, expectedVersion);
      const saved = { form, version: expectedVersion + 1, savedBy: actor.principal, updatedAt: instant() };
      drafts.set(form.reportRef, saved);
      return { reportRef: form.reportRef, version: saved.version, updatedAt: saved.updatedAt };
    },
    async readReportDraft(reportRef: string, worker: Authority) {
      const { drafts } = await draftArea(worker, 'readReportDraft');
      if (!identifier.safeParse(reportRef).success) throw new ServiceError('INVALID_INPUT');
      return structuredClone(drafts.get(reportRef) ?? null);
    },
    async outbox(worker: Authority) {
      const actor = await access.worker(worker, 'publishRepairClosure', 'outbox-publisher');
      return structuredClone(outbox.filter(row => row.area === areaKey(actor)).map(row => row.event));
    },
    async readAudit(worker: Authority) {
      const actor = await access.worker(worker, 'readWorkplaceAudit');
      return structuredClone([...(areas.get(areaKey(actor))?.outcomes.values() ?? [])].flat());
    },
    async lookupVisitClaims(input: Boundary & {
      visitId: string; memberId: string; guestId: string; entitlementId: string;
    }, worker: Authority) {
      const request = { ...input };
      const actor = await access.worker(worker, 'lookupVisitClaims', 'visitors-and-parcels');
      allow(db?.permission === 'workplace-services.lookupVisitClaims' && sameArea(actor, request));
      const state = areas.get(areaKey(actor));
      const claimIds: string[] = [];
      if (state) for (const filing of state.claims.values()) {
        const item = state.reports.get(filing.record.itemId);
        if (openGuestClaim(filing, item?.record, { ...request, id: request.visitId }, filing.record.id, now())) {
          claimIds.push(filing.record.id);
        }
      }
      return { claimIds };
    },
    async resolveOutstandingClaim(input: OutstandingClaimRequest, worker: Authority) {
      const request = { ...input };
      const actor = await access.worker(worker, 'resolveOutstandingClaim', 'visitors-and-parcels');
      allow(!db || db.permission === 'workplace-services.resolveOutstandingClaim');
      if (request.kind !== 'CLAIM' || !sameArea(actor, request)) return undefined;
      const state = areas.get(areaKey(actor));
      const filing = state?.claims.get(request.resourceId);
      if (!state || !filing) return undefined;
      const item = state.reports.get(filing.record.itemId);
      const current = () => outstandingProof(actor, request, filing, item?.record, now());
      const proof = current();
      if (proof) db?.beforeCommit(async () => allow(current()?.version === proof.version));
      return proof;
    },
    async repairRating(requestId: string, worker: Authority) {
      const actor = await access.worker(worker, 'resolveRepairRating', 'content-and-community');
      const job = areas.get(areaKey(actor))?.jobs.get(requestId);
      if (!job || job.record.state !== 'CLOSED' || !job.record.assigneeId) return null;
      return {
        tenant: actor.tenant, campus: actor.campus, kind: 'SERVICE' as const, id: requestId,
        subjectId: requestId, evidenceId: requestId, requester: job.requester, status: job.record.state,
        recipient: job.record.assigneeId, lobbyTower: job.record.towerId,
      };
    },
  };
}

export function createPostgresService(options: WorkplaceOptions, persistence: PersistenceOptions) {
  return definePostgresService(domain, persistence, state => createService(options, state), {
    checkReplay: (instance, call) => instance.checkReplay(call),
  });
}
