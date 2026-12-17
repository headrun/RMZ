import { createHmac, randomBytes } from 'node:crypto';
import type { Authority, ErrorCode, Input, Output } from '@rmz/contracts';
import { ServiceError, type Context } from '@rmz/service-runtime';

export type Site = Pick<Authority, 'tenant' | 'campus'>;
export type Duty = Omit<Authority, 'permissions' | 'sessionId'>;
export type Partner = Site & { organiserId: string };
export type Listing = Output<'createCampusEvent'> | Output<'cancelCampusEvent'>;
export type Registration = Output<'getEventRegistration'>;
export type Sale = Output<'getOrganiserEventSales'>['items'][number];
export type Outcome = Output<'getEventOperation'>['outcome'];

export interface EventRecord extends Partner {
  eventRef: string;
  listing: Listing;
}
export interface Ticket {
  view: Registration;
  seat: number;
  owner: Duty;
  employmentId: string;
  bookedAt: string;
  receipt: Sale['receipt'];
  obligationId?: string;
  paymentVersion?: number;
  /** A short-lived, keyed replay match in the encrypted ticket only. */
  admission?: { digest: string; doorId: string; expiresAt: string };
}
export interface FundingEvidence {
  intent: Output<'getPaymentIntent'>;
  saleAt: string;
  receipt: NonNullable<Sale['receipt']>;
}
export interface PassEvidence extends Site {
  eventId: string;
  doorId: string;
  personId: string;
  validation: Output<'validateCampusPass'>;
}

// Adapters supply verified server records only. The synchronous checks run in the
// local commit section after any asynchronous reader work has completed.
export interface Options {
  now?: () => number;
  isCurrent?: (duty: Duty) => boolean;
  approveEvent?: (partner: Partner, proposal: Input<'createCampusEvent'>) => boolean;
  termsAt?: (partner: Partner, at: number) => Output<'getPartnerTerms'> | undefined;
  eligibility?: (employee: Duty, eventId: string) => { employmentId: string; holdMs: number } | undefined;
  funding?: (partner: Partner, registrationId: string, obligationId: string) => FundingEvidence | undefined;
  verifyPass?: (operator: Duty, scan: Input<'validateEventTicket'>, scanId: string) =>
    Promise<PassEvidence | undefined>;
  canReconcile?: (operator: Duty, original: Duty, eventId: string, doorId: string) => boolean;
}

export function requireThat(condition: unknown, code: ErrorCode): asserts condition {
  if (!condition) throw new ServiceError(code);
}

export function duty(a: Authority): Duty {
  const { tenant, campus, principal, role, resource, grantId, grantVersion, shiftId } = a;
  return { tenant, campus, principal, role, resource, grantId, grantVersion, shiftId };
}

export const siteKey = (s: Site, ...parts: string[]) => JSON.stringify([s.tenant, s.campus, ...parts]);
export const sameSite = (a: Site, b: Site) => a.tenant === b.tenant && a.campus === b.campus;
export const partner = (s: Site, organiserId: string): Partner =>
  ({ tenant: s.tenant, campus: s.campus, organiserId });
export const iso = (ms: number) => new Date(ms).toISOString();
export const live = (ticket: Ticket) => ticket.view.state !== 'CANCELLED' && ticket.view.state !== 'EXPIRED';

export function createPager(secret: Uint8Array = randomBytes(32)) {
  return function page<T>(context: Context, rows: T[], cursor?: string, resource?: string) {
    const snapshot = JSON.stringify([duty(context.authority), context.operation, resource, rows]);
    const sign = (offset: number) => String(offset) + '.' +
      createHmac('sha256', secret).update(snapshot).update(String(offset)).digest('hex');
    const offset = cursor ? Number(cursor.split('.')[0]) : 0;
    requireThat(!cursor || (Number.isSafeInteger(offset) && offset > 0 && sign(offset) === cursor), 'FORBIDDEN');
    return { items: rows.slice(offset, offset + 50), nextCursor: offset + 50 < rows.length ? sign(offset + 50) : undefined };
  };
}
