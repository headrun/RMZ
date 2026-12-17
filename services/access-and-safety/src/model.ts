import { createHash, createHmac, randomBytes } from 'node:crypto';
import { domain } from '@rmz/contracts/access-and-safety';
import type { Authority, ErrorCode } from '@rmz/contracts/core';
import { ServiceError, type Context, type DurableContext } from '@rmz/service-runtime';

export type Key = keyof typeof domain.operations;
export type Input<K extends Key> = ReturnType<(typeof domain.operations)[K]['input']['parse']>;
export type Output<K extends Key> = ReturnType<(typeof domain.operations)[K]['output']['parse']>;
export type Scope = Pick<Authority, 'tenant' | 'campus'>;
export interface Reader {
  readerId: string;
  principal: string;
  purpose: Output<'validateCampusPass'>['purpose'];
  status: 'LIVE' | 'OFFLINE' | 'UNKNOWN';
}
export interface Duty {
  dutyId: string;
  principal: string;
  shiftId: string;
  zoneId: string;
}
export function dutyBinding(duty: Duty) {
  return key(duty.dutyId, duty.principal, duty.shiftId);
}
export interface Round {
  roundId: string;
  dutyId: string;
  startsAt: string;
  dueAt: string;
  checkpointIds: string[];
}
export interface Entitlement extends Scope {
  holder: string;
  kind: Output<'validateCampusPass'>['kind'];
  entitlementId: string;
  employmentId?: string;
  memberId?: string;
  version: number;
  expiresAt: string;
}
export interface Site extends Scope {
  teamId: string;
  readers: Reader[];
  duties: Duty[];
  rounds: Round[];
  escalationMs: number;
  locationMaxAgeMs: number;
}
export type Recipient = Scope & { principal: string; cohort: Output<'getEmergencyBroadcast'>['cohorts'][number]['cohort'] };
export interface Campaign extends Input<'createEmergencyBroadcast'> {
  message: string;
  expiresAt: string;
  recipients: Recipient[];
}
export interface Options {
  sites?: Site[];
  now?: () => number;
  // Synchronous writer checks or local, side-effect-free projections. Remote work belongs to workers.
  active?: (actor: Authority, operation: string) => boolean;
  onDuty?: (scope: Scope, duty: Duty) => boolean;
  entitlement?: (actor: Authority) => Entitlement | undefined;
  eligible?: (subject: Entitlement, reader?: Reader) => boolean;
  provision?: (actor: Authority, subject: Entitlement, request: Input<'issueCampusCredential'> & { passId: string }) =>
    Pick<Output<'issueCampusCredential'>, 'credentialId' | 'presentationRef' | 'expiresAt'>;
  vehiclePresentation?: (actor: Authority, scan: Input<'validateCampusPass'>) => Entitlement | undefined;
  verifyScan?: (actor: Authority, scan: Input<'validateCampusPass'>) => boolean;
  /** Optional server-local reader integration for a gate operator's own validation. */
  passageReader?: (operator: Authority, input: Input<'confirmCampusPassage'>) => Authority | undefined;
  passage?: (actor: Authority, input: Input<'confirmCampusPassage'>) =>
    Pick<Output<'confirmCampusPassage'>, 'occurredAt' | 'direction'> | undefined;
  verifyCheckpoint?: (actor: Authority, input: Input<'recordPatrolCheckpoint'>) => boolean;
  campaign?: (actor: Authority, input: Input<'createEmergencyBroadcast'>) => Campaign | undefined;
  successor?: (actor: Authority, original: Pick<Authority, 'principal' | 'shiftId' | 'resource'>, operation: string) => boolean;
}
export function ensure(condition: unknown, code: ErrorCode = 'FORBIDDEN'): asserts condition {
  if (!condition) throw new ServiceError(code);
}
export function key(...parts: unknown[]) {
  return JSON.stringify(parts);
}
export function digest(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}
export function sameScope(left: Scope, right: Scope) {
  return left.tenant === right.tenant && left.campus === right.campus;
}
export function owner(actor: Authority) {
  return key(actor.role, actor.principal, actor.resource);
}
export function date(ms: number) { return new Date(ms).toISOString(); }
export function istDay(ms: number) { return date(ms + 330 * 60_000).slice(0, 10); }
export function checkVersion(current: number, expected: number) {
  ensure(current === expected, 'VERSION_CONFLICT');
}
export function live(options: Options, actor: Authority, operation: string) {
  ensure(options.active, 'UNAVAILABLE');
  ensure(actor.permissions.includes(domain.name + '.' + operation));
  let allowed;
  try { allowed = options.active(structuredClone(actor), operation); }
  catch { throw new ServiceError('UNAVAILABLE'); }
  ensure(allowed === true);
  if (!['visitor', 'employee', 'site-admin', 'access-reader'].includes(actor.role)) ensure(actor.shiftId);
}

export class Partition {
  readonly now: () => number;
  readonly scope: Scope;
  private readonly cursorKey: Buffer;
  constructor(readonly site: Site, readonly options: Options, readonly state?: DurableContext) {
    this.cursorKey = state?.secret('accessCursor') ?? randomBytes(32);
    this.scope = { tenant: site.tenant, campus: site.campus };
    this.now = options.now ?? Date.now;
    ensure(site.escalationMs > 0 && site.locationMaxAgeMs > 0, 'INVALID_INPUT');
    for (const ids of [site.readers.map(r => r.readerId), site.duties.map(d => d.dutyId), site.rounds.map(r => r.roundId)]) {
      ensure(new Set(ids).size === ids.length, 'INVALID_INPUT');
    }
  }
  map<V>(name: string): Map<string, V> { return this.state?.map<string, V>(name) ?? new Map(); }
  list<V>(name: string): V[] { return this.state?.list<V>(name) ?? []; }
  set(name: string): Set<string> { return this.state?.set<string>(name) ?? new Set(); }
  activeDuties() {
    return this.site.duties.filter(d => this.options.onDuty?.(this.scope, d) === true);
  }
  owns(actor: Authority, subject: Entitlement) {
    if (!sameScope(actor, subject) || subject.holder !== actor.principal) return false;
    if (actor.role === 'employee') return subject.kind === 'EMPLOYEE' && subject.employmentId === actor.resource;
    return actor.role === 'visitor' && subject.kind === 'VISITOR'
      && (actor.resource === actor.principal || actor.resource === subject.memberId);
  }
  self(actor: Authority) {
    if (actor.role !== 'employee' && actor.role !== 'visitor') return false;
    if (actor.role === 'visitor' && actor.principal === actor.resource) return true;
    ensure(this.options.entitlement, 'UNAVAILABLE');
    const subject = this.options.entitlement(actor);
    return !!subject && this.owns(actor, subject) && Date.parse(subject.expiresAt) > this.now();
  }
  guard(actor: Authority) {
    ensure(actor.role === 'guard' && actor.resource === this.site.teamId);
    const duty = this.activeDuties().find(d => d.principal === actor.principal && d.shiftId === actor.shiftId);
    ensure(duty);
    return duty;
  }
  supervisor(actor: Authority) {
    return actor.role === 'supervisor' && actor.resource === this.site.teamId && !!actor.shiftId;
  }
  page<T>(items: T[], context: Context, input: { cursor?: string; limit?: number }, filter = '') {
    const { principal, role, resource, grantId, grantVersion, shiftId } = context.authority;
    const cursorFor = (offset: number) => offset + '.' + createHmac('sha256', this.cursorKey)
      .update(key(principal, role, resource, grantId, grantVersion, shiftId, context.operation, filter, offset)).digest('base64url');
    const start = input.cursor ? Number(input.cursor.split('.')[0]) : 0;
    if (input.cursor) ensure(Number.isSafeInteger(start) && start >= 0 && input.cursor === cursorFor(start), 'INVALID_INPUT');
    const end = start + (input.limit ?? 50);
    return { items: items.slice(start, end), nextCursor: end < items.length ? cursorFor(end) : undefined };
  }
}
