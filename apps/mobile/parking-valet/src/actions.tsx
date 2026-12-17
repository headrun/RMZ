import { useEffect, useRef, useState } from 'react';
import { Text } from 'react-native';
import { ApiError } from '@rmz/api-clients';
import { operations, type Input, type OperationName, type Output } from '@rmz/contracts';
import { SpecularButton } from '@rmz/mobile-design-system';
import { useOperationalAuthority, type Recovery } from '@rmz/mobile-auth-session';
import { useGetEvReservation, useGetParkingSession, type Command } from '@rmz/query-hooks';
import { receiptMatches, type ActiveShift, type LaneEquipment } from './device';
import { Notice, Panel, Retry, ui } from './surface';
import { Settlement } from './settlement';

type Action = 'validateCampusPass' | 'identifyParkingVehicle' | 'openParkingSession' | 'requestParkingExit' | 'releaseParking'
  | 'offerValetCustody' | 'acceptValetCustody' | 'markValetReady' | 'returnValetVehicle' | 'reconcileEvSession';

export function useDesk(shift: ActiveShift, equipment: LaneEquipment) {
  const authority = useOperationalAuthority();
  const [work, setWork] = useState<{ returning?: string }>();
  const [message, report] = useState('');
  const [checks, setChecks] = useState<Recovery[] | null>(null);
  const running = useRef(false);
  const can = (name: OperationName) => authority.permissions.includes(operations[name].permission);

  async function recover() {
    if (!shift.isCurrent()) return;
    const next = await shift.recover().catch((): Recovery[] => [{ state: 'unavailable' }]);
    if (shift.isCurrent()) setChecks(next);
  }

  useEffect(() => {
    let current = true;
    void shift.recover().then(results => {
      if (current && shift.isCurrent()) setChecks(results);
    }, () => {
      if (current && shift.isCurrent()) setChecks([{ state: 'unavailable' }]);
    });
    return () => { current = false; };
  }, [shift]);

  async function perform(task: () => Promise<void>, returning?: string) {
    if (running.current || !shift.isCurrent()) return;
    running.current = true;
    setWork({ returning });
    report('');
    try {
      await task();
    } catch {
      if (shift.isCurrent()) report('Check the reader and your connection, or ask a supervisor for help.');
    } finally {
      running.current = false;
      if (shift.isCurrent()) setWork(undefined);
    }
  }

  async function command<K extends Action>(name: K, businessRef: string,
    action: { mutateAsync(request: Command<K>): Promise<Output<K>>; reset(): void },
    input: Input<K> | (() => Promise<Input<K> | null>),
    done: (value: Output<K>) => void,
    rejected?: () => void,
  ) {
    return perform(async () => {
      if (!can(name) || !checks || (checks.length && !(name === 'acceptValetCustody' &&
        checks.every(item => item.state === 'acceptanceRequired')))) {
        report('This action requires an eligible duty and a verified work record.');
        return;
      }
      const body = typeof input === 'function' ? await input() : input;
      if (!body || !shift.isCurrent()) return;
      const operation = operations[name].permission;
      const outcome = await shift.submit({ operation, businessRef }, async (idempotencyKey, signal) => {
        try {
          const value = await action.mutateAsync({ input: body, idempotencyKey, signal });
          const entityId = 'id' in value ? value.id : 'validationId' in value ? value.validationId : value.vehicleId;
          if (!receiptMatches(operation, businessRef, entityId)) throw new Error('Unverified mobility receipt');
          return { ok: true as const, value };
        } catch (error) {
          // Only a definitive refusal closes a reference without a status check.
          if (error instanceof ApiError && ['FORBIDDEN', 'INVALID_INPUT', 'EXPIRED', 'CONFLICT',
            'VERSION_CONFLICT', 'NOT_FOUND', 'RATE_LIMITED'].includes(error.code)) {
            return { ok: false as const, code: error.code, trace: error.correlationId };
          }
          throw error;
        } finally {
          if (shift.isCurrent()) action.reset();
        }
      });
      if (!shift.isCurrent()) return;
      if (outcome.state === 'confirmed') {
        if (outcome.result.ok) {
          done(outcome.result.value);
          if (checks.length) await recover();
        } else {
          rejected?.();
          const { code, trace } = outcome.result;
          const failed = (text: string) => report(text + ' Reference ' + trace);
          if (name === 'returnValetVehicle') {
            failed(code === 'EXPIRED' || code === 'RATE_LIMITED'
              ? 'Keep the vehicle. Ask a supervisor for a fresh owner PIN.'
              : 'Return declined. Keep custody and verify the assignment and owner PIN.');
          } else {
            failed(code === 'CONFLICT' || code === 'VERSION_CONFLICT'
              ? 'The record changed or the bay is unavailable. Check current details before continuing.'
              : 'Request declined. Check the assignment and obtain a fresh reading if needed.');
          }
        }
      } else if (outcome.state === 'pending') {
        report('Checking submission. Hold the vehicle until the original action is confirmed.');
        setChecks(null);
        await recover();
      } else if (outcome.state === 'support') {
        setChecks([{ state: 'unavailable' }]);
      } else if (outcome.state === 'denied') {
        report('Action blocked. Ask your supervisor to verify this duty.');
      }
    }, name === 'returnValetVehicle' ? businessRef : undefined);
  }

  return { authority, shift, equipment, busy: !!work, returning: work?.returning,
    can, message, report, checks, perform, command, recover };
}

export type Desk = ReturnType<typeof useDesk>;

const recoveryText = {
  unavailable: 'Cannot confirm submission. Reconnect or contact a supervisor for staffed review.',
  pending: 'Confirmation is pending. Do not repeat this action.',
  revalidate: 'No receipt was found. Request a review before using fresh evidence.',
  expired: 'The check has expired. Request a staffed review.',
  ambiguous: 'The outcome needs review. Hold the vehicle until confirmed.',
  rejected: 'The original action was declined. Check the current record before continuing.',
  acceptanceRequired: 'Accept the assigned handover below to check this work.',
  committed: 'The original action was recorded. Check the vehicle and payment status separately.',
} as const;

function CurrentParking({ id }: { id: string }) {
  const { data, isError, refetch } = useGetParkingSession({ id });
  if (isError || (data && data.id !== id)) return <Retry refresh={refetch} />;
  if (!data) return <Notice>Verifying current parking status…</Notice>;
  return (
    <>
      <Text style={ui.text}>Bay {data.bayId} · {data.state.replaceAll('_', ' ').toLowerCase()} · v{data.version}</Text>
      <Settlement value={data.settlement} />
    </>
  );
}

function CurrentCharge({ id }: { id: string }) {
  const { data, isError, refetch } = useGetEvReservation({ id });
  if (isError || (data && data.id !== id)) return <Retry refresh={refetch} />;
  if (!data) return <Notice>Verifying charger status…</Notice>;
  return <Settlement value={data.settlement} />;
}

function CurrentResult({ desk, item }: { desk: Desk; item: Extract<Recovery, { state: 'committed' }> }) {
  if (item.operation === operations.validateCampusPass.permission || item.operation === operations.identifyParkingVehicle.permission) {
    return <Notice>Identification recorded. Obtain a fresh reading to continue.</Notice>;
  }
  if (item.operation === operations.returnValetVehicle.permission) {
    return <Notice>Return confirmed. Ask the parking attendant to verify the automatic fee at exit.</Notice>;
  }
  if (item.operation === operations.reconcileEvSession.permission) {
    return desk.can('getEvReservation') ? <CurrentCharge id={item.resultRef} /> : null;
  }
  return desk.can('getParkingSession') ? <CurrentParking id={item.resultRef} /> : null;
}

export function RecoveryPanel({ desk }: { desk: Desk }) {
  const item = desk.checks?.find(check => check.state !== 'acceptanceRequired') ?? desk.checks?.[0];
  if (!item) return <Notice>Checking unfinished work…</Notice>;
  const resolve = 'acknowledge' in item ? item.acknowledge : 'transferToCase' in item ? item.transferToCase : null;
  return (
    <Panel title="Previous work">
      <Notice>{recoveryText[item.state]}</Notice>
      {item.state === 'committed' && <Text style={ui.text}>Reference {item.resultRef}</Text>}
      {item.state === 'committed' && <CurrentResult desk={desk} item={item} />}
      {resolve && <SpecularButton disabled={desk.busy}
        label={'acknowledge' in item ? 'Acknowledge result' : 'Send for review'}
        onPress={() => void desk.perform(async () => {
          const accepted = await resolve();
          if (!desk.shift.isCurrent()) return;
          if (accepted) {
            desk.report('acknowledge' in item ? 'Result acknowledged. Verify the current record.'
              : 'Review requested. Wait for your supervisor before further action.');
            await desk.recover();
          } else desk.report('Unable to record this step. Contact your supervisor.');
        })} />}
      <SpecularButton tone="secondary" label="Check original status" disabled={desk.busy}
        onPress={() => void desk.perform(desk.recover)} />
    </Panel>
  );
}
