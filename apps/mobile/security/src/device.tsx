import type { Authority, Input } from '@rmz/contracts';
import type { ShiftSession } from '@rmz/mobile-auth-session';
import { createContext, useContext } from 'react';

export type ActiveShift = Extract<ShiftSession, { phase: 'active' }>;

/** Installed equipment and signed assignment metadata. No credentials are accepted by views. */
export interface SecurityDevice {
  readonly simulatedOperations?: boolean;
  contactControl?(): Promise<void>;
  assignment?(authority: Readonly<Authority>): {
    roundId?: string;
    handovers?: readonly { dutyId: string; label: string }[];
  };
  scanPass?(readerId: string, signal: AbortSignal): Promise<Input<'validateCampusPass'>>;
  simulatePassage?(validationId: string, direction: 'IN' | 'OUT', signal: AbortSignal): string;
  checkpointProof?(roundId: string, checkpointId: string, signal: AbortSignal, authority: Readonly<Authority>): Promise<string>;
}

export const SecurityDeviceContext = createContext<SecurityDevice | null>(null);
export const ActiveContext = createContext<ActiveShift | null>(null);

export function useDuty() {
  const session = useContext(ActiveContext);
  if (!session) throw new Error('Security duty required');
  return session;
}
