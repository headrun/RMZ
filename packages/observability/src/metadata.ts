import { types } from 'node:util';
import { id, scope, statusByCode, type ErrorCode, type Scope } from '@rmz/contracts/core';

const apps = [
  'employee', 'security', 'parking-valet', 'delivery-runner', 'facilities', 'front-office',
  'rmz-portal', 'tenant-portal', 'partner-portal', 'visitor', 'api-edge-bff',
  'identity-and-tenancy', 'notifications', 'access-and-safety', 'mobility', 'visitors-and-parcels',
  'food-ordering', 'runner-delivery', 'payments-and-finance', 'content-and-community',
  'workplace-services', 'bookings', 'events', 'reporting',
] as const;
const roles = [
  'employee', 'visitor', 'tenant-admin', 'site-admin', 'lobby-manager', 'reception', 'guard',
  'supervisor', 'valet', 'parking', 'runner', 'facilities', 'content', 'finance', 'outlet', 'organiser',
  'bootstrap', 'service',
] as const;
const securityActions = [
  'SIGN_IN', 'MFA', 'ACCESS_DENIED', 'ROLE_CHANGE', 'UNUSUAL_ACCESS', 'PRIVILEGE_ESCALATION',
  'MASS_EXPORT', 'POLICY_CHANGE', 'LOG_GAP', 'SINK_ERROR', 'DELIVERY_LAG', 'INCIDENT_DETECTED',
] as const;
const auditActions = [
  'ADMIN_CHANGE', 'OFFBOARD', 'SENSITIVE_READ', 'PERMISSION_CHANGE', 'EXPORT', 'OVERRIDE',
  'SUPPORT_ACCESS', 'CONSENT_CHANGE', 'RESTRICT', 'ERASE', 'RESTORE_CHECK', 'RETENTION_CHANGE',
] as const;
const businessActions = [
  'ORDER', 'BOOKING', 'PASS', 'PAYMENT', 'REFUND', 'TRANSFER', 'RECONCILIATION',
  'INVITATION', 'CHECKOUT', 'DELIVERY', 'REPAIR', 'PUBLICATION', 'INCIDENT', 'TICKET',
] as const;
const states = [
  'NONE', 'ACTIVE', 'REVOKED', 'DISABLED', 'REQUESTED', 'APPROVED', 'RESTRICTED', 'ERASED',
  'ACCEPTED', 'DECLINED', 'WITHDRAWN', 'PENDING', 'CREATED', 'CONFIRMED', 'HELD', 'RELEASED',
  'EXPIRED', 'CANCELLED', 'PAID', 'CAPTURED', 'REFUNDED', 'SETTLED', 'DISPUTED', 'RECONCILED',
  'INVITED', 'CHECKED_IN', 'CHECKED_OUT', 'READY', 'COLLECTED', 'DELIVERED', 'ADMITTED',
  'OPEN', 'CLOSED', 'COMPLETED', 'FAILED', 'UNKNOWN',
] as const;
const reasons = [
  'POLICY', 'USER_REQUEST', 'DUTY', 'SCOPE_MISMATCH', 'GRANT_EXPIRED', 'AUTHENTICATION',
  'CONSENT', 'RETENTION', 'LEGAL_HOLD', 'SUPPORT', 'INCIDENT', 'REVIEW', 'RECONCILIATION', 'OUTAGE',
] as const;
const outcomes = ['ALLOWED', 'DENIED', 'FAILED'] as const;
const streams = ['application', 'security', 'audit', 'business'] as const;

export type Stream = (typeof streams)[number];
export type App = (typeof apps)[number];
type State = (typeof states)[number];
type Decision = { outcome: (typeof outcomes)[number]; reason: (typeof reasons)[number] };
type Transition = { resourceId: string; before: State; after: State };
export type LogEvent = { app: App; eventId: string; requestId: string } & (
  | { stream: 'application'; category: ErrorCode | 'OK' | 'CRASH' | 'TIMEOUT'; latencyMs: number; retries: number }
  | ({ stream: 'security'; action: (typeof securityActions)[number] } & Decision)
  | ({ stream: 'audit'; action: (typeof auditActions)[number] } & Decision & Transition)
  | ({ stream: 'business'; action: (typeof businessActions)[number] } & Transition)
);

export function requireValid(valid: boolean): asserts valid {
  if (!valid) throw new Error('INVALID_LOG_METADATA');
}

/** Reject extra and non-data properties before reading any of them, including toJSON. */
export function flat(value: unknown, exact?: readonly string[]) {
  requireValid(!!value && typeof value === 'object' && !types.isProxy(value)
    && Object.getPrototypeOf(value) === Object.prototype);
  const names = Reflect.ownKeys(value);
  requireValid(names.length <= 32 && (!exact || names.length === exact.length));
  for (const name of names) {
    const slot = Object.getOwnPropertyDescriptor(value, name);
    requireValid(typeof name === 'string' && (!exact || exact.includes(name))
      && !!slot?.enumerable && 'value' in slot
      && ((typeof slot.value === 'string' && slot.value.length <= 128)
        || Number.isSafeInteger(slot.value)));
  }
}

export function checkScope(actor: Scope) {
  flat(actor, ['tenant', 'campus', 'principal', 'resource', 'role']);
  requireValid(scope.safeParse(actor).success && roles.some(role => role === actor.role));
}

export function checkRequest(app: App, requestId: string) {
  requireValid(apps.includes(app) && id.safeParse(requestId).success);
}

const base = ['stream', 'app', 'eventId', 'requestId'];
const decision = ['action', 'outcome', 'reason'];
const transition = ['resourceId', 'before', 'after'];
const fields: Record<Stream, string[]> = {
  application: [...base, 'category', 'latencyMs', 'retries'],
  security: [...base, ...decision],
  audit: [...base, ...decision, ...transition],
  business: [...base, 'action', ...transition],
};

export function checkEvent(event: LogEvent) {
  flat(event);
  requireValid(streams.includes(event.stream));
  flat(event, fields[event.stream]);
  checkRequest(event.app, event.requestId);
  requireValid(id.safeParse(event.eventId).success);
  if (event.stream === 'application') {
    requireValid(typeof event.category === 'string'
      && (Object.hasOwn(statusByCode, event.category) || ['OK', 'CRASH', 'TIMEOUT'].includes(event.category)));
    requireValid(Number.isSafeInteger(event.latencyMs) && event.latencyMs >= 0 && event.latencyMs <= 86_400_000
      && Number.isSafeInteger(event.retries) && event.retries >= 0 && event.retries <= 100);
    return;
  }
  if (event.stream !== 'business') {
    requireValid(outcomes.includes(event.outcome) && reasons.includes(event.reason));
  }
  if (event.stream !== 'security') {
    requireValid(id.safeParse(event.resourceId).success && states.includes(event.before) && states.includes(event.after));
  }
  switch (event.stream) {
    case 'security': requireValid(securityActions.includes(event.action)); break;
    case 'audit': requireValid(auditActions.includes(event.action)); break;
    case 'business': requireValid(businessActions.includes(event.action)); break;
  }
}
