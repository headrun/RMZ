import { createContext, useContext, type ReactNode } from 'react';
import type { ApiClient } from '@rmz/api-clients';
import { operations, type Authority, type Input } from '@rmz/contracts';
import { OperationalProvider, type OperationalBindings, type Reconciliation,
  type ShiftAdapter, type ShiftSession } from '@rmz/mobile-auth-session';

export type ActiveShift = Extract<ShiftSession, { phase: 'active' }>;

// Installation allowlist. The shift adapter still checks the operator's own grants.
export const frontOfficeCommands = {
  [operations.validateCampusPass.permission]: 'sensitive',
  [operations.checkInVisitor.permission]: 'sensitive',
  [operations.checkOutVisitor.permission]: 'sensitive',
  [operations.logParcel.permission]: 'physical',
  [operations.receiveParcelDraft.permission]: 'physical',
  [operations.offerParcelHandover.permission]: 'physical',
  [operations.acceptParcelHandover.permission]: 'physical',
  [operations.collectParcel.permission]: 'physical',
  [operations.acceptItemCustody.permission]: 'physical',
  [operations.offerItemCustody.permission]: 'physical',
  [operations.reviewItemClaim.permission]: 'sensitive',
  [operations.recordItemReturn.permission]: 'physical',
  [operations.assignServiceRequest.permission]: 'routine',
  [operations.replyToHelpCase.permission]: 'sensitive',
  [operations.resolveHelpCase.permission]: 'sensitive',
} as const satisfies Reconciliation['commands'];

export interface DeskReader {
  scanVisitor(signal: AbortSignal): Promise<Input<'validateCampusPass'> | null>;
  scanRecipient?(parcelId: string, signal: AbortSignal): Promise<Input<'validateCampusPass'> | null>;
  verifyRecipient?(parcelId: string, signal: AbortSignal): Promise<string | null>;
}

type TechnicianList = readonly { id: string; label: string }[];

export interface FrontOfficeDevice {
  adapter: ShiftAdapter;
  createClient(authority: Authority, signal: AbortSignal): ApiClient | Promise<ApiClient>;
  reader?: DeskReader;
  visitChanged?(): void;
  claimEvidence?(claimId: string, action: 'VERIFY' | 'DENY' | 'RETURN', signal: AbortSignal): Promise<string | null>;
  previewPhoto?(reference: string): ReactNode;
  facilitiesStaff?: TechnicianList | (() => TechnicianList);
  // The format check does not confer eligibility. The parcel service verifies
  // the intended employee's live authority for this desk on every submission.
  parcelRecipient?: { id: string; label: string } | { hint: string; parse(value: string): string | undefined };
  replacement?(): { id: string; assignment: string; label: string } | undefined;
}

export const DeviceContext = createContext<(Omit<FrontOfficeDevice, 'adapter' | 'createClient'> &
  { newMessageRef(): string }) | null>(null);
export const WorkContext = createContext<ActiveShift | null>(null);
export function useDesk() {
  const shift = useContext(WorkContext);
  if (!shift) throw new Error('An active Front Office shift is required.');
  return shift;
}

// Only called after the reconciliation adapter authorises the incoming duty.
// No lookup path can send the original command again.
const lookup: NonNullable<OperationalBindings['lookup']> = async (ref, _auth, signal, read) => {
  const { operationId } = ref;
  if (signal.aborted) throw new Error('Inactive shift');
  if (ref.operation.startsWith('visitors-and-parcels.')) {
    const { outcome } = await read('getVisitorOperationStatus', { id: operationId });
    if (outcome.state === 'COMMITTED') return { operationId, state: 'committed', resultRef: outcome.resultId };
    return { operationId, state: outcome.state === 'NOT_RECEIVED' ? 'missing' : 'ambiguous' };
  }
  if (ref.operation.startsWith('workplace-services.')) {
    const { result } = await read('getWorkplaceOperation', { id: operationId });
    if (result.state === 'COMMITTED') return { operationId, state: 'committed', resultRef: result.recordId };
    return { operationId, state: result.state === 'MISSING' ? 'missing'
      : result.state === 'PENDING' ? 'pending' : 'ambiguous' };
  }
  if (ref.operation === 'access-and-safety.validateCampusPass') {
    const receipt = await read('getAccessOperationStatus', { id: operationId });
    if (receipt.operationId === operationId) {
      if (receipt.status === 'COMMITTED' && receipt.resultId) {
        return { operationId, state: 'committed', resultRef: receipt.resultId };
      }
      if (receipt.status === 'REJECTED') return { operationId, state: 'rejected' };
      if (receipt.status === 'PENDING') return { operationId, state: 'pending' };
    }
  }
  return { operationId, state: 'ambiguous' };
};

// Mount once above the router with a stable installation adapter. No default identity or reader.
export function FrontOfficeProvider({ device, children }: { device: FrontOfficeDevice; children: ReactNode }) {
  const { adapter, createClient, ...equipment } = device;
  return (
    <DeviceContext.Provider value={{ ...equipment, newMessageRef: () => adapter.reconciliation.newOperationId() }}>
      <OperationalProvider adapter={adapter} createClient={createClient} lookup={lookup}>
        {children}
      </OperationalProvider>
    </DeviceContext.Provider>
  );
}
