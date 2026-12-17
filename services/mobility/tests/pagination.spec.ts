import { describe, expect, it } from 'vitest';
import { domain } from '@rmz/contracts/mobility';
import { defineService } from '@rmz/service-runtime';
import { evHandlers } from '../src/ev.ts';
import { Store, type Inventory } from '../src/model.ts';
import { parkingHandlers } from '../src/parking.ts';

const site = { tenant: 'headrun', campus: 'headrun-pilot', resource: 'parking-a' };
const legacy = 'ett9vLPhedts4eeEZhIMERAEZ1FfkSdwVpIh_3N-N9s';
const rows = Array.from({ length: 101 }, (_, i) => ({ id: `item-${i + 1}`, version: 1 }));
const inventory: Inventory = {
  ...site, evSlots: [], evQuota: 0,
  bays: rows.map(row => ({ ...row, level: 'B1', pool: 'FLEXIBLE' })),
  vehicles: rows.map(row => ({
    ...row, owner: 'employee', payer: 'EMPLOYEE', plateHint: 'xx11', identityHint: 'badge',
  })),
};

function context(role: 'parking' | 'employee') {
  const operation = role === 'parking' ? 'listParkingBays' : 'listMobilityVehicles';
  const authority = {
    ...site, role, principal: role, sessionId: 'session', grantId: 'grant', grantVersion: 1,
    permissions: [domain.operations[operation].permission], ...(role === 'parking' && { shiftId: 'shift' }),
  };
  return { domain: 'mobility', operation, tenant: site.tenant, campus: site.campus, authority, correlationId: 'trace' } as const;
}

function setup(seed: number, role: 'parking' | 'employee') {
  const store = new Store({ inventory: [inventory], eligible: () => true }, Buffer.alloc(32, seed));
  const service = defineService(domain, { ...parkingHandlers(store), ...evHandlers(store) });
  const request = context(role);
  return async (cursor?: string) => {
    const result = await service.dispatch({ ...request, input: cursor === undefined ? {} : { cursor } });
    const page = domain.operations[request.operation].output.parse(result);
    return { ids: ('bays' in page ? page.bays : page.vehicles).map(row => row.id), cursor: page.nextCursor };
  };
}

describe('PRD-06/09 mobility pagination', () => {
  // Fixed synthetic keys produce these original SHA-256 signatures at the 100th row.
  it.each([
    ['parking', 13, '-Ku5ygLlAq7x5rpZ9r6BliN98zW3IK2dLpkPOkDTmxI'],
    ['employee', 49, '_PgK2wmNCB5sFwskDSkMstawMnYr4tAAF0Bn7v9GRS0'],
    ['parking', 0, legacy],
  ] as const)('returns a contract-valid continuation for %s with seed %i', async (role, seed, signature) => {
    const list = setup(seed, role);
    const first = await list();
    expect(first.ids).toEqual(rows.slice(0, 100).map(row => row.id));
    expect(first.cursor).toBe(`v1.${signature}`);
    await expect(list(first.cursor)).resolves.toEqual({ ids: ['item-101'], cursor: undefined });
  });

  it('accepts an issued legacy cursor and rejects invalid versions or signatures', async () => {
    const list = setup(0, 'parking');
    await expect(list(legacy)).resolves.toEqual({ ids: ['item-101'], cursor: undefined });
    for (const cursor of ['v1.', `v2.${legacy}`, `v1.v1.${legacy}`, `v1.X${legacy.slice(1)}`, legacy.slice(1)]) {
      await expect(list(cursor)).rejects.toThrow('INVALID_INPUT');
    }
  });

  it.each([legacy, `v1.${legacy}`])('requires the original scope, operation and anchor for %s', cursor => {
    const store = new Store({}, Buffer.alloc(32));
    const ctx = context('parking');
    expect(store.page(ctx, rows, cursor).items).toEqual([rows[100]]);
    // Keep the same candidate IDs in every scope to exercise the MAC itself.
    for (const change of [
      { tenant: 'other' }, { campus: 'other' }, { resource: 'other' },
      { principal: 'other' }, { grantId: 'other' }, { role: 'valet' },
    ]) {
      const authority = { ...ctx.authority, ...change };
      const changed = { ...ctx, authority, tenant: authority.tenant, campus: authority.campus };
      expect(() => store.page(changed, rows, cursor)).toThrow('INVALID_INPUT');
    }
    expect(() => store.page({ ...ctx, operation: 'listEvSlots' }, rows, cursor)).toThrow('INVALID_INPUT');
    expect(() => store.page(ctx, rows.slice(0, 99), cursor)).toThrow('INVALID_INPUT');
  });
});
