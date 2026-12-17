import { operations, type Authority } from '@rmz/contracts';
import type { ApiResponse } from '../src/index.ts';

export const authority: Authority = {
  principal: 'operator-a', tenant: 'tenant-a', campus: 'campus-a',
  role: 'reception', resource: 'desk-b', sessionId: 'session-a',
  grantId: 'grant-a', grantVersion: 1, shiftId: 'shift-a',
  permissions: ['visitors-and-parcels.listExpectedVisitors', 'visitors-and-parcels.checkInVisitor'],
};
export const bootstrap = { tenant: authority.tenant, campus: authority.campus };
export const idempotencyKey = '13df22d8-edd3-4af4-ba23-551005375db1';
export const correlationId = () => 'request-1';
export const headers = { 'x-correlation-id': correlationId(), etag: '"snapshot-a"' };
export const listing = operations.listExpectedVisitors.example;
export const command = operations.checkInVisitor.example;
export const ok: ApiResponse = { status: 200, headers, body: listing.output };
export const same: ApiResponse = { status: 304, headers };
