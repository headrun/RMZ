import { operations, type OperationName } from '@rmz/contracts';
import type { ApiClient } from '../../../packages/api-clients/src/index.ts';

// Only the explicitly consented, loopback synthetic cohort receives this grant.
// Screen names are fixed. Never forward route parameters, input, rendered text,
// contact data or the source operation's receipt.
export const actions: Readonly<Record<string, readonly OperationName[]>> = {
  customer: ['createIncident', 'createServiceRequest', 'placeFoodOrder', 'confirmBooking'],
  security: ['acceptIncident', 'recordPatrolCheckpoint'], 'parking-valet': ['openParkingSession'],
  'delivery-runner': ['claimDelivery', 'pickUpDelivery'], facilities: ['updateRepairProgress'],
  'front-office': ['assignServiceRequest', 'logParcel'], admin: ['requestReportExport'],
  partner: ['createPublication', 'createCampusEvent'], tenant: ['requestReportExport'],
  visitor: ['createIncident', 'placeFoodOrder'],
};
export const release = 'synthetic-browser-1';
export function interactions(client: string, signal: AbortSignal) {
  let opened = false;
  async function send(api: ApiClient, catalogueId: string) {
    const eventId = crypto.randomUUID();
    const event = { client, release, eventId, occurredAt: new Date().toISOString(), catalogueId,
      outcome: catalogueId === 'workspace.view' ? 'VIEWED' as const : 'SUCCEEDED' as const };
    // Telemetry cannot invalidate, block or cause a repeat of the business action.
    await api.call('recordClientInteraction', event, { signal, idempotencyKey: eventId });
  }
  return (api: ApiClient, operation: OperationName) => {
    if (!Object.hasOwn(actions, client) || typeof window === 'undefined' ||
      window.location.hostname !== '127.0.0.1' || signal.aborted) return;
    if (!opened && operations[operation].method === 'GET') {
      opened = true;
      requestAnimationFrame(() => {
        if (!signal.aborted && document.visibilityState === 'visible') {
          void send(api, 'workspace.view').catch(() => undefined);
        } else opened = false;
      });
    }
    if (actions[client].includes(operation)) void send(api, 'action.' + operation).catch(() => undefined);
  };
}
