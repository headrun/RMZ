import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { domain as access } from '@rmz/contracts/access-and-safety';
import { domain as bookings } from '@rmz/contracts/bookings';
import { domain as food } from '@rmz/contracts/food-ordering';
import type { Authority } from '@rmz/contracts/core';
import { createAuthorizer, createTokenIssuer, type GrantRecord } from '../../packages/auth-rbac/src/index.ts';
import { createPosSimulator } from '../../packages/connectors/commerce/src/index.ts';
import { createService as accessService } from '../../services/access-and-safety/src/index.ts';
import { createService as bookingService } from '../../services/bookings/src/index.ts';
import { createService as foodService } from '../../services/food-ordering/src/index.ts';
import { person } from './workload.ts';

const at = Date.parse('2027-04-20T09:00:00Z');
const now = () => at;
const asOf = new Date(at).toISOString();
const { tenant, campus } = person(0);
const scope = { tenant, campus };
const gate = 'synthetic-gate', outlet = 'synthetic-outlet', tower = 'synthetic-tower';

function createGrants() {
  const records = new Map<string, GrantRecord>();
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const realm = { issuer: 'synthetic-writer', audience: 'local-injection', now };
  const window = { kid: 'local', notBeforeMs: at, signUntilMs: at + 60_000, verifyUntilMs: at + 300_000 };
  const issue = createTokenIssuer({ ...realm, key: { ...window, privateKey } });
  const verify = createAuthorizer({
    ...realm, keys: [{ ...window, publicKey }],
    writer: async ({ grantId }) => records.get(grantId) ?? null,
  });
  function grant(principal: string, resource: string, permissions: string[], role = 'employee') {
    const authority: Authority = {
      ...scope, principal, resource, permissions, role, grantVersion: 1,
      sessionId: randomUUID(), grantId: randomUUID(), ...(role === 'guard' ? { shiftId: 'morning' } : {}),
    };
    const record: GrantRecord = {
      authority, grantActive: true, sessionActive: true, level: 3, mfaVerified: true,
      grantStartsAtMs: at, grantEndsAtMs: at + 60_000, sessionExpiresAtMs: at + 60_000,
    };
    records.set(authority.grantId, record);
    return authority;
  }
  function current(actor: Pick<Authority, 'grantId' | 'grantVersion'>) {
    const record = records.get(actor.grantId);
    return record?.grantActive === true && record.authority.grantVersion === actor.grantVersion;
  }
  function revoke(actor: Authority) {
    records.get(actor.grantId)!.grantActive = false;
  }
  function headers(actor: Authority) {
    return {
      'x-tenant-id': tenant, 'x-campus-id': campus, 'x-correlation-id': randomUUID(),
      authorization: 'Bearer ' + issue(records.get(actor.grantId)!),
    };
  }
  return { grant, headers, verify, current, revoke };
}

export async function fixture(groups: number) {
  if (!Number.isInteger(groups) || groups < 1 || groups > 4) throw new RangeError('Local smoke permits 1–4 groups');
  if (process.env.NODE_ENV !== 'test') throw new Error('Run the local fixture in a test process');
  const { grant, headers, verify, current, revoke } = createGrants();
  const employments = new Map<string, { employmentId: string; accessGrant: Authority }>();
  const guard = grant('synthetic-guard', gate, [access.operations.validateCampusPass.permission], 'guard');
  const passes = accessService({
    now, active: current,
    eligible: (subject, reader) => {
      const employee = employments.get(subject.holder);
      return !!employee && subject.tenant === tenant && subject.campus === campus &&
        subject.kind === 'EMPLOYEE' && subject.employmentId === employee.employmentId &&
        current(employee.accessGrant) && (!reader || (reader.readerId === gate && reader.purpose === 'GATE'));
    },
    sites: [{
      ...scope, teamId: 'team', rounds: [], escalationMs: 15_000, locationMaxAgeMs: 60_000,
      readers: [{ readerId: gate, principal: 'reader', purpose: 'GATE', status: 'LIVE' }],
      duties: [{ dutyId: 'duty', principal: guard.principal, shiftId: 'morning', zoneId: 'zone1' }],
    }],
    onDuty: (_, duty) => duty.principal === guard.principal && duty.shiftId === guard.shiftId,
    entitlement: actor => {
      const employee = employments.get(actor.principal);
      if (!employee || employee.accessGrant.grantId !== actor.grantId || employee.employmentId !== actor.resource) return;
      return {
        ...scope, holder: actor.principal, employmentId: employee.employmentId,
        entitlementId: 'pass-' + actor.principal, kind: 'EMPLOYEE', version: 1,
        expiresAt: new Date(at + 60_000).toISOString(),
      };
    },
    provision: () => ({
      credentialId: randomUUID(), presentationRef: randomUUID(), expiresAt: new Date(at + 60_000).toISOString(),
    }),
    verifyScan: (actor, scan) => actor.grantId === guard.grantId && scan.readerId === gate,
  });
  const slots = bookingService({
    now, checkGrant: actor => ({ active: current(actor), employmentId: employments.get(actor.principal)?.employmentId }),
    allocations: Array.from({ length: groups }, (_, i) => ({
      ...scope, resource: tower, evidenceId: 'synthetic-allocation-' + i,
      quota: 1, firstUnit: 1, capacity: 1, allocation: 'DEDICATED', blockedInLegacy: true,
      verifiedUntil: '2027-04-20T13:00:00Z',
      slot: {
        slotId: 'slot-' + i, resourceId: 'court-' + i, kind: 'COURT', label: 'Synthetic court',
        startsAt: '2027-04-20T11:00:00Z', endsAt: '2027-04-20T12:00:00Z',
        availability: 'PUBLISHED', pricePaise: 20000, version: 1,
      },
    })),
  });

  const route = {
    tenantId: tenant, campusId: campus, outletId: outlet, vendor: 'demo', interfaceVersion: '1',
    locationId: 'demo', accountId: 'demo', environment: 'SIMULATION',
  } as const;
  const sync = grant('menu-worker', outlet, [food.operations.syncOutletMenu.permission, 'food-ordering.menu'], 'food-ordering');
  const provider = createPosSimulator({
    route, seed: 'local-only', now, maxMenuAgeMs: 60_000,
    policy: { lookup: 'ORIGINAL_REFERENCE', preventsDuplicates: true, cancellation: 'STAFF_ONLY', retryLimit: 0, reviewAfterMs: 1000 },
    menu: { route, version: 1, asOf, items: [{ sku: 'meal', name: 'Test meal', pricePaise: 12000, stock: groups }] },
    authorize: async (ctx, op) => op.operation === 'menu' && ctx.authority.grantId === sync.grantId,
  });
  const orders = foodService({
    outlets: [{ route, provider, name: 'Synthetic', open: true }], clock: () => asOf, isCurrent: current,
  });

  // Only preconditions use direct dispatch. They are excluded from the sample window.
  function setup(authority: Authority) {
    return { ...scope, authority, operationId: randomUUID(), correlationId: randomUUID() };
  }
  await orders.dispatch({
    ...setup(sync), domain: food.name, operation: 'syncOutletMenu', input: { id: outlet, expectedVersion: 0 },
  });
  const batches = [];
  for (let i = 0; i < groups; i++) {
    const { principal, employmentId } = person(i);
    const holder = grant(principal, employmentId, [access.operations.issueCampusCredential.permission]);
    employments.set(principal, { employmentId, accessGrant: holder });
    const employee = grant(principal, tower, [bookings.operations.getBookingSlot.permission, bookings.operations.createBookingHold.permission]);
    const diner = grant(principal, outlet, [food.operations.quoteFoodCart.permission, food.operations.placeFoodOrder.permission]);
    const { presentationRef } = access.operations.issueCampusCredential.output.parse(await passes.dispatch({
      ...setup(holder), domain: access.name, operation: 'issueCampusCredential',
      input: { issuanceId: 'issue-' + i, medium: 'ROTATING_QR' },
    }));
    const cart = food.operations.quoteFoodCart.output.parse(await orders.dispatch({
      ...setup(diner), domain: food.name, operation: 'quoteFoodCart',
      input: { id: outlet, expectedVersion: 1, lines: [{ sku: 'meal', quantity: 1 }] },
    }));
    const slotId = 'slot-' + i;
    const bookingId = 'hold-' + i;
    batches.push({
      gateDecision: {
        url: access.operations.validateCampusPass.path, headers: headers(guard),
        payload: { readerId: gate, scanId: 'scan-' + i, presentationRef },
        valid: (value: unknown) => access.operations.validateCampusPass.output.parse(value).purpose === 'GATE',
      },
      routineRead: {
        url: bookings.operations.getBookingSlot.path.replace('{id}', slotId), headers: headers(employee),
        valid: (value: unknown) => bookings.operations.getBookingSlot.output.parse(value).slotId === slotId,
      },
      bookingSubmission: {
        url: bookings.operations.createBookingHold.path, headers: headers(employee),
        payload: { slotId, bookingId, expectedVersion: 1 },
        valid: (value: unknown) => {
          const held = bookings.operations.createBookingHold.output.parse(value);
          return held.bookingId === bookingId && held.slotId === slotId && held.state === 'HELD';
        },
      },
      orderSubmission: {
        url: food.operations.placeFoodOrder.path, headers: headers(diner),
        payload: { cartId: cart.cartId, expectedVersion: cart.version, fulfilment: { mode: 'PICKUP' } },
        valid: (value: unknown) => {
          const order = food.operations.placeFoodOrder.output.parse(value);
          return order.outletId === outlet && order.status === 'AWAITING_FUNDING' && order.grossPaise === 12000;
        },
      },
    });
  }
  return {
    batches, verify,
    revokeFirstPassGrant: () => revoke(employments.get(person(0).principal)!.accessGrant),
    domains: [access, bookings, food],
    services: { [access.name]: passes, [bookings.name]: slots, [food.name]: orders },
    resources: new Map<string, string>([[access.name, gate], [bookings.name, tower], [food.name, outlet]]),
  };
}
