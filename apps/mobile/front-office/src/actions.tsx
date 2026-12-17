import { createContext, useContext, useRef, useState, type ReactNode } from 'react';
import { Text } from 'react-native';
import { ApiError } from '@rmz/api-clients';
import { operations, type Input, type Output } from '@rmz/contracts';
import { useQuerySession, type Command, type MutationName } from '@rmz/query-hooks';
import { useDesk, type ActiveShift } from './runtime';
import { styles } from './ui';

export class DeskMessage extends Error {}

export async function submit<K extends MutationName>(
  shift: ActiveShift, key: K, businessRef: string, input: Input<K>,
  mutation: { mutateAsync(command: Command<K>): Promise<Output<K>> },
  matches?: (data: Output<K>) => boolean,
): Promise<Output<K>> {
  if (!operations[key].input.safeParse(input).success) throw new DeskMessage('Check the entered details and try again.');
  const receipt = await shift.submit({ operation: operations[key].permission, businessRef },
    async (idempotencyKey, signal) => {
      try {
        const data = await mutation.mutateAsync({ input, idempotencyKey, signal });
        if (matches && !matches(data)) throw new Error('Mismatched receipt');
        return { data };
      } catch (error) {
        // A known rejection has a definitive result. Unknown writes must remain in the journal.
        if (error instanceof ApiError && error.status < 500 && error.retry !== 'LOOKUP') return { error };
        throw error;
      }
    });
  if (!shift.isCurrent()) throw new DeskMessage('Shift ended.');
  if (receipt.state === 'denied') throw new DeskMessage('This action is unavailable on your duty.');
  if (receipt.state === 'support') throw new DeskMessage('Could not confirm this submission. Contact the shift lead.');
  if (receipt.state !== 'confirmed') throw new DeskMessage('Outcome unknown. Check pending work before trying again.');
  if (receipt.result.error) throw receipt.result.error;
  return receipt.result.data;
}

type Action = { busy: boolean; run(action: () => Promise<string>): void; dismiss(): void };
const ActionContext = createContext<Action | null>(null);
export const useActions = () => {
  const actions = useContext(ActionContext);
  if (!actions) throw new Error('No desk actions available.');
  return actions;
};

export function DeskActions({ children }: { children: ReactNode }) {
  const shift = useDesk();
  const query = useQuerySession();
  const running = useRef(false);
  const [busy, setBusy] = useState(false);
  const [notice, update] = useState({ text: '', error: false });

  async function run(action: () => Promise<string>) {
    if (running.current || !shift.isCurrent()) return;
    running.current = true;
    setBusy(true);
    update({ text: '', error: false });
    try {
      const text = await action();
      if (shift.isCurrent()) update({ text, error: false });
    } catch (error) {
      if (!shift.isCurrent()) return;
      if (error instanceof ApiError && error.code === 'UNAUTHENTICATED') {
        void shift.lock('expired');
        return;
      }
      if (error instanceof ApiError && ['VERSION_CONFLICT', 'CONFLICT'].includes(error.code)) {
        // Re-read the winning state before accepting a second operator decision.
        const affected = shift.scope.role === 'reception'
          ? ['listExpectedVisitors', 'listParcels', 'listItemClaims', 'getItemClaim',
            'listWorkplaceItems', 'getWorkplaceItem'] as const
          : ['listServiceRequests', 'getServiceRequest', 'listHelpCases', 'getHelpHistory'] as const;
        await Promise.allSettled(affected.map(key => query.invalidate(key)));
        if (!shift.isCurrent()) return;
      }
      const text = error instanceof DeskMessage ? error.message : error instanceof ApiError
        ? error.message + ' Reference ' + error.correlationId
        : 'Unable to continue. Check your connection or contact the shift lead.';
      update({ text, error: true });
    } finally {
      running.current = false;
      if (shift.isCurrent()) setBusy(false);
    }
  }

  return (
    <ActionContext.Provider value={{ busy, run: action => { void run(action); },
      dismiss: () => update({ text: '', error: false }) }}>
      {(busy || !!notice.text) && <Text accessibilityLiveRegion="polite" style={[
        notice.error ? styles.warn : busy ? styles.muted : styles.ok, { marginBottom: 12 },
      ]}>{busy ? 'Checking with the desk service…' : notice.text}</Text>}
      {children}
    </ActionContext.Provider>
  );
}
