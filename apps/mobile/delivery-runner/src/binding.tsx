import { createContext, type ComponentProps } from 'react';
import { OperationalProvider, type Reconciliation, type ShiftSession } from '@rmz/mobile-auth-session';
import { domain } from '@rmz/contracts/runner-delivery';

export type Duty = Extract<ShiftSession, { phase: 'active' }>;
export const RunnerDuty = createContext<Duty | null>(null);
const ops = domain.operations;

export const runnerCommands = {
  [ops.claimDelivery.permission]: 'routine',
  [ops.releaseDelivery.permission]: 'routine',
  [ops.pickUpDelivery.permission]: 'physical',
  [ops.completeDelivery.permission]: 'physical',
  [ops.offerDeliveryTransfer.permission]: 'physical',
  [ops.acceptDeliveryTransfer.permission]: 'physical',
  [ops.reportDeliveryFailure.permission]: 'physical',
} as const satisfies Reconciliation['commands'];

// Check a recovered receipt against the command's canonical response state.
const stateByPermission = Object.values(ops).filter(op => op.method === 'POST');

type Setup = ComponentProps<typeof OperationalProvider>;
const lookup: NonNullable<Setup['lookup']> = async (ref, auth, signal, read) => {
  const { operationId, businessRef } = ref;
  const unknown = { state: 'ambiguous', operationId } as const;
  if (signal.aborted || !Object.hasOwn(runnerCommands, ref.operation) ||
      !auth.permissions.includes(ops.getDeliveryOperation.permission)) return unknown;
  const result = await read('getDeliveryOperation', { id: businessRef, operationId });
  if (signal.aborted || result.operationId !== operationId) return unknown;
  const { outcome } = result;
  if (outcome.status === 'COMMITTED') {
    const command = stateByPermission.find(op => op.permission === ref.operation);
    if (outcome.receipt.id !== businessRef ||
      !command?.output.shape.state.safeParse(outcome.receipt.state).success) return unknown;
    return { state: 'committed', operationId, resultRef: outcome.receipt.id };
  }
  if (outcome.status === 'PENDING') return { state: 'pending', operationId };
  if (outcome.status === 'MISSING') return { state: 'missing', operationId };
  return unknown;
};

// Native composition injects verified authentication, device storage and a scoped SDK.
export function RunnerProvider(props: Omit<Setup, 'lookup'>) {
  return <OperationalProvider {...props} lookup={lookup} />;
}
