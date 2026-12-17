import { randomUUID } from 'node:crypto';
import { afterEach, beforeAll } from '@jest/globals';
import { createApiClient, type ApiRequest } from '@rmz/api-clients';
import type { Authority } from '@rmz/contracts';
import { openEmployee, type Employee } from '@rmz/employee-journeys';
import { createQuerySession } from '@rmz/query-hooks';
import { cleanup, fireEvent, screen } from '@testing-library/react-native';

import { grants, projectEmployeeSession } from '../../../../runtime/grants';

const opened: Employee[] = [];
beforeAll(() => {
  if (!globalThis.crypto?.randomUUID) Object.defineProperty(globalThis, 'crypto', { value: { randomUUID }, configurable: true });
});
afterEach(async () => {
  await cleanup();
  await Promise.all(opened.splice(0).map(employee => employee.close()));
});

export type Request = ApiRequest & { resource: string };
export const missing = Symbol('missing');
export const forbidden = Symbol('denied');
export async function employeeFor(answer: (request: Request) => unknown) {
  const session = { portal: 'customer', sessionId: randomUUID(), expiresAtMs: Date.now() + 3_600_000, mfaVerified: false };
  const actors = grants(session).map(row => row.authority);
  const primary = actors[0];
  const requests: Request[] = [];
  const pending = new Set<string>();
  function bind(authority: Authority) {
    const api = createApiClient({
      authority, correlationId: randomUUID,
      transport: async input => {
        const request = { ...input, resource: authority.resource };
        requests.push(request);
        const correlationId = input.headers['x-correlation-id'];
        const headers = { 'x-correlation-id': correlationId };
        const body = input.path === '/api/v1/auth/session' ? projectEmployeeSession(session, authority) : await answer(request);
        if (body === missing) return { status: 404, headers, body: {
          code: 'NOT_FOUND', message: 'Unknown', correlationId, retry: 'NEVER',
        } };
        return body === forbidden ? { status: 403, headers, body: {
          code: 'FORBIDDEN', message: 'Private service error', correlationId, retry: 'NEVER',
        } } : { status: 200, headers, body };
      },
    });
    return { authority, api, parentGrantId: primary.grantId, employmentId: primary.resource };
  }
  const resource = (name: string) => bind(actors.find(row => row.resource === name)!);
  const tower = resource('tower-a');
  const gate = resource('gate-a');
  const desk = resource('desk-a');
  const parking = resource('parking-a');
  const employee = await openEmployee({
    identity: bind(primary), onLock: async () => {}, newId: randomUUID, staffedHelp: 'Synthetic site',
    domains: { 'workplace-services': tower, mobility: parking, 'visitors-and-parcels': tower },
    foundDesk: desk,
    payers: { EV: parking, PARKING: parking },
    checkout: async () => {},
    actions: {
      listParcels: desk, decideParcelRelease: desk, requestParcelPickupCode: desk, getParcelPickupCode: desk,
      preapproveVehicleVisit: gate, listVehiclePreapprovals: gate, revokeVehiclePreapproval: gate,
      listShuttleTimetables: resource('headrun-pilot'),
    },
    journal: {
      ttlMs: 60_000, reserve: async ref => {
        if (pending.size) return false;
        pending.add(ref.operationId);
        return true;
      },
      settle: async ref => { pending.delete(ref.operationId); },
    },
  });
  opened.push(employee);
  const observer = (name: string) => {
    const { authority, api } = resource(name);
    const session = createQuerySession(authority, api);
    employee.signal.addEventListener('abort', session.close, { once: true });
    return session;
  };
  return { employee, pending, requests, mobilityObserver: observer('parking-a'), towerObserver: observer('tower-a'),
    campusObserver: observer('headrun-pilot') };
}

export const button = async (name: string | RegExp) => screen.findByRole('button', { name });
export const press = async (name: string | RegExp) => fireEvent.press(await button(name));
export const text = async (label: string, body: string) => fireEvent.changeText(await screen.findByLabelText(label), body);
export const close = () => {};

