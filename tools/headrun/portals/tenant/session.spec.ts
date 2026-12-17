import { operations, type Authority } from '@rmz/contracts';
import { afterEach, expect, it, vi } from 'vitest';
import { openPilotSession } from '../../client/index.ts';
import { tenantOffers } from '../../options/commerce/benefits.ts';
import { memberVehicleId } from '../../options/operations/vehicles.ts';
import { tenantContext } from './assignment.ts';

const site = { tenant: 'headrun', campus: 'headrun-pilot' };
const verified = { level: 3, mfaVerified: true };
const admin: Authority = {
  ...site, sessionId: crypto.randomUUID(), principal: crypto.randomUUID(), grantId: crypto.randomUUID(),
  role: 'tenant-admin', resource: site.tenant, grantVersion: 1,
  permissions: [operations.getIdentitySession, operations.getEmployeeImport, operations.offboardEmployee,
    operations.getEmployeeDeparture].map(entry => entry.permission),
};
const finance = { ...admin, resource: site.campus, grantId: 'finance-grant',
  permissions: [operations.issueVoucher.permission, operations.getFinanceOperation.permission] };
const parking = { ...admin, resource: 'parking-a', grantId: 'parking-grant',
  permissions: [operations.assignParkingBay.permission, operations.listParkingBays.permission] };
const grants = [admin, finance, parking];
function employee() {
  const id = crypto.randomUUID();
  return { id, label: 'Employee ' + id.slice(0, 8).toUpperCase(), principal: crypto.randomUUID(),
    expectedVersion: 1, codeEligible: true, privateField: 'sample@example.invalid' };
}

afterEach(() => { vi.unstubAllGlobals(); });

it('projects only scoped active employment metadata and per-person allocations for a nominated administrator', () => {
  const first = employee();
  const second = employee();
  const assigned = tenantContext(admin, verified, [first, second], grants, 'headrun.com')!.assignment;
  expect(assigned.vouchers).toHaveLength(4);
  expect(assigned.vouchers[2]).toMatchObject(tenantOffers(second.principal)[0]);
  expect(assigned.people[0].vehicleId).toBe(memberVehicleId(first.principal, first.id));
  expect(assigned.people[0].vehicleId).not.toBe(assigned.people[1].vehicleId);
  expect(JSON.stringify(assigned)).not.toMatch(/example.invalid|pilot-employee|privateField/);
  const revoked = tenantContext(admin, verified, [first], [{ ...finance, sessionId: 'other' },
    { ...parking, principal: 'other' }], 'headrun.com')!;
  expect(revoked.assignment.vouchers).toEqual([]);
  expect(revoked.assignment.people[0].vehicleId).toBeUndefined();
  expect(tenantContext(admin, verified, [first], grants)).toBeUndefined();
  expect(tenantContext({ ...admin, grantId: 'legacy' }, verified, [first], grants, 'headrun.com')).toBeUndefined();
  for (const rows of [[first, first], [first, { ...second, principal: first.principal }],
    [{ ...first, label: first.privateField }], [{ ...first, principal: 'pilot-employee' }]]) {
    expect(tenantContext(admin, verified, rows, grants, 'headrun.com')).toBeUndefined();
  }
});

it('rechecks the active target at issuance, refuses the implicit tester, and retires every client on grant change', async () => {
  const person = employee();
  let roster = [person];
  let authorities = grants;
  const posts: unknown[] = [];
  const expiresAt = new Date(Date.now() + 300_000).toISOString();
  vi.stubGlobal('fetch', vi.fn(async (path: string, init: RequestInit) => {
    if (path === '/_pilot/tenant/context') return Response.json({
      portal: 'tenant', sessionId: admin.sessionId, authorities, expiresAt, mfaVerified: true,
      tenant: tenantContext(admin, verified, roster, grants, 'headrun.com'),
    }, { headers: { 'x-csrf-token': 'synthetic-token' } });
    if (path !== '/_auth/tenant/employer-code' || init.method !== 'POST') throw new Error('Wrong operation');
    posts.push(JSON.parse(String(init.body)));
    return Response.json({ ...operations.issueLoginCode.example.output, expiresAt });
  }));
  const session = await openPilotSession('tenant');
  const api = session.createClient(admin);
  try {
    const issue = session.issueEmployerCode!;
    const input = () => ({ operationId: crypto.randomUUID(), totp: '0'.repeat(8) });
    await expect(issue(input(), session.signal)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(issue({ ...input(), employmentId: person.principal }, session.signal)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const command = { ...input(), employmentId: person.id };
    const issued = await issue(command, session.signal);
    expect(issued.expiresAt).toBe(expiresAt);
    expect(posts).toEqual([command]);
    roster = [];
    expect((await session.refreshTenantAssignment!(session.signal)).assignment.people).toEqual([]);
    await expect(issue({ ...input(), employmentId: person.id }, session.signal)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(posts).toHaveLength(1);
    expect(session.signal.aborted).toBe(false);
    authorities = [{ ...admin, grantVersion: 2 }, finance, parking];
    await expect(session.refreshTenantAssignment!(session.signal)).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    expect(session.signal.aborted).toBe(true);
    expect(api.matches(admin)).toBe(false);
  } finally {
    session.close();
  }
});
