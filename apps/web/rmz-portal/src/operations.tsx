import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { Action, Card, CardGrid, Detail, Field, ItemList, ListDetail, Status } from '@rmz/web-ui';
import type { Output } from '@rmz/contracts';
import { formValues } from './forms';
import { HelpDesk, ParcelTransfer } from './support';
import { AccessRules, Alerts, SitePractice, FirstAdministrator } from './campus';
import { instant, label, localTime, type Desk, type Lobby, type Safety, type Site, type Submit } from './model';

export function Summary({ items }: { items: readonly [string, ReactNode][] }) {
  return <dl className="rmz-metrics ops-summary">{items.map(([name, value]) =>
    <div key={name}><dt>{name}</dt><dd className="ops-figure">{value}</dd></div>)}</dl>;
}

function Reviews({ data, submit }: { data: Site; submit: Submit }) {
  const prefix = useId();
  const [decision, setDecision] = useState<string>();
  const queue = useRef<HTMLElement>(null);
  const moveFocus = useRef<'next' | 'confirm' | 'refresh' | { rejectId: string } | undefined>(undefined);
  const refresh = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const panel = queue.current;
    if (!moveFocus.current || !panel || panel.closest('fieldset:disabled')) return;
    const target = moveFocus.current === 'refresh' ? refresh.current
      : typeof moveFocus.current === 'object' ? panel.ownerDocument.getElementById(moveFocus.current.rejectId)
      : panel.querySelector<HTMLButtonElement>(moveFocus.current === 'confirm' ? '[data-confirm-rejection]' : '[data-review]');
    moveFocus.current = undefined;
    (target ?? panel).focus();
  });
  return <Card ref={queue} tabIndex={-1} title="Sign-up exceptions"
      description={(data.tenant ?? 'Current tenant') + ' · ' + data.review.cases.length + ' on this page. Check the evidence before deciding.'}>
      {(data.practice || data.siteSetup) && <p>Match the case reference with the applicant and check their employment with the tenant.
        Refresh after a request in Customer.</p>}
      {data.refreshReviews && <Action ref={refresh} tone="secondary" onClick={() => submit(async () => {
        setDecision(undefined);
        const current = await data.refreshReviews!();
        moveFocus.current = 'refresh';
        return 'Review queue refreshed. Pending on this page · ' + current.cases.length + '.';
      })}>Refresh reviews</Action>}
      {!data.review.cases.length && <Status state="empty">No sign-ups need review.{(data.practice || data.siteSetup) && ' No pending access reviews on this page.'}</Status>}
      <ItemList>{data.review.cases.map(row => {
        const employee = row.reason === 'LEVEL';
        const domain = row.reason === 'DOMAIN';
        const revision = [row.caseId, row.version, row.reason, row.evidenceRef].join('/');
        const description = prefix + row.caseId;
        const rejectId = prefix + '-reject-' + row.caseId;
        const decide = (choice: 'APPROVE' | 'REJECT') => submit(async () => {
          const receipt = await data.decideVerification!({
            id: row.caseId, evidenceRef: row.evidenceRef, decision: choice, expectedVersion: row.version,
          });
          if (receipt.caseId !== row.caseId || receipt.state !== (choice === 'APPROVE' ? 'APPROVED' : 'REJECTED') ||
              receipt.version !== row.version + 1) throw new Error('UNVERIFIED');
          moveFocus.current = 'next';
          setDecision(undefined);
          const effect = domain ? choice === 'APPROVE'
            ? 'Level 1 employee access created. Ask the applicant to sign in again with a new email code.'
            : 'This application was closed without creating employee access.'
            : employee ? 'The employee can check this decision in Customer. Their pass and permissions are unchanged.' : '';
          return receipt.caseId + ' · ' + label(receipt.state) + (effect ? '. ' + effect : '');
        });
        return <div className="ops-stack" key={revision} role="group" aria-label={'Case ' + row.caseId}>
          <div className="ops-row"><strong>{row.caseId}</strong>
            <span className="ops-chip">{domain ? 'Unlisted employee · Pending' :
              employee ? 'Employee access review · Pending' : label(row.reason)}</span></div>
          <p id={description}>{domain
            ? 'Company domain sign-up. The applicant verified their work email. Approval creates level 1 employee access for this tenant and campus. Rejection closes this application.'
            : employee ? 'Verified active employment on file. This decision leaves the employee’s pass and permissions unchanged.'
              : 'Check the matching records with the tenant before deciding.'}</p>
          <Detail items={[{ label: 'Evidence', value: row.evidenceRef }, { label: 'Submitted (IST)', value: localTime(row.requestedAt) }]} />
          {data.decideVerification && (decision === revision
            ? <div className="rmz-actions"><Action data-confirm-rejection aria-describedby={description}
              tone="danger" onClick={() => decide('REJECT')}>Confirm rejection of {row.caseId}</Action>
              <Action tone="secondary" onClick={() => {
                moveFocus.current = { rejectId };
                setDecision(undefined);
              }}>Cancel</Action></div>
            : <div className="rmz-actions">
              <Action data-review aria-label={'Approve ' + row.caseId} aria-describedby={description}
                onClick={() => decide('APPROVE')}>Approve</Action>
              <Action id={rejectId} tone="secondary" aria-label={'Reject ' + row.caseId} aria-describedby={description}
                onClick={() => {
                  moveFocus.current = 'confirm';
                  setDecision(revision);
                }}>Reject</Action>
            </div>)}
        </div>;
      })}</ItemList>
      {data.reviewPages}
    </Card>;
}

export function Administration({ data, submit }: { data: Site; submit: Submit }) {
  const [grant, assigned] = useState<Output<'assignOperatorDuty'>>();
  const [confirm, setConfirm] = useState(false);
  return <><div className="ops-admin">
    <Reviews data={data} submit={submit} />
    {data.practice || data.siteSetup ? <div className="ops-stack">
      {data.siteTools}
      {data.siteSetup ? <FirstAdministrator data={data} submit={submit} />
        : data.practice && <SitePractice data={data} sample={data.practice} submit={submit} />}
    </div>
      : (data.registerTenant || data.assignOperatorDuty) && <div className="ops-stack">
    {data.registerTenant && <Card title="Register a tenant" description="Use verified references from the campus register.">
      <form className="ops-stack" onSubmit={event => {
        const { value, reset } = formValues(event);
        submit(async () => {
          const result = await data.registerTenant!({ registrationRef: value('tenant'), firstAdminRef: value('admin') });
          reset();
          return 'Tenant ' + result.tenantId + ' registered. First administrator appointment ' + result.appointmentId + '.';
        });
      }}>
        <Field required label="Registration reference" name="tenant" />
        <Field required label="First administrator reference" name="admin" />
        <Action type="submit">Register tenant</Action>
      </form>
    </Card>}
    {data.assignOperatorDuty && <Card title="Assign a gate duty" description="Use the approved roster. All times are IST.">
      <form className="ops-stack" onSubmit={event => {
        const { value, reset } = formValues(event);
        submit(async () => {
          if (value('start') >= value('end')) throw new Error('BAD_WINDOW');
          const grant = await data.assignOperatorDuty!({
            assignmentRef: value('roster'), operatorRef: value('guard'), resourceId: value('gate'), targetRole: 'guard',
            startsAt: instant(value('start')), endsAt: instant(value('end')),
          });
          reset();
          assigned(grant);
          setConfirm(false);
          return 'Guard assigned to ' + grant.resourceId + ' from ' + localTime(grant.startsAt) + '.';
        });
      }}>
        <Field label="Roster reference" name="roster" required />
        <Field label="Guard reference" name="guard" required />
        <Field label="Gate" name="gate" required />
        <Field label="Start" name="start" type="datetime-local" required />
        <Field label="End" name="end" type="datetime-local" required />
        <Action type="submit" tone="secondary">Assign guard</Action>
      </form>
      {grant && <div className="ops-stack">
        <p>{grant.grantId} · {grant.resourceId} · {localTime(grant.startsAt)} {grant.endsAt && 'to ' + localTime(grant.endsAt)}</p>
        {data.revokeGrant && (confirm ? <div className="rmz-actions">
          <Action tone="danger" onClick={() => submit(async () => {
            const result = await data.revokeGrant!({ id: grant.grantId, expectedVersion: grant.version });
            if (result.grantId !== grant.grantId) throw new Error('UNVERIFIED');
            assigned(undefined);
            setConfirm(false);
            return result.grantId + ' · Local access ' + label(result.localAccess) + ' · Legacy denial ' + label(result.legacyDenial);
          })}>Confirm revocation of {grant.grantId}</Action>
          <Action tone="secondary" onClick={() => setConfirm(false)}>Keep assignment</Action>
        </div> : <Action tone="danger" onClick={() => setConfirm(true)}>Revoke duty</Action>)}
      </div>}
    </Card>}
    </div>}
  </div>
  <CardGrid>{!data.practice && !data.siteSetup && <AccessRules data={data} submit={submit} />}<Alerts data={data} submit={submit} /></CardGrid>
  </>;
}

export function LobbyDesk({ data, submit }: { data: Lobby; submit: Submit }) {
  const requests = data.issues?.requests ?? [];
  const items = data.bookings?.items ?? [];
  return <>
    <Summary items={[['Open requests', data.issues ? requests.filter(item => item.state !== 'CLOSED').length : 'Unavailable'],
      ['Confirmed bookings', data.bookings ? items.length : 'Unavailable'],
      ['Overdue', data.issues && data.bookings ? [...requests, ...items].filter(row => row.overdue).length : 'Incomplete']]} />
    <CardGrid>
      <Card title="Requests" description="Assign open work to an eligible facilities team member.">
        {!data.issues && data.retryRequests && <>
          <Status state="error">Request feed unavailable. Check urgent work with the staffed desk.</Status>
          <Action tone="secondary" onClick={() => submit(async () => {
            await data.retryRequests!();
            return 'Request feed refreshed.';
          })}>Retry requests</Action>
        </>}
        {data.issues && !requests.length && <Status state="empty">No open requests in this tower.</Status>}
        <ItemList>{requests.map(row => <div className="ops-stack" key={row.id}>
          <div className="ops-row"><strong>{row.title}</strong><span className="ops-chip">{label(row.state)}</span></div>
          <p>{row.locationId} · {label(row.priority)} priority</p>
          {row.state === 'CLOSED'
            ? <>
              <p className="ops-muted">Closed · {localTime(row.updatedAt)}</p>
              {data.rating?.id === row.id
                ? <p>{data.rating.count ? 'Feedback · ' + (data.rating.scoreSum / data.rating.count).toFixed(1) + ' out of 5' : 'No feedback yet'}</p>
                : data.selectClosed && <Action tone="secondary" onClick={() => data.selectClosed?.(row.id)}>View feedback</Action>}
            </>
            : <p className={row.overdue ? 'ops-alert' : 'ops-muted'}>{row.overdue ? 'Overdue' : 'Due'} · {localTime(row.dueAt)}</p>}
          {data.details?.id === row.id ? <div className="ops-line">
            <p>{data.details.details}</p>
            <p>{data.details.assigneeId} · {data.details.resolution ?? data.details.progress ?? 'No progress recorded'}</p>
          </div> : data.inspectRequest && <Action tone="secondary" onClick={() => data.inspectRequest?.(row.id)}>Inspect {row.id}</Action>}
          {row.state === 'OPEN' && data.assignServiceRequest && <form className="ops-stack" onSubmit={event => {
            const { value } = formValues(event);
            submit(async () => {
              const result = await data.assignServiceRequest!({
                id: row.id, expectedVersion: row.version, assigneeId: value('assignee'), priority: row.priority,
              });
              return result.title + ' · ' + label(result.state);
            });
          }}>
            <Field required label={'Assignee for ' + row.id} name="assignee" />
            <Action type="submit">Assign request</Action>
          </form>}
        </div>)}</ItemList>
        {data.issuePages}
      </Card>
      <Card title="Bookings" description="Legacy reservations remain with their original system.">
        {!data.bookings && data.retryBookings && <>
          <Status state="error">Booking feed unavailable. Check the reservation desk.</Status>
          <Action tone="secondary" onClick={() => submit(async () => {
            await data.retryBookings!();
            return 'Booking feed refreshed.';
          })}>Retry bookings</Action>
        </>}
        {data.bookings && !items.length && <Status state="empty">No confirmed bookings in this tower.</Status>}
        <ItemList>{items.map(row => <div className="ops-line" key={row.bookingId}>
          <strong>{row.label}</strong>
          <p>{localTime(row.startsAt)} – {localTime(row.endsAt)}</p>
          <p className={row.overdue ? 'ops-alert' : 'ops-muted'}>{row.overdue ? 'Overdue · ' : ''}{label(row.owner)} · {label(row.state)}</p>
        </div>)}</ItemList>
        {data.bookingPages}
      </Card>
    </CardGrid>
    <HelpDesk data={data} submit={submit} />
    {(data.bookingPages || data.issuePages) && <Status state="pending">Counts apply to visible items.</Status>}
  </>;
}

export function Reception({ data, submit }: { data: Desk; submit: Submit }) {
  const { visits } = data.visits;
  const { parcels } = data.parcels;
  const members = visits.flatMap(visit => visit.members.map(member => ({ visit, member })));
  const [leaving, confirm] = useState<string>();
  return <>
    <Summary items={[['Expected today', visits.reduce((n, v) => n + v.totalMembers, 0)],
      ['Arrivals', visits.reduce((n, v) => n + v.arrivalCount, 0)],
      ['Parcels held', parcels.filter(row => row.state === 'HELD').length]]} />
    <CardGrid>
      <Card title="Visitor arrivals" description="Only a verified reception scan can confirm arrival.">
        {!members.length && <Status state="empty">No visits scheduled for this desk.</Status>}
        <ItemList>{members.map(({ member, visit }) => <div className="ops-stack" key={visit.id + '/' + member.memberId}>
          <div className="ops-row"><strong>{member.guestId}</strong><span className="ops-chip">{label(member.state)}</span></div>
          <div className="ops-line">
            {visit.groupLabel && <p>{visit.groupLabel}</p>}
            <p>{localTime(visit.startsAt)} – {localTime(visit.endsAt)} · {visit.meetingPlaceId}</p>
            <p className="ops-muted">Host {visit.hostId} · {visit.arrivalCount} of {visit.totalMembers} arrived</p>
          </div>
          {member.state === 'EXPECTED' && (data.scan && data.checkInVisitor
            ? <Action aria-label={'Scan pass for ' + member.guestId} onClick={() => submit(async () => {
              const { validationId, target } = await data.scan!();
              if (target.kind !== 'VISITOR' || target.id !== visit.id || target.memberId !== member.memberId ||
                  target.version !== member.version) {
                throw new Error('SCAN_MISMATCH');
              }
              const receipt = await data.checkInVisitor!({
                id: target.id, memberId: target.memberId, expectedVersion: target.version, validationId,
              });
              if (receipt.id !== visit.id || receipt.memberId !== member.memberId || receipt.version <= member.version) {
                throw new Error('UNVERIFIED');
              }
              data.onVisitChanged?.();
              return 'Arrival ' + receipt.arrivalId + ' confirmed at ' + localTime(receipt.confirmedAt) +
                '. Host notification delivery is tracked separately.';
            })}>Scan pass</Action>
            : <Status state="denied">Use an authorised reception reader for check-in.</Status>)}
          {member.state === 'ARRIVED' && data.checkOutVisitor && (
            leaving === [visit.id, member.memberId, member.version].join('/') ? <>
              <p>Checkout ends entry access for {member.guestId} immediately.</p>
              <div className="rmz-actions">
                <Action tone="danger" onClick={() => submit(async () => {
                  const receipt = await data.checkOutVisitor!({ id: visit.id, memberId: member.memberId, expectedVersion: member.version });
                  if (receipt.id !== visit.id || receipt.memberId !== member.memberId || receipt.version <= member.version) {
                    throw new Error('UNVERIFIED');
                  }
                  confirm(undefined);
                  data.onVisitChanged?.();
                  return 'Checked out at ' + localTime(receipt.checkedOutAt) + '. Entry access has ended.';
                })}>Confirm checkout of {member.guestId}</Action>
                <Action tone="secondary" onClick={() => confirm(undefined)}>Cancel</Action>
              </div>
            </> : <Action tone="secondary" aria-label={'Check out ' + member.guestId}
              onClick={() => confirm([visit.id, member.memberId, member.version].join('/'))}>Check out</Action>)}
        </div>)}</ItemList>
        {data.visitPages}
      </Card>
      <Card title="Parcel desk" description="Employee approval and collection proof are separate checks.">
        {data.refreshParcels && <Action tone="secondary" onClick={() => submit(async () => {
          await data.refreshParcels!();
          return 'Parcel approval and custody checked.';
        })}>Refresh parcels</Action>}
        {data.logParcel && <details><summary>Receive a parcel</summary>
          <form className="ops-stack" onSubmit={event => {
            const { value, reset } = formValues(event);
            const draft = data.receiveParcelDraft && (event.nativeEvent as SubmitEvent).submitter?.getAttribute('value') === 'draft';
            submit(async () => {
              const received = await data.logParcel!({ action: draft ? 'SAVE_DRAFT' : 'RECEIVE', consignmentId: value('parcel'),
                recipientId: value('recipient'), locationId: value('location') });
              if (received.locationId !== value('location') || received.state !== (draft ? 'DRAFT' : 'HELD')) {
                throw new Error('UNVERIFIED');
              }
              reset();
              if (draft) return 'Draft ' + received.id + ' saved. Confirm receipt before notifying the employee.';
              return 'Parcel ' + received.id + ' received. Check employee approval before release.';
            });
          }}>
            <Field name="parcel" label="Consignment" required />
            <Field name="recipient" label="Employee reference" required />
            <Field name="location" label="Desk reference" required />
            <Action type="submit">Log parcel</Action>
            {data.receiveParcelDraft && <Action type="submit" tone="secondary" value="draft">Save parcel draft</Action>}
          </form>
        </details>}
        {!parcels.length && <Status state="empty">No parcels at this desk.</Status>}
        <ItemList>{parcels.map(row => <div className="ops-stack" key={row.id + '/' + row.version}>
          <div className="ops-row"><strong>{row.id}</strong><span>{row.locationId}</span></div>
          <p>{label(row.state)} · Approval {label(row.release)} · Custody {label(row.custody.state)}</p>
          {row.state === 'HELD' && row.release === 'APPROVED' && row.custody.state === 'ACCEPTED' && row.mine &&
            data.recipient && data.collectParcel
            ? <form className="ops-stack" onSubmit={event => {
              const { value, reset } = formValues(event);
              const pickupCode = value('code');
              reset();
              submit(async () => {
                const recipientProofId = await data.recipient!(row.id);
                const result = await data.collectParcel!({
                  id: row.id, expectedVersion: row.version, locationId: row.locationId, recipientProofId, pickupCode,
                });
                if (result.id !== row.id || result.version <= row.version) throw new Error('UNVERIFIED');
                return 'Collection ' + result.collectionId + ' confirmed.';
              });
            }}>
              <Field label={'Pickup code for ' + row.id} type="password" inputMode="numeric" name="code"
                hint={data.sampleCode ? 'Synthetic code ' + data.sampleCode : 'Use the latest code, then scan the recipient’s employee pass.'}
                pattern="[0-9]{6,10}" minLength={6} maxLength={10}
                autoComplete="off" required />
              <Action type="submit">Verify recipient and collect</Action>
            </form>
            : row.state === 'HELD' && row.release === 'APPROVED' && row.custody.state === 'ACCEPTED' && row.mine &&
              <Status state="denied">Collection requires an authorised recipient reader and an active desk assignment.</Status>}
          <ParcelTransfer row={row} data={data} submit={submit} />
        </div>)}</ItemList>
        {data.parcelPages}
      </Card>
    </CardGrid>
    {(data.visitPages || data.parcelPages) && <Status state="pending">More desk records exist. Counts apply to visible records.</Status>}
  </>;
}

function ResponseTimer({ openedAt, asOf }: { openedAt: string; asOf: string }) {
  // Anchor to the server timestamps. Between snapshots use elapsed time,
  // so a supervisor's local timezone or wall clock cannot affect the reading.
  const baseline = Math.max(0, Date.parse(asOf) - Date.parse(openedAt));
  const [seconds, setSeconds] = useState(Math.floor(baseline / 1000));
  useEffect(() => {
    const start = performance.now();
    const update = () => setSeconds(Math.floor((baseline + performance.now() - start) / 1000));
    update();
    const timer = window.setInterval(update, 1000);
    return () => window.clearInterval(timer);
  }, [baseline]);
  return <><span>Awaiting acknowledgement</span>{' · '}
    <span role="timer" aria-label="Elapsed time since SOS" aria-live="off">
      {seconds} {seconds === 1 ? 'second' : 'seconds'} elapsed
    </span></>;
}

export function Security({ data, submit }: { data: Safety; submit: Submit }) {
  const { overview, history } = data;
  const report = data.report?.result.type === 'SECURITY_DAILY' ? data.report.result : undefined;
  const incidents = overview.rows.filter(row => row.kind === 'INCIDENT');
  const duties = overview.rows.filter(row => row.kind === 'DUTY');
  for (const alert of data.alerts?.alerts ?? []) {
    const item = incidents.find(entry => entry.incident.incidentId === alert.incidentId);
    if (!item) incidents.unshift({ kind: 'INCIDENT', incident: alert });
    else if (item.incident.version < alert.version) incidents[incidents.indexOf(item)] = { ...item, incident: alert };
  }
  return <>
    <Summary items={[['Open calls', overview.openIncidents], ['Closed calls', overview.closedIncidents],
      ['Rounds on time', overview.roundsOnTime + ' / ' + overview.roundsDue]]} />
    {data.alertFailure && <Status state="error">Active calls unavailable. Contact the staffed response desk now.</Status>}
    {data.alerts && <div aria-live="assertive" aria-atomic="true" className="ops-line">
      {data.alerts.alerts.length ? 'Urgent calls · ' + data.alerts.alerts.map(alert => alert.incidentId).join(', ') : 'No urgent calls on this page.'}
    </div>}
    {data.alertPages}
    <ListDetail list={<Card title="Campus coverage" description={'Updated ' + localTime(overview.asOf)}>
      <ItemList>{overview.rows.map(row => {
        if (row.kind === 'GATE') return <div className="ops-line" key={row.gateId}>
          <strong>{row.gateId} · {label(row.status)}</strong><span>{row.denied} entries denied</span></div>;
        if (row.kind === 'DUTY') return <div className="ops-line" key={row.dutyId}>
          <strong>{row.dutyId}</strong><span>On duty · {row.zoneId}</span></div>;
        if (row.kind === 'ROUND') return <div className="ops-line" key={row.roundId}>
          <strong>{row.roundId}</strong><span>{row.completedAt ? 'Completed ' + localTime(row.completedAt) : 'Due ' + localTime(row.dueAt)}</span>
          {Date.parse(row.completedAt ?? overview.asOf) > Date.parse(row.dueAt) &&
            <span className="ops-alert">{row.completedAt ? 'Completed late' : 'Overdue round'}</span>}
          {data.round?.roundId === row.roundId
            ? <p>Remaining checkpoints · {data.round.remainingCheckpointIds.join(', ') || 'None'}</p>
            : data.inspectRound && <Action tone="secondary" onClick={() => data.inspectRound?.(row.roundId)}>Inspect {row.roundId}</Action>}
        </div>;
        return null;
      })}</ItemList>
    </Card>}>
      <Card title="Incident response" description="Guards accept and close calls from the Security app.">
        {!incidents.length && <Status state="empty">No incidents on this page.</Status>}
        <ItemList>{incidents.map(({ incident, acknowledgedAt, arrivedAt }) => {
          const current = history?.incidentId === incident.incidentId && history.version === incident.version ? history : undefined;
          const point = current?.location;
          return <div key={incident.incidentId} className="ops-stack">
            <div className="ops-row"><strong>{incident.incidentId}</strong><span className="ops-chip">{label(incident.state)}</span></div>
            <Detail items={[
              { label: 'Opened', value: localTime(incident.openedAt) },
              { label: 'First response', value: acknowledgedAt
                ? Math.round((Date.parse(acknowledgedAt) - Date.parse(incident.openedAt)) / 1000) + ' seconds'
                : incident.state === 'OPEN' ? <ResponseTimer openedAt={incident.openedAt} asOf={overview.asOf} />
                  : 'Response time unavailable' },
              { label: 'Arrival', value: arrivedAt ? localTime(arrivedAt) : 'Not recorded' },
              { label: 'Escalation level', value: incident.escalationLevel },
            ]} />
            {current ? <>
              <p>{point ? (point.source === 'MANUAL' ? point.landmark : point.source === 'INDOOR' ? point.zoneId : 'Device location')
                + ' · ' + localTime(point.observedAt) : 'No verified location. Use the staffed response channel.'}</p>
              <details><summary>Response history</summary><ItemList>{current.history.map(entry =>
                <span key={entry.version}>{label(entry.event)} · {localTime(entry.at)}</span>)}</ItemList>{data.historyPages}</details>
            </> : data.selectIncident && <Action tone="secondary" onClick={() => data.selectIncident?.(incident.incidentId)}>Show response history</Action>}
            {incident.state !== 'CLOSED' && duties.length > 0 && data.recordIncidentResponse &&
              <form className="ops-stack" onSubmit={event => {
                const { value } = formValues(event);
                submit(async () => {
                  const targetDutyId = value('duty');
                  const result = await data.recordIncidentResponse!({ id: incident.incidentId, expectedVersion: incident.version,
                    response: { action: 'OFFER', targetDutyId } });
                  return result.incidentId + ' offered to ' + targetDutyId + '. Await guard acceptance.';
                });
              }}>
                <label className="ops-line">On-duty responder for {incident.incidentId}
                  <select name="duty" required defaultValue="" className="rmz-input">
                    <option disabled value="">Select duty</option>
                    {duties.map(row => <option key={row.dutyId} value={row.dutyId}>{row.zoneId} · {row.dutyId}</option>)}
                  </select>
                </label>
                <Action type="submit" tone="secondary">Offer {incident.incidentId}</Action>
              </form>}
            {incident.state !== 'CLOSED' && data.recordIncidentResponse && <Action tone="danger"
              aria-label={'Escalate ' + incident.incidentId} onClick={() => submit(async () => {
                const result = await data.recordIncidentResponse!({ id: incident.incidentId,
                  expectedVersion: incident.version, response: { action: 'ESCALATE' } });
                return 'Escalation recorded at level ' + result.escalationLevel + '.';
              })}>Escalate incident</Action>}
          </div>;
        })}</ItemList>
        {data.overviewPages}
      </Card>
    </ListDetail>
    {report && data.report && <Card title="Daily security report" description={data.report.day + ' · ' + label(data.report.freshness)}>
      <Status state={report.incidents !== overview.openIncidents + overview.closedIncidents ||
        data.report.freshness !== 'CURRENT' ? 'pending' : 'success'}>
        {report.incidents === overview.openIncidents + overview.closedIncidents ?
          'Incident count agrees with today’s overview.' : 'Incident count differs from today’s overview.'}
        {' '}Report updated {localTime(data.report.asOf)}.
      </Status>
      <Detail items={[
        { label: 'Staffed gates', value: report.staffedGates },
        { label: 'Guards on duty', value: report.guardsOnDuty },
        { label: 'Completed rounds', value: report.roundsCompleted },
        { label: 'Responses', value: report.responses + ' of ' + report.incidents },
        { label: 'Median response', value: report.medianResponseMs === null ? 'No responses yet' : report.medianResponseMs / 1000 + ' seconds' },
      ]} />
    </Card>}
  </>;
}
