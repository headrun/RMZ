import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import {
  commandHeaders, envelope, failure, guidance, headers, isBootstrap, isTemporaryCredential, statusByCode, version,
  type Domain, type Operation,
} from '@rmz/contracts/core';

const fieldName = /^[a-z][A-Za-z0-9]*$/;
const synthetic = commandHeaders.parse({
  'x-tenant-id': 'tenant-a', 'x-campus-id': 'campus-a',
  'x-correlation-id': 'trace-a', 'idempotency-key': 'operation-synthetic-0001',
});

function ordered<T>(record: Record<string, T>) {
  return Object.keys(record).sort().map(key => [key, record[key]] as const);
}

function schemaOf(schema: z.ZodType, label: string, target: 'draft-2020-12' | 'draft-07' = 'draft-2020-12') {
  // Each fragment must stand alone after being embedded or split into wire parameters.
  const { $schema, ...result } = z.toJSONSchema(schema, {
    target, cycles: 'throw',
    override({ zodSchema }) {
      if (zodSchema instanceof z.ZodObject && !(zodSchema.def.catchall instanceof z.ZodNever)) {
        throw new Error(`${label}: use strict objects`);
      }
    },
  });
  if (result.$defs || result.definitions) throw new Error(`${label}: cannot split local schema references`);
  return result;
}

function exampleFor(schema: z.ZodObject, value: unknown, label: string) {
  const parsed = schema.safeParse(value);
  if (!parsed.success || !isDeepStrictEqual(value, parsed.data)
    || !isDeepStrictEqual(value, JSON.parse(JSON.stringify(value)))) {
    throw new Error(`${label}: invalid JSON example`);
  }
  return parsed.data;
}

const etag = {
  description: 'Opaque validator for this authorised representation and scope.',
  schema: { type: 'string' }, example: '"snapshot-a"',
};

const responseHeaders = {
  'x-correlation-id': { schema: schemaOf(headers.shape['x-correlation-id'], 'correlation'), example: synthetic['x-correlation-id'] },
};

function headerParameters() {
  const fields = ordered(commandHeaders.shape).map(([name, field]) => [name, {
    name, in: 'header', required: true, schema: schemaOf(field, name),
    example: synthetic[name as keyof typeof synthetic],
  }] as const);
  return {
    ...Object.fromEntries(fields),
    Origin: {
      name: 'Origin', in: 'header', required: false, schema: { type: 'string', format: 'uri' },
      description: 'Required with a valid x-csrf-token for browser POST requests, including sign-in.',
    },
    'x-csrf-token': {
      name: 'x-csrf-token', in: 'header', required: false, schema: { type: 'string' },
      description: 'For browser sign-in, supply the pre-session challenge from the trusted server.',
    },
    traceparent: {
      name: 'traceparent', in: 'header', required: false, schema: { type: 'string' },
      description: 'A valid W3C version 00 trace context with non-zero trace and parent IDs.',
    },
    'If-None-Match': { name: 'If-None-Match', in: 'header', required: false, ...etag },
  };
}

function errorResponses() {
  const codes = failure.shape.code.options;
  const statuses = [...new Set(Object.values(statusByCode))].sort();
  return Object.fromEntries(statuses.map(status => {
    const group = codes.filter(code => statusByCode[code] === status);
    const error = failure.extend({ code: z.enum(group) });
    const examples = Object.fromEntries(group.map(code => {
      const [message, retry] = guidance[code];
      return [code, { value: error.parse({ code, message, retry, correlationId: synthetic['x-correlation-id'] }) }];
    }));
    return [`Error${status}`, {
      description: group.join(' / '),
      headers: {
        ...responseHeaders,
        ...(status === 429 ? { 'Retry-After': { schema: { type: 'string' }, example: '30' } } : {}),
      },
      content: { 'application/json': { schema: schemaOf(error, String(status)), examples } },
    }];
  }));
}

function pathFields(path: string) {
  if (!path.startsWith('/api/v1/')) throw new Error(`Invalid API prefix: ${path}`);
  const fields = new Set<string>();
  for (const part of path.slice('/api/v1/'.length).split('/')) {
    if (/^[a-zA-Z0-9][a-zA-Z0-9._~-]*$/.test(part)) continue;
    const variable = /^\{([a-z][A-Za-z0-9]*)\}$/.exec(part)?.[1];
    if (!variable || fields.has(variable)) throw new Error(`Invalid path: ${path}`);
    fields.add(variable);
  }
  return fields;
}

type Parameter = { $ref: string } | {
  name: string; in: 'query' | 'path'; required: boolean; schema: object; example?: unknown;
};

function operationFor(domain: string, key: string, op: Operation, errors: Record<string, unknown>) {
  if (!fieldName.test(key) || !['GET', 'POST'].includes(op.method)) throw new Error(`Invalid operation: ${key}`);
  const command = op.method === 'POST';
  const preSession = isBootstrap(domain, key, op);
  if (!preSession && (op.permission !== `${domain}.${key}` || op.permission === 'identity-and-tenancy.bootstrap')) {
    throw new Error(`Invalid permission: ${key}`);
  }

  const path = pathFields(op.path);
  const { properties = {}, required = [], ...body } = schemaOf(op.input, key);
  const output = schemaOf(op.output, key);
  for (const name of path) {
    if (!required.includes(name)) throw new Error(`${key}: missing required path field ${name}`);
  }
  if (body.type !== 'object' || output.type !== 'object') throw new Error(`${key}: expected object schemas`);
  const input = exampleFor(op.input, op.example.input, `${key} input`);
  const result = exampleFor(op.output, op.example.output, `${key} output`);
  const requestHeaders = Object.keys(command ? commandHeaders.shape : headers.shape).sort();
  requestHeaders.push('traceparent');
  const conditional = !command && !isTemporaryCredential(key);
  if (command) requestHeaders.push('Origin');
  if (conditional) requestHeaders.push('If-None-Match');
  if (preSession) requestHeaders.push('x-csrf-token');
  const parameters: Parameter[] = requestHeaders.map(name => ({ $ref: `#/components/parameters/${name}` }));
  for (const [name, schema] of ordered(properties)) {
    if (command && !path.has(name)) continue;
    if (typeof schema === 'boolean' || typeof schema.type !== 'string'
      || !['string', 'integer', 'number', 'boolean'].includes(schema.type)) {
      throw new Error(`${key}: expected scalar parameter ${name}`);
    }
    parameters.push({
      name, in: path.has(name) ? 'path' : 'query', required: required.includes(name), schema,
      ...(Object.hasOwn(input, name) ? { example: input[name] } : {}),
    });
  }
  const withoutPath = (fields: Record<string, unknown>) =>
    Object.fromEntries(ordered(fields).filter(([name]) => !path.has(name)));
  const requestBody = {
    required: true,
    content: { 'application/json': {
      schema: { ...body, properties: withoutPath(properties), required: required.filter(name => !path.has(name)) },
      example: withoutPath(input),
    } },
  };
  const validators = { ...responseHeaders, ETag: etag };
  return {
    operationId: key, tags: [domain], 'x-permission': op.permission, parameters,
    security: preSession ? [] : [
      { bearerAuth: [] },
      command ? { browserSession: [], csrfToken: [] } : { browserSession: [] },
    ],
    ...(command ? { requestBody } : {}),
    responses: {
      ...errors,
      200: {
        description: 'Success',
        headers: conditional ? validators : responseHeaders,
        content: { 'application/json': { schema: output, example: result } },
      },
      ...(conditional ? { 304: { description: 'Unchanged after fresh authorisation.', headers: validators } } : {}),
    },
  };
}

function http(domains: readonly Domain[]) {
  const paths: Record<string, Record<string, ReturnType<typeof operationFor>>> = {};
  const templates = new Map<string, string>();
  const keys = new Set<string>();
  const responses = errorResponses();
  const errors = Object.fromEntries(Object.keys(responses).map(name =>
    [name.slice('Error'.length), { $ref: `#/components/responses/${name}` }]));
  for (const domain of domains) {
    for (const [key, op] of ordered(domain.operations)) {
      if (keys.has(key)) throw new Error(`Duplicate operation: ${key}`);
      keys.add(key);
      const template = op.path.replace(/\{[^}]+\}/g, '{}');
      const existing = templates.get(template);
      const method = op.method.toLowerCase();
      if (existing && (existing !== op.path || paths[existing][method])) {
        throw new Error(`Conflicting route: ${op.method} ${op.path}`);
      }
      const operation = operationFor(domain.name, key, op, errors);
      templates.set(template, op.path);
      (paths[op.path] ??= {})[method] = operation;
    }
  }
  return {
    openapi: '3.1.0', info: { title: 'RMZ Campus API', version }, paths,
    components: {
      securitySchemes: {
        bearerAuth: { type: 'http', scheme: 'bearer' },
        browserSession: { type: 'apiKey', in: 'cookie', name: '__Host-rmz-session' },
        csrfToken: { type: 'apiKey', in: 'header', name: 'x-csrf-token' },
      },
      parameters: headerParameters(), responses,
    },
  };
}

const sampleTime = '2026-12-16T00:00:00Z';

// Relate the example's entity version to the same record as the producer's sample data.
// Admission deliberately keeps the registration ID out of the data object.
const sampleSubjectField: Record<string, string> = {
  'identity.grant.revoked': 'grantId', 'identity.employee.offboarded': 'employmentId',
  'visitor.arrival-confirmed': 'memberId', 'parking.exit-authorised': 'sessionId',
  'payment.captured': 'captureId', 'funding.confirmed': 'obligationId', 'funding.reversed': 'obligationId',
  'order.ready': 'orderId', 'delivery.completed': 'deliveryId', 'booking.confirmed': 'bookingId',
  'incident.created': 'incidentId', 'content.withdrawn': 'publicationId', 'repair.closed': 'requestId',
};

function eventExamples(data: z.ZodObject, name: string) {
  const explicit = data.meta()?.examples;
  if (explicit !== undefined) {
    if (!Array.isArray(explicit) || !explicit.length) throw new Error(`${name}: missing event examples`);
    return explicit;
  }
  // The baseline events contain only flat scalars. Complex payloads need producer examples.
  const { properties = {}, required = [] } = schemaOf(data, name);
  return [Object.fromEntries(required.map(field => {
    const property = properties[field];
    if (typeof property === 'boolean') throw new Error(`${name}: provide an event example`);
    const value = property.const ?? property.enum?.[0]
      ?? (property.format === 'date-time' ? sampleTime : property.type === 'string' ? `${field}-a`
        : property.type === 'boolean' ? true : 1);
    return [field, value];
  }))];
}

function channelFor(producer: string, name: string, data: z.ZodObject, consumers: string[]) {
  if (!(data instanceof z.ZodObject)) throw new Error(`${name}: expected an object payload`);
  const event = envelope.extend({ type: z.literal(name), data });
  const schema = schemaOf(event, name, 'draft-07');
  const examples = eventExamples(data, name).map((value, i) => {
    const sample = exampleFor(data, value, name);
    const subject = sample[sampleSubjectField[name]] ?? (name === 'ticket.admitted' ? 'registration-a' : 'entity-a');
    const payload = event.parse({
      specversion: '1.0', id: `event-${name}-${i}`, source: `/services/${producer}`, type: name,
      subject, time: sampleTime, datacontenttype: 'application/json',
      tenantid: synthetic['x-tenant-id'], campusid: synthetic['x-campus-id'],
      entityversion: 1, correlationid: synthetic['x-correlation-id'],
      causationid: synthetic['idempotency-key'], schemaversion: version, data: sample,
    });
    return { payload };
  });
  return {
    address: name, 'x-producer': producer, 'x-consumers': consumers,
    messages: { event: {
      name, contentType: 'application/cloudevents+json',
      correlationId: { location: '$message.payload#/correlationid' },
      payload: { schemaFormat: 'application/schema+json;version=draft-07', schema },
      examples,
    } },
  };
}

function events(domains: readonly Domain[]) {
  const channels: Record<string, ReturnType<typeof channelFor>> = {};
  const operations: Record<string, object> = {};
  function register(owner: string, action: 'send' | 'receive', name: string) {
    operations[`${owner}.${action}.${name}`] = {
      action, 'x-domain': owner, channel: { $ref: `#/channels/${name}` },
      messages: [{ $ref: `#/channels/${name}/messages/event` }],
    };
  }
  for (const domain of domains) {
    for (const [name, payload] of ordered(domain.emits)) {
      if (!/^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+$/.test(name) || /\.v\d+$/.test(name)) {
        throw new Error(`Invalid event type: ${name}`);
      }
      if (Object.hasOwn(channels, name)) throw new Error(`Duplicate event producer: ${name}`);
      channels[name] = channelFor(domain.name, name, payload, []);
      register(domain.name, 'send', name);
    }
  }
  for (const domain of domains) {
    for (const name of [...domain.consumes].sort()) {
      if (!Object.hasOwn(channels, name)) throw new Error(`${domain.name}: missing producer for ${name}`);
      const subscribers = channels[name]['x-consumers'];
      if (subscribers.includes(domain.name)) throw new Error(`${domain.name}: duplicate subscription to ${name}`);
      subscribers.push(domain.name);
      register(domain.name, 'receive', name);
    }
  }
  return { asyncapi: '3.0.0', info: { title: 'RMZ Campus events', version }, channels, operations };
}

/** A closed set of domains, with no filesystem access or dependency on registry order. */
export function generate(domains: readonly Domain[]) {
  if (!domains.length) throw new Error('No domains supplied');
  const names = new Set<string>();
  for (const { name } of domains) {
    if (!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(name)) throw new Error(`Invalid domain: ${name}`);
    if (names.has(name)) throw new Error(`Duplicate domain: ${name}`);
    names.add(name);
  }
  const sorted = [...domains].sort((a, b) => a.name === b.name ? 0 : a.name < b.name ? -1 : 1);
  return { openapi: http(sorted), asyncapi: events(sorted) };
}
