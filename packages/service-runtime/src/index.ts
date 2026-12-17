import type { Authority, ErrorCode, Domain } from '@rmz/contracts/core';
import type { z } from 'zod';

export interface GatewayCall {
  domain: string;
  operation: string;
  tenant: string;
  campus: string;
  correlationId: string;
  traceparent?: string;
  operationId?: string;
  authority?: Authority;
  input: Record<string, unknown>;
}
export interface Context extends Omit<GatewayCall, 'input' | 'authority'> {
  authority: Authority;
}
export class ServiceError extends Error {
  constructor(readonly code: ErrorCode) { super(code); }
}
export interface Service {
  dispatch(call: GatewayCall): Promise<unknown>;
}
export type Handlers<D extends Domain> = {
  [K in keyof D['operations']]: (
    input: z.output<D['operations'][K]['input']>, context: Context
  ) => unknown | Promise<unknown>;
};
export { defineService } from './dispatch.ts';
export { buildServiceServer, type ServiceAuthorization, type ServiceServerOptions } from './server.ts';
export { lookupCommittedReceipt } from './receipt-lookup.ts';
export { committedReceipt } from './transactions.ts';
export {
  definePostgresService, type PersistenceOptions, type DurableContext, type PostgresServiceOptions,
} from './durable.ts';
