import type { Scope } from '@rmz/contracts/core';

/** The six-part prefix is also the invalidation boundary. Never include a session or grant token. */
export function scopedKey<K extends string, A extends readonly unknown[]>(
  scope: Scope, operation: K, ...args: A
) {
  return [scope.principal, scope.tenant, scope.campus, scope.role, scope.resource, operation, ...args] as const;
}
