import { expect, test } from '@jest/globals';
import { operations } from '@rmz/contracts';
import { act, render, screen } from '@testing-library/react-native';
import Services from '../index';
import { TestScope } from '../../tests/scope';
import { maxBytes, readCsv, readRoster } from '../roster';
import { button, close, employeeFor, missing, press, text } from './fixtures';

test('Synthetic CSV supports 250/channel, strips formulas and unknown addresses, rejects oversized files before reading', async () => {
  const data = Array.from({ length: 250 }, (_, i) =>
    '"guest-' + String(i + 1).padStart(3, '0') + '@example.invalid","SMS"');
  const file = { name: 'roster.csv', size: 12_000, text: async () => '\uFEFFemail,channel\r\n' + data.join('\r\n') + '\r\n' };
  const parsed = await readCsv(file);
  expect(parsed.errors).toEqual([]);
  expect(parsed.guests).toHaveLength(250);
  expect(parsed.guests.at(-1)).toEqual({ guestId: 'guest-250', channel: 'SMS' });
  expect(readRoster([...data, 'pilot-visitor'].join('\n')).guests).toHaveLength(0);
  const bad = readRoster('unknown@example.invalid,Email\n=secret()\n"guest-009",unexpected\n+555\nguest-010,SMS,other');
  expect(bad.guests).toEqual([]);
  expect(bad.errors).toHaveLength(5);
  expect(JSON.stringify(bad)).not.toMatch(/unknown|secret|unexpected|555|other/);
  let read = false;
  for (const rejected of [{ ...file, size: maxBytes + 1 }, { ...file, name: 'roster.exe' }]) {
    expect((await readCsv({ ...rejected, text: async () => { read = true; return ''; } })).errors).toHaveLength(1);
  }
  expect(read).toBe(false);
});

test('A row correction, separate channels and mapped meeting place reach the immutable review before creation', async () => {
  const example = operations.listExpectedVisitors.example.output.visits[0];
  const rows = [
    { guestId: 'guest-010', channel: 'WHATSAPP' },
    { guestId: 'guest-023', channel: 'EMAIL' },
  ];
  const members = example.members.map((row, index) => ({ ...row, ...rows[index] }));
  const { employee, requests } = await employeeFor(request => {
    if (request.path.endsWith('/visit-roster-reviews')) return { issues: [] };
    if (request.method === 'POST') return { id: example.id, version: 1, members };
    return { visits: [{ ...example, members, meetingPlaceId: 'cafe-a', endsAt: new Date(Date.now() + 3600_000).toISOString() }] };
  });
  await render(<Services employee={employee} panel="invite" close={close} />);
  await press('Paste list');
  await text('Guest list', 'email,channel\nguest-010@example.invalid,WhatsApp\nguest-011@example.invalid,SMS');
  await press('Use guest list');
  await press('Edit contact for Guest 011');
  await text('Pilot contact', 'guest-010');
  expect(screen.getByText('Already on this list.')).toBeTruthy();
  await press('Save correction');
  await text('Pilot contact', 'guest-023');
  await press('Delivery channel, SMS');
  await press('Choose delivery channel, Email');
  await press('Save correction');
  await press('Meeting place · 2 hours, Tower A lobby');
  await press('Choose meeting place · 2 hours, Courtyard café');
  await press('Review invitation');
  await button('Create invitation');
  expect(requests.filter(r => r.method === 'POST')).toHaveLength(1);
  expect(JSON.parse(requests.at(-1)!.body!)).toEqual({ guests: rows });
  await press('Create invitation');
  expect(await screen.findByText(/Guest 010 · Expected/)).toBeTruthy();
  const create = requests.find(request => request.method === 'POST' && request.path.endsWith('/visits'))!;
  expect(JSON.parse(create.body!)).toMatchObject({ meetingPlaceId: 'cafe-a', guests: rows });
  expect(JSON.stringify(requests)).not.toContain('@');
});

test('One failed expected member can switch channel and resend with their revision. An unknown delivery cannot be replayed.', async () => {
  const sample = operations.listExpectedVisitors.example.output.visits[0];
  const members = [
    { ...sample.members[0], guestId: 'guest-001', state: 'EXPECTED', delivery: 'FAILED', channel: 'SMS' },
    { ...sample.members[1], guestId: 'guest-002', state: 'EXPECTED', delivery: 'UNKNOWN', channel: 'EMAIL' },
    { ...sample.members[0], guestId: 'guest-003', memberId: 'third', state: 'ARRIVED', delivery: 'DELIVERED', channel: 'EMAIL' },
  ];
  const { employee, requests } = await employeeFor(request => {
    if (request.method === 'POST') {
      members[0] = { ...members[0], version: 2, channel: 'EMAIL', delivery: 'DELIVERED' };
      return members[0];
    }
    return { visits: [{ ...sample, members: [...members], meetingPlaceId: 'cafe-a', totalMembers: 3, arrivalCount: 1,
      endsAt: new Date(Date.now() + 3600_000).toISOString() }] };
  });
  const calls: string[][] = [];
  await render(<Services employee={employee} panel="invite" recordId={sample.id} close={close}
    open={(panel, id) => calls.push([panel, id ?? ''])} />);
  expect(await screen.findByText('1 of 3 arrived')).toBeTruthy();
  expect(screen.getByText('Your guest has checked in.')).toBeTruthy();
  expect(screen.queryByRole('button', { name: /Resend.*Guest 002|Change channel.*Guest 003/ })).toBeNull();
  await press('Directions to reception');
  expect(calls).toEqual([['directions', 'lobby-a']]);
  await press('Resend invitation for Guest 001');
  await press('Resend via, SMS');
  await press('Choose resend via, Email');
  await press('Resend to Guest 001 only');
  await button('Change channel for Guest 001');
  const posted = requests.filter(request => request.method === 'POST');
  expect(posted).toHaveLength(1);
  expect(posted[0]).toMatchObject({ path: '/api/v1/visits/visit-1/reissues', resource: 'tower-a' });
  expect(JSON.parse(posted[0].body!)).toEqual({ memberId: members[0].memberId, expectedVersion: 1, channel: 'EMAIL' });
});

test('Only an individual pilot vehicle and matching gate booking can be pre-approved', async () => {
  const { employee, requests } = await employeeFor(request => {
    if (request.method === 'GET') return { permits: [] };
    const { gateId, kind, startsAt, endsAt } = JSON.parse(request.body!);
    return { id: 'permit-003', version: 1, state: 'APPROVED', gateId, kind, startsAt, endsAt };
  });
  await render(<TestScope><Services employee={employee} panel="invite" close={close} /></TestScope>);
  await press('Cab or courier');
  await text('Pilot booking number', '251');
  await press('Pre-approve cab');
  expect(requests.some(row => row.method === 'POST')).toBe(false);
  await text('Pilot booking number', '3');
  await press('Pre-approve cab');
  expect(await screen.findByText(/Cab 003 pre-approved/)).toBeTruthy();
  const submitted = requests.find(row => row.method === 'POST')!;
  expect(submitted.resource).toBe('gate-a');
  expect(JSON.parse(submitted.body!)).toMatchObject({ kind: 'CAB', subjectRef: 'cab-003', bookingId: 'booking-cab-003', gateId: 'gate-a' });
});

test('A parcel challenge needs a separate request and a fresh read. Overlays, dismissal and lock remove it.', async () => {
  const start = operations.decideParcelRelease.example.output;
  let parcel = { ...start, locationId: 'desk-a' };
  const expiresAt = new Date(Date.now() + 60_000).toISOString();
  const proof = '025489';
  const { employee, requests } = await employeeFor(request => {
    if (request.path.endsWith('/pickup-code')) return parcel.version === 2 ? missing :
      { id: parcel.id, version: parcel.version, pickupCode: proof, expiresAt };
    if (request.path.endsWith('/pickup-codes')) {
      parcel = { ...parcel, version: parcel.version + 1 };
      return { id: parcel.id, version: parcel.version, intentId: 'new-intent', expiresAt };
    }
    return { parcels: [parcel] };
  });
  const page = (active: boolean) => <Services employee={employee} panel="parcels" recordId={parcel.id} close={close} active={active} />;
  const view = await render(page(true));
  await press('Show collection code');
  await button('Request collection code');
  expect(requests.some(r => r.method === 'POST')).toBe(false);
  await press('Request collection code');
  await button('Show collection code');
  expect(screen.queryByText(proof)).toBeNull();
  await press('Show collection code');
  expect(await screen.findByText(proof)).toBeTruthy();
  await view.rerender(page(false));
  expect(screen.queryByText(proof)).toBeNull();
  await view.rerender(page(true));
  expect(screen.queryByText(proof)).toBeNull();
  await press('Show collection code');
  await press('Hide collection code');
  expect(screen.queryByText(proof)).toBeNull();
  await press('Show collection code');
  expect(await screen.findByText(proof)).toBeTruthy();
  await act(async () => employee.close());
  expect(screen.queryByText(proof)).toBeNull();
  const commands = requests.filter(r => r.method === 'POST');
  expect(commands).toHaveLength(1);
  expect(JSON.parse(commands[0].body!)).toEqual({ expectedVersion: 2, reason: 'INITIAL' });
  expect(requests.slice(1).every(r => r.resource === 'desk-a')).toBe(true);
  expect(requests.filter(r => r.path.endsWith('/pickup-code'))).toHaveLength(4);
  expect(JSON.stringify(requests)).not.toContain(proof);
});

test('A handover in progress withholds the challenge despite release approval', async () => {
  const parcel = { ...operations.decideParcelRelease.example.output, custody: { state: 'OFFERED', transferId: 'handover' } };
  const { employee } = await employeeFor(() => ({ parcels: [parcel] }));
  await render(<Services employee={employee} panel="parcels" close={close} />);
  expect(await screen.findByText(/Wait for reception to accept custody/)).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Show collection code' })).toBeNull();
});

test('A focused arrival observer waits for the foreground and drops a mismatched visit on refresh', async () => {
  const visits = operations.listExpectedVisitors;
  const row = visits.output.parse(visits.example.output).visits[0];
  let result = { ...row, endsAt: new Date(Date.now() + 120_000).toISOString() };
  const { employee, requests, towerObserver } = await employeeFor(() => ({ visits: [result] }));
  function page(active: boolean) {
    return <Services employee={employee} panel="invite" recordId={row.id} active={active}
      towerObserver={towerObserver} close={close} />;
  }
  const view = await render(page(false));
  expect(requests.filter(request => request.path.includes('/visits'))).toHaveLength(0);
  await view.rerender(page(true));
  expect(await screen.findByText('0 of 2 arrived')).toBeTruthy();
  result = { ...result, version: 2, arrivalCount: 1 };
  await press('Refresh visits');
  expect(await screen.findByText('1 of 2 arrived')).toBeTruthy();
  result = { ...result, id: 'unrelated-visit', groupLabel: 'Unrelated roster', version: 3 };
  await press('Refresh visits');
  expect(await screen.findByText('Visit unavailable.')).toBeTruthy();
  expect(screen.queryByText('Unrelated roster')).toBeNull();
  expect(screen.queryByText('1 of 2 arrived')).toBeNull();
  expect(requests.slice(1).every(request => request.resource === 'tower-a' && request.path.includes('visitId=' + row.id))).toBe(true);
});
