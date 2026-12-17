import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import {
  commandHeaders, envelope, failure, guidance, headers, id, instant, revision, statusByCode, version,
  type Domain, type Operation,
} from '@rmz/contracts/core';
import { generate } from './generate.ts';

const event = 'visitor.arrival-confirmed';
const arrival = z.strictObject({ arrivalId: id, at: instant });
const checkIn: Operation = {
  method: 'POST', path: '/api/v1/visits/{id}/members/{memberId}', permission: 'visits.checkIn',
  input: z.strictObject({ id, memberId: id, expectedVersion: revision, note: z.string().optional() }),
  output: z.strictObject({ arrivalId: id, version: revision }),
  example: {
    input: { id: 'visit-1', memberId: 'member-1', expectedVersion: 0 },
    output: { arrivalId: 'arrival-1', version: 1 },
  },
};
const getVisit: Operation = {
  method: 'GET', path: '/api/v1/visits/{id}', permission: 'visits.getVisit',
  input: z.strictObject({ id, cursor: id.optional(), active: z.boolean(), limit: z.int().min(1).max(50) }),
  output: z.strictObject({ version: revision }),
  example: { input: { id: 'visit-1', active: false, limit: 10 }, output: { version: 1 } },
};
const visits: Domain = {
  name: 'visits', operations: { getVisit, checkIn }, emits: { [event]: arrival }, consumes: [],
};
const notifications: Domain = {
  name: 'notifications', operations: {}, emits: {}, consumes: [event],
};

function withRead(changes: Partial<Operation>) {
  return { ...visits, operations: { getVisit: { ...getVisit, ...changes } } };
}

test('serialisation is stable under registration order and does not alter domain definitions', () => {
  const domains = Object.freeze([visits, notifications]);
  const initial = JSON.stringify(generate(domains));
  const reordered = { ...visits, operations: { checkIn, getVisit } };
  assert.equal(JSON.stringify(generate([notifications, reordered])), initial);
  assert.equal(JSON.stringify(generate(domains)), initial);
  assert.deepEqual(Object.keys(visits.operations), ['getVisit', 'checkIn']);
});

test('POST splits every path variable out of the strict body and uses command headers', () => {
  const { openapi } = generate([visits]);
  assert.equal(openapi.openapi, '3.1.0');
  assert.equal(openapi.info.version, version);
  const op = openapi.paths[checkIn.path].post;
  assert.equal(op.operationId, 'checkIn');
  assert.deepEqual(op.tags, ['visits']);
  assert.equal(op['x-permission'], checkIn.permission);
  assert.deepEqual(op.security, [{ bearerAuth: [] }, { browserSession: [], csrfToken: [] }]);
  const body = op.requestBody?.content['application/json'];
  assert.ok(body);
  assert.deepEqual(body.example, { expectedVersion: 0 });
  assert.deepEqual(Object.keys(body.schema.properties), ['expectedVersion', 'note']);
  assert.deepEqual(body.schema.required, ['expectedVersion']);
  assert.equal(body.schema.additionalProperties, false);
  for (const [name, example] of [['id', 'visit-1'], ['memberId', 'member-1']]) {
    assert.ok(op.parameters.some(field => 'name' in field && field.name === name
      && field.in === 'path' && field.required && field.example === example));
  }
  const params = openapi.components.parameters;
  const wire = Object.fromEntries(Object.keys(commandHeaders.shape).map(name => {
    assert.ok(op.parameters.some(p => '$ref' in p && p.$ref === `#/components/parameters/${name}`));
    const field = Object.entries(params).find(([key]) => key === name)?.[1];
    assert.ok(field && 'required' in field && field.required && 'example' in field);
    return [name, field.example];
  }));
  assert.ok(commandHeaders.safeParse(wire).success);
  assert.equal(304 in op.responses, false);
  assert.deepEqual(op.responses[200].content['application/json'].example, checkIn.example.output);
});

test('GET encodes scalar query values without a body or replay key, and models conditional reads', () => {
  const { openapi } = generate([visits]);
  const op = openapi.paths[getVisit.path].get;
  assert.ok(!('requestBody' in op));
  for (const key of [...Object.keys(headers.shape), 'If-None-Match']) {
    assert.ok(op.parameters.some(p => '$ref' in p && p.$ref === `#/components/parameters/${key}`));
  }
  assert.doesNotMatch(JSON.stringify(op.parameters), /idempotency-key/);
  const parameters = op.parameters.filter(p => 'in' in p && p.in === 'query');
  assert.equal(parameters.length, 3);
  assert.ok(parameters.some(p => 'name' in p && p.name === 'active' && 'example' in p && p.example === false));
  assert.ok(parameters.some(p => 'name' in p && p.name === 'cursor' && 'required' in p && !p.required && !('example' in p)));
  assert.ok('ETag' in op.responses[200].headers);
  assert.ok(op.responses[304]?.headers.ETag);
  assert.ok(!('content' in op.responses[304]));
});

test('error responses resolve every shared code to its status, retry guidance and safe example', () => {
  const { openapi } = generate([visits]);
  const { responses } = openapi.paths[checkIn.path].post;
  for (const code of failure.shape.code.options) {
    const status = statusByCode[code];
    const key = `Error${status}`;
    assert.deepEqual(Reflect.get(responses, status), { $ref: `#/components/responses/${key}` });
    const error = openapi.components.responses[key].content['application/json'];
    const value = failure.parse(error.examples[code].value);
    assert.equal(value.code, code);
    assert.equal(value.retry, guidance[code][1]);
    assert.deepEqual(error.schema.properties?.code, {
      type: 'string', enum: failure.shape.code.options.filter(k => statusByCode[k] === status),
    });
  }
});

test('only the two exact pre-session identity routes can omit session authentication', () => {
  const otp: Operation = {
    ...checkIn, path: '/api/v1/auth/otp/request', permission: 'identity-and-tenancy.bootstrap',
  };
  const identity: Domain = {
    name: 'identity-and-tenancy', emits: {}, consumes: [], operations: {
      requestOtp: otp, verifySignIn: { ...otp, path: '/api/v1/auth/verify' },
    },
  };
  for (const item of Object.values(generate([identity]).openapi.paths)) assert.deepEqual(item.post.security, []);
  assert.throws(() => generate([withRead({ permission: otp.permission })]), /Invalid permission/);
  assert.throws(() => generate([{ ...identity, operations: { bootstrap: otp } }]), /Invalid permission/);
  assert.throws(() => generate([{ ...identity, operations: { requestOtp: { ...otp, path: checkIn.path } } }]), /Invalid permission/);
});

test('event send and receive share one structured CloudEvent with a validated payload example', () => {
  const { asyncapi } = generate([visits, notifications]);
  assert.equal(asyncapi.asyncapi, '3.0.0');
  assert.equal(asyncapi.info.version, version);
  const channel = asyncapi.channels[event];
  assert.equal(channel['x-producer'], visits.name);
  assert.deepEqual(channel['x-consumers'], [notifications.name]);
  const { payload, examples } = channel.messages.event;
  assert.equal(payload.schemaFormat, 'application/schema+json;version=draft-07');
  assert.deepEqual(payload.schema.properties?.type, { type: 'string', const: event });
  assert.deepEqual(payload.schema.properties?.schemaversion, { type: 'string', const: version });
  const message = envelope.parse(examples[0].payload);
  assert.ok(arrival.safeParse(message.data).success);
  assert.equal(message.type, event);
  assert.equal(message.source, '/services/visits');
  for (const [domain, action] of [['visits', 'send'], ['notifications', 'receive']]) {
    assert.deepEqual(asyncapi.operations[`${domain}.${action}.${event}`], {
      action, 'x-domain': domain, channel: { $ref: `#/channels/${event}` },
      messages: [{ $ref: `#/channels/${event}/messages/event` }],
    });
  }
});

test('complex event examples come from producer metadata, and invalid examples block generation', () => {
  const items = z.strictObject({ items: z.array(id).min(1) });
  const withExample = (value: unknown) => ({
    ...visits, emits: { [event]: items.meta({ examples: [value] }) },
  });
  const data = { items: ['item-1'] };
  const channel = generate([withExample(data)]).asyncapi.channels[event];
  assert.deepEqual(channel.messages.event.examples[0].payload.data, data);
  assert.throws(() => generate([withExample({ items: [] })]), /invalid JSON example/);
});

test('malformed paths, bodies, query parameters and example pairs fail closed', () => {
  for (const path of ['/api/v1/', '/api/v1/x/{id}/{id}', '/api/v1/x/{id', '/api/v1/x?y=1'] as const) {
    assert.throws(() => generate([withRead({ path })]), /Invalid path/);
  }
  assert.throws(() => generate([withRead({ path: '/api/v1/x/{cursor}' })]), /missing required path field/);
  assert.throws(() => generate([withRead({ path: '/api/v1/x/{other}' })]), /missing required path field/);
  assert.throws(() => generate([withRead({ input: z.object({ id }) })]), /strict objects/);
  assert.throws(() => generate([withRead({ output: z.strictObject({ at: z.date() }) })]), /Date/);
  assert.throws(() => generate([withRead({
    input: z.strictObject({ id, nested: z.array(id) }),
    example: { input: { id: 'a', nested: ['x'] }, output: getVisit.example.output },
  })]), /scalar parameter/);
  assert.throws(() => generate([withRead({
    example: { ...getVisit.example, input: { id: 'a', active: true, limit: 51 } },
  })]), /input: invalid JSON example/);
  assert.throws(() => generate([withRead({
    example: { ...getVisit.example, output: { version: 1, secret: 'synthetic' } },
  })]), /output: invalid JSON example/);
});

test('duplicate keys, routes, equivalent templates and inconsistent event declarations are rejected', () => {
  assert.throws(() => generate([]), /No domains/);
  assert.throws(() => generate([visits, visits]), /Duplicate domain/);
  assert.throws(() => generate([visits, { ...notifications, operations: { getVisit: { ...getVisit, permission: 'notifications.getVisit' } } }]), /Duplicate operation/);
  for (const path of [getVisit.path, '/api/v1/visits/{other}'] as const) {
    const readAgain = { ...getVisit, path, permission: 'visits.readAgain' };
    assert.throws(() => generate([{ ...visits, operations: { getVisit, readAgain } }]), /Conflicting route/);
  }
  assert.throws(() => generate([notifications]), /missing producer/);
  assert.throws(() => generate([visits, { ...notifications, emits: visits.emits }]), /Duplicate event producer/);
  assert.throws(() => generate([visits, { ...notifications, consumes: [event, event] }]), /duplicate subscription/);
  assert.throws(() => generate([{ ...visits, emits: { 'visit.arrived.v1': arrival } }]), /Invalid event type/);
});
