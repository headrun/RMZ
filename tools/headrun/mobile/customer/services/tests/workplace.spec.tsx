import { expect, test } from '@jest/globals';
import { operations } from '@rmz/contracts';
import { fireEvent, render, screen } from '@testing-library/react-native';
import Services from '../index';
import { TestScope } from '../../tests/scope';
import { button, close, employeeFor, forbidden, press, text } from './fixtures';

const map = operations.listWayfindingLocations.example.output;
const matched = { ...operations.listWorkplaceItems.example.output.items[0], matched: true };
const filed = operations.createItemClaim.example.output;
const expires = (minutes: number) => new Date(Date.now() + minutes * 60000).toISOString();

test('A scheduled departure links to the boarding stop alone on the tower map', async () => {
  const timetable = operations.listShuttleTimetables.example.output.timetables[0];
  const stop = { ...map.locations[0], id: 'stop-a', label: 'Tower A stop', kind: 'STOP' };
  const { employee, requests } = await employeeFor(request => request.path.endsWith('/locations')
    ? { ...map, locations: [...map.locations, stop] }
    : { timetables: [{ ...timetable, runs: [{ ...timetable.runs[0], stops: [
      { locationId: 'stop-a', departureAt: expires(5) }, { locationId: 'stop-b', departureAt: expires(15) },
    ] }] }], nextCursor: null });
  const calls: string[][] = [];
  const view = await render(<Services employee={employee} panel="shuttles" close={close}
    open={(panel, id) => calls.push([panel, id ?? ''])} />);
  await press('Walk to stop');
  expect(calls).toEqual([['directions', 'stop-a']]);
  await view.rerender(<Services employee={employee} panel="directions" recordId="stop-a" close={close} />);
  await button('To, Tower A stop');
  expect(requests.slice(1).map(r => r.resource)).toEqual(['headrun-pilot', 'tower-a']);
});

test('The current route offers a floor selector without a new route request or a location lookup', async () => {
  const route = operations.getIndoorRoute.example.output;
  const { employee, requests } = await employeeFor(request => request.path.endsWith('/locations') ? map : route);
  await render(<Services employee={employee} panel="directions" close={close} />);
  await press('Get directions');
  await press('Go to floor, All floors');
  await press('Choose go to floor, Level 6');
  expect(screen.getByText('Step 3 of 3')).toBeTruthy();
  await press('All steps');
  expect(screen.getByText(route.steps[0].instruction)).toBeTruthy();
  expect(requests.filter(row => row.path.includes('/routes'))).toHaveLength(1);
});

test('The reception catalogue searches held matches only, verifies a private claim once, then shows its status', async () => {
  const ownership = 'Yellow stitching inside the flap';
  let submitted = false;
  const { employee, requests } = await employeeFor(request => {
    if (request.path.endsWith('/locations')) return map;
    if (request.method === 'POST') {
      submitted = true;
      return filed;
    }
    if (request.path.endsWith('/claims/' + filed.id)) return { ...filed, ownership };
    if (request.path.endsWith('/claims')) return { claims: submitted && request.resource === 'desk-a' ? [filed] : [], nextCursor: null };
    return { items: request.resource === 'desk-a' ? [matched, { ...matched, id: 'incoming', category: 'Laptop', state: 'TRANSFER_PENDING' }] : [], nextCursor: null };
  });
  await render(<Services employee={employee} panel="lost" close={close} />);
  await press('Found items');
  await button('Claim Bag');
  expect(screen.queryByRole('button', { name: 'Claim Laptop' })).toBeNull();
  await text('Search by item', 'laptop');
  expect(screen.getByText('No matching items here.')).toBeTruthy();
  await text('Search by item', 'BAG');
  await press('Claim Bag');
  await press('Submit claim');
  expect(requests.some(r => r.method === 'POST')).toBe(false);
  await text('How can we identify yours?', ownership);
  await press('Submit claim');
  expect(await screen.findByText('Claim recorded · Submitted')).toBeTruthy();
  expect(await screen.findByText('Submitted')).toBeTruthy();
  await press('Found items');
  await press('Claim Bag');
  expect(await screen.findByText('Submitted')).toBeTruthy();
  expect(screen.queryByRole('button', { name: /Submit claim|Return|Collect/ })).toBeNull();
  expect(screen.queryByText(ownership)).toBeNull();
  const commands = requests.filter(r => r.method === 'POST');
  expect(commands).toHaveLength(1);
  expect(commands[0].resource).toBe('desk-a');
  expect(JSON.parse(commands[0].body!)).toEqual({ itemId: matched.id, ownership });
  expect(requests.filter(r => r.path.includes('/items/'))).toHaveLength(0);
  expect(requests.some(r => r.path.endsWith('/claims/' + filed.id) && r.resource === 'desk-a')).toBe(true);
});

test('A vanished match is rechecked before sending private ownership details', async () => {
  let first = true;
  const { employee, requests } = await employeeFor(request => {
    if (request.path.endsWith('/locations')) return map;
    if (request.path.endsWith('/claims')) return { claims: [], nextCursor: null };
    if (!first) return { items: [], nextCursor: null };
    first = false;
    return { items: [matched], nextCursor: null };
  });
  await render(<Services employee={employee} panel="lost" close={close} />);
  await press('Found items');
  await press('Claim Bag');
  await text('How can we identify yours?', 'Yellow stitching');
  await press('Submit claim');
  expect(await screen.findByText(/Resource not found/)).toBeTruthy();
  expect(requests.some(r => r.method === 'POST')).toBe(false);
});

test('The personal report sends an approved simulated photo reference and last-seen time and reads the evidence back under the tower grant', async () => {
  const item = { ...operations.reportWorkplaceItem.example.output, kind: 'LOST', locationId: 'lobby-a' };
  let description = '';
  const { employee, requests } = await employeeFor(request => {
    if (request.path.endsWith('/locations')) return map;
    if (request.path.endsWith('/claims')) return { claims: [], nextCursor: null };
    if (request.method === 'POST') {
      description = JSON.parse(request.body!).description;
      return item;
    }
    if (request.path.endsWith('/items/' + item.id)) return { ...item, description, photoRef: 'pilot-item-photo' };
    return { items: [item], nextCursor: null };
  });
  await render(<Services employee={employee} panel="lost" close={close} />);
  await press('Location, Choose a location');
  await press('Choose location, East lobby');
  await text('Item', 'Bag');
  await text('Details', 'Sample bag.');
  await press('Last seen, Today');
  await press('Choose last seen, Yesterday');
  await text('Time in IST (optional)', '24:01');
  await press('Submit item report');
  expect(requests.some(r => r.method === 'POST')).toBe(false);
  await text('Time in IST (optional)', '13:20');
  await press('Attach sample photo');
  expect(screen.getByText('Parcel at reception · Simulated photo')).toBeTruthy();
  await press('Submit item report');
  await press('View report for Bag');
  await press('View report photo');
  expect(screen.getByText('Parcel at reception · Simulated photo')).toBeTruthy();
  expect(description).toMatch(/^Last seen · \d{4}-\d\d-\d\d 13:20 IST\nSample bag\.$/);
  const command = requests.find(r => r.method === 'POST')!;
  expect(command.resource).toBe('tower-a');
  expect(JSON.parse(command.body!)).toMatchObject({ photoRef: 'pilot-item-photo', kind: 'LOST' });
  expect(requests.filter(r => r.path.includes('/items/')).every(r => r.resource === 'tower-a')).toBe(true);
});

test('A closed repair shows only supported photo references and submits a rating against the verified job', async () => {
  const job = { ...operations.getServiceRequest.example.output, towerId: 'tower-a', state: 'CLOSED', resolution: 'Lamp tested.',
    photoRef: 'pilot-request-photo', repairPhotoRef: 'pilot-repair-photo' };
  const { employee, requests } = await employeeFor(request => request.path.endsWith('/ratings')
    ? operations.submitRating.example.output : job);
  await render(<Services employee={employee} panel="repairs" recordId={job.id} close={close} />);
  await press('View report photo');
  expect(screen.getByText('Meeting room · Simulated photo')).toBeTruthy();
  await press('View work photo');
  expect(screen.getByText('Facilities service · Simulated photo')).toBeTruthy();
  await fireEvent.press(screen.getByRole('radio', { name: '4 stars' }));
  await text('Add a comment (optional)', '  Clear update. ');
  await press('Send rating');
  expect(await screen.findByText('Rating recorded · 4 of 5')).toBeTruthy();
  expect(requests.filter(r => r.path.endsWith('/requests/' + job.id))).toHaveLength(2);
  expect(requests.at(-1)?.resource).toBe('employment-headrun');
  expect(JSON.parse(requests.at(-1)!.body!)).toEqual({ kind: 'SERVICE', evidenceId: job.id, score: 4, comment: 'Clear update.' });
});

test('Linked support pre-fills only the selected reference and awaits an explicit send', async () => {
  const { employee, requests } = await employeeFor(() => { throw new Error('unexpected'); });
  await render(<Services employee={employee} panel="help" recordId="booking-sample-6" close={close} />);
  expect(screen.getByDisplayValue('Booking help · sample-6')).toBeTruthy();
  await press('Contact the lobby, Chat');
  await press('Start chat');
  expect(requests.some(r => r.method === 'POST')).toBe(false);
});

test('A scoped repair observer hides stale progress after denial and does not read behind an overlay', async () => {
  const row = { ...operations.getServiceRequest.example.output, towerId: 'tower-a' };
  let allowed = true;
  const { employee, requests, towerObserver } = await employeeFor(() => allowed ? row : forbidden);
  const page = (active: boolean) => <TestScope><Services employee={employee} panel="repairs" recordId={row.id}
    active={active} towerObserver={towerObserver} close={close} /></TestScope>;
  const view = await render(page(false));
  expect(requests.filter(request => request.path.includes('/requests/'))).toHaveLength(0);
  await view.rerender(page(true));
  expect(await screen.findByText(row.details)).toBeTruthy();
  expect(screen.queryByText('How was the service?')).toBeNull();
  allowed = false;
  await press('Refresh repair');
  expect(await screen.findByText(/unavailable for your campus access/)).toBeTruthy();
  expect(screen.queryByText(row.details)).toBeNull();
  expect(requests.slice(1).map(request => request.resource)).toEqual(['tower-a', 'tower-a']);
});

test('New repair evidence stays a simulated reference and does not award a rating before closure', async () => {
  const row = { ...operations.createServiceRequest.example.output, towerId: 'tower-a', locationId: 'lobby-a' };
  const { employee, requests } = await employeeFor(request => {
    if (request.path.endsWith('/locations')) return map;
    if (request.method === 'POST') return row;
    if (request.path.includes('openOnly=')) return { requests: [row], nextCursor: null };
    return { ...row, details: 'Test fitting', assigneeId: null, progress: null, resolution: null, photoRef: 'pilot-request-photo' };
  });
  await render(<Services employee={employee} panel="repairs" close={close} />);
  await press('Location, Choose a location');
  await press('Choose location, East lobby');
  await text('What needs fixing?', row.title);
  await text('Details', 'Test fitting');
  await press('Attach sample photo');
  await press('Remove photo');
  expect(screen.queryByText('Meeting room · Simulated photo')).toBeNull();
  await press('Attach sample photo');
  await press('Submit repair request');
  await press(/View progress for/);
  await button('View report photo');
  expect(screen.queryByRole('button', { name: /Send rating|View work photo/ })).toBeNull();
  expect(JSON.parse(requests.find(r => r.method === 'POST')!.body!)).toMatchObject({ photoRef: 'pilot-request-photo' });
});
