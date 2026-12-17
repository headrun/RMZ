import assert from 'node:assert/strict';
import { test } from 'node:test';
import { domains, operations, type Domain } from '@rmz/contracts';
import { generate } from './generate.ts';

const { openapi, asyncapi } = generate(domains);

test('every registered request can be reassembled from its generated transport example', () => {
  const seen = new Set<string>();
  for (const [name, contract] of Object.entries(operations)) {
    const endpoint = openapi.paths[contract.path][contract.method.toLowerCase()];
    assert.equal(endpoint.operationId, name);
    assert.equal(endpoint['x-permission'], contract.permission);
    assert.equal(endpoint.security.length === 0, ['requestOtp', 'verifySignIn'].includes(name));
    const input = { ...endpoint.requestBody?.content['application/json'].example };
    for (const param of endpoint.parameters) {
      if ('$ref' in param) {
        const prefix = '#/components/parameters/';
        assert.ok(param.$ref.startsWith(prefix));
        assert.ok(Object.hasOwn(openapi.components.parameters, param.$ref.slice(prefix.length)));
      } else if ('example' in param) {
        assert.ok(!Object.hasOwn(input, param.name));
        input[param.name] = param.example;
      } else {
        assert.ok(!param.required);
      }
    }
    assert.deepEqual(contract.input.parse(input), contract.example.input, name);
    const reply = endpoint.responses[200].content['application/json'].example;
    assert.deepEqual(contract.output.parse(reply), contract.example.output, name);
    seen.add(name);
  }
  assert.equal(seen.size, Object.values(openapi.paths).flatMap(item => Object.keys(item)).length);
});

// Independent expectations from MASTER_PLAN §5.2 and the service teams' cleanup scopes.
// No payload schema is repeated here. Updating the routing baseline requires owner review.
const identity = 'identity-and-tenancy';
const visitors = 'visitors-and-parcels';
const safety = 'access-and-safety';
const finance = 'payments-and-finance';
const food = 'food-ordering';
const delivery = 'runner-delivery';
const content = 'content-and-community';
const workplace = 'workplace-services';
const funding = [food, 'mobility', 'bookings', 'events'];
const revocation = [...funding, 'notifications', visitors, safety, delivery, content, workplace];
const expected: Record<string, [string, string[]]> = {
  'identity.grant.revoked': [identity, revocation],
  'identity.employee.offboarded': [identity, [...revocation, finance]],
  'visitor.arrival-confirmed': [visitors, ['notifications', 'reporting']],
  'parking.exit-authorised': ['mobility', [finance, 'reporting']],
  'payment.captured': [finance, [finance]],
  'funding.confirmed': [finance, funding],
  'funding.reversed': [finance, [...funding, 'reporting']],
  'order.ready': [food, [delivery, 'notifications']],
  'delivery.completed': [delivery, [food, finance, 'reporting']],
  'booking.confirmed': ['bookings', [finance, 'notifications', 'reporting']],
  'ticket.admitted': ['events', ['reporting']],
  'incident.created': [safety, ['notifications']],
  'content.withdrawn': [content, ['reporting']],
  'repair.closed': [workplace, ['notifications', content]],
};

test('the complete event graph has the agreed publisher and receivers for each family', () => {
  const owners = new Map<string, Domain>(domains.map(d => [d.name, d]));
  assert.deepEqual(Object.keys(asyncapi.channels).sort(), Object.keys(expected).sort());
  const ids = new Set<string>();
  let operations = 0;
  for (const [name, [source, subscribers]] of Object.entries(expected)) {
    const channel = asyncapi.channels[name];
    assert.equal(channel['x-producer'], source, name);
    assert.deepEqual(channel['x-consumers'], [...subscribers].sort(), name);
    for (const [owner, action] of [[source, 'send'], ...subscribers.map(d => [d, 'receive'])]) {
      assert.deepEqual(asyncapi.operations[`${owner}.${action}.${name}`], {
        action, 'x-domain': owner, channel: { $ref: `#/channels/${name}` },
        messages: [{ $ref: `#/channels/${name}/messages/event` }],
      });
      operations++;
    }
    const examples = channel.messages.event.examples;
    assert.ok(examples.length);
    for (const { payload } of examples) {
      assert.ok(owners.get(source)?.emits[name].safeParse(payload.data).success, name);
      assert.equal(payload.type, name);
      assert.equal(payload.source, `/services/${source}`);
      if (name === 'visitor.arrival-confirmed') assert.equal(payload.subject, payload.data.memberId);
      if (name === 'delivery.completed') assert.equal(payload.subject, payload.data.deliveryId);
      if (name === 'content.withdrawn') assert.equal(payload.subject, payload.data.publicationId);
      if (name === 'repair.closed') assert.equal(payload.subject, payload.data.requestId);
      assert.ok(!ids.has(payload.id));
      ids.add(payload.id);
    }
  }
  assert.equal(Object.keys(asyncapi.operations).length, operations);
});
