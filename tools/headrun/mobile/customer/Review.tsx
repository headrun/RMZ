import type { Output } from '@rmz/contracts';
import { PendingAction, type Employee, type Pending } from '@rmz/employee-journeys';
import { SpecularButton } from '@rmz/mobile-design-system';
import { View } from 'react-native';

import { Read, useAction, when } from './commerce/shared';
import type { Customer } from './session';
import { Body, Card, Heading, Note } from './ui';

type Review = Output<'requestAccessReview'>;
const state = {
  PENDING: 'Waiting for administrator review',
  APPROVED: 'Review approved',
  REJECTED: 'Review declined',
};

function ReviewActions({ employee, pending, review, refresh }: {
  employee: Employee; pending?: Pending; review?: Review; refresh: () => void;
}) {
  const action = useAction(employee);
  // Re-read the scoped case after a receipt. A lost reply shows the original
  // encrypted submission instead, never a second command.
  function send() {
    if (pending || review?.state === 'PENDING') return;
    action.run(async () => {
      try { await employee.access.requestReview(); }
      catch (error) {
        if (!(error instanceof PendingAction)) throw error;
      }
    }, refresh);
  }
  return (
    <>
      <View accessibilityLiveRegion="polite">
        {pending ? (
          <>
            <Body>Review request unconfirmed</Body>
            <Note>Check the original request before trying again. If it stays unconfirmed, ask the pilot administrator for help.</Note>
          </>
        ) : review ? (
          <>
            <Body>{state[review.state]}</Body>
            <Note>Requested {when(review.requestedAt)}</Note>
            {review.decidedAt && <Note>Decision recorded {when(review.decidedAt)}</Note>}
            <Note>Reference {review.caseId}</Note>
          </>
        ) : <Body>No employer review requested.</Body>}
      </View>
      <Note>Your employer’s pilot administrator reviews this request. The decision does not change your current pass or grant access.</Note>
      {action.notice}
      {pending && !action.blocked && (
        <SpecularButton label="Check original request" onPress={() => action.run(() => employee.recover(pending), refresh)} />
      )}
      {!pending && !action.blocked && review?.state !== 'PENDING' && (
        <SpecularButton label={review ? 'Request another review' : 'Request employer review'} onPress={send} />
      )}
      {(!pending || action.blocked) && (
        <SpecularButton label="Refresh review" disabled={action.sending} tone="secondary" onPress={refresh} />
      )}
    </>
  );
}

export function EmployerReview({ customer }: { customer: Customer }) {
  return (
    <Card>
      <Heading>Employer review</Heading>
      {customer.canReview ? (
        <Read employee={customer.employee} read={customer.readAccessReview}>
          {(result, refresh) => <ReviewActions employee={customer.employee} {...result} refresh={refresh} />}
        </Read>
      ) : <Note>Contact your employer’s pilot administrator for a review of your access.</Note>}
    </Card>
  );
}
