import { useLayoutEffect, useRef, useState } from 'react';
import { ApiError } from '@rmz/api-clients';
import type { Input, Output } from '@rmz/contracts';
import {
  useGetParkingAvailability, useListBookingSlots, useListCampusOutlets, useListRetailListings, useListShuttleTimetables,
  usePreviewPublication, usePublishShuttleTimetable, useSetBookingSlotAvailability, useSetParkingAllocation,
} from '@rmz/query-hooks';
import { Action, Card, CardGrid, Detail, Field, ItemList, Status } from '@rmz/web-ui';
import { type Props, command, permitted } from './binding';
import { instant, label, localTime, type Site, type CampusControl, type Submit } from './model';
import { formValues } from './forms';
import { usePages } from './paging';

export function FirstAdministrator({ data, submit }: { data: Site; submit: Submit }) {
  const [reviewing, review] = useState(false);
  const [appointment, registered] = useState<string>();
  const [blocked, block] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const question = useRef<HTMLParagraphElement>(null);
  const nominee = data.siteSetup?.registration;
  const register = data.registerTenant;
  const title = 'First tenant administrator';
  useLayoutEffect(() => {
    if (reviewing) question.current?.focus();
  }, [reviewing]);
  if (!nominee) return <Card title={title}>
    <Status state="empty">No first administrator is configured for this tenant. Contact the site team to verify a nominee.</Status>
  </Card>;
  if (!register) return <Card title={title}><Status state="denied">Appointment unavailable on this assignment.</Status></Card>;
  if (appointment) return <Card title={title}>
    <Status state="success">Appointment {appointment} · The administrator must sign in separately with MFA.</Status>
  </Card>;
  if (blocked) return <Card title={title}>
    <Status state="conflict">Check the existing registration with the site team before making another appointment.</Status>
  </Card>;
  return <Card title={title}>
    <Detail items={[
      { label: 'Tenant', value: data.tenant }, { label: 'Campus', value: data.campus },
      { label: 'Registration', value: nominee.registrationRef }, { label: 'Verified nominee', value: nominee.firstAdminRef },
    ]} />
    <Action ref={trigger} onClick={() => review(true)} disabled={reviewing}>Review appointment</Action>
    {reviewing && <>
      <p ref={question} tabIndex={-1}>Register this tenant and grant the verified nominee tenant administrator access here?</p>
      <div className="rmz-actions">
        <Action tone="secondary" onClick={() => {
          review(false);
          queueMicrotask(() => trigger.current?.focus());
        }}>Cancel appointment</Action>
        <Action onClick={() => submit(async () => {
          const result = await register(nominee).catch(error => {
            if (error instanceof ApiError && error.code === 'CONFLICT') block(true);
            throw error;
          });
          if (result.tenantId !== data.tenant || result.campusId !== data.campus || !result.version) {
            throw new Error('UNVERIFIED');
          }
          registered(result.appointmentId);
          return 'First administrator appointed for ' + data.tenant + ' at ' + data.campus + '.';
        })}>Confirm appointment</Action>
      </div>
    </>}
  </Card>;
}

export function SitePractice({ data, sample, submit }: {
  data: Site; sample: NonNullable<Site['practice']>; submit: Submit;
}) {
  const [appointment, registered] = useState<string>();
  const [version, configured] = useState<number>();
  const [shift, assigned] = useState<string>();
  const { duty, registration, policy } = sample;
  if (!data.registerTenant && !data.configureCampusAccess && !data.assignOperatorDuty) return null;
  return <Card title="Site setup exercise" description="The pilot saves each example once. No account, access right or live duty changes.">
    {data.registerTenant && <div className="ops-line">
      <strong>Tenant and first administrator</strong>
      <p>{registration.registrationRef} · {registration.firstAdminRef}</p>
      {appointment ? <p>Practice appointment · {appointment}</p> : <Action onClick={() => submit(async () => {
        const record = await data.registerTenant!(registration);
        if (record.campusId !== data.campus || record.tenantId !== data.tenant) throw new Error('UNVERIFIED');
        registered(record.appointmentId);
        return 'Practice registration saved for ' + record.tenantId + '.';
      })}>Register sample tenant</Action>}
    </div>}
    {data.configureCampusAccess && <div className="ops-line">
      <strong>Verification rule</strong>
      <p>Register the sample tenant first. This rule requires policy version {policy.expectedVersion}.</p>
      {policy.rules.map(rule => <p key={rule.permission}>{label(rule.targetRole)} · Level {rule.minimumLevel} · {rule.permission}</p>)}
      {version ? <p>Practice rule · Version {version}</p> : <Action tone="secondary" onClick={() => submit(async () => {
        const result = await data.configureCampusAccess!(policy);
        if (result.tenantId !== data.tenant || result.campusId !== data.campus || result.version <= policy.expectedVersion) {
          throw new Error('UNVERIFIED');
        }
        configured(result.version);
        return 'Practice verification rule saved.';
      })}>Apply sample rule</Action>}
    </div>}
    {data.assignOperatorDuty && <div className="ops-line">
      <strong>Gate assignment</strong>
      <p>{duty.operatorRef} · {duty.resourceId}</p>
      <p>{localTime(duty.startsAt)} – {localTime(duty.endsAt)} IST</p>
      {shift ? <p>Practice shift · {shift}</p> : <Action tone="secondary" onClick={() => submit(async () => {
        const row = await data.assignOperatorDuty!(duty);
        if (row.role !== duty.targetRole || row.resourceId !== duty.resourceId || !row.shiftId ||
            row.startsAt !== duty.startsAt || row.endsAt !== duty.endsAt) throw new Error('UNVERIFIED');
        assigned(row.shiftId);
        return 'Practice shift saved for ' + row.resourceId + '.';
      })}>Assign sample guard</Action>}
    </div>}
  </Card>;
}

export function AccessRules({ data, submit }: { data: Site; submit: Submit }) {
  const [version, setVersion] = useState<number>();
  if (!data.configureCampusAccess || !data.tenant) return null;
  return <Card title="Employee verification" description={'Update one rule for ' + data.tenant + ' at this campus. Use the approved policy version.'}>
    <form className="ops-stack" key={version} onSubmit={event => {
      const { value } = formValues(event);
      submit(async () => {
        const minimumLevel = value('level') === '3' ? 3 : value('level') === '2' ? 2 : 1;
        const result = await data.configureCampusAccess!({
          id: data.tenant!, expectedVersion: Number(value('policyVersion')),
          verifiedDomainRef: value('domainProof') || undefined,
          rules: [{ targetRole: 'employee', permission: value('permission'), minimumLevel }],
        });
        setVersion(result.version);
        return result.tenantId + ' at ' + result.campusId + ' · Policy version ' + result.version + ' applied.';
      });
    }}>
      <Field name="policyVersion" label="Current policy version" type="number" min={0} defaultValue={version} required />
      <Field name="domainProof" label="Verified domain reference" hint="Leave blank to keep the verified domain." />
      <Field name="permission" label="Approved employee permission" required />
      <label className="ops-line">Minimum verification level
        <select className="rmz-input" name="level" defaultValue="3"><option>1</option><option>2</option><option>3</option></select>
      </label>
      <Action type="submit">Apply employee rule</Action>
    </form>
  </Card>;
}

export function Alerts({ data, submit }: { data: Site | CampusControl; submit: Submit }) {
  const [approval, review] = useState<Input<'createEmergencyBroadcast'>>();
  const [sent, setSent] = useState<Output<'createEmergencyBroadcast'>>();
  const [receipt, reconcile] = useState<Output<'getEmergencyBroadcast'>>();
  if (!data.getEmergencyBroadcast) return null;
  return <Card title="Campus alerts" description="Use a pre-approved campaign and template. A queued message does not confirm delivery.">
    {data.createEmergencyBroadcast && !approval && !sent && <form className="ops-stack" onSubmit={event => {
      const { value } = formValues(event);
      review({ kind: value('kind') === 'EMERGENCY' ? 'EMERGENCY' : 'DRILL', campaignId: value('campaign'),
        templateId: value('template'), templateVersion: Number(value('templateVersion')) });
    }}>
      <label className="ops-line">Alert type<select className="rmz-input" name="kind">
        <option value="DRILL">Drill</option><option value="EMERGENCY">Emergency</option></select></label>
      <Field name="campaign" label="Approved campaign" required />
      <Field name="template" label="Approved template" required />
      <Field name="templateVersion" label="Template version" type="number" min={1} required />
      <Action type="submit" tone="secondary">Review alert</Action>
    </form>}
    {approval && <>
      <p>Send {label(approval.kind)} at {data.campus} to approved pilot, legacy and active visitor recipients?
        {' '}{approval.campaignId} · {approval.templateId} version {approval.templateVersion}</p>
      <div className="rmz-actions">
        <Action tone="danger" onClick={() => submit(async () => {
          const result = await data.createEmergencyBroadcast!(approval);
          review(undefined);
          setSent(result);
          reconcile(undefined);
          return label(result.kind) + ' · ' + label(result.state) + '. Check delivery separately.';
        })}>Confirm {approval.kind === 'DRILL' ? 'drill' : 'emergency'}</Action>
        <Action tone="secondary" onClick={() => review(undefined)}>Cancel alert</Action>
      </div>
    </>}
    {sent && <p>{label(sent.kind)} · {sent.broadcastId} · {label(sent.state)} at submission</p>}
    <form className="ops-stack" key={sent?.broadcastId} onSubmit={event => {
      const { value } = formValues(event);
      submit(async () => {
        const id = value('broadcast');
        const result = await data.getEmergencyBroadcast!({ id });
        if (result.broadcastId !== id || (sent?.broadcastId === id && sent.kind !== result.kind)) throw new Error('UNVERIFIED');
        reconcile(result);
        return id + ' · ' + label(result.state);
      });
    }}>
      <Field label="Broadcast reference" name="broadcast" defaultValue={sent?.broadcastId} required />
      <Action type="submit" tone="secondary">Check delivery</Action>
    </form>
    {receipt && <>
      <strong>{receipt.broadcastId} · {label(receipt.kind)} · {label(receipt.state)}</strong>
      <ItemList>{receipt.cohorts.map(row => <div key={row.cohort}>
        <strong>{label(row.cohort)}</strong>
        <Detail items={[{ label: 'Intended', value: row.intended }, { label: 'Delivered', value: row.delivered },
          { label: 'Pending', value: row.pending }, { label: 'Failed', value: row.failed }]} />
        {row.intended !== row.pending + row.delivered + row.failed && <Status state="pending">Counts differ. Review delivery.</Status>}
      </div>)}</ItemList>
    </>}
    {sent && <Action tone="secondary" onClick={() => submit(async () => {
      setSent(undefined);
      reconcile(undefined);
      return 'Review the next campaign before sending.';
    })}>Review another campaign</Action>}
  </Card>;
}

type Live = Props & { submit: Submit };
function Parking({ binding, submit }: Live) {
  const result = useGetParkingAvailability({});
  const set = command(binding, 'setParkingAllocation', useSetParkingAllocation(), 'getParkingAvailability');
  const pool = result.data;
  if (!pool || pool.id !== binding.authority.resource) return <Status state="pending">Parking allocation unavailable.</Status>;
  return <Card title="Parking allocation" description={pool.id + ' · ' + localTime(pool.asOf)}>
    <p>Fixed {pool.fixedUsed} of {pool.fixedQuota} · Flexible {pool.flexibleUsed} of {pool.flexibleQuota}</p>
    {set && <form className="ops-stack" key={pool.version} onSubmit={event => {
      const { value } = formValues(event);
      submit(async () => {
        const result = await set({ id: pool.id, expectedVersion: pool.version,
          fixedQuota: Number(value('fixed')), flexibleQuota: Number(value('flexible')) });
        return 'Parking allocation updated for ' + result.id + '.';
      });
    }}>
      <Field type="number" min={0} name="fixed" label="Fixed bays" required defaultValue={pool.fixedQuota} />
      <Field type="number" min={0} name="flexible" label="Flexible bays" required defaultValue={pool.flexibleQuota} />
      <Action type="submit">Update quotas</Action>
    </form>}
  </Card>;
}

function Amenities({ binding, submit }: Live) {
  const pages = usePages();
  const result = useListBookingSlots({ from: binding.window.from, ...pages.input });
  const set = command(binding, 'setBookingSlotAvailability', useSetBookingSlotAvailability(), 'listBookingSlots', 'getBookingSlot');
  return <Card title="Amenity availability">
    {!result.data && <Status state="pending">Booking slots unavailable.</Status>}
    {!result.data?.items.length && result.data && <Status state="empty">No upcoming slots.</Status>}
    <ItemList>{result.data?.items.map(slot => <div className="ops-stack" key={slot.slotId}>
      <strong>{slot.label} · {localTime(slot.startsAt)}</strong>
      <p>{label(slot.availability)} · {slot.remaining} available</p>
      {/* The server lists slots for the assigned tower. Each slot's resource is the individual amenity. */}
      {set && <Action tone="secondary" onClick={() => submit(async () => {
        if (permitted(binding, 'getBookingSlot')) {
          const current = await binding.session.read('getBookingSlot', { id: slot.slotId });
          if (current.resourceId !== slot.resourceId || current.slotId !== slot.slotId) throw new Error('UNVERIFIED');
          if (current.version !== slot.version) throw new Error('STALE_SLOT');
        }
        const changed = await set({ id: slot.slotId, expectedVersion: slot.version,
          availability: slot.availability === 'PAUSED' ? 'PUBLISHED' : 'PAUSED' });
        return changed.label + ' · ' + label(changed.availability);
      })}>{slot.availability === 'PAUSED' ? 'Publish' : 'Pause'} {slot.label}</Action>}
    </div>)}</ItemList>
    {pages.controls('slots', result.data?.nextCursor)}
  </Card>;
}

function Shuttle({ binding, submit }: Live) {
  const pages = usePages();
  const result = useListShuttleTimetables(pages.input);
  const publish = command(binding, 'publishShuttleTimetable', usePublishShuttleTimetable(), 'listShuttleTimetables');
  return <Card title="Shuttle departures" description="Times are in IST. Review the full line before publishing.">
    {!result.data && <Status state="pending">Shuttle timetable unavailable.</Status>}
    {result.data?.timetables.length === 0 && <Status state="empty">No published lines.</Status>}
    {result.data?.timetables.map(line => <details key={line.id + '-' + line.version}>
      <summary>{line.lineName} · Version {line.version}</summary>
      <form className="ops-stack" onSubmit={event => {
        const { value } = formValues(event);
        submit(async () => {
          const runs = line.runs.map((run, i) => ({ ...run, stops: run.stops.map((stop, j) => ({
            ...stop, departureAt: instant(value(i + '-' + j)),
          })) }));
          const result = await publish!({ id: line.id, expectedVersion: line.version, lineName: line.lineName, runs });
          return result.lineName + ' published · Version ' + result.version;
        });
      }}>
        {line.runs.map((run, i) => <div className="ops-stack" key={run.runId}>
          <strong>{run.runId}</strong>
          {run.stops.map((stop, j) => <Field key={j} name={i + '-' + j} label={stop.locationId} type="datetime-local"
            disabled={!publish} required step="1" defaultValue={new Date(Date.parse(stop.departureAt) + 19800000).toISOString().slice(0, 19)} />)}
        </div>)}
        {publish && <Action type="submit">Publish timetable</Action>}
      </form>
    </details>)}
    {pages.controls('shuttles', result.data?.nextCursor)}
  </Card>;
}

function Directory({ binding }: Props) {
  const food = usePages();
  const shops = usePages();
  const outlets = permitted(binding, 'listCampusOutlets');
  const retail = permitted(binding, 'listRetailListings');
  const preview = !!binding.publicationId && permitted(binding, 'previewPublication');
  const cafes = useListCampusOutlets(food.input, { enabled: outlets });
  const listings = useListRetailListings(shops.input, { enabled: retail });
  const { resource, campus } = binding.authority;
  const wrongOutlet = resource !== campus && cafes.data?.items.some(row => row.outletId !== resource);
  const record = usePreviewPublication({ id: binding.publicationId ?? 'unselected' }, { enabled: preview });
  return <>
    {outlets && <Card title="Campus outlets">
      {wrongOutlet && <Status state="denied">Outlet assignment changed. Check your access.</Status>}
      {!wrongOutlet && cafes.data?.items.map(row => <p key={row.outletId}>{row.name} · {row.open ? 'Open' : 'Closed'}</p>)}
      {!cafes.data?.items.length && <Status state="empty">No outlets to display.</Status>}
      {!wrongOutlet && food.controls('outlets', cafes.data?.nextCursor)}
    </Card>}
    {retail && <Card title="Retail directory">
      {listings.data?.items.map(row => <p key={row.id}>{row.title} · {row.content.locationLabel} · {row.openNow ? 'Open' : 'Closed'}</p>)}
      {!listings.data?.items.length && <Status state="empty">No retail listings to display.</Status>}
      {shops.controls('listings', listings.data?.nextCursor)}
    </Card>}
    {preview && record.data && record.data.id === binding.publicationId && <Card title="Publication preview">
      <p>{record.data.draft.title} · {label(record.data.state)}</p>
    </Card>}
  </>;
}

export function CampusInventory(props: Live) {
  return <CardGrid>
    {permitted(props.binding, 'getParkingAvailability') && <Parking {...props} />}
    {permitted(props.binding, 'listBookingSlots') && <Amenities {...props} />}
    {permitted(props.binding, 'listShuttleTimetables') && <Shuttle {...props} />}
    <Directory binding={props.binding} />
  </CardGrid>;
}
