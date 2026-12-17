import type { Output } from '@rmz/contracts';
import { PendingAction, type Employee } from '@rmz/employee-journeys';
import { SpecularButton } from '@rmz/mobile-design-system';
import { useCallback, useState } from 'react';
import { Reference, Status } from '../commerce/presentation';
import { format, Read, useAction } from '../commerce/shared';
import { Body, ErrorNote, Note, Stack } from '../ui';

type Receipt = Output<'setConsentChoice' | 'requestIdentityPrivacy' | 'updateNotificationPreferences'>;
type RememberRequest = (receipt: Output<'getIdentityPrivacy'>) => void;

export function RequestReceipt({ receipt }: { receipt: Output<'getIdentityPrivacy'> }) {
  return (
    <Stack>
      <Status positive={receipt.state === 'COMPLETED'}>{format(receipt.state)}</Status>
      <Reference id={receipt.requestId} />
      <Note>{receipt.pendingAcknowledgements} service {receipt.pendingAcknowledgements === 1 ?
        'acknowledgement' : 'acknowledgements'} pending · Version {receipt.version}</Note>
      {receipt.state === 'RESTRICTED' && <Body>Contact the pilot administrator for help with this restriction.</Body>}
    </Stack>
  );
}

// The SDK checks both the original operation and its scoped result before
// acknowledging the encrypted reference. A status check never resends a command.
function Recover({ employee, pending, remember }: {
  employee: Employee; pending: PendingAction; remember?: RememberRequest;
}) {
  const [checking, check] = useState(false);
  const read = useCallback(async () => {
    const record = await employee.recover(pending.reference);
    if (record && 'requestId' in record && 'pendingAcknowledgements' in record) remember?.(record);
    return record;
  }, [employee, pending, remember]);
  if (!checking) return (
    <Stack>
      <ErrorNote error={pending} />
      <SpecularButton label="Check submission" tone="secondary" onPress={() => check(true)} />
    </Stack>
  );
  return (
    <Read employee={employee} read={read}>
      {(record, refresh) => {
        if (record && 'requestId' in record && 'pendingAcknowledgements' in record) return (
          <Stack>
            <Body>Request found. Save this reference to check its status.</Body>
            <RequestReceipt receipt={record} />
          </Stack>
        );
        if (record && 'purposeId' in record && 'decision' in record) return (
          <Body>Choice found. Return to your choices for the latest notice and decision.</Body>
        );
        if (record && 'settings' in record) return (
          <Body>Change recorded. Reload settings to see the latest preferences.</Body>
        );
        if (record && 'state' in record && record.state === 'REJECTED') return <Body>The server rejected this request.</Body>;
        return (
          <Stack>
            <Body>Still unconfirmed. Ask the pilot administrator for help before submitting again.</Body>
            <SpecularButton label="Check again" tone="secondary" onPress={refresh} />
          </Stack>
        );
      }}
    </Read>
  );
}

export function useSubmission(employee: Employee, remember?: RememberRequest) {
  const action = useAction(employee);
  const [pending, setPending] = useState<PendingAction>();
  function submit<T extends Receipt>(send: () => Promise<T>, received: (receipt: T) => void) {
    if (pending) return;
    action.run(async () => {
      try { return await send(); }
      catch (error) {
        if (error instanceof PendingAction) return error;
        throw error;
      }
    }, result => {
      if (result instanceof PendingAction) setPending(result);
      else received(result);
    });
  }
  const notice = pending ? <Recover employee={employee} pending={pending} remember={remember} /> : action.notice;
  return { submit, blocked: action.blocked || !!pending, sending: action.sending, notice };
}
