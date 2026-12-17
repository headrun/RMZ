import { OperationalProvider, type OperationalBindings } from '@rmz/mobile-auth-session';
import { type ReactNode } from 'react';
import { SecurityDeviceContext, type SecurityDevice } from './device';

const lookup: NonNullable<OperationalBindings['lookup']> = async (ref, _auth, signal, read) => {
  const { operationId } = ref;
  signal.throwIfAborted();
  if (ref.operation.startsWith('access-and-safety.')) {
    const receipt = await read('getAccessOperationStatus', { id: operationId });
    signal.throwIfAborted();
    if (receipt.operationId !== operationId) return { state: 'ambiguous', operationId };
    if (receipt.status === 'COMMITTED' && receipt.resultId) {
      return { state: 'committed', operationId, resultRef: receipt.resultId };
    }
    if (receipt.status === 'REJECTED') return { state: 'rejected', operationId };
    if (receipt.status === 'PENDING') return { state: 'pending', operationId };
  } else if (ref.operation.startsWith('visitors-and-parcels.')) {
    const { outcome } = await read('getVisitorOperationStatus', { id: operationId });
    signal.throwIfAborted();
    if (outcome.state === 'COMMITTED') return { state: 'committed', operationId, resultRef: outcome.resultId };
    if (outcome.state === 'NOT_RECEIVED') return { state: 'missing', operationId };
  }
  return { state: 'ambiguous', operationId };
};

/** Install above Expo Router. No local credentials, fallback network or sample duty. */
export function SecurityProvider({ adapter, createClient, device, children }:
  Omit<OperationalBindings, 'lookup'> & { device: SecurityDevice; children: ReactNode }) {
  return (
    <SecurityDeviceContext.Provider value={device}>
      <OperationalProvider adapter={adapter} createClient={createClient} lookup={lookup}>
        {children}
      </OperationalProvider>
    </SecurityDeviceContext.Provider>
  );
}
