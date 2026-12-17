import { useState } from 'react';
import { ApiError } from '@rmz/api-clients';
import type { Output } from '@rmz/contracts';
import { Action, Card, CardGrid, Detail, Field, ItemList, Status } from '@rmz/web-ui';
import { command, localTime, type Parking, type Portal } from './model';
import { Usage } from './usage';
import { Repair, Help } from './workplace';
import { Metrics, useFeedback } from './feedback';

type Props = Portal & { ended: Set<string> };

export function Company(props: Props) {
  return <div className="tenant-stack">
    <CardGrid>
      <div className="tenant-stack"><ParkingAllocation {...props} /><Visitors {...props} /></div>
      <div className="tenant-stack"><Benefits {...props} /><Offers {...props} /></div>
    </CardGrid>
    <CardGrid><Repair {...props} /><Help {...props} /></CardGrid>
    <Usage {...props} />
  </div>;
}

function ParkingAllocation({ actions, can, additional, assignment, ended, roster }: Props) {
  const [pool, setPool] = useState<Parking>();
  const [fixed, setFixed] = useState('');
  const [unknown, setUnknown] = useState<{ id: string; target: string }>();
  const [inventory, setInventory] = useState<Output<'listParkingBays'>>();
  const bays = inventory?.bays ?? [];
  const [bayId, setBayId] = useState('');
  const [vehicle, setVehicle] = useState('');
  const bay = bays.find(item => item.id === bayId && item.pool === 'FIXED' && !item.occupied);
  const labels = new Map(assignment.people.flatMap(person => person.vehicleId && !ended.has(person.id)
    ? [[person.vehicleId, person.label + ' · ' + person.vehicleId] as const] : []));
  const vehicles = assignment.pilot && [...assignment.pilot.vehicles, ...labels.keys()]
    .filter(id => !bays.some(item => item.fixedVehicleId === id));
  const validVehicle = vehicles?.includes(vehicle);
  const paused = !!roster && roster.state !== 'ready';
  const { run, busy, show, message } = useFeedback();
  const quota = pool ? pool.fixedQuota + pool.flexibleQuota : 0;
  const flexible = quota - Number(fixed);
  const reserved = bays.filter(item => item.pool === 'FIXED' && !item.occupied && item.fixedVehicleId).length;
  const valid = pool && !!fixed && Number.isInteger(Number(fixed)) && Number(fixed) >= pool.fixedUsed + reserved && flexible >= pool.flexibleUsed;

  async function update(next: Parking) {
    setPool(next);
    setFixed(String(next.fixedQuota));
    setInventory(undefined);
    setBayId('');
    setVehicle('');
    if (additional && can('listParkingBays')) {
      const page = await additional.listParkingBays({});
      setInventory(page);
    }
  }
  function assign() {
    if (!additional || !bay || unknown || paused || !can('assignParkingBay') || (!bay.fixedVehicleId && !validVehicle)) return;
    void run(async () => {
      const fixedVehicleId = bay.fixedVehicleId ? null : vehicle;
      const write = command<'assignParkingBay'>({ id: bay.id, fixedVehicleId, expectedVersion: bay.version });
      try {
        const result = await additional.assignParkingBay(write);
        if (result.id !== bay.id || result.fixedVehicleId !== fixedVehicleId || result.version <= bay.version) {
          throw new ApiError('UNKNOWN_OUTCOME', 'bay');
        }
      } catch (error) {
        if (error instanceof ApiError && error.retry === 'LOOKUP') setUnknown({ id: write.idempotencyKey, target: bay.id });
        else setPool(undefined);
        throw error;
      }
      setInventory(undefined);
      setPool(undefined);
      await update(await actions.getParkingAvailability({}));
      show({ state: 'success', text: fixedVehicleId ? bay.id + ' assigned to ' + fixedVehicleId + '.'
        : bay.id + ' is back in the fixed pool.' });
    });
  }
  function load() {
    void run(async () => {
      if (unknown) {
        const check = await actions.getMobilityOperation({ id: unknown.id });
        if (check.id !== unknown.id || check.result.state !== 'COMMITTED' || check.result.entityId !== unknown.target) {
          show({ state: 'pending', text: 'The allocation is unconfirmed. Check with parking operations before trying again.' });
          return;
        }
      }
      setPool(undefined);
      await update(await actions.getParkingAvailability({}));
      setUnknown(undefined);
    });
  }
  if (!can('getParkingAvailability')) return <Status state="denied">Parking is outside your assignment.</Status>;
  return <Card title="Parking allocation" description="Fixed bays stay assigned. Flexible bays are shared across your company.">
    {message}
    {pool && <>
      <Metrics rows={[['Quota', quota], ['Fixed', pool.fixedQuota], ['Flexible', pool.flexibleQuota]]} />
      <Detail items={[{ label: 'In use', value: pool.fixedUsed + ' fixed · ' + pool.flexibleUsed + ' flexible' },
        ...pool.levels.map(row => ({ label: row.level + ' free', value: row.fixedFree + ' fixed · ' + row.flexibleFree + ' flexible' }))]} />
      <p className="rmz-hint">As of {new Date(pool.asOf).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })} IST</p>
      {can('setParkingAllocation') && <form className="tenant-stack" onSubmit={e => {
        e.preventDefault();
        if (unknown || !valid) return;
        void run(async () => {
          const write = command<'setParkingAllocation'>({ id: pool.id, expectedVersion: pool.version,
            fixedQuota: Number(fixed), flexibleQuota: flexible });
          try {
            const next = await actions.setParkingAllocation(write);
            if (next.id !== pool.id || next.version <= pool.version || next.fixedQuota !== Number(fixed)
                || next.flexibleQuota !== flexible) throw new ApiError('UNKNOWN_OUTCOME', 'allocation');
            await update(next);
            show({ state: 'success', text: 'Allocation saved for this campus.' });
          } catch (error) {
            if (error instanceof ApiError && error.retry === 'LOOKUP') setUnknown({ id: write.idempotencyKey, target: pool.id });
            else setPool(undefined);
            throw error;
          }
        });
      }}>
        <Field label="Fixed bays" type="number" min={pool.fixedUsed + reserved} max={quota - pool.flexibleUsed}
          value={fixed} required disabled={busy || !!unknown} onChange={e => setFixed(e.target.value)}
          hint={valid ? flexible + ' flexible bays will remain.' : undefined}
          error={valid ? undefined : 'Keep the total within quota and cover occupied and reserved bays.'} />
        <Action type="submit" busy={busy} disabled={!!unknown || !valid || Number(fixed) === pool.fixedQuota}>Save allocation</Action>
      </form>}
      {additional && inventory && <>
        <Detail items={bays.map(item => ({ label: item.level + ' · ' + item.id,
          value: (item.pool === 'FIXED' ? 'Fixed' : 'Flexible') + (item.occupied ? ' · occupied' : ' · free')
            + (item.fixedVehicleId ? ' · ' + item.fixedVehicleId : '') }))} />
        {inventory.nextCursor && <Action tone="secondary" busy={busy} onClick={() => void run(async () => {
          const page = await additional.listParkingBays({ cursor: inventory.nextCursor });
          setInventory({ bays: [...bays, ...page.bays], nextCursor: page.nextCursor });
        })}>Load more bays</Action>}
        {vehicles && can('assignParkingBay') && !!pool.fixedQuota && <fieldset className="tenant-stack" disabled={busy || !!unknown || paused}>
          <label>Unoccupied fixed bay
            <select className="rmz-input" value={bay?.id ?? ''} onChange={e => { setBayId(e.target.value); setVehicle(''); }}>
              <option value="">Choose a bay</option>
              {bays.filter(b => b.pool === 'FIXED' && !b.occupied).map(b =>
                <option key={b.id} value={b.id}>{b.level} · {b.id} · {b.fixedVehicleId ?? 'unassigned'}</option>)}
            </select>
          </label>
          {bay && !bay.fixedVehicleId && <label>Employee vehicle
            <select name="vehicle" className="rmz-input" value={validVehicle ? vehicle : ''} onChange={e => setVehicle(e.target.value)}>
              <option value="">Choose a vehicle</option>
              {vehicles.map(id => <option key={id} value={id}>{labels.get(id) ?? id}</option>)}
            </select>
          </label>}
          <Action disabled={!bay || (!bay.fixedVehicleId && !validVehicle)} onClick={assign}>
            {bay?.fixedVehicleId ? 'Release fixed assignment' : 'Assign fixed bay'}
          </Action>
        </fieldset>}
      </>}
    </>}
    <Action tone="secondary" disabled={!!unknown && !can('getMobilityOperation')} busy={busy} onClick={load}>
      {unknown ? 'Check original change' : pool ? 'Reload parking' : 'View bay availability'}
    </Action>
  </Card>;
}

function Benefits({ ended, assignment, actions, can }: Props) {
  const [person, setPerson] = useState('');
  const [choice, setChoice] = useState(0);
  const [pending, setPending] = useState<string>();
  const [done, setDone] = useState(false);
  const { run, busy, message, show } = useFeedback();
  const approved = new Set(assignment.vouchers.flatMap(offer =>
    offer.beneficiaryId && offer.issuanceId ? [offer.beneficiaryId] : []));
  const active = assignment.people.filter(person => !ended.has(person.id));
  const people = assignment.pilot ? [
    ...(approved.has('pilot-employee') ? [{ id: 'pilot-employee', label: 'Pilot employee' }] : []),
    ...active.flatMap(person => person.principal && approved.has(person.principal)
      ? [{ id: person.principal, label: person.label }] : []),
  ] : active;
  const selected = people.find(p => p.id === person);
  // A schedule is shared by many people. Its issuance reference belongs to
  // exactly one approved beneficiary, even if another member picks the same offer.
  const offers = assignment.vouchers.filter(offer => assignment.pilot
    ? offer.issuanceId && offer.beneficiaryId === (selected?.id ?? people[0]?.id)
    : !offer.beneficiaryId || offer.beneficiaryId === selected?.id);
  const offer = offers[choice];
  if (!can('issueVoucher')) return <Status state="denied">Your role cannot issue benefits.</Status>;
  if ((!offer || people.length === 0) && !pending) return <Status state="empty">No eligible people or benefits on this assignment.</Status>;
  return <Card title={assignment.pilot ? 'Employee vouchers' : 'Recurring benefits'} description="Choose a member and check the schedule before issuing a voucher.">
    {offer && <fieldset className="tenant-stack" disabled={busy || !!pending || done}>
      <label>Team member
        <select className="rmz-input" value={selected?.id ?? ''} onChange={e => { setPerson(e.target.value); setChoice(0); }}>
          <option value="">Choose an employee</option>
          {people.map(p => <option key={p.id} value={p.id}>{p.label}</option>)}
        </select>
      </label>
      <label>Benefit
        <select className="rmz-input" value={choice} onChange={e => setChoice(Number(e.target.value))}>
          {offers.map((v, i) => <option key={v.scheduleId} value={i}>{v.label}</option>)}
        </select>
      </label>
      <Detail items={[
        { label: 'Schedule', value: offer.recurrence },
        { label: 'Valid from', value: localTime(offer.validFrom) },
        { label: 'Maximum uses', value: offer.maxUses },
        { label: 'Expires', value: localTime(offer.expiresAt) },
      ]} />
    </fieldset>}
    {message}
    {pending ? <Action busy={busy} disabled={!can('getFinanceOperation')} onClick={() => void run(async () => {
      const state = await actions.getFinanceOperation({ id: pending });
      if (state.status === 'COMMITTED' && state.resultId) {
        setDone(true); setPending(undefined);
        show({ state: 'success', text: 'Finance confirmed the original voucher.' });
      } else show({ state: 'pending', text: 'Finance review pending. Do not issue another voucher.' });
    })}>Check voucher status</Action>
      : done ? <Action tone="secondary" onClick={() => { setDone(false); setPerson(''); show(undefined); }}>Choose another benefit</Action>
        : <Action busy={busy} disabled={!selected} onClick={() => void run(async () => {
          if (!selected || !offer) return;
          const { resourceId, scheduleId, useFor, validFrom, expiresAt, benefit, maxUses } = offer;
          const write = command<'issueVoucher'>({ issuanceId: offer.issuanceId ?? crypto.randomUUID(), beneficiaryId: selected.id,
            resourceId, scheduleId, useFor, validFrom, expiresAt, benefit, maxUses });
          try {
            const receipt = await actions.issueVoucher(write);
            if (receipt.beneficiaryId !== selected.id || receipt.scheduleId !== scheduleId || receipt.resourceId !== resourceId
                || receipt.useFor !== useFor || receipt.maxUses !== maxUses || receipt.expiresAt !== expiresAt
                || receipt.validFrom !== validFrom || receipt.benefit.kind !== benefit.kind ||
                (benefit.kind === 'DISCOUNT' && receipt.benefit.kind === 'DISCOUNT' && receipt.benefit.basisPoints !== benefit.basisPoints)) {
              throw new ApiError('UNKNOWN_OUTCOME', 'voucher');
            }
            setDone(true);
            show({ state: 'success', text: offer.label + ' confirmed for ' + selected.label
              + '. Reference ' + receipt.voucherId + '. Eligibility is checked again at use.' });
          } catch (error) {
            if (error instanceof ApiError && error.retry === 'LOOKUP') setPending(write.idempotencyKey);
            throw error;
          }
        })}>Issue voucher</Action>}
  </Card>;
}

function Visitors({ assignment, actions, additional, can }: Portal) {
  const [visits, setVisits] = useState<Output<'listExpectedVisitors'>>();
  const [blocked, setBlocked] = useState<string>();
  const { run, busy, message, show } = useFeedback();
  const from = new Date(assignment.asOfDay + 'T00:00:00+05:30');
  async function load(cursor?: string) {
    setVisits(undefined);
    setVisits(await actions.listExpectedVisitors({ from: from.toISOString(), until: new Date(+from + 86400000).toISOString(), cursor }));
  }
  if (!can('listExpectedVisitors')) return <Status state="denied">Visitor approvals require an assigned team.</Status>;
  return <Card title="Visitor approvals" description="Today’s invited guests for this team only.">
    {message}
    {visits && !visits.visits.length && <Status state="empty">No visits today.</Status>}
    {visits && <ItemList>{visits.visits.flatMap(visit => visit.members.map(member => {
      const waiting = member.state === 'PENDING_APPROVAL';
      const action = waiting ? 'approveVisitMember' : 'revokeVisitMember';
      return <div className="tenant-row" key={visit.id + '/' + member.memberId}>
        <div>{visit.groupLabel ?? 'Invited guest'} · {member.memberId}<p className="rmz-hint">{member.state.replaceAll('_', ' ').toLowerCase()}</p></div>
        {(waiting || member.state === 'EXPECTED') && can(action) && <Action disabled={!!blocked} tone={waiting ? 'primary' : 'danger'} busy={busy}
          onClick={() => void run(async () => {
            const cmd = { idempotencyKey: crypto.randomUUID(), input: { id: visit.id, memberId: member.memberId, expectedVersion: member.version } };
            setVisits(undefined);
            try { await actions[action](cmd); }
            catch (error) {
              if (error instanceof ApiError && error.retry === 'LOOKUP') {
                setBlocked(cmd.idempotencyKey);
                show({ state: 'pending', text: 'Ask reception to verify the original request. Reference ' + cmd.idempotencyKey });
                return;
              }
              throw error;
            }
            await load();
          })}>{waiting ? 'Approve' : 'Revoke'}</Action>}
      </div>;
    }))}</ItemList>}
    {blocked && additional && can('getVisitorOperationStatus') &&
      <Action busy={busy} onClick={() => void run(async () => {
        const { outcome } = await additional.getVisitorOperationStatus({ id: blocked });
        if (outcome.state !== 'COMMITTED') {
          show({ state: 'pending', text: 'Reception still needs to verify this action. Reference ' + blocked });
          return;
        }
        await load();
        setBlocked(undefined);
      })}>Check visitor decision</Action>}
    <Action tone="secondary" busy={busy} onClick={() => void run(() => load(visits?.nextCursor))}>
      {visits?.nextCursor ? 'Next visitors' : visits ? 'Refresh visitors' : 'Review visitors'}</Action>
  </Card>;
}


function Offers({ can, additional }: Portal) {
  const [offers, setOffers] = useState<Output<'listActiveOffers'>>();
  const [detail, setDetail] = useState<Output<'getPublication'>>();
  const { run, busy, message } = useFeedback();
  if (!additional || !can('listActiveOffers')) return null;
  return <Card title="Campus offers" description="Review benefits available to your team.">
    {message}
    {offers && !offers.items.length && <Status state="empty">No active offers.</Status>}
    {offers && <ItemList>{offers.items.map(item => <div key={item.id}>
      <strong>{item.title}</strong>
      <p>{item.content.terms}</p>
      {can('getPublication') && <Action tone="secondary" busy={busy} onClick={() => void run(async () => {
        setDetail(undefined);
        setOffers(undefined);
        const live = await additional.getPublication({ id: item.id });
        if (live.id !== item.id || live.content.kind !== 'OFFER') throw new Error('Offer unavailable.');
        const content = live.content;
        setOffers({ ...offers, items: offers.items.map(row => row.id === item.id ? { ...live, content } : row) });
        setDetail(live);
      })}>Check offer</Action>}
      {detail?.id === item.id && detail.content.kind === 'OFFER' &&
        <Status state="default">Ends {localTime(detail.endsAt)}.</Status>}
    </div>)}</ItemList>}
    <Action tone="secondary" busy={busy} onClick={() => void run(async () => {
      setDetail(undefined);
      setOffers(undefined);
      setOffers(await additional.listActiveOffers({ cursor: offers?.nextCursor }));
    })}>{offers?.nextCursor ? 'Next offers' : offers ? 'Refresh offers' : 'View offers'}</Action>
  </Card>;
}
