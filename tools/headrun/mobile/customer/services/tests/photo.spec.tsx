import { randomUUID } from 'node:crypto';
import { expect, jest, test } from '@jest/globals';
import { operations } from '@rmz/contracts';
import { act, render, screen, waitFor } from '@testing-library/react-native';

import { CustomerScope, type useCustomerScope } from '../../Scope';
import Services from '../index';
import { button, close, employeeFor, press, text } from './fixtures';

type Scope = ReturnType<typeof useCustomerScope>;
const reference = 'photo-' + 'f'.repeat(64);
const uri = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const row = { ...operations.createServiceRequest.example.output, towerId: 'tower-a', locationId: 'lobby-a' };

async function requestForm(scope: Partial<Scope> = {}, photoRef?: string) {
  const { employee, requests } = await employeeFor(request => {
    if (request.path.endsWith('/locations')) return operations.listWayfindingLocations.example.output;
    if (request.method === 'POST') return row;
    if (request.path.includes('openOnly=')) return { requests: [row], nextCursor: null };
    return { ...row, details: 'Test fitting', assigneeId: null, progress: null, resolution: null, photoRef };
  });
  const panel = (active: boolean) => (
    <CustomerScope value={{ newId: randomUUID, ...scope }}>
      <Services employee={employee} panel="repairs" active={active} close={close} />
    </CustomerScope>
  );
  const app = await render(panel(true));
  await press('Location, Choose a location');
  await press('Choose location, East lobby');
  await text('What needs fixing?', row.title);
  await text('Details', 'Test fitting');
  return {
    employee, active: (visible: boolean) => app.rerender(panel(visible)),
    commands: () => requests.filter(request => request.method === 'POST'),
  };
}

test('A browser repair uses the ID verified by upload. The API gets only the opaque photo reference', async () => {
  const choose = jest.fn<NonNullable<Scope['chooseRepairPhoto']>>().mockResolvedValue({ reference, uri });
  const read = jest.fn<NonNullable<Scope['readRepairPhoto']>>().mockResolvedValue(uri);
  const { commands, active } = await requestForm({ chooseRepairPhoto: choose, readRepairPhoto: read }, reference);
  await press('Choose repair photo');
  expect(await screen.findByRole('image', { name: 'Selected repair photo' })).toBeTruthy();
  expect(commands()).toHaveLength(0);
  await active(false);
  expect(screen.queryByLabelText('Selected repair photo', { includeHiddenElements: true })).toBeNull();
  await active(true);
  expect(screen.getByText('Photo uploaded for this report.')).toBeTruthy();
  await press('Submit repair request');
  await press(/View progress for/);
  expect(commands()).toHaveLength(1);
  expect(commands()[0].resource).toBe('tower-a');
  expect(JSON.parse(commands()[0].body!)).toEqual({
    requestRef: choose.mock.calls[0][0].requestRef, photoRef: reference,
    locationId: 'lobby-a', title: row.title, details: 'Test fitting',
  });
  expect(read).not.toHaveBeenCalled();
  await press('View report photo');
  expect(await screen.findByRole('image', { name: 'Report photo' })).toBeTruthy();
  expect(read.mock.calls[0].slice(0, 2)).toEqual([row.id, reference]);
  await press('Hide report photo');
  expect(read.mock.calls[0][2].aborted).toBe(true);
  expect(screen.queryByLabelText('Report photo', { includeHiddenElements: true })).toBeNull();
});

test('Cancelling, rejecting or removing an upload keeps a photo-free repair available', async () => {
  const choose = jest.fn<NonNullable<Scope['chooseRepairPhoto']>>()
    .mockResolvedValueOnce(null)
    .mockRejectedValueOnce(new Error('Private upload failure'))
    .mockResolvedValueOnce({ reference, uri: 'https://example.invalid/photo' })
    .mockResolvedValueOnce({ reference, uri });
  const { commands } = await requestForm({ chooseRepairPhoto: choose });
  await press('Choose repair photo');
  expect(screen.queryByText(/Couldn’t upload/)).toBeNull();
  await press('Choose repair photo');
  expect(await screen.findByText(/Couldn’t upload/)).toBeTruthy();
  expect(screen.queryByText(/Private upload/)).toBeNull();
  await press('Choose repair photo');
  expect(await screen.findByText(/Couldn’t upload/)).toBeTruthy();
  expect(screen.queryByLabelText('Selected repair photo')).toBeNull();
  await press('Choose repair photo');
  await press('Remove photo');
  await press('Submit repair request');
  await button(/View progress for/);
  expect(commands()).toHaveLength(1);
  expect(JSON.parse(commands()[0].body!)).not.toHaveProperty('photoRef');
  expect(JSON.parse(commands()[0].body!).requestRef).not.toBe(choose.mock.calls[3][0].requestRef);
});

test('A covered form cancels selection and ignores a late upload result', async () => {
  let finish!: (photo: { reference: string; uri: string }) => void;
  const late = new Promise<{ reference: string; uri: string }>(resolve => { finish = resolve; });
  const choose = jest.fn<NonNullable<Scope['chooseRepairPhoto']>>().mockReturnValue(late);
  const { active, commands } = await requestForm({ chooseRepairPhoto: choose });
  await press('Choose repair photo');
  await waitFor(() => expect(choose).toHaveBeenCalledTimes(1));
  expect(screen.getByRole('button', { name: 'Submit repair request', disabled: true })).toBeTruthy();
  await active(false);
  expect(choose.mock.calls[0][1].aborted).toBe(true);
  await active(true);
  await act(async () => finish({ reference, uri }));
  expect(screen.queryByLabelText('Selected repair photo')).toBeNull();
  expect(screen.queryByText(/Photo uploaded/)).toBeNull();
  expect(commands()).toHaveLength(0);
});

test('An installed client without the web picker can submit a repair without a photo', async () => {
  const { commands } = await requestForm();
  expect(screen.queryByRole('button', { name: 'Choose repair photo' })).toBeNull();
  expect(screen.getByText(/submit here without one/)).toBeTruthy();
  await press('Submit repair request');
  await button(/View progress for/);
  expect(commands()).toHaveLength(1);
  expect(JSON.parse(commands()[0].body!)).not.toHaveProperty('photoRef');
});
