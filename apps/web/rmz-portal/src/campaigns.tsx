import { useState } from 'react';
import type { Input } from '@rmz/contracts';
import { useCancelCampusEvent, useCreateCampusEvent, useListCampusEvents } from '@rmz/query-hooks';
import { Action, Card, Detail, Field, ItemList, Status } from '@rmz/web-ui';
import { command, type Props } from './binding';
import { type Publishing, type Submit, currency, instant, label, localTime } from './model';
import { formValues } from './forms';
import { usePages } from './paging';

type Draft = Input<'createPublication'>['draft'];
type Content = Draft['content'];
const formats = ['ANNOUNCEMENT', 'HOME', 'NEWS', 'BANNER', 'OFFER', 'PAID_PLACEMENT', 'GALLERY', 'POLL', 'SURVEY', 'LISTING'] as const;
const slots = (length: number) => Array.from({ length }, (_, index) => index);

export function DraftEditor({ data, submit, changed }: {
  data: Publishing; submit: Submit; changed: (title: string, copy: string) => void;
}) {
  const [kind, choose] = useState<Content['kind']>('ANNOUNCEMENT');
  const [count, setCount] = useState(1);
  const text = kind === 'ANNOUNCEMENT' || kind === 'NEWS' || kind === 'HOME';
  const sponsored = kind === 'PAID_PLACEMENT' || kind === 'OFFER';
  const images = kind === 'BANNER' || kind === 'GALLERY' || kind === 'PAID_PLACEMENT';
  const vote = kind === 'SURVEY' || kind === 'POLL';
  const max = kind === 'GALLERY' ? 40 : kind === 'SURVEY' ? 20 : 1;
  return <Card title="New publication" description="The current tenant and campus define your audience.">
    <form className="ops-stack" onSubmit={event => {
      const { value } = formValues(event);
      submit(async () => {
        const sponsor = value('sponsorType') === 'BRAND' ? { kind: 'BRAND' as const, brandId: value('sponsor') }
          : { kind: 'OUTLET' as const, outletId: value('sponsor') };
        const photos = slots(count).map(i => ({ assetId: value('asset' + i), alt: value('alt' + i) }));
        const questions = slots(count).map(i => ({
          questionId: 'q' + (i + 1), prompt: value('prompt' + i),
          choices: value('choices' + i).split('\n').map(choice => choice.trim()).filter(Boolean)
            .map((choice, j) => ({ choiceId: 'c' + (j + 1), label: choice })),
        }));
        if (vote && questions.some(q => q.choices.length < 2 || q.choices.length > 12)) throw new Error('BAD_CHOICES');
        let content: Content;
        switch (kind) {
          case 'POLL': content = { kind, question: questions[0] }; break;
          case 'SURVEY': content = { kind, questions }; break;
          case 'BANNER': content = { kind, creative: photos[0] }; break;
          case 'GALLERY': content = { kind, eventId: value('event'), photos }; break;
          case 'OFFER': content = { kind, sponsor, terms: value('copy') }; break;
          case 'PAID_PLACEMENT': content = { kind, sponsor, campaignId: value('campaign'), creative: photos[0] }; break;
          case 'LISTING':
            if (value('open') >= value('close')) throw new Error('BAD_WINDOW');
            content = { kind, outletId: value('outlet'), locationId: value('place'), locationLabel: value('where'),
              format: value('format') === 'RETAIL' ? 'RETAIL' : 'POP_UP',
              hours: [{ startsAt: instant(value('open')), endsAt: instant(value('close')) }] };
            break;
          default: content = { kind, body: value('copy') };
        }
        await data.createPublication!({ publicationKey: crypto.randomUUID(), draft: { title: value('title'), content } });
        changed('', '');
        return 'Draft saved. Review the approved audience and select a publishing window.';
      });
    }} onInput={event => {
      const values = new FormData(event.currentTarget);
      changed(String(values.get('title') ?? ''), String(values.get('copy') ?? ''));
    }}>
      <Field label="Headline" name="title" maxLength={140} required />
      <label className="ops-line">Publication format<select name="formatType" className="rmz-input" value={kind} onChange={event => {
        choose(event.target.value as Content['kind']);
        setCount(1);
        changed(String(new FormData(event.currentTarget.form!).get('title') ?? ''), '');
      }}>{formats.map(format => <option key={format} value={format}>{label(format)}</option>)}</select></label>
      {sponsored && <>
        <label className="ops-line">Sponsor type<select className="rmz-input" name="sponsorType">
          <option value="OUTLET">Outlet</option><option value="BRAND">Brand</option></select></label>
        <Field name="sponsor" label="Sponsor reference" required />
      </>}
      {(text || kind === 'OFFER') && <label className="ops-line">{kind === 'OFFER' ? 'Offer terms' : label(kind)}
        <textarea className="rmz-input" name="copy" required maxLength={4000} /></label>}
      {kind === 'PAID_PLACEMENT' && <Field name="campaign" label="Approved campaign" required />}
      {kind === 'GALLERY' && <Field name="event" label="Event reference" required />}
      {images && slots(count).map(i => <div key={i} className="ops-line">
        <Field name={'asset' + i} label={'Approved image ' + (i + 1)} required />
        <Field name={'alt' + i} label={'Alternative text for image ' + (i + 1)} maxLength={240} required />
      </div>)}
      {vote && slots(count).map(i => <div key={i} className="ops-line">
        <Field name={'prompt' + i} label={'Question ' + (i + 1)} required maxLength={140} />
        <label className="ops-line">Choices for question {i + 1} · Enter 2 to 12, one per line
          <textarea className="rmz-input" name={'choices' + i} required /></label>
      </div>)}
      {max > 1 && <div className="rmz-actions">
        <Action tone="secondary" disabled={count >= max} onClick={() => setCount(count + 1)}>
          Add {vote ? 'question' : 'image'}</Action>
        <Action tone="secondary" disabled={count <= 1} onClick={() => setCount(count - 1)}>Remove last</Action>
      </div>}
      {kind === 'LISTING' && <>
        <label className="ops-line">Location type<select name="format" className="rmz-input">
          <option value="RETAIL">Retail</option><option value="POP_UP">Pop-up</option></select></label>
        <Field name="outlet" label="Outlet reference" required />
        <Field name="place" label="Location reference" required />
        <Field name="where" label="Directions" required maxLength={140} />
        <Field name="open" label="Opens (IST)" type="datetime-local" required />
        <Field name="close" label="Closes (IST)" type="datetime-local" required />
      </>}
      <Action type="submit">Save draft</Action>
    </form>
  </Card>;
}

export function Creative({ data, submit }: { data: Publishing; submit: Submit }) {
  const record = data.publication!;
  const { content } = record.draft;
  const questions = content.kind === 'POLL' ? [content.question] : content.kind === 'SURVEY' ? content.questions : [];
  const results = data.survey;
  return <>
    <p className="ops-muted">{label(content.kind)} · {record.id} · Version {record.version}</p>
    {'body' in content && <p className="ops-copy">{content.body}</p>}
    {'sponsor' in content && <p>{label(content.sponsor.kind)} · {content.sponsor.kind === 'BRAND'
      ? content.sponsor.brandId : content.sponsor.outletId}</p>}
    {content.kind === 'OFFER' && <p>{content.terms}</p>}
    {content.kind === 'PAID_PLACEMENT' && <p>Campaign {content.campaignId}</p>}
    {'creative' in content && <p>{content.creative.assetId} · {content.creative.alt}</p>}
    {content.kind === 'GALLERY' && <><p>Event {content.eventId}</p>
      <ItemList>{content.photos.map((photo, i) => <p key={i}>{photo.assetId} · {photo.alt}</p>)}</ItemList></>}
    {content.kind === 'LISTING' && <><p>{label(content.format)} · {content.outletId} · {content.locationLabel}</p>
      {content.hours.map(hour => <p key={hour.startsAt}>{localTime(hour.startsAt)} to {localTime(hour.endsAt)}</p>)}</>}
    {results && <p>Responses · {results.responses}</p>}
    {questions.map(question => <div className="ops-line" key={question.questionId}>
      <strong>{question.prompt}</strong>
      {question.choices.map(choice => {
        const responses = results?.counts.find(row => row.questionId === question.questionId && row.choiceId === choice.choiceId);
        return <p key={choice.choiceId}>{choice.label}{results && ' · ' + (responses?.count ?? 'Unavailable')}</p>;
      })}
    </div>)}
    {data.revisePublication && <details key={record.version}><summary>Revise publication</summary>
      <form className="ops-stack" onSubmit={event => {
        const { value } = formValues(event);
        submit(async () => {
          const revised = 'body' in content ? { ...content, body: value('body') }
            : content.kind === 'OFFER' ? { ...content, terms: value('body') } : content;
          const result = await data.revisePublication!({ id: record.id, expectedVersion: record.version,
            draft: { title: value('headline'), content: revised } });
          return 'Revision saved · Version ' + result.version;
        });
      }}>
        <Field name="headline" label="Revised headline" defaultValue={record.draft.title} maxLength={140} required />
        {('body' in content || content.kind === 'OFFER') &&
          <label className="ops-line">Revised text<textarea className="rmz-input" name="body" maxLength={4000}
            defaultValue={'body' in content ? content.body : content.terms} required /></label>}
        <Action type="submit">Save revision</Action>
      </form>
    </details>}
  </>;
}

const eventTimes = [['salesOpenAt', 'Sales open'], ['salesCloseAt', 'Sales close'], ['admissionOpensAt', 'Doors open'],
  ['admissionClosesAt', 'Admission ends'], ['startsAt', 'Event starts'], ['endsAt', 'Event ends']] as const;

export function CampusEvents({ binding, submit }: Props & { submit: Submit }) {
  const pages = usePages();
  const [cancel, select] = useState<string>();
  const result = useListCampusEvents(pages.input);
  const create = command(binding, 'createCampusEvent', useCreateCampusEvent(), 'listCampusEvents');
  const withdraw = command(binding, 'cancelCampusEvent', useCancelCampusEvent(), 'listCampusEvents');
  const edit = binding.role === 'content';
  return <Card title="Campus events" description="All times are IST. Sales, admission and event hours may differ.">
    {edit && create && <details><summary>New event</summary>
      <form className="ops-stack" onSubmit={event => {
        const { value, reset } = formValues(event);
        submit(async () => {
          const created = await create({ eventRef: value('eventRef'), title: value('eventTitle'), venueId: value('venue'),
            doorIds: value('doors').split(',').map(id => id.trim()), pricePaise: Number(value('price')), capacity: Number(value('capacity')),
            startsAt: instant(value('startsAt')), endsAt: instant(value('endsAt')), salesOpenAt: instant(value('salesOpenAt')),
            salesCloseAt: instant(value('salesCloseAt')), admissionOpensAt: instant(value('admissionOpensAt')),
            admissionClosesAt: instant(value('admissionClosesAt')) });
          reset();
          return created.title + ' · ' + label(created.state);
        });
      }}>
        <Field name="eventRef" label="Approved event reference" required />
        <Field name="eventTitle" label="Event title" maxLength={160} required />
        <Field name="venue" label="Venue reference" required />
        <Field name="doors" label="Door references" hint="Separate multiple doors with a comma." required />
        <Field name="price" label="Ticket price in paise" type="number" min={0} required />
        <Field name="capacity" label="Capacity" type="number" min={1} required />
        {eventTimes.map(([name, title]) => <Field key={name} name={name} label={title} type="datetime-local" required />)}
        <Action type="submit">Publish event</Action>
      </form>
    </details>}
    {!result.data && <Status state="pending">Event schedule unavailable.</Status>}
    {result.data?.items.length === 0 && <Status state="empty">No scheduled events.</Status>}
    <ItemList>{result.data?.items.map(event => <div className="ops-stack" key={event.id}>
      <strong>{event.title} · {label(event.state)}</strong>
      <Detail items={[{ label: 'Venue', value: event.venueId }, { label: 'Doors', value: event.doorIds.join(', ') },
        { label: 'Ticket', value: currency(event.pricePaise) }, { label: 'Capacity', value: event.capacity },
        ...eventTimes.map(([name, title]) => ({ label: title, value: localTime(event[name]) }))]} />
      {edit && withdraw && event.state === 'PUBLISHED' && (cancel === event.id ? <div className="rmz-actions">
        <Action tone="danger" onClick={() => submit(async () => {
          const receipt = await withdraw({ id: event.id, expectedVersion: event.version });
          select(undefined);
          return receipt.title + ' · ' + label(receipt.state) + '. Check refunds separately.';
        })}>Confirm cancellation</Action>
        <Action tone="secondary" onClick={() => select(undefined)}>Keep event</Action>
      </div> : <Action tone="danger" onClick={() => select(event.id)}>Cancel {event.title}</Action>)}
    </div>)}</ItemList>
    {pages.controls('events', result.data?.nextCursor)}
  </Card>;
}
