import { expect, jest, test } from '@jest/globals';
import { operations } from '@rmz/contracts';
import { act, render, screen } from '@testing-library/react-native';

import Services from '../index';
import { ShuttleUpdates } from '../workplace';
import { TestScope } from '../../tests/scope';
import { receiptText } from '../parking';
import { button, close, employeeFor, forbidden, press, text } from './fixtures';

test('Tower A directions use the current map and are hidden on employee lock', async () => {
  const route = operations.getIndoorRoute.example;
  const { employee, requests } = await employeeFor(request => request.path.endsWith('/locations')
    ? operations.listWayfindingLocations.example.output : route.output);
  await render(<Services employee={employee} panel="directions" close={close} />);
  await press('Get directions');
  expect(await screen.findByText('Take the lift to level 6.')).toBeTruthy();
  expect(requests.at(-1)).toMatchObject({
    resource: 'tower-a', headers: { 'x-tenant-id': 'headrun', 'x-campus-id': 'headrun-pilot' },
    path: '/api/v1/routes?fromLocationId=lobby-a&mapVersion=4&stepFree=true&toLocationId=room-6b',
  });
  await act(async () => employee.close());
  expect(screen.queryByText('Take the lift to level 6.')).toBeNull();
});

test('Desk A approval never issues a challenge automatically or confirms collection', async () => {
  let parcel = operations.listParcels.example.output.parcels[0];
  const { employee, requests } = await employeeFor(request => {
    if (request.method === 'GET') return { parcels: [parcel] };
    parcel = operations.decideParcelRelease.example.output;
    return parcel;
  });
  await render(<Services employee={employee} panel="parcels" close={close} />);
  await press(/Approve release for parcel/);
  await button('Show collection code');
  expect(screen.queryByText(/Parcel collected|^\d{6}$/)).toBeNull();
  expect(requests.some(row => row.path.endsWith('pickup-code'))).toBe(false);
  expect(requests.filter(row => row.method === 'POST')).toHaveLength(1);
  expect(requests.slice(1).every(row => row.resource === 'desk-a')).toBe(true);
});

test('A reviewed group shows delivery and approval separately, without raw contact data', async () => {
  const example = operations.listExpectedVisitors.example.output.visits[0];
  const members = example.members.map((member, index) => ({ ...member, guestId: index ? 'guest-b' : 'pilot-visitor' }));
  const { employee, requests } = await employeeFor(request => {
    if (request.path.endsWith('/visit-roster-reviews')) return { issues: [] };
    if (request.method === 'POST') return { id: example.id, version: 1, members };
    return { visits: [{ ...example, members, endsAt: new Date(Date.now() + 60_000).toISOString() }] };
  });
  await render(<Services employee={employee} panel="invite" close={close} />);
  await press('Group');
  await press('Review invitation');
  expect(await screen.findByText('Pilot visitor & Guest B')).toBeTruthy();
  expect(requests.filter(row => row.path.endsWith('/visits'))).toHaveLength(0);
  await press('Create invitation');
  expect(await screen.findByText('Guest B · Pending approval')).toBeTruthy();
  expect(screen.getByText('Delivery · Queued')).toBeTruthy();
  expect(requests.filter(row => row.path.endsWith('/visits'))).toHaveLength(1);
  expect(requests.slice(1).every(row => row.resource === 'tower-a')).toBe(true);
  expect(JSON.stringify(requests.map(row => row.body))).not.toContain('@');
});

test('An interrupted cab approval is looked up in Activity and never offered for blind retry', async () => {
  const { employee, pending, requests } = await employeeFor(request => {
    if (request.method === 'GET') return { permits: [] };
    throw new Error('lost after commit');
  });
  await render(<TestScope><Services employee={employee} panel="invite" close={close} /></TestScope>);
  await press('Cab or courier');
  await press('Pre-approve cab');
  expect(await screen.findByText(/Check Activity/)).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Pre-approve cab' })).toBeNull();
  expect(pending.size).toBe(1);
  expect(requests.filter(row => row.method === 'POST').map(row => row.resource)).toEqual(['gate-a']);
});

test('Campus departure refresh drops stale timetables and hides gateway errors on denial', async () => {
  const departure = operations.listShuttleTimetables.example.output.timetables[0];
  let allowed = true;
  const { employee, requests } = await employeeFor(() => allowed ? { timetables: [{
    ...departure, runs: [{ ...departure.runs[0], stops: departure.runs[0].stops.map((stop, index) =>
      ({ ...stop, departureAt: new Date(Date.now() + 60_000 * (1 + index)).toISOString() })) }],
  }], nextCursor: null } : forbidden);
  await render(<Services employee={employee} panel="shuttles" close={close} />);
  expect(await screen.findByText('Next departure')).toBeTruthy();
  allowed = false;
  await press('Refresh timetable');
  expect(await screen.findByText(/unavailable for your campus access/)).toBeTruthy();
  expect(screen.queryByText('Next departure')).toBeNull();
  expect(screen.queryByText(/Private service error/)).toBeNull();
  expect(requests.slice(1).map(row => row.resource)).toEqual(['headrun-pilot', 'headrun-pilot']);
});

test('Open shuttle departures follow campus revisions, stop behind the pass and retire on lock', async () => {
  jest.useFakeTimers();
  const tick = async (ms: number) => act(async () => { await jest.advanceTimersByTimeAsync(ms); });
  try {
    const example = operations.listShuttleTimetables.example.output.timetables[0];
    const line = (version: number, lineName: string) => ({ ...example, lineName, version,
      runs: [{ ...example.runs[0], stops: example.runs[0].stops.map((stop, index) => ({
        ...stop, departureAt: new Date(Date.now() + (index + 2) * 60_000).toISOString(),
      })) }] });
    let current = line(1, 'East gate service');
    let allowed = true;
    const { employee, requests, campusObserver } = await employeeFor(() =>
      allowed ? { timetables: [current], nextCursor: null } : forbidden);
    const panel = (active: boolean) => <ShuttleUpdates session={campusObserver} active={active}>
      <Services employee={employee} active={active} panel="shuttles" close={close} />
    </ShuttleUpdates>;
    const view = await render(panel(true));
    await tick(100);
    expect(screen.getByText('East gate service')).toBeTruthy();
    current = line(2, 'North gate service');
    await tick(5_100);
    expect(screen.getByText('North gate service')).toBeTruthy();
    expect(screen.queryByText('East gate service')).toBeNull();
    await view.rerender(panel(false));
    const paused = requests.length;
    current = line(3, 'West gate service');
    await tick(10_100);
    expect(requests).toHaveLength(paused);
    expect(screen.queryByText('North gate service')).toBeNull();
    await view.rerender(panel(true));
    await tick(100);
    expect(screen.getByText('West gate service')).toBeTruthy();
    allowed = false;
    await tick(5_100);
    expect(screen.queryByText('West gate service')).toBeNull();
    expect(screen.getByText(/unavailable for your campus access/)).toBeTruthy();
    expect(screen.queryByText(/Private service error/)).toBeNull();
    const denied = requests.length;
    await tick(10_100);
    expect(requests).toHaveLength(denied);
    allowed = true;
    current = line(4, 'South gate service');
    await press('Refresh timetable');
    await tick(100);
    expect(screen.getByText('South gate service')).toBeTruthy();
    expect(requests.slice(1).every(row => row.resource === 'headrun-pilot' &&
      row.path === operations.listShuttleTimetables.path)).toBe(true);
    await act(async () => employee.close());
    const locked = requests.length;
    await tick(10_100);
    expect(screen.queryByText('South gate service')).toBeNull();
    expect(requests).toHaveLength(locked);
  } finally { jest.useRealTimers(); }
});

test('A repair reads back the submitted ticket and a new session loses the draft', async () => {
  const ticket = { ...operations.createServiceRequest.example.output, towerId: 'tower-a', locationId: 'lobby-a' };
  const details = 'Ceiling light by the door';
  const { employee, requests } = await employeeFor(request => {
    if (request.path.endsWith('/locations')) return operations.listWayfindingLocations.example.output;
    if (request.method === 'POST') return ticket;
    if (request.path.includes('openOnly=')) return { requests: [ticket], nextCursor: null };
    return { ...ticket, details, progress: null, assigneeId: null, resolution: null };
  });
  const view = await render(<Services employee={employee} panel="repairs" close={close} />);
  await press('Location, Choose a location');
  await press('Choose location, East lobby');
  await text('What needs fixing?', ticket.title);
  await text('Details', details);
  await press('Submit repair request');
  await press(/View progress for/);
  expect(await screen.findByText(details)).toBeTruthy();
  expect(requests.filter(row => row.method === 'POST')).toHaveLength(1);
  await press('New request');
  await text('Details', 'Unsent details');
  const next = await employeeFor(() => operations.listWayfindingLocations.example.output);
  await view.rerender(<Services employee={next.employee} panel="repairs" close={close} />);
  await button('Location, Choose a location');
  expect(screen.queryByDisplayValue('Unsent details')).toBeNull();
});

test('Only a funded EV hold can confirm, and cancellation uses the fresh reservation version', async () => {
  const now = Date.now();
  const sample = operations.listEvSlots.example.output.slots[0];
  const slot = { ...sample, startsAt: new Date(now + 3_600_000).toISOString(), endsAt: new Date(now + 7_200_000).toISOString() };
  const hold = { ...operations.reserveEvSlot.example.output, holdExpiresAt: new Date(now + 300_000).toISOString() };
  const cancelled = { ...hold, state: 'CANCELLED', version: 2 };
  let status = false;
  let active = false;
  const { employee, requests } = await employeeFor(request => {
    if (request.path.endsWith('/parking/sessions')) return { sessions: [] };
    if (request.path.endsWith('/mobility/vehicles')) return operations.listMobilityVehicles.example.output;
    if (request.path.includes('/ev/slots?')) return { slots: [slot], asOf: new Date(now).toISOString() };
    if (request.path.endsWith('/ev/reservations') && request.method === 'POST') {
      active = true;
      return hold;
    }
    if (request.path.endsWith('/ev/reservations')) return { reservations: active ? [hold] : [cancelled] };
    if (request.path.endsWith('/ev/reservations/' + hold.id)) {
      status = true;
      return hold;
    }
    if (request.path.endsWith('/cancellation')) {
      active = false;
      return cancelled;
    }
  });
  await render(<Services employee={employee} panel="parking" close={close} />);
  await press('EV charging');
  await press(/IST$/);
  await press('Hold charging slot');
  await button('Cancel hold');
  expect(screen.queryByRole('button', { name: 'Confirm charging' })).toBeNull();
  await press('Cancel hold');
  await press('Confirm cancellation');
  expect(await screen.findByText('EV charging · Cancelled')).toBeTruthy();
  expect(status).toBe(true);
  expect(requests.filter(row => row.method === 'POST').map(row => row.resource)).toEqual(['parking-a', 'parking-a']);
});

test('An item report returns only this employee’s row, without a self-return action', async () => {
  const report = { ...operations.reportWorkplaceItem.example.output, locationId: 'lobby-a' };
  const { employee } = await employeeFor(request => {
    if (request.path.endsWith('/locations')) return operations.listWayfindingLocations.example.output;
    if (request.path.endsWith('/claims')) return { claims: [], nextCursor: null };
    if (request.method === 'POST') return report;
    return { items: [report], nextCursor: null };
  });
  await render(<Services employee={employee} panel="lost" close={close} />);
  await press('Report type, I found');
  await press('Location, Choose a location');
  await press('Choose location, East lobby');
  await text('Item', report.category);
  await text('Details', 'Synthetic blue bag');
  await press('Submit item report');
  expect(await screen.findByText('Found · Reported')).toBeTruthy();
  expect(screen.queryByRole('button', { name: /Return/ })).toBeNull();
});

test('A support ticket uses the verified message history before displaying a reply', async () => {
  const { helpCase, messages } = operations.getHelpHistory.example.output;
  const summary = { ...helpCase, channel: 'TICKET' };
  const history = operations.getHelpHistory.output.parse({ helpCase: summary, messages, nextCursor: null });
  const { employee, requests } = await employeeFor(request => {
    if (request.path.endsWith('/help-cases')) return summary;
    if (request.method === 'POST') {
      const { messageRef, body } = JSON.parse(request.body!);
      history.messages.push({ ...messages[0], sequence: 2, id: messageRef, body });
      history.helpCase = { ...history.helpCase, version: 2 };
      return history.helpCase;
    }
    return { ...history, messages: [...history.messages] };
  });
  await render(<Services employee={employee} panel="help" close={close} />);
  await text('Subject', summary.subject);
  await text('Message', messages[0].body);
  await press('Open ticket');
  await text('Reply', 'What about Sundays?');
  await press('Send reply');
  expect(await screen.findByText('What about Sundays?')).toBeTruthy();
  expect(requests.filter(row => row.method === 'POST')).toHaveLength(2);
});

test('Parking displays the assigned bay and a receipt only after authoritative settlement', async () => {
  let settled = false;
  const { employee } = await employeeFor(() => ({
    sessions: [settled ? operations.getParkingSession.example.output : operations.listParkingSessions.example.output.sessions[0]],
  }));
  await render(<Services employee={employee} panel="parking" close={close} />);
  expect(await screen.findByText('B1 · Bay 1')).toBeTruthy();
  expect(screen.queryByText('Receipt')).toBeNull();
  settled = true;
  await press('Refresh parking');
  expect(await screen.findByText('Total paid')).toBeTruthy();
  expect(screen.getByText('receipt-1')).toBeTruthy();
});

test('The invite header returns to the selected group without issuing a second request', async () => {
  const { employee, requests } = await employeeFor(() => ({ issues: [] }));
  let step: { title: string; back: () => void } | undefined;
  await render(<Services employee={employee} panel="invite" close={close}
    onPage={(title, back) => {
      step = { title, back };
      return () => { step = undefined; };
    }} />);
  await press('Group');
  await press('Review invitation');
  await button('Create invitation');
  expect(step?.title).toBe('Review guests');
  await act(async () => step?.back());
  await button('Review invitation');
  expect(screen.getByText('Pilot visitor & Guest B')).toBeTruthy();
  expect(requests.filter(request => request.method === 'POST')).toHaveLength(1);
});

test('A pasted roster strips unknown addresses, rejects duplicates and sends only reviewed guest IDs', async () => {
  const { employee, requests } = await employeeFor(() => ({ issues: [] }));
  await render(<Services employee={employee} panel="invite" close={close} />);
  await press('Paste list');
  await text('Guest list', 'pilot@example.invalid\nPILOT@example.invalid\nother@example.invalid');
  expect(screen.getByLabelText('Guest list').props.value).not.toContain('other');
  expect(screen.getByText(/Row 2 · Duplicate guest/)).toBeTruthy();
  expect(screen.getByText(/Row 3 · Replace this line/)).toBeTruthy();
  await press('Use guest list');
  expect(screen.getByLabelText('Guest list')).toBeTruthy();
  expect(requests.filter(row => row.method === 'POST')).toHaveLength(0);
  await text('Guest list', 'guest-b@example.invalid\npilot@example.invalid');
  await press('Use guest list');
  await press('Review invitation');
  await button('Create invitation');
  const reviews = requests.filter(row => row.method === 'POST');
  expect(reviews).toHaveLength(1);
  expect(JSON.parse(reviews[0].body!)).toEqual({ guests: [
    { guestId: 'guest-b', channel: 'EMAIL' }, { guestId: 'pilot-visitor', channel: 'EMAIL' },
  ] });
  expect(JSON.stringify(requests)).not.toContain('@');
});

test('An Activity deep link loads the exact visit and re-invites only through a new draft', async () => {
  const visit = operations.listExpectedVisitors.example.output.visits[0];
  const members = visit.members.map((member, i) => ({ ...member, guestId: i === 0 ? 'pilot-visitor' : 'guest-b' }));
  const { employee, requests } = await employeeFor(request => request.method === 'POST'
    ? { issues: [] } : { visits: [{ ...visit, members }] });
  await render(<Services employee={employee} panel="invite" recordId={visit.id} close={close} />);
  await press('Re-invite group');
  expect(requests.at(-1)?.path).toContain('visitId=' + visit.id);
  expect(screen.getByText('Pilot visitor & Guest B')).toBeTruthy();
  expect(requests.filter(row => row.method === 'POST')).toHaveLength(0);
  await press('Review invitation');
  await button('Create invitation');
  expect(requests.filter(row => row.method === 'POST').map(row => row.path)).toEqual(['/api/v1/visit-roster-reviews']);
});

test('A café shortcut selects only a destination returned in the current employee map', async () => {
  const map = operations.listWayfindingLocations.example.output;
  const cafe = { ...map.locations[0], id: 'cafe-a', label: 'Courtyard café', kind: 'OUTLET' };
  const { employee } = await employeeFor(() => ({ ...map, locations: [...map.locations, cafe] }));
  const view = await render(<Services employee={employee} panel="directions" recordId="cafe-a" close={close} />);
  await button('To, Courtyard café');
  await view.rerender(<Services employee={employee} panel="directions" recordId="nonexistent" close={close} />);
  expect(await screen.findByText('This destination is unavailable on the current campus map.')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Get directions' })).toBeNull();
});

test('A roster outside the pilot address book is never offered for re-invitation', async () => {
  const { employee, requests } = await employeeFor(() => operations.listExpectedVisitors.example.output);
  let back: (() => void) | undefined;
  let closed = false;
  await render(<Services employee={employee} panel="invite" recordId="visit-1" close={() => { closed = true; }}
    onPage={(_, action) => {
      back = action;
      return () => { back = undefined; };
    }} />);
  expect(await screen.findByText('Partner workshop')).toBeTruthy();
  expect(screen.queryByRole('button', { name: /Re-invite/ })).toBeNull();
  await act(async () => back?.());
  expect(closed).toBe(true);
  expect(requests.filter(row => row.method === 'POST')).toHaveLength(0);
});

test('An employee cannot claim arbitrary items when reception has no authorized matches', async () => {
  const { employee, requests } = await employeeFor(request => {
    if (request.path.endsWith('/locations')) return operations.listWayfindingLocations.example.output;
    if (request.path.endsWith('/claims')) return { claims: [], nextCursor: null };
    return { items: [], nextCursor: null };
  });
  await render(<Services employee={employee} panel="lost" close={close} />);
  await press('Reports & claims');
  expect(await screen.findByText('No reception claims recorded.')).toBeTruthy();
  expect(await screen.findByText('No tower claims recorded.')).toBeTruthy();
  await press('Found items');
  expect(await screen.findByText('No matching items here.')).toBeTruthy();
  expect(screen.queryByRole('button', { name: /Submit claim|Claim / })).toBeNull();
  expect(requests.at(-1)?.resource).toBe('desk-a');
  expect(requests.filter(row => row.method === 'POST')).toHaveLength(0);
});

test('Manual directions announce floor changes, retain the full list and reset on route changes', async () => {
  const route = operations.getIndoorRoute.example.output;
  const steps = route.steps.map((step, index) => index === 2 ? { ...step, instruction: 'You have arrived.' } : step);
  const { employee, requests } = await employeeFor(request => request.path.endsWith('/locations')
    ? operations.listWayfindingLocations.example.output : { ...route, steps });
  await render(<Services employee={employee} panel="directions" close={close} />);
  await press('Get directions');
  await press('Start directions');
  expect(screen.getByText('Step 1 of 3')).toBeTruthy();
  await press('Next');
  expect(screen.getByText('Tower B lift · Ground floor → Level 6')).toBeTruthy();
  await press('Previous');
  expect(screen.getByText('Step 1 of 3')).toBeTruthy();
  await press('Next');
  await press('Next');
  expect(screen.getByText('End of route.')).toBeTruthy();
  expect(screen.queryByText('You have arrived.')).toBeNull();
  await press('All steps');
  expect(screen.getByText(steps[0].instruction)).toBeTruthy();
  expect(screen.getByText(steps[1].instruction)).toBeTruthy();
  await press('Start directions');
  await press('Next');
  await press('Change route');
  await press('Get directions');
  await press('Start directions');
  expect(screen.getByText('Step 1 of 3')).toBeTruthy();
  expect(requests.some(row => row.method !== 'GET')).toBe(false);
});

test('A current lobby visit links to an authorized destination without exposing visit details', async () => {
  const visit = operations.listExpectedVisitors.example.output.visits[0];
  const endsAt = new Date(Date.now() + 3_600_000).toISOString();
  const { employee } = await employeeFor(request => request.path.endsWith('/locations')
    ? operations.listWayfindingLocations.example.output : { visits: [{ ...visit, endsAt, meetingPlaceId: 'lobby-a' }] });
  const calls: string[][] = [];
  const view = await render(<Services employee={employee} panel="invite" recordId={visit.id}
    open={(panel, id) => calls.push([panel, id ?? ''])} close={close} />);
  await press('Directions to reception');
  expect(calls).toEqual([['directions', 'lobby-a']]);
  await view.rerender(<Services employee={employee} panel="directions" recordId="lobby-a" close={close} />);
  await button('To, East lobby');
  await button('From, Room 6B');
});

test('A pending-only roster cannot open reception directions', async () => {
  const visit = operations.listExpectedVisitors.example.output.visits[0];
  const { employee } = await employeeFor(() => ({ visits: [{ ...visit, totalMembers: 1, members: [visit.members[1]],
    endsAt: new Date(Date.now() + 60_000).toISOString(), meetingPlaceId: 'lobby-a' }] }));
  await render(<Services employee={employee} panel="invite" recordId={visit.id} open={() => {}} close={close} />);
  expect(await screen.findByText(/Guest B · Pending approval/)).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Directions to reception' })).toBeNull();
});

test('Opening a receipt rechecks settlement and exports only receipt fields', async () => {
  const row = operations.getParkingSession.output.parse(operations.getParkingSession.example.output);
  const reversed = operations.getParkingSession.output.parse({ ...row, version: row.version + 1,
    settlement: { state: 'REVERSED', obligationId: 'due-1', feePaise: 5000, benefitPaise: 1000, cashPaise: 4000 } });
  let confirmed = true;
  const { employee, requests } = await employeeFor(request => request.path.endsWith('/sessions')
    ? { sessions: [row] } : confirmed ? row : reversed);
  await render(<Services employee={employee} panel="parking" close={close} />);
  await press('View receipt');
  expect(await screen.findByText('Settled')).toBeTruthy();
  expect(requests.at(-1)?.path).toContain('/parking/sessions/park-1');
  expect(receiptText(row)).toContain('receipt-1');
  expect(receiptText(row)).toContain('Total paid');
  expect(receiptText(row)).not.toMatch(/park-1|EMPLOYEE|CAMPUS_PASS|due-1|bay-1/);
  confirmed = false;
  await press('Refresh receipt');
  expect(await screen.findByText(/no longer has a settled receipt/)).toBeTruthy();
  expect(screen.queryByText('receipt-1')).toBeNull();
  expect(receiptText(reversed)).toBeUndefined();
  await press('Done');
  await button('Refresh parking');
});
