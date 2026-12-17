import { useState } from 'react';
import { ApiError } from '@rmz/api-clients';
import type { Output } from '@rmz/contracts';
import { Action, Card, Detail, Field, ItemList, Status } from '@rmz/web-ui';
import { command, localTime, RefreshRequired, type Additional, type Portal } from './model';
import { useFeedback } from './feedback';

type RepairSummary = Output<'createServiceRequest'>;
type RepairRecord = Output<'getServiceRequest'>;
type Thread = Output<'getHelpHistory'>;
type HelpSummary = Thread['helpCase'];

const text = (data: FormData, name: string) => String(data.get(name)).trim();
const label = (state: string) => state.toLowerCase().replaceAll('_', ' ');

function useWorkplaceFeedback({ additional, can }: Portal) {
  const { run, busy, message, show } = useFeedback();
  const [pending, setPending] = useState<string>();
  async function send<T>(id: string, perform: () => Promise<T>) {
    try { return await perform(); }
    catch (error) {
      if (error instanceof ApiError && error.retry === 'LOOKUP') setPending(id);
      throw error;
    }
  }
  function check(open: (id: string, version: number) => Promise<void>) {
    if (!pending) return null;
    return <>
      <Status state="pending">Check with the lobby before resubmitting. Reference {pending}</Status>
      {additional && can('getWorkplaceOperation') &&
        <Action busy={busy} onClick={() => void run(async () => {
          const { result } = await additional.getWorkplaceOperation({ id: pending });
          if (result.state !== 'COMMITTED') {
            show({ state: 'pending', text: 'The original request still needs review.' });
            return;
          }
          await open(result.recordId, result.version);
          setPending(undefined);
        })}>Check original request</Action>}
    </>;
  }
  return { run, busy, message, pending, check, send };
}

export function Repair(props: Portal) {
  const { assignment, actions, additional, can } = props;
  const [list, setList] = useState<Output<'listServiceRequests'>>();
  const [request, setRequest] = useState<RepairSummary | RepairRecord>();
  const [rated, setRated] = useState(new Set<string>());
  const [ratings, setRatings] = useState(new Map<string, string>());
  const { run, busy, message, pending, check, send } = useWorkplaceFeedback(props);
  if (!can('createServiceRequest') || !can('getServiceRequest')) {
    return <Status state="denied">Repairs are outside your assignment.</Status>;
  }
  async function open(id: string, version: number) {
    setRequest(undefined);
    const detail = await actions.getServiceRequest({ id });
    if (detail.id !== id || detail.version < version) throw new RefreshRequired();
    setRequest(detail);
  }

  return <Card title="Workplace repair" description={'Request help for ' + assignment.team + '.'}>
    {message}
    {pending ? check(open)
      : request ? <>
        <Detail items={[
          { label: 'Request', value: request.title }, { label: 'Location', value: request.locationId },
          { label: 'Status', value: label(request.state) }, { label: 'Updated', value: localTime(request.updatedAt) },
          { label: 'Reference', value: request.id },
          ...(request.state !== 'CLOSED' ? [{ label: 'Target', value: localTime(request.dueAt)
            + (request.overdue ? ' · overdue' : '') }] : []),
          ...('details' in request ? [{ label: 'Details', value: request.details },
            { label: 'Progress', value: request.progress ?? 'No update yet' },
            ...(request.resolution ? [{ label: 'Resolution', value: request.resolution }] : [])] : []),
        ]} />
        {request.state === 'CLOSED' && additional && can('submitRating') &&
          <Rating key={request.id} id={request.id} api={additional} rated={rated.has(request.id)}
            pending={ratings.get(request.id)}
            setPending={ref => setRatings(previous => new Map(previous).set(request.id, ref))}
            canCheck={can('getContentOperation')} onRated={() => setRated(previous => new Set(previous).add(request.id))} />}
        <div className="rmz-actions">
          <Action tone="secondary" busy={busy} onClick={() => void run(() => open(request.id, request.version))}>
            Refresh repair
          </Action>
          <Action tone="secondary" disabled={busy} onClick={() => setRequest(undefined)}>New repair</Action>
        </div>
      </> : <form className="tenant-stack" autoComplete="off" onSubmit={e => {
        e.preventDefault();
        const data = new FormData(e.currentTarget);
        void run(async () => {
          const cmd = command<'createServiceRequest'>({ requestRef: crypto.randomUUID(), locationId: text(data, 'room'),
            title: text(data, 'subject'), details: text(data, 'details') });
          const receipt = await send(cmd.idempotencyKey, () => actions.createServiceRequest(cmd));
          setList(undefined);
          setRequest(receipt);
        });
      }}>
        {assignment.pilot ? <label>Location
          <select className="rmz-input" name="room" required>
            {assignment.pilot.locations.map(place => <option key={place.id} value={place.id}>{place.label}</option>)}
          </select>
        </label> : <Field name="room" label="Room reference" required maxLength={128} />}
        <Field name="subject" label="Subject" required maxLength={120} />
        <Field name="details" label="What needs fixing?" required maxLength={1000} />
        <Action type="submit" busy={busy}>Send repair request</Action>
      </form>}
    {!pending && additional && can('listServiceRequests') && <>
      <Action tone="secondary" busy={busy} onClick={() => void run(async () => {
        setList(undefined);
        setList(await additional.listServiceRequests({ openOnly: false, cursor: list?.nextCursor ?? undefined }));
      })}>{list?.nextCursor ? 'Next repairs' : list ? 'Reload repairs' : 'View my repairs'}</Action>
      {list && !list.requests.length && <Status state="empty">No repairs filed.</Status>}
      {list && <ItemList>{list.requests.map(item => <div key={item.id} className="tenant-row">
        <span>{item.title} · {label(item.state)}</span>
        <Action tone="secondary" busy={busy} aria-label={'Open repair ' + item.title}
          onClick={() => void run(() => open(item.id, item.version))}>Open</Action>
      </div>)}</ItemList>}
    </>}
  </Card>;
}

function Rating({ api, id, rated, onRated, canCheck, pending, setPending }: {
  pending?: string; setPending: (reference: string) => void;
  api: Additional; id: string; rated: boolean; onRated: () => void; canCheck: boolean;
}) {
  const { run, busy, message, show } = useFeedback();
  if (rated) return <Status state="success">Repair rating recorded.</Status>;
  if (pending) return <>
    {message}
    <Status state="pending">Rating awaiting verification. Reference {pending}</Status>
    <Action busy={busy} disabled={!canCheck} onClick={() => void run(async () => {
      const { outcome } = await api.getContentOperation({ operation: 'submitRating', id: pending });
      if (outcome.status === 'COMMITTED') onRated();
      else show({ state: 'pending', text: 'No confirmed rating yet.' });
    })}>Check rating status</Action>
  </>;
  return <form className="tenant-stack" onSubmit={event => {
    event.preventDefault();
    const score = Number(new FormData(event.currentTarget).get('score'));
    void run(async () => {
      const cmd = command<'submitRating'>({ kind: 'SERVICE', evidenceId: id, score });
      try {
        await api.submitRating(cmd);
        onRated();
      } catch (error) {
        if (error instanceof ApiError && error.retry === 'LOOKUP') setPending(cmd.idempotencyKey);
        throw error;
      }
    });
  }}>
    {message}
    <label>Rate this repair
      <select className="rmz-input" name="score" required defaultValue="">
        <option value="">Choose a score</option>
        {[1, 2, 3, 4, 5].map(n => <option key={n} value={n}>{n} out of 5</option>)}
      </select>
    </label>
    <Action type="submit" busy={busy}>Send rating</Action>
  </form>;
}

export function Help(props: Portal) {
  const { additional, can } = props;
  const [list, setList] = useState<Output<'listHelpCases'>>();
  const [thread, setThread] = useState<Thread>();
  const [selected, setSelected] = useState<HelpSummary>();
  const { run, busy, message, pending, check, send } = useWorkplaceFeedback(props);
  if (!additional || !can('openHelpCase') || !can('getHelpHistory')) return null;
  const api = additional;
  async function read(id: string, version: number, previous?: Thread) {
    const page = await api.getHelpHistory({ id, cursor: previous?.nextCursor ?? undefined });
    if (page.helpCase.id !== id || page.helpCase.version < version ||
        (previous && (previous.helpCase.version !== page.helpCase.version || previous.helpCase.id !== id))) {
      throw new RefreshRequired();
    }
    setSelected(page.helpCase);
    setThread(previous ? { ...page, messages: [...previous.messages, ...page.messages] } : page);
  }
  async function open(item: HelpSummary) {
    setThread(undefined);
    setSelected(item);
    await read(item.id, item.version);
  }
  return <Card title="Lobby help desk" description="Ask the lobby a question or follow up on a ticket.">
    {message}
    {pending ? check((id, version) => read(id, version)) : selected ? <>
      <Detail items={[{ label: 'Subject', value: selected.subject }, { label: 'Channel', value: label(selected.channel) },
        { label: 'Status', value: label(selected.state) }, { label: 'Reference', value: selected.id }]} />
      {thread && <ItemList>{thread.messages.map(item => <div key={item.id}>
        <strong>{item.sender === 'REQUESTER' ? 'You' : 'Lobby'}</strong> · {localTime(item.sentAt)}
        <p>{item.body}</p>
      </div>)}</ItemList>}
      {thread?.nextCursor && <Action tone="secondary" busy={busy}
        onClick={() => void run(() => read(selected.id, selected.version, thread))}>More messages</Action>}
      {thread && !thread.nextCursor && selected.state === 'OPEN' && can('replyToHelpCase') &&
        <form key={selected.id + selected.version} autoComplete="off" className="tenant-stack" onSubmit={event => {
          event.preventDefault();
          const body = text(new FormData(event.currentTarget), 'reply');
          void run(async () => {
            const cmd = command<'replyToHelpCase'>({ id: selected.id, expectedVersion: selected.version,
              messageRef: crypto.randomUUID(), body });
            const result = await send(cmd.idempotencyKey, () => api.replyToHelpCase(cmd));
            setList(undefined);
            if (result.id !== selected.id || result.version <= selected.version) throw new RefreshRequired();
            await open(result);
          });
        }}>
          <Field name="reply" label="Reply to the lobby" required maxLength={1000} />
          <Action type="submit" busy={busy}>Send reply</Action>
        </form>}
      <div className="rmz-actions">
        <Action tone="secondary" busy={busy} onClick={() => void run(() => open(selected))}>Refresh conversation</Action>
        <Action tone="secondary" disabled={busy} onClick={() => { setSelected(undefined); setThread(undefined); }}>New question</Action>
      </div>
    </> : <form className="tenant-stack" autoComplete="off" onSubmit={event => {
      event.preventDefault();
      const data = new FormData(event.currentTarget);
      void run(async () => {
        const cmd = command<'openHelpCase'>({ caseRef: crypto.randomUUID(), subject: text(data, 'question'),
          body: text(data, 'body'), channel: data.get('channel') === 'TICKET' ? 'TICKET' : 'CHAT' });
        const result = await send(cmd.idempotencyKey, () => api.openHelpCase(cmd));
        setList(undefined);
        await open(result);
      });
    }}>
      <label>Contact method
        <select name="channel" className="rmz-input"><option value="CHAT">Chat</option><option value="TICKET">Ticket</option></select>
      </label>
      <Field label="Question" name="question" required maxLength={120} />
      <Field label="Message for the lobby" name="body" required maxLength={1000} />
      <Action type="submit" busy={busy}>Ask the lobby</Action>
    </form>}
    {!pending && can('listHelpCases') && <>
      <Action tone="secondary" busy={busy} onClick={() => void run(async () => {
        setList(undefined);
        setList(await api.listHelpCases({ cursor: list?.nextCursor ?? undefined }));
      })}>{list?.nextCursor ? 'Next conversations' : list ? 'Refresh my questions' : 'View my questions'}</Action>
      {list && !list.cases.length && <Status state="empty">No questions filed.</Status>}
      {list && <ItemList>{list.cases.map(item => <div className="tenant-row" key={item.id}>
        <span>{item.subject} · {label(item.state)}</span>
        <Action tone="secondary" busy={busy} aria-label={'Read conversation ' + item.subject}
          onClick={() => void run(() => open(item))}>Read</Action>
      </div>)}</ItemList>}
    </>}
  </Card>;
}
