import { ApiError } from '@rmz/api-clients';
import type { Input, Output } from '@rmz/contracts';
import type { Employee } from '@rmz/employee-journeys';
import { SpecularButton } from '@rmz/mobile-design-system';
import { MapPin, ShieldCheck, Tag } from 'lucide-react-native';
import { useCallback, useEffect, useState } from 'react';
import { View } from 'react-native';
import { Status, Step } from '../commerce/presentation';
import { format, Read, when } from '../commerce/shared';
import { Body, Heading, Link, Note, Stack } from '../ui';
import { Row, type Open } from '../widgets';
import { useSubmission } from './submission';

export type Notice = Output<'getConsentChoices'>['choices'][number];
type Decision = Input<'setConsentChoice'>['decision'];

async function notices(employee: Employee) {
  const result: Notice[] = [];
  const seen = new Set<string>();
  const purposes = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await employee.privacy.choices(cursor ? { cursor } : {});
    for (const choice of page.choices) {
      if (purposes.has(choice.purposeId)) throw new ApiError('UNAVAILABLE', 'local');
      purposes.add(choice.purposeId);
      result.push(choice);
    }
    cursor = page.nextCursor;
    if (cursor && seen.has(cursor)) throw new ApiError('UNAVAILABLE', 'local');
    if (cursor) seen.add(cursor);
  } while (cursor);
  return result;
}

// A revised notice can become unanswered even when the previous decision has a
// non-zero version. An unavailable check must never block access to pass or SOS.
export function Welcome({ employee, open }: { employee: Employee; open: Open }) {
  const [review, show] = useState(false);
  useEffect(() => {
    let active = true;
    void notices(employee).then(employee.guard(choices => {
      if (active) show(choices.some(choice => choice.decision === 'UNANSWERED'));
    }), employee.guard(() => { if (active) show(true); }));
    return () => { active = false; };
  }, [employee]);
  return review ? (
    <Row title="Review privacy choices" icon={ShieldCheck} go={() => open('privacy')} />
  ) : null;
}

export function Choices({ employee, review }: { employee: Employee; review: (choice: Notice) => void }) {
  const load = useCallback(() => notices(employee), [employee]);
  return (
    <Read employee={employee} read={load}>
      {(choices, refresh) => (
        <View>
          {!choices.length && <Body>No optional uses are listed for this campus.</Body>}
          {choices.map(choice => {
            const decision = choice.decision === 'UNANSWERED' ? 'No choice yet' : format(choice.decision);
            const icon = choice.purposeId === 'indoor-location' ? MapPin :
              choice.purposeId === 'personalised-offers' ? Tag : ShieldCheck;
            return <Row key={choice.purposeId} title={choice.title} icon={icon}
              detail={decision + ' · Notice ' + choice.noticeVersion} go={() => review(choice)} />;
          })}
          <Link label="Refresh choices" go={refresh} />
        </View>
      )}
    </Read>
  );
}

export function Review({ employee, choice, back }: { employee: Employee; choice: Notice; back: () => void }) {
  const action = useSubmission(employee);
  const [confirm, withdraw] = useState(false);
  const [receipt, save] = useState<Output<'setConsentChoice'>>();
  const { decision, recordedAt, noticeVersion } = receipt ?? choice;
  function choose(next: Decision) {
    action.submit(() => employee.privacy.choose({
      id: choice.purposeId, expectedVersion: choice.version, noticeVersion: choice.noticeVersion, decision: next,
    }), save);
  }
  const reviewing = confirm && !receipt && !action.blocked;
  return (
    <Stack>
      <Step title={receipt ? 'Choice saved' : confirm ? 'Withdraw consent' : 'Review consent'}
        back={reviewing ? () => withdraw(false) : back} />
      <Heading>{choice.title}</Heading>
      <Body>{choice.text}</Body>
      <Note>Notice {noticeVersion}{recordedAt && !action.blocked ? ' · ' + when(recordedAt) : ''}</Note>
      {receipt ? <Status positive>{format(receipt.decision)}</Status> : !action.blocked && decision !== 'UNANSWERED' &&
        <Body>Current choice · {format(decision)}</Body>}
      {action.notice}
      {!receipt && !action.blocked && (
        reviewing ? (
          <Stack>
            <Body>Stop allowing this use? Your campus pass and bookings will stay active. You can opt in again later.</Body>
            <SpecularButton label="Confirm withdrawal" onPress={() => choose('WITHDRAWN')} />
            <SpecularButton label="Keep current choice" tone="secondary" onPress={() => withdraw(false)} />
          </Stack>
        ) : decision === 'ACCEPTED' ?
          <SpecularButton label="Withdraw consent" tone="secondary" onPress={() => withdraw(true)} /> : (
            <Stack>
              <SpecularButton label="Accept" tone="secondary" onPress={() => choose('ACCEPTED')} />
              {decision === 'UNANSWERED' && (
                <SpecularButton label="Decline" tone="secondary" onPress={() => choose('DECLINED')} />
              )}
            </Stack>
          )
      )}
      {!action.sending && <Link label="Back to choices" go={back} />}
    </Stack>
  );
}
