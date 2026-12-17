import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { authority, commandHeaders, domains, failure, headers, isTemporaryCredential, operations, statusByCode, version } from '@rmz/contracts';
import { generate } from '../../specs/interop/generate.ts';
import { journeyOperations, journeyRevisions } from './experience.ts';
import { outletReads } from './outlet-reads.ts';
import { baseline } from './v1.ts';

function fingerprint(value: unknown) {
  const canonical = JSON.stringify(value, (_key, node: unknown) => {
    if (!node || typeof node !== 'object' || Array.isArray(node)) return node;
    const fields = node as Record<string, unknown>;
    return Object.fromEntries(Object.keys(node).sort().map(key => [key, fields[key]]));
  });
  return createHash('sha256').update(canonical).digest('hex');
}

// Verify the new schemas in full before projecting their individually reviewed
// optional fields out of the independent, immutable v1 fingerprint comparison.
const original = (key: string) => !Object.hasOwn(outletReads, key) && !Object.hasOwn(journeyOperations, key);

function legacySchema(key: string, schema: object) {
  const change = journeyRevisions[key];
  if (!change) return schema;
  expect(fingerprint(schema), key).toBe(change.fingerprint);
  const legacy = structuredClone(schema);
  for (const field of change.fields) {
    const segments = field.split('.');
    const name = segments.pop()!;
    expect(segments.pop()).toBe('properties');
    let parent = legacy as Record<string, unknown>;
    for (const segment of segments) parent = parent[segment] as Record<string, unknown>;
    expect((parent.required ?? []) as string[]).not.toContain(name);
    const properties = parent.properties as Record<string, unknown>;
    expect(Object.hasOwn(properties, name)).toBe(true);
    delete properties[name];
  }
  return legacy;
}

it('pins all 210 original v1 routes and their shared and per-domain schemas independently of regeneration', () => {
  expect(version).toBe(baseline.version);
  const routes = Object.keys(operations).filter(original).sort().map(key => {
    const op = operations[key as keyof typeof operations];
    return [key, op.method, op.path, op.permission];
  });
  expect(routes).toHaveLength(210);
  expect(routes.filter(([, method]) => method === 'GET')).toHaveLength(baseline.reads);
  expect(routes.filter(([, method]) => method === 'POST')).toHaveLength(baseline.commands);
  expect(fingerprint(routes)).toBe(baseline.routes);
  const core = [headers, commandHeaders, failure, authority].map(schema => schema.toJSONSchema());
  expect(fingerprint([...core, statusByCode])).toBe(baseline.core);
  const schemas = Object.fromEntries(domains.map(domain => [domain.name, fingerprint(Object.fromEntries(
    Object.entries(domain.operations).filter(([key]) => original(key))
      .map(([key, op]) => [key, [legacySchema(key + ' input', op.input.toJSONSchema()), legacySchema(key + ' output', op.output.toJSONSchema())]]),
  ))]));
  expect(schemas).toStrictEqual(baseline.schemas);
});

it('pins the owner, permission, route and both JSON schemas for two outlet reads and fourteen additional journey operations', () => {
  const additions = domains.flatMap(domain => Object.entries(domain.operations)
    .filter(([key]) => !original(key))
    .map(([key, op]) => [key, {
      owner: domain.name, method: op.method, path: op.path, permission: op.permission,
      input: fingerprint(op.input.toJSONSchema()), output: fingerprint(op.output.toJSONSchema()),
    }] as const));
  expect(additions).toHaveLength(16);
  expect(Object.fromEntries(additions)).toStrictEqual({ ...outletReads, ...journeyOperations });
  expect(Object.keys(operations)).toHaveLength(226);
});

it('preserves the full pre-match intake schema and permits only a report reference for matching', () => {
  const { input, example } = operations.reportWorkplaceItem;
  // Preserve the previously released schema including the optional photo.
  const previous = input.omit({ matchedLostReportId: true });
  expect(fingerprint(previous.toJSONSchema())).toBe('18520f60fe2dd95fff263e45834e0a260dd7494fc719db4ac4e7070238c3273e');
  const prior = { ...example.input, photoRef: 'property-photo-1' };
  expect(input.parse(prior)).toStrictEqual(previous.parse(prior));
  const linked = { ...prior, matchedLostReportId: 'lost-1' };
  expect(input.parse(linked)).toStrictEqual(linked);
  expect(previous.safeParse(linked).success).toBe(false);
  expect(input.safeParse({ ...linked, matchRecipient: 'unverified' }).success).toBe(false);
  expect(input.safeParse({ ...linked, matchedLostReportId: '' }).success).toBe(false);
});

it('rejects invalid stock pages and undeclared consumer or item fields', () => {
  const { input, output } = operations.getOutletStock;
  const request = { id: 'outlet-17', cursor: 'page-3' };
  const item = { sku: 'item-7', name: 'Tea', pricePaise: 1250, stock: 0 };
  const page = { outletId: request.id, version: 8, asOf: '2026-12-01T12:00:00Z',
    items: [item], nextCursor: 'page-4' };
  expect(input.parse(request)).toStrictEqual(request);
  expect(output.parse(page)).toStrictEqual(page);
  for (const bad of [{}, { id: 'a/b' }, { ...request, cursor: '' }, { ...request, tenant: 'another' }]) {
    expect(input.safeParse(bad).success).toBe(false);
  }
  for (const invalid of [{ stock: -1 }, { stock: 1.5 }, { pricePaise: -1 }, { costPaise: 100 }]) {
    expect(output.safeParse({ ...page, items: [{ ...item, ...invalid }] }).success).toBe(false);
  }
  expect(output.safeParse({ ...page, items: Array(101).fill(item) }).success).toBe(false);
});

it('rejects malformed benefit snapshots, partial totals and extra identity fields', () => {
  const { input, output } = operations.getOutletBenefits;
  const request = { id: 'outlet-17', day: '2026-12-01', snapshotVersion: 8 };
  const totals = { outletId: request.id, day: request.day, version: 8, asOf: '2026-12-01T12:00:00Z',
    discountPaise: 0, voucherRedemptions: 1, voucherPaise: 250, pointsRedeemed: 5, pointsValuePaise: 50 };
  expect(input.parse(request)).toStrictEqual(request);
  expect(output.parse(totals)).toStrictEqual(totals);
  for (const invalid of [{ id: '' }, { day: '2026-02-29' }, { snapshotVersion: undefined },
    { snapshotVersion: -1 }, { snapshotVersion: '8' }, { principal: 'another' }]) {
    expect(input.safeParse({ ...request, ...invalid }).success).toBe(false);
  }
  for (const invalid of [{ voucherPaise: undefined }, { pointsValuePaise: -1 }, { discountPaise: 2.5 },
    { pointsRedeemed: -1 }, { voucherRedemptions: 0.5 }, { employeeId: 'private' }]) {
    expect(output.safeParse({ ...totals, ...invalid }).success).toBe(false);
  }
});

it('regenerates both published specifications and matches each method, path, owner and permission', () => {
  const { openapi, asyncapi } = generate(domains);
  for (const [name, spec] of Object.entries({ openapi, asyncapi })) {
    const url = new URL('../../specs/generated/' + name + '.json', import.meta.url);
    expect(readFileSync(url, 'utf8') === JSON.stringify(spec, null, 2) + '\n', name + ' drift').toBe(true);
  }
  const names: string[] = [];
  for (const domain of domains) {
    for (const [name, op] of Object.entries(domain.operations)) {
      names.push(name);
      const route = openapi.paths[op.path][op.method.toLowerCase()];
      expect(route).toMatchObject({ operationId: name, tags: [domain.name], 'x-permission': op.permission });
      const command = op.method === 'POST';
      const bootstrap = name === 'requestOtp' || name === 'verifySignIn';
      expect(route.security, name).toEqual(bootstrap ? [] : [
        { bearerAuth: [] }, command ? { browserSession: [], csrfToken: [] } : { browserSession: [] },
      ]);
      const refs = route.parameters.flatMap(field => '$ref' in field ? [field.$ref] : []);
      expect(refs.includes('#/components/parameters/idempotency-key'), name).toBe(command);
      const conditional = !command && !isTemporaryCredential(name);
      expect(refs.includes('#/components/parameters/If-None-Match'), name).toBe(conditional);
      expect(Object.hasOwn(route.responses[200].headers, 'ETag'), name).toBe(conditional);
      expect(Object.hasOwn(route.responses, '304'), name).toBe(conditional);
      expect(!!route.requestBody, name).toBe(command);
      expect(operations[name as keyof typeof operations]).toBe(op);
    }
  }
  expect(names.sort()).toEqual(Object.keys(operations).sort());
});
