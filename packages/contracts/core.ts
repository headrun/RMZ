import { z } from 'zod';

export const version = '1.0.0';
export const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$/);
export const instant = z.iso.datetime();
export const revision = z.int().nonnegative();
export const paise = z.int().nonnegative();
export const scope = z.strictObject({
  principal: id, tenant: id, campus: id, role: id, resource: id,
});
export const authority = scope.extend({
  sessionId: id, grantId: id, grantVersion: revision, shiftId: id.optional(),
  permissions: z.array(z.string().min(1)).max(256),
});
export type Scope = z.infer<typeof scope>;
export type Authority = z.infer<typeof authority>;
export const headers = z.object({
  'x-tenant-id': id, 'x-campus-id': id, 'x-correlation-id': id,
});
export const commandHeaders = headers.extend({ 'idempotency-key': id.min(22) });
export const statusByCode = {
  INVALID_INPUT: 400, UNAUTHENTICATED: 401, FORBIDDEN: 403, NOT_FOUND: 404,
  CONFLICT: 409, VERSION_CONFLICT: 409, IDEMPOTENCY_CONFLICT: 409, EXPIRED: 410,
  RATE_LIMITED: 429, UNAVAILABLE: 503, UNKNOWN_OUTCOME: 503, INTERNAL: 500,
} as const;
export type ErrorCode = keyof typeof statusByCode;
export const failure = z.strictObject({
  code: z.enum(Object.keys(statusByCode) as [ErrorCode, ...ErrorCode[]]),
  message: z.string().min(1).max(240), correlationId: id,
  retry: z.enum(['NEVER', 'BACKOFF', 'LOOKUP']),
});
export const envelope = z.strictObject({
  specversion: z.literal('1.0'), id, source: z.string().min(1), type: z.string().min(1),
  subject: id, time: instant, datacontenttype: z.literal('application/json'),
  tenantid: id, campusid: id, entityversion: revision, correlationid: id,
  causationid: id, schemaversion: z.literal(version), data: z.unknown(),
});
export interface Operation {
  method: 'GET' | 'POST';
  path: `/api/v1/${string}`;
  permission: string;
  input: z.ZodObject;
  output: z.ZodObject;
  example: { input: unknown; output: unknown };
}
export interface Domain {
  name: string;
  operations: Record<string, Operation>;
  emits: Record<string, z.ZodObject>;
  consumes: readonly string[];
}
export const guidance: Record<ErrorCode, [string, z.infer<typeof failure>['retry']]> = {
  INVALID_INPUT: ['Check the supplied details.', 'NEVER'],
  UNAUTHENTICATED: ['Sign in again.', 'NEVER'],
  FORBIDDEN: ['Access denied.', 'NEVER'],
  NOT_FOUND: ['Resource not found.', 'NEVER'],
  CONFLICT: ['Review the current state.', 'NEVER'],
  VERSION_CONFLICT: ['Refresh before making changes.', 'NEVER'],
  IDEMPOTENCY_CONFLICT: ['This key belongs to another request.', 'NEVER'],
  EXPIRED: ['This request has expired.', 'NEVER'],
  RATE_LIMITED: ['Please wait before trying again.', 'BACKOFF'],
  UNAVAILABLE: ['Service temporarily unavailable.', 'BACKOFF'],
  UNKNOWN_OUTCOME: ['Check the original operation status.', 'LOOKUP'],
  INTERNAL: ['Unable to complete the request.', 'NEVER'],
};

export function isBootstrap(domain: string, key: string, operation: Operation): boolean {
  return domain === 'identity-and-tenancy' && operation.method === 'POST'
    && operation.permission === 'identity-and-tenancy.bootstrap'
    && ((key === 'requestOtp' && operation.path === '/api/v1/auth/otp/request')
    || (key === 'verifySignIn' && operation.path === '/api/v1/auth/verify'));
}

// Validate the caller's input at both the gateway and owning service.
export function parseInput<S extends Operation['input']>(schema: S, value: unknown) {
  if (schema.def.catchall instanceof z.ZodNever) return z.safeParse<S>(schema, value);
  const checked = schema.strict().safeParse(value);
  if (!checked.success) return checked;
  return z.safeParse<S>(schema, value);
}

// These reads disclose short-lived credentials. Never send validators or
// reuse prior responses, even inside a currently authorized query session.
export function isTemporaryCredential(operation: string): operation is
  'getFoodPickupCode' | 'getValetPin' | 'getParcelPickupCode' {
  return operation === 'getFoodPickupCode' || operation === 'getValetPin' || operation === 'getParcelPickupCode';
}
