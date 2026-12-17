import { createContext, type ReactNode } from 'react';
import { operations, type Authority } from '@rmz/contracts';
import { OperationalProvider, type OperationalBindings, type ShiftSession } from '@rmz/mobile-auth-session';

export type ActiveShift = Extract<ShiftSession, { phase: 'active' }>;

export type ProofTarget = {
  authority: Readonly<Authority>; requestId: string; expectedVersion: number; signal: AbortSignal;
};
export type ProofSelection = {
  requestId: string; expectedVersion: number; proofRef: string; repairPhotoRef?: string;
  /** An ephemeral local preview belongs to this version's form only. */
  preview?: ReactNode;
};

export interface ProofAdapter {
  previewPhoto?(reference: string, target: ProofTarget, purpose: 'request' | 'repair'): ReactNode;
  /** Only resolve with a server-approved attachment for this exact work order. */
  selectAndUpload(input: ProofTarget): Promise<ProofSelection | null>;
  /** Only available on pilot devices supporting a separate, private file picker. */
  uploadWorkPhoto?(input: ProofTarget): Promise<ProofSelection | null>;
}

export const ProofContext = createContext<ProofAdapter | null>(null);

const lookup: NonNullable<OperationalBindings['lookup']> = async (ref, _auth, signal, read) => {
  if (signal.aborted || (ref.operation !== operations.updateRepairProgress.permission &&
      ref.operation !== operations.closeRepair.permission)) throw new Error('Unsupported work reference');
  const { operationId } = ref;
  const { result } = await read('getWorkplaceOperation', { id: operationId });
  if (result.state === 'COMMITTED' && result.recordId === ref.businessRef) {
    return { operationId, state: 'committed', resultRef: result.recordId };
  }
  if (result.state === 'MISSING') return { operationId, state: 'missing' };
  return { operationId, state: result.state === 'PENDING' ? 'pending' : 'ambiguous' };
};

export type FacilitiesDevice = Pick<OperationalBindings, 'adapter' | 'createClient'> & {
  proof?: ProofAdapter;
};

/** Installed composition supplies the device. No preview or fallback operator. */
export function FacilitiesProvider({ device, children }: { device: FacilitiesDevice; children: ReactNode }) {
  return (
    <OperationalProvider adapter={device.adapter} createClient={device.createClient} lookup={lookup}>
      <ProofContext.Provider value={device.proof ?? null}>{children}</ProofContext.Provider>
    </OperationalProvider>
  );
}
