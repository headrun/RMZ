import { createContext, type ReactNode } from 'react';
import type { ApiClient } from '@rmz/api-clients';
import { operations, type Authority, type Input, type Output } from '@rmz/contracts';
import { OperationalProvider, type PendingRef, type Reconciliation, type ShiftAdapter,
  type ShiftSession } from '@rmz/mobile-auth-session';
import type { QuerySession } from '@rmz/query-hooks';

export type ActiveShift = Extract<ShiftSession, { phase: 'active' }>;
export type Proof = Input<'identifyParkingVehicle'>['proof'];
/** An adapter can bind a reading to a specific vehicle without adding fields to the wire proof. */
export type VehicleReading = Proof | { proof: Proof; vehicleId: string };
export type Assignment = { assignmentId: string; label: string };
export type Observations = {
  sessions: Output<'listParkingSessions'>['sessions'];
  dropoffs: Output<'listValetDropoffs'>['dropoffs'];
  vehicleId?: string;
};

export interface LaneEquipment {
  /** Verified public facility contact safe to display even while locked. */
  readonly emergencyContact?: string;
  observeVehicle(method: Proof['method'], duty: Readonly<Authority>, signal: AbortSignal,
    observations?: Observations): Promise<VehicleReading | null>;
  readonly linksPassages?: boolean;
  readonly campusPassUnavailable?: boolean;
  scanPass?(reader: string, signal: AbortSignal): Promise<Input<'validateCampusPass'>>;
  readonly pinOnRequest?: boolean;
  readonly controlsMeter?: boolean;
  selectValet?(duty: Readonly<Authority>, signal: AbortSignal): Promise<Assignment | null>;
  readCharger?(duty: Readonly<Authority>, signal: AbortSignal): Promise<string | null>;
}

export const Equipment = createContext<LaneEquipment | null>(null);
export const Shift = createContext<ActiveShift | null>(null);

/** The lane resolves a vehicle and entry creates a session. Every update keeps its target. */
export function receiptMatches(operation: string, businessRef: string, entityId: string) {
  switch (operation) {
    case operations.validateCampusPass.permission:
    case operations.identifyParkingVehicle.permission:
    case operations.openParkingSession.permission:
      return true;
    case operations.requestParkingExit.permission:
    case operations.releaseParking.permission:
    case operations.offerValetCustody.permission:
    case operations.acceptValetCustody.permission:
    case operations.markValetReady.permission:
    case operations.returnValetVehicle.permission:
    case operations.reconcileEvSession.permission:
      return entityId === businessRef;
    default:
      return false;
  }
}

// Reconcile under the new, verified query session. The operation ID never authorises a retry.
async function lookup(ref: PendingRef, _auth: Authority, _signal: AbortSignal,
  read: QuerySession['read']): ReturnType<Reconciliation['lookup']> {
  if (ref.operation === operations.validateCampusPass.permission) {
    const operationId = ref.operationId;
    const receipt = await read('getAccessOperationStatus', { id: operationId });
    if (receipt.operationId !== operationId) return { operationId, state: 'ambiguous' };
    if (receipt.status === 'COMMITTED' && receipt.resultId) {
      return { operationId, state: 'committed', resultRef: receipt.resultId };
    }
    return { operationId, state: receipt.status === 'REJECTED' ? 'rejected' :
      receipt.status === 'PENDING' ? 'pending' : 'ambiguous' };
  }
  const { id, result } = await read('getMobilityOperation', { id: ref.operationId });
  if (id !== ref.operationId || (result.state === 'COMMITTED' &&
      !receiptMatches(ref.operation, ref.businessRef, result.entityId))) {
    return { operationId: ref.operationId, state: 'ambiguous' };
  }
  if (result.state === 'COMMITTED') return { operationId: id, state: 'committed', resultRef: result.entityId };
  const state = { PENDING: 'pending', REVIEW: 'ambiguous', NOT_RECEIVED: 'missing' } as const;
  return { operationId: id, state: state[result.state] };
}

/** Install once above Expo Router in a provisioned development or production build. */
export function ParkingInstallation({ adapter, createClient, equipment, children }: {
  adapter: ShiftAdapter;
  createClient(authority: Authority, signal: AbortSignal): ApiClient | Promise<ApiClient>;
  equipment: LaneEquipment;
  children: ReactNode;
}) {
  return (
    <OperationalProvider adapter={adapter} createClient={createClient} lookup={lookup}>
      <Equipment.Provider value={equipment}>{children}</Equipment.Provider>
    </OperationalProvider>
  );
}
