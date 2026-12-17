import { randomUUID } from 'node:crypto';
import { expect, test } from '@jest/globals';
import { operations } from '@rmz/contracts';
import { act, render, screen } from '@testing-library/react-native';
import { CustomerScope } from '../../Scope';
import Services from '../index';
import { button, close, employeeFor, press } from './fixtures';

test('One-use guest links require an eligible host, expected member and explicit action. Leaving clears the proof.', async () => {
  const sample = operations.listExpectedVisitors.example.output.visits[0];
  const endsAt = new Date(Date.now() + 600_000).toISOString();
  const members = [
    { ...sample.members[0], memberId: randomUUID(), guestId: 'guest-010', state: 'EXPECTED', delivery: 'DELIVERED' },
    { ...sample.members[0], memberId: randomUUID(), guestId: 'guest-b', state: 'PENDING_APPROVAL', delivery: 'HELD' },
  ];
  const { employee } = await employeeFor(() => ({ visits: [{ ...sample, endsAt, members }] }));
  const requests: { id: string; memberId: string }[] = [];
  const url = 'https://example.invalid/invitation#' + 'A'.repeat(123);
  const scope = { newId: randomUUID, async issueGuestLink(input: { id: string; memberId: string }, signal: AbortSignal) {
    signal.throwIfAborted();
    requests.push(input);
    return { url, expiresAt: endsAt };
  } };
  const page = (active: boolean, enabled: boolean) => (
    <CustomerScope value={enabled ? scope : { newId: randomUUID }}>
      <Services employee={employee} panel="invite" recordId={sample.id} close={close} active={active} />
    </CustomerScope>
  );
  const view = await render(page(true, false));
  expect(await screen.findByText(/Guest 010 · Expected/)).toBeTruthy();
  expect(screen.queryByRole('button', { name: /Guest link/ })).toBeNull();
  await view.rerender(page(true, true));
  await press('Guest link for Guest 010');
  expect(screen.queryByRole('button', { name: /Guest link for Guest B/ })).toBeNull();
  expect(requests).toHaveLength(0);
  await press('Create one-use link');
  await button('Share guest link');
  expect(requests).toEqual([{ id: sample.id, memberId: members[0].memberId }]);
  expect(screen.queryByText(url)).toBeNull();
  await view.rerender(page(false, true));
  await view.rerender(page(true, true));
  expect(screen.queryByRole('button', { name: 'Share guest link' })).toBeNull();
  await press('Guest link for Guest 010');
  await press('Cancel');
  expect(requests).toHaveLength(1);
  await act(async () => employee.close());
  expect(screen.queryByRole('button', { name: /Guest link/ })).toBeNull();
});
