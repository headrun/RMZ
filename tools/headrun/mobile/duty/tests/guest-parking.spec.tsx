import { expect, jest, test } from '@jest/globals';
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { operations, type Authority } from '@rmz/contracts';
import type { ReactNode } from 'react';
import type { LaneEquipment, VehicleReading } from '../../../../../apps/mobile/parking-valet/src/device';
import ParkingValet from '../../parking-valet';

let mockLane: LaneEquipment;
jest.mock('../Desk', () => ({
  Desk: ({ install }: { install: (duty: object) => ReactNode }) => install({}),
}));
jest.mock('../../../../../apps/mobile/parking-valet/src/device', () => ({
  ParkingInstallation({ equipment, children }: { equipment: LaneEquipment; children: ReactNode }) {
    mockLane = equipment;
    return children;
  },
}));

const duty: Authority = {
  principal: 'pilot-parking', role: 'parking', tenant: 'headrun', campus: 'headrun-pilot', resource: 'parking-a',
  grantId: 'pilot-parking-parking-a', grantVersion: 1, sessionId: 'synthetic', shiftId: 'shift-parking',
  permissions: [operations.openParkingSession.permission],
};

test('A guest reference opens only a scoped reading, and cancellation clears the next operator’s input', async () => {
  const id = 'vehicle-guest-m71ac5da6de644e30923f479c9f09ffeb';
  await render(<ParkingValet>{null}</ParkingValet>);
  const open = (signal: AbortSignal, method: 'PLATE' | 'FASTAG') =>
    mockLane.observeVehicle(method, duty, signal, { sessions: [], dropoffs: [] });
  const lifetime = new AbortController();
  let pending!: Promise<VehicleReading | null>;
  await act(async () => { pending = open(lifetime.signal, 'PLATE'); });
  expect(screen.getByText(/guest to pay at exit/)).toBeTruthy();
  const reference = () => screen.getByLabelText('Guest parking reference');
  const read = () => screen.getByRole('button', { name: 'Read guest vehicle' });
  await fireEvent.changeText(reference(), 'vehicle-guest');
  expect(read().props.accessibilityState.disabled).toBe(true);
  await fireEvent.changeText(reference(), id);
  expect(read().props.accessibilityState.disabled).toBe(false);
  await act(async () => lifetime.abort());
  expect(await pending).toBeNull();
  expect(screen.queryByDisplayValue(id)).toBeNull();
  await act(async () => { pending = open(new AbortController().signal, 'FASTAG'); });
  expect(screen.getByText(/Guest FASTag simulates a timeout/)).toBeTruthy();
  expect(reference().props.value).toBe('');
  await fireEvent.changeText(reference(), id);
  await fireEvent.press(read());
  expect(await pending).toEqual({ vehicleId: id, proof: { method: 'FASTAG', observationId: 'entry-' + id.slice(8) } });
});
