import type { Employee } from '@rmz/employee-journeys';
import { BadgeCheck, Bell, History, ShieldCheck } from 'lucide-react-native';
import { Fragment, useState, useSyncExternalStore, type ReactNode } from 'react';
import { View } from 'react-native';
import { Info, NavigationContext, Step, type Navigation } from '../commerce/presentation';
import { Body, Card, Heading, Link, Note, Stack } from '../ui';
import { Row, type Open } from '../widgets';
import { Choices, Review, Welcome, type Notice } from './choices';
import { Preferences } from './preferences';
import { Lookup, RequestHistory, Requests, StatusPage, Submit, type RequestPage } from './requests';

type Scoped = { employee: Employee; children: ReactNode };
type Props = { employee: Employee; open: Open; onPage?: Navigation; recordId?: string; close?: () => void };
type Page = RequestPage | { view: 'review'; choice: Notice } | { view: 'settings' | 'notice' };

// The parent normally replaces the entire authenticated shell. Also fence an
// in-place SDK rebind so no previous form, request reference or notice survives.
function Scope({ employee, children }: Scoped) {
  const { signal } = employee;
  const [bound, bind] = useState({ employee, generation: 0 });
  const locked = useSyncExternalStore(notify => {
    signal.addEventListener('abort', notify);
    return () => signal.removeEventListener('abort', notify);
  }, () => signal.aborted, () => true);
  if (bound.employee !== employee) {
    bind({ employee, generation: bound.generation + 1 });
    return null;
  }
  return locked ? null : <Fragment key={bound.generation}>{children}</Fragment>;
}

export function PrivacySession({ employee, children }: Scoped) {
  return <Scope employee={employee}><RequestHistory>{children}</RequestHistory></Scope>;
}

export function PrivacyWelcome({ employee, open }: Pick<Props, 'employee' | 'open'>) {
  return <Scope employee={employee}><Welcome employee={employee} open={open} /></Scope>;
}

export function Privacy(props: Props) {
  return (
    <Scope employee={props.employee}>
      <NavigationContext.Provider value={props.onPage}>
        <Panel key={props.recordId} {...props} />
      </NavigationContext.Provider>
    </Scope>
  );
}

function Panel({ employee, open, recordId, close }: Props) {
  const [page, show] = useState<Page | undefined>(recordId === 'notifications' ? { view: 'settings' } : undefined);
  const back = () => show(undefined);
  switch (page?.view) {
    case 'review': return <Review employee={employee} choice={page.choice} back={back} />;
    case 'request': return <Submit employee={employee} kind={page.kind} back={back} />;
    case 'lookup': return <Lookup employee={employee} back={back} />;
    case 'status': return <StatusPage employee={employee} id={page.id} back={back} />;
    case 'settings': return <Preferences employee={employee} back={recordId === 'notifications' && close ? close : back} />;
    case 'notice': return (
      <Stack>
        <Step title="Your pilot data" back={back} />
        <Body>Other pilot apps can see requests connected to their work. Use only sample names and locations.</Body>
        <Card>
          <Heading>Campus access</Heading>
          <Body>Your temporary QR is removed from view when you close the pass or leave this session.</Body>
          <Row title="Access history" icon={History} go={() => open('history')} />
        </Card>
        <Card>
          <Heading>Location</Heading>
          <Body>Directions use the landmarks you choose. You can add a test landmark to a test SOS.</Body>
          <Note>This pilot cannot open physical gates, charge a payment method or contact emergency responders.</Note>
        </Card>
        <Heading>Interrupted requests</Heading>
        <Body>This device keeps encrypted references for unconfirmed requests. Use Activity to check the outcome.</Body>
        <Link label="Back to privacy" go={back} />
      </Stack>
    );
    default: return (
      <Stack>
        <Heading>Your choices</Heading>
        <Body>Review each optional use. You can change your mind at any time.</Body>
        <Choices employee={employee} review={choice => show({ view: 'review', choice })} />
        <Info icon={BadgeCheck}>Campus access requires identity checks. Your optional choices won’t affect your pass or bookings.</Info>
        <View>
          <Row title="Alert settings" icon={Bell} go={() => show({ view: 'settings' })} />
          <Row title="Your pilot data" icon={ShieldCheck} go={() => show({ view: 'notice' })} />
        </View>
        <Requests show={show} />
      </Stack>
    );
  }
}
