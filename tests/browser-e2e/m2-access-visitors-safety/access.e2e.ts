import { expect, test } from '../world.ts';
import { button, employeeQr, perform, response, scan } from './actions.ts';

test('One employee pass, four simulated formats, one crossing and a refused QR replay @landscape', async ({ world }) => {
  const { page: employee } = await world.login('customer');
  const { page: guard } = await world.login('security', { device: 'landscape' });
  const initial = await perform(employee, 'issueCampusCredential', 'Show pass');
  expect(initial.medium).toBe('ROTATING_QR');
  await expect(employee.getByText(/^Refreshes in \d+ s$/)).toBeVisible();
  await button(employee, 'Other pass formats').click();
  const credentials = new Set([initial.credentialId]);
  for (const [name, medium] of [['NFC', 'NFC'], ['Apple Wallet', 'APPLE_WALLET'], ['Google Wallet', 'GOOGLE_WALLET']]) {
    const pass = await perform(employee, 'issueCampusCredential', 'Test ' + name);
    expect(pass.passId).toBe(initial.passId);
    expect(pass.medium).toBe(medium);
    credentials.add(pass.credentialId);
    await expect(employee.getByText(new RegExp('^' + name + ' · Test reference issued until'))).toBeVisible();
  }
  const renewed = await perform(employee, 'issueCampusCredential', 'Use rotating QR');
  expect(renewed.passId).toBe(initial.passId);
  credentials.add(renewed.credentialId);
  expect(credentials.size).toBe(5);
  const image = await employeeQr(employee);
  try {
    const decision = await perform(guard, 'validateCampusPass', () => scan(guard, image));
    expect(decision).toMatchObject({ kind: 'EMPLOYEE', purpose: 'GATE' });
    await expect(guard.getByText('Employee pass verified')).toBeVisible();
    const crossing = await perform(guard, 'confirmCampusPassage', 'Simulate entry');
    expect(crossing).toMatchObject({ direction: 'IN', readerId: 'gate-a', purpose: 'GATE' });
    await expect(guard.getByText(/^Simulated entry recorded/)).toBeVisible();
    world.expectHTTP(guard, 409, /\/passes\/validate$/);
    const [replay] = await Promise.all([response(guard, 'validateCampusPass'), scan(guard, image)]);
    expect(replay.status()).toBe(409);
    await expect(guard.getByText(/^This action is no longer available/)).toBeVisible();
    await expect(guard.getByText('Access denied', { exact: true })).toBeVisible();
    await expect(button(guard, 'Simulate entry')).toHaveCount(0);
    const log = await perform(employee, 'listMyCampusEntries', 'Access history');
    expect(log.entries.map(row => row.passageId)).toEqual([crossing.passageId]);
    await expect(employee.getByText('Gate · Entry', { exact: true })).toBeVisible();
  } finally { image.fill(0); }
});
