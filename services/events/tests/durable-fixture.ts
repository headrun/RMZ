import { randomUUID } from 'node:crypto';
import type { Authority, Input, Output } from '@rmz/contracts';
import { domain } from '@rmz/contracts/events';
import type { GatewayCall } from '@rmz/service-runtime';
import { workerPermission, type FundingEvidence, type Options } from '../src/index.ts';

export const site = { tenant: 'tenant-a', campus: 'campus-north' };
function actor(role: string, principal: string, resource: string): Authority {
  return {
    ...site, principal, role, resource, grantId: 'grant-' + principal, grantVersion: 2,
    sessionId: 'session-' + principal, permissions: role === 'events-worker'
      ? [workerPermission] : Object.values(domain.operations).map(o => o.permission),
    ...(role === 'organiser' || role === 'lobby-manager' ? { shiftId: 'shift-' + principal } : {}),
  };
}
export const owner = actor('organiser', 'staff-a', 'promoter');
export const employee = actor('employee', 'person-a', 'employment-a');
export const other = actor('employee', 'person-b', 'employment-b');
export const worker = actor('events-worker', 'processor', 'promoter');
export const foreign = actor('organiser', 'staff-b', 'festival');
export function request<K extends keyof typeof domain.operations>(
  authority: Authority, operation: K, input: Input<K>, operationId = randomUUID() as string,
): GatewayCall {
  return { domain: 'events', operation, authority, tenant: authority.tenant, campus: authority.campus,
    input, operationId, correlationId: randomUUID() };
}

export function fixtures() {
  const iso = (delta = 0) => new Date(Date.now() + delta).toISOString();
  const proposal = {
    eventRef: 'concert', title: 'Jazz night', venueId: 'hall', doorIds: ['north', 'east'],
    capacity: 1, pricePaise: 20000, salesOpenAt: iso(-60000), salesCloseAt: iso(600000),
    admissionOpensAt: iso(-30000), admissionClosesAt: iso(900000), startsAt: iso(800000), endsAt: iso(1200000),
  };
  const terms = {
    termsId: 'terms-original', version: 3, effectiveAt: iso(-3600000),
    partnerShareBps: 8000, dueBasis: 'POST_EVENT' as const, delayDays: 2,
  };
  const payments = new Map<string, FundingEvidence>();
  const scans: string[] = [];
  const settings = { personId: employee.principal, holdMs: 60000 };
  const options: Options = {
    isCurrent: a => a.grantVersion === 2,
    eligibility: a => ({ employmentId: a.resource, holdMs: settings.holdMs }),
    approveEvent: (_partner, input) => input.venueId === 'hall',
    termsAt: scope => ({
      ...terms, rulesId: 'fee-rules', partnerId: scope.organiserId, partnerKind: 'ORGANISER',
    }),
    funding: (_scope, registration) => payments.get(registration),
    verifyPass: async (_operator, input, scanId) => {
      scans.push(scanId);
      return { ...site, eventId: input.eventId, doorId: input.doorId, personId: settings.personId,
        validation: { validationId: 'v-' + scanId, purpose: 'EVENT', kind: 'EMPLOYEE', expiresAt: iso(60000), version: 1 } };
    },
  };
  function funded(reg: Output<'registerForEvent'>) {
    const obligationId = 'payment-' + reg.id;
    const data = { obligationId, sourceId: reg.id, sourceType: 'EVENT' as const };
    const payment: FundingEvidence = {
      intent: {
        ...data, version: 2, grossPaise: reg.pricePaise, discountPaise: 0, benefitPaise: 0,
        cashDuePaise: reg.pricePaise, status: 'CONFIRMED', receiptId: 'receipt-' + reg.id,
      },
      saleAt: iso(),
      receipt: {
        obligationId, cashPaise: reg.pricePaise, discountPaise: 0, benefitPaise: 0, terms,
        partnerPayablePaise: reg.pricePaise * 0.8, refundedCashPaise: 0,
        dueAt: iso(1200000 + 2 * 86400000), payoutId: null, settledAt: null,
      },
    };
    payments.set(reg.id, payment);
    const message = {
      specversion: '1.0', id: randomUUID(), type: 'funding.confirmed', subject: obligationId, time: iso(),
      tenantid: site.tenant, campusid: site.campus, source: '/services/payments-and-finance',
      correlationid: randomUUID(), causationid: randomUUID(), datacontenttype: 'application/json',
      entityversion: 2, schemaversion: '1.0.0', data,
    };
    return { message, payment };
  }
  return { proposal, options, settings, terms, funded, scans };
}
