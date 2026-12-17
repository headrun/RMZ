import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import type { Authority } from '@rmz/contracts';
import { instantiate } from '../../../../packages/platform-runtime/src/registry.ts';
import { withDatabases } from '../../../../tests/postgres/harness.ts';
import { assigned, grants } from '../../runtime/grants.ts';
import type { FixtureContext } from '../../runtime/types.ts';
import { afterCommerce, beforeCommerce, commerceOptions, seedCommerce } from '../commerce.ts';
import { eventValidation, operationsOptions } from '../operations.ts';
import { call, employment, organiser, privateDb, tower } from './common.ts';

test('Only a confirmed member and live campus pass can enter the open studio once', async () => {
  const services = ['access-and-safety', 'food-ordering', 'runner-delivery', 'bookings', 'events', 'payments-and-finance'];
  await withDatabases(services, async pools => {
    const db = (name: string) => ({ pool: pools[name].pool, key: randomBytes(32) });
    const stores = { 'access-and-safety': db('access-and-safety'), 'food-ordering': db('food-ordering'),
      'runner-delivery': db('runner-delivery'), bookings: db('bookings'), events: db('events'),
      'payments-and-finance': db('payments-and-finance') };
    const actor = (portal: string, resource: string) => {
      const grant = grants({ portal, sessionId: randomUUID(), mfaVerified: false, expiresAtMs: Date.now() + 600_000 })
        .find(row => row.authority.resource === resource);
      assert(grant);
      return grant.authority;
    };
    const employee = actor('customer', employment);
    const booker = actor('customer', tower.resource);
    const operator = actor('partner', organiser);
    let onDuty = true;
    const context: FixtureContext = {
      assigned,
      current: (a: Authority) => [employee, booker, operator].some(row => isDeepStrictEqual(a, row)),
      currentDuty: (duty, permission) => onDuty && duty.principal === operator.principal &&
        duty.grantId === operator.grantId && duty.shiftId === operator.shiftId && assigned(duty, permission),
    };
    const options = { ...commerceOptions(context), ...operationsOptions(context) };
    context.verifyEventPass = eventValidation(options, stores, context);
    const { activeEventId: eventId, eventId: later } = await seedCommerce(options, stores);
    const reader = await instantiate('access-and-safety', options['access-and-safety'],
      privateDb(stores['access-and-safety'], employee));
    const events = await instantiate('events', options.events, privateDb(stores.events, employee, operator));
    const pass = async () => (await call(reader, employee, 'issueCampusCredential',
      { medium: 'ROTATING_QR', issuanceId: randomUUID() }, randomUUID())).presentationRef;
    const scan = async (presentationRef: string, doorId = 'door-a', id = eventId) => {
      const input = { eventId: id, doorId, expectedVersion: 1, presentationRef };
      await beforeCommerce(options, operator, 'validateEventTicket', input);
      return call(events, operator, 'validateEventTicket', input, randomUUID());
    };
    const forbidden = { code: 'FORBIDDEN' };
    await assert.rejects(scan(await pass()), forbidden);
    const key = randomUUID();
    const input = { eventId, expectedVersion: 1 };
    const hold = await call(events, employee, 'registerForEvent', input, key);
    await afterCommerce(options, employee, 'registerForEvent', hold, key, input);
    const status = () => call(events, employee, 'getEventRegistration', { id: hold.id });
    assert.equal((await status()).state, 'CONFIRMED');
    await assert.rejects(scan(randomUUID()), forbidden);
    const proof = await pass();
    await assert.rejects(scan(proof, 'door-b'), forbidden);
    await assert.rejects(scan(proof, 'door-a', later), { code: 'EXPIRED' });
    onDuty = false;
    await assert.rejects(scan(proof), forbidden);
    onDuty = true;
    const second = await pass();
    const competing = await Promise.all([scan(proof), scan(second)]);
    assert.deepEqual(competing.map(result => result.decision).sort(), ['ADMITTED', 'DUPLICATE']);
    await assert.rejects(scan(proof), { code: 'CONFLICT' });
    assert.equal((await status()).state, 'ADMITTED');
    assert.deepEqual((await call(reader, employee, 'listMyCampusEntries', {})).entries, []);
    await assert.rejects(call(events, employee, 'cancelEventRegistration', {
      id: hold.id, expectedVersion: (await status()).version,
    }, randomUUID()), { code: 'CONFLICT' });

    // New inventory is still subject to the same bound tower and limited units.
    const booking = await instantiate('bookings', options.bookings, privateDb(stores.bookings, booker));
    const from = new Date().toISOString();
    const slots = await call(booking, booker, 'listBookingSlots', { from });
    assert(slots.items.some(slot => slot.resourceId === 'room-b' && slot.label.includes('Step-free')));
    assert(slots.items.some(slot => slot.resourceId === 'room-c' && slot.label.includes('Whiteboard')));
    assert(slots.items.some(slot => slot.resourceId === 'shared-space-a' && slot.remaining === 8));
    const large = slots.items.find(slot => slot.resourceId === 'locker-l18');
    assert(large && large.kind === 'LOCKER' && large.remaining === 1 && large.label.includes('Large'));
    assert(slots.items.some(slot => slot.resourceId === 'locker-l12' && slot.startsAt === large.startsAt));
    assert.equal(large.pricePaise, 0);
  });
});
