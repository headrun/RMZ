import { ApiError } from '@rmz/api-clients';
import { operations, type Input, type OperationName, type Output } from '@rmz/contracts';
import { useOperationalAuthority, type Recovery } from '@rmz/mobile-auth-session';
import { useQuerySession, type Command, type MutationName } from '@rmz/query-hooks';
import { ClipboardCheck } from 'lucide-react-native';
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { Text, View } from 'react-native';
import { useDuty } from './device';
import { Action, Notice, Panel, problem, styles } from './ui';

type Result<T> = { accepted: true; data: T } | { accepted: false; error: ApiError };
const Work = createContext<{ pending: Recovery[] | null; check(): void } | null>(null);

export function usePermission() {
  const { permissions } = useOperationalAuthority();
  return (name: OperationName) => permissions.includes(operations[name].permission);
}

export function Reconciliation({ children }: { children: ReactNode }) {
  const session = useDuty();
  const queries = useQuerySession();
  const [pending, setPending] = useState<Recovery[] | null>(null);
  const [error, setError] = useState(false);
  const sequence = useRef(0);
  const checking = useRef(false);
  const load = useCallback(() => {
    if (!session.isCurrent()) return;
    const stamp = ++sequence.current;
    void session.recover().then(items => {
      if (session.isCurrent() && stamp === sequence.current) setPending(items);
    }).catch(() => {
      if (session.isCurrent() && stamp === sequence.current) setPending([{ state: 'unavailable' }]);
    });
  }, [session]);
  useEffect(load, [load]);
  function check() {
    if (!session.isCurrent()) return;
    setPending(null);
    load();
  }

  async function settle(item: Recovery) {
    if (!session.isCurrent() || checking.current) return;
    checking.current = true;
    try {
      // A lost acknowledgement never reached the normal mutation success path.
      // Revalidate observed records before another decision is available.
      if (item.state === 'committed') {
        await Promise.all([
          queries.invalidate('getPatrolRound'), queries.invalidate('listGateExceptions'),
          queries.invalidate('listIncidentAlerts'), queries.invalidate('getIncident'),
          queries.invalidate('resolveVisitorScan'),
        ]);
        if (!session.isCurrent()) return;
      }
      const done = 'acknowledge' in item ? await item.acknowledge()
        : 'transferToCase' in item && await item.transferToCase();
      if (session.isCurrent()) { setError(!done); check(); }
    } catch {
      if (session.isCurrent()) setError(true);
    } finally { checking.current = false; }
  }
  return (
    <Work.Provider value={{ pending, check }}>
      {pending === null ? <Notice>Checking previous submissions…</Notice> : pending.length > 0 &&
        <Panel icon={ClipboardCheck} title="Submission review">
          {pending.map((item, n) => <View key={n} style={styles.rule}>
            <Notice>{item.state === 'committed' ? 'Confirmed by the server. Review the updated record.'
              : item.state === 'rejected' ? 'Submission rejected. Check the current assignment.'
                : item.state === 'acceptanceRequired' ? 'Accept the handover before reviewing this work.'
                  : item.state === 'unavailable' ? 'Recovery unavailable. Contact the control room.'
                    : item.state === 'revalidate' ? 'Submission not received. Refer it for fresh verification.'
                      : 'Checking submission. Do not repeat it.'}</Notice>
            {'businessRef' in item && <Text style={styles.muted}>Reference {item.businessRef}</Text>}
            {'acknowledge' in item && <Action label="Acknowledge result" onPress={() => settle(item)} />}
            {'transferToCase' in item && <Action label="Refer to control room" onPress={() => settle(item)} />}
          </View>)}
          {error && <Notice error>Unable to confirm the handover. Contact the control room.</Notice>}
          <Action label="Check status" onPress={check} tone="quiet" />
        </Panel>}
      {children}
    </Work.Provider>
  );
}

/** Bind a single interaction to the current shift and journal. The named hook
 * owns validation, transport, invalidation and cache scope. */
export function useTask() {
  const session = useDuty();
  const queries = useQuerySession();
  const work = useContext(Work)!;
  const latch = useRef(false);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ text: string; error: boolean; pending?: boolean }>();
  function blocked(operation: MutationName, businessRef?: string) {
    return busy || !work.pending || work.pending.some(item => item.state === 'unavailable'
      || (item.operation === operations[operation].permission && (!businessRef || item.businessRef === businessRef)));
  }

  async function run<K extends MutationName>(
    operation: K, businessRef: string,
    mutation: { mutateAsync(command: Command<K>): Promise<Output<K>> },
    prepare: () => Input<K> | Promise<Input<K>>,
    confirm: (result: Output<K>) => string,
  ) {
    if (latch.current || !session.isCurrent() || blocked(operation, businessRef)) return;
    latch.current = true;
    setBusy(true);
    setFeedback(undefined);
    try {
      const input = await prepare();
      if (!session.isCurrent()) return;
      const outcome = await session.submit<Result<Output<K>>>({
        operation: operations[operation].permission, businessRef,
      }, async (idempotencyKey, signal) => {
        if (!session.isCurrent()) throw new Error('Shift ended');
        try {
          const data = await mutation.mutateAsync({ input, idempotencyKey, signal });
          return { accepted: true, data };
        } catch (error) {
          if (error instanceof ApiError && error.status < 500) return { accepted: false, error };
          throw error;
        }
      });
      if (!session.isCurrent()) return;
      if (outcome.state === 'confirmed') {
        if (outcome.result.accepted) {
          setFeedback({ text: confirm(outcome.result.data), error: false });
          return true;
        } else {
          const { error } = outcome.result;
          setFeedback({ text: problem(error), error: true });
          if (error.code === 'UNAUTHENTICATED') void session.lock('expired');
          if (error.code === 'VERSION_CONFLICT' || error.code === 'CONFLICT') {
            void queries.invalidate('listIncidentAlerts');
            void queries.invalidate('getIncident');
            void queries.invalidate('getPatrolRound');
          }
          if (operation === 'validateCampusPass') void queries.invalidate('listGateExceptions');
        }
      } else {
        setFeedback({ error: true, pending: outcome.state === 'pending', text: outcome.state === 'pending' ? 'Check submission status before continuing.'
          : 'Unable to confirm. Contact the control room.' });
        work.check();
      }
    } catch {
      if (session.isCurrent()) setFeedback({ text: 'Unable to verify. Use the staffed procedure.', error: true });
    } finally {
      latch.current = false;
      if (session.isCurrent()) setBusy(false);
    }
    return false;
  }
  const show = feedback?.text && (!feedback.pending || work.pending?.length);
  const notice = busy ? <Notice>Checking…</Notice> : show ? <Notice error={feedback.error}>{feedback.text}</Notice> : null;
  return { blocked, busy, run, notice };
}
