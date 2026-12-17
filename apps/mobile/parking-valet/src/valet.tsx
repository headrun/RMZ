import { useState } from 'react';
import { Text, View } from 'react-native';
import { operations, type Output } from '@rmz/contracts';
import { CampusField, SpecularButton } from '@rmz/mobile-design-system';
import { useAcceptValetCustody, useGetParkingSession, useListValetRequests, useMarkValetReady,
  useOfferValetCustody, useReturnValetVehicle } from '@rmz/query-hooks';
import type { Desk } from './actions';
import type { Assignment } from './device';
import { Settlement, type Ticket } from './settlement';
import { Notice, Panel, QueuePage, Retry, ui } from './surface';

type Request = Output<'listValetRequests'>['requests'][number];
type Basis = Pick<Request, 'id' | 'version'>;

export function Offer({ desk, record, complete }: { desk: Desk; record: Basis; complete(ticket: Ticket): void }) {
  const offer = useOfferValetCustody();
  const [assignee, set] = useState<Assignment>();
  const select = desk.equipment.selectValet;
  if (!desk.can('offerValetCustody')) return null;
  if (!select) return <Notice>Contact your supervisor to arrange a verified replacement before leaving.</Notice>;
  if (!assignee) return (
    <SpecularButton label="Choose incoming valet" tone="secondary" disabled={desk.busy}
      onPress={() => void desk.perform(async () => {
        const next = await select(desk.authority, desk.shift.signal);
        if (!desk.shift.isCurrent()) return;
        if (next) set(next);
        else desk.report('No eligible incoming valet. Keep custody and contact your supervisor.');
      })} />
  );
  return (
    <View style={ui.strip}>
      <Text style={ui.text}>Incoming valet · {assignee.label}</Text>
      <Notice>Keep the keys until the named valet accepts. Returns pause during handover.</Notice>
      <SpecularButton label="Offer custody" disabled={desk.busy}
        onPress={() => void desk.command('offerValetCustody', record.id, offer, {
          id: record.id, expectedVersion: record.version, assignmentId: assignee.assignmentId,
        }, complete, () => set(undefined))} />
      <SpecularButton label="Cancel selection" tone="secondary" disabled={desk.busy} onPress={() => set(undefined)} />
    </View>
  );
}

type Retrieval = {
  desk: Desk; request: Request; complete(ticket: Ticket, receivedAt?: number): void;
};

function Readiness({ desk, request, complete }: Retrieval) {
  const ready = useMarkValetReady();
  const query = useGetParkingSession({ id: request.id }, { enabled: desk.returning !== request.id, poll: { kind: 'handover',
    terminal: data => data.service.mode !== 'VALET' || data.service.custody.state === 'RETURNED' } });
  const ticket = query.data;
  if (query.isError) return <Retry refresh={query.refetch} />;
  if (!ticket || !query.isFetchedAfterMount) return <Notice>Checking valet custody…</Notice>;
  if (ticket.id !== request.id || ticket.version !== request.version || ticket.bayId !== request.bayId ||
    ticket.service.mode !== 'VALET' || ticket.service.custody.state !== 'REQUESTED' || ticket.service.custody.handoverId) {
    return <Notice>The request has changed. Check the current vehicle and assignment.</Notice>;
  }
  if (ticket.service.custody.readyAt) return <>
    <Notice>Ready for the owner. Ask them to open the return request for their PIN.</Notice>
    <Return desk={desk} request={request} complete={complete} />
  </>;
  return <>
    <Notice>Bring the vehicle to the collection point before marking it ready. Keep the keys until PIN verification.</Notice>
    {desk.can('markValetReady') && <SpecularButton label="Mark vehicle ready" disabled={desk.busy || query.isFetching}
      onPress={() => void desk.command('markValetReady', request.id, ready, {
        id: request.id, expectedVersion: ticket.version,
      }, () => desk.report('Readiness recorded. Verify the owner PIN before return.'))} />}
    <Offer desk={desk} record={request} complete={complete} />
  </>;
}

function Return({ desk, request, complete }: Retrieval) {
  const [pin, setPin] = useState('');
  const handback = useReturnValetVehicle();
  const input = { id: request.id, expectedVersion: request.version, pin };
  const valid = operations.returnValetVehicle.input.safeParse(input).success;
  return (
    <>
      {desk.can('returnValetVehicle') && (
        <>
          <Notice>Check the vehicle and ask the owner for their PIN. Keep the keys until the return is confirmed.</Notice>
          <CampusField label="Owner PIN" keyboardType="number-pad"
            autoComplete="off" secureTextEntry importantForAutofill="noExcludeDescendants"
            autoCorrect={false} contextMenuHidden maxLength={8} value={pin} editable={!desk.busy} onChangeText={setPin} />
          <SpecularButton label="Verify PIN and return" disabled={desk.busy || !valid}
            onPress={() => {
              if (!valid) return;
              setPin('');
              void desk.command('returnValetVehicle', request.id, handback, input, ticket => complete(ticket, Date.now()));
            }} />
        </>
      )}
      <Offer desk={desk} record={request} complete={ticket => { setPin(''); complete(ticket); }} />
    </>
  );
}

export function ValetQueue({ desk, acceptanceOnly = false, onReturned }: {
  desk: Desk; acceptanceOnly?: boolean; onReturned?(id: string): void;
}) {
  const [cursor, page] = useState<string>();
  const [selected, choose] = useState<string>();
  const [receipt, received] = useState<Ticket>();
  const [elapsed, recordTime] = useState<number>();
  const accept = useAcceptValetCustody();
  const { data, isError, refetch } = useListValetRequests({ cursor }, {
    poll: { kind: 'handover', terminal: () => false },
  });
  const eligible = data?.requests.filter(row => !acceptanceOnly || (row.task.kind === 'HANDOVER' &&
    desk.checks?.some(check => check.state === 'acceptanceRequired' && check.businessRef === row.id))) ?? [];
  const request = eligible.find(row => row.id === selected);
  function complete(ticket: Ticket, receivedAt?: number) {
    if (receivedAt !== undefined && request?.task.kind === 'RETRIEVAL' && ticket.service.mode === 'VALET' &&
        ticket.service.custody.state === 'RETURNED') {
      onReturned?.(ticket.id);
      const seconds = Math.round((receivedAt - Date.parse(request.task.requestedAt)) / 1000);
      recordTime(seconds >= 0 ? seconds : undefined);
    }
    received(ticket);
    choose(undefined);
  }
  if (receipt?.service.mode === 'VALET') {
    const { custody } = receipt.service;
    const returned = custody.state === 'RETURNED';
    return (
      <Panel title={returned ? 'Return confirmed' : custody.handoverId ? 'Handover offered' : 'Custody accepted'}>
        <Text style={ui.text}>Bay {receipt.bayId} · {receipt.level}</Text>
        {returned && elapsed !== undefined &&
          <Notice>Request to return · {Math.floor(elapsed / 60)} min {elapsed % 60} sec</Notice>}
        <Notice>{returned ? 'Release the keys once. The attendant checks exit and the automatic fee separately.'
          : custody.handoverId ? 'Hold the keys until the incoming valet confirms acceptance.'
          : 'You are responsible for this vehicle. Verify the owner PIN before return.'}</Notice>
        {returned && <Settlement value={receipt.settlement} />}
        <SpecularButton label="Back to requests" onPress={() => received(undefined)} />
      </Panel>
    );
  }
  return (
    <Panel title={acceptanceOnly ? 'Incoming handovers' : 'Retrievals & handovers'}>
      {isError ? <Retry refresh={refetch} /> : !data ? <Notice>Checking assigned work…</Notice> : request ? (
        <View key={request.id + '-' + request.version} style={ui.stack}>
          <Text style={ui.heading}>Bay {request.bayId}</Text>
          {request.task.kind === 'HANDOVER' ? (
            <>
              <Notice>Confirm the correct vehicle and keys with the outgoing valet before taking custody.</Notice>
              {desk.can('acceptValetCustody') ? (
                <SpecularButton label="Accept custody" disabled={desk.busy} onPress={() => {
                  if (request.task.kind === 'HANDOVER') void desk.command('acceptValetCustody', request.id, accept,
                    { id: request.id, expectedVersion: request.version, handoverId: request.task.handoverId }, complete);
                }} />
              ) : <Notice>Only the assigned incoming valet may accept this vehicle.</Notice>}
            </>
          ) : (
            <>
              <Notice>Owner requested at {new Date(request.task.requestedAt).toLocaleTimeString()}</Notice>
              {desk.equipment.pinOnRequest
                ? desk.can('getParkingSession') ? <Readiness desk={desk} request={request} complete={complete} />
                  : <Notice>Current custody cannot be verified. Keep the keys.</Notice>
                : <Return desk={desk} request={request} complete={complete} />}
            </>
          )}
          <SpecularButton label="Back to requests" tone="secondary" disabled={desk.busy}
            onPress={() => { choose(undefined); desk.report(''); }} />
        </View>
      ) : (
        <>
          {!eligible.length && <Notice>No requests on this page. New assignments appear automatically.</Notice>}
          <QueuePage items={eligible} row={item => (
            <SpecularButton key={item.id} tone="secondary" disabled={desk.busy} onPress={() => choose(item.id)}
              label={(item.task.kind === 'HANDOVER' ? 'Handover' : 'Retrieve') + ' · ' + item.bayId} />
          )} />
          {cursor && <SpecularButton label="First requests" tone="secondary" disabled={desk.busy}
            onPress={() => { choose(undefined); page(undefined); }} />}
          {data.nextCursor && <SpecularButton label="More requests" tone="secondary"
            disabled={desk.busy} onPress={() => { choose(undefined); page(data.nextCursor); }} />}
        </>
      )}
    </Panel>
  );
}
