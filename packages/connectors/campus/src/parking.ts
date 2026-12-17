import { isDeepStrictEqual } from 'node:util';
import type { Authority } from '@rmz/contracts/core';
import { requireThat, type Packet, type Value } from './adapter.ts';

type Request<K extends string> = Extract<Packet, { action: K }>['input'];
type Inventory = Value<'parking', 'inventory'>;
type Session = Value<'parking', 'session'>;
type Attempt = Value<'parking', 'fastagStatus'>;
type Reading = Request<'parking.identify'> & { expiresAt: string; result: Value<'parking', 'identify'> };
type Custody = { handoverId: string; sessionId: string; to: string };
export type ParkingFixture = {
  poolId: string;
  inventory: Inventory;
  fixed: { vehicleId: string; bayId: string }[];
  readings: Reading[];
  validations: { validationId: string; vehicleId: string; expiresAt: string }[];
  handovers: Custody[];
  returns: { sessionId: string; returnAuthorisationId: string }[];
  bills: { sessionId: string; quote: Value<'parking', 'quote'>; obligationId: string;
    approval: Request<'parking.release'>['approval']; duePaise: number; attemptId?: string }[];
};

export function parkingStore(seed: ParkingFixture) {
  const inventory = seed.inventory;
  const bays = new Map(inventory.bays.map(bay => [bay.bayId, bay]));
  requireThat(bays.size === inventory.bays.length, 'INVALID_INPUT');
  const sessions = new Map<string, { row: Session; vehicleId: string; custodian?: string; shiftId?: string }>();
  const attempts = new Map<string, { event: Attempt; sequence: number }>();
  const used = new Set<string>();
  const accepted = new Set<string>();
  function get(id: string) {
    const session = sessions.get(id);
    requireThat(session, 'NOT_FOUND');
    return session;
  }
  function bill(id: string) {
    const row = seed.bills.find(item => item.sessionId === id);
    requireThat(row, 'NOT_FOUND');
    return row;
  }
  function verify(proof: Request<'parking.claim'>['proof'], vehicleId: string, now: number) {
    const match = proof.method === 'CAMPUS_PASS'
      ? seed.validations.find(pass => pass.validationId === proof.validationId && pass.vehicleId === vehicleId)
      : seed.readings.find(read => read.result.result === 'MATCH' && read.result.vehicleId === vehicleId &&
        read.method === proof.method && read.result.observationId === proof.observationId);
    const key = proof.method + ':' + (proof.method === 'CAMPUS_PASS' ? proof.validationId : proof.observationId);
    requireThat(match && Date.parse(match.expiresAt) > now && !used.has(key), 'FORBIDDEN');
    used.add(key);
  }

  return (packet: Packet, actor: Authority, now: number) => {
    switch (packet.action) {
      case 'parking.identify': {
        const input = packet.input;
        const read = seed.readings.find(item => item.readRef === input.readRef && item.method === input.method &&
          input.laneId === item.laneId && now < Date.parse(item.expiresAt));
        return read?.result ?? { result: 'NO_READ' };
      }
      case 'parking.inventory':
        requireThat(packet.input.poolId === seed.poolId, 'NOT_FOUND');
        return { ...inventory, asOf: new Date(now).toISOString() };
      case 'parking.claim': {
        const { sessionId, bayId, mode, proof, vehicleId, expectedVersion } = packet.input;
        const bay = bays.get(bayId);
        requireThat(!sessions.has(sessionId) && bay?.free &&
          ![...sessions.values()].some(s => s.vehicleId === vehicleId && s.row.state !== 'EXITED'));
        requireThat(bay.version === expectedVersion, 'VERSION_CONFLICT');
        const fixed = bay.pool === 'FIXED';
        if (fixed) requireThat(seed.fixed.some(item => item.vehicleId === vehicleId && item.bayId === bayId), 'FORBIDDEN');
        requireThat(fixed ? inventory.fixedUsed < inventory.fixedQuota : inventory.flexibleUsed < inventory.flexibleQuota);
        verify(proof, vehicleId, now);
        bay.free = false;
        bay.version++;
        inventory.version++;
        inventory[fixed ? 'fixedUsed' : 'flexibleUsed']++;
        const row: Session = { sessionId, bayId, state: mode === 'VALET' ? 'IN_CUSTODY' : 'PARKED', version: 1 };
        sessions.set(sessionId, { row, vehicleId, custodian: mode === 'VALET' ? actor.principal : undefined,
          shiftId: actor.shiftId });
        return row;
      }
      case 'parking.session': return get(packet.input.sessionId).row;
      case 'parking.quote': {
        get(packet.input.sessionId);
        const { quote } = bill(packet.input.sessionId);
        requireThat(now < Date.parse(quote.validUntil), 'EXPIRED');
        return quote;
      }
      case 'parking.custody': {
        const { sessionId, action, expectedVersion } = packet.input;
        const session = get(sessionId);
        const { state, version } = session.row;
        requireThat(version === expectedVersion, 'VERSION_CONFLICT');
        requireThat(state === 'IN_CUSTODY' || state === 'RETURN_REQUESTED');
        if (action.type === 'REQUEST_RETURN') {
          requireThat(state === 'IN_CUSTODY');
          session.row.state = 'RETURN_REQUESTED';
        } else if (action.type === 'ACCEPT_TRANSFER') {
          requireThat(!accepted.has(action.handoverId) &&
            (session.custodian !== actor.principal || session.shiftId !== actor.shiftId) &&
            seed.handovers.some(h => h.to === actor.principal && h.sessionId === sessionId &&
              h.handoverId === action.handoverId), 'FORBIDDEN');
          session.custodian = actor.principal;
          session.shiftId = actor.shiftId;
          accepted.add(action.handoverId);
        } else {
          requireThat(state === 'RETURN_REQUESTED' && session.custodian === actor.principal && session.shiftId === actor.shiftId &&
            seed.returns.some(r => r.sessionId === sessionId &&
              r.returnAuthorisationId === action.returnAuthorisationId), 'FORBIDDEN');
          session.row.state = 'RETURNED';
        }
        session.row.version++;
        return session.row;
      }
      case 'parking.release': {
        const { sessionId, expectedVersion, approval, obligationId, proof } = packet.input;
        const { row, vehicleId } = get(sessionId);
        requireThat(row.version === expectedVersion, 'VERSION_CONFLICT');
        requireThat(row.state === 'PARKED' || row.state === 'RETURNED');
        const due = bill(sessionId);
        requireThat(due.obligationId === obligationId && isDeepStrictEqual(due.approval, approval) &&
          (approval.type === 'ZERO_DUE') === (due.duePaise === 0), 'FORBIDDEN');
        verify(proof, vehicleId, now);
        row.state = 'EXIT_AUTHORISED';
        row.version++;
        return row;
      }
      case 'parking.exit': {
        const { sessionId, eventId } = packet.input;
        const { row } = get(sessionId);
        if (row.state === 'EXITED') return { eventId, result: 'DUPLICATE' };
        requireThat(row.state === 'EXIT_AUTHORISED');
        const bay = bays.get(row.bayId)!;
        row.state = 'EXITED';
        row.version++;
        bay.free = true;
        bay.version++;
        inventory.version++;
        inventory[bay.pool === 'FIXED' ? 'fixedUsed' : 'flexibleUsed']--;
        return { eventId, result: 'APPLIED' };
      }
      case 'parking.fastag': {
        const { sessionId, obligationId, attemptId, amountPaise, state, currency, eventId, sequence } = packet.input;
        get(sessionId);
        const due = bill(sessionId);
        const old = attempts.get(attemptId);
        if (obligationId !== due.obligationId || attemptId !== due.attemptId || due.duePaise !== amountPaise ||
          (old && (sequence <= old.sequence || old.event.sessionId !== sessionId ||
            old.event.state === 'REVERSED' || (old.event.state === 'CAPTURED' && state !== 'REVERSED')))) {
          return { eventId, result: 'REVIEW' };
        }
        attempts.set(attemptId, { sequence, event: { sessionId, obligationId, attemptId, amountPaise, currency, state } });
        return { eventId, result: 'APPLIED' };
      }
      case 'parking.fastagStatus': {
        const { sessionId, obligationId, attemptId } = packet.input;
        const status = attempts.get(attemptId)?.event;
        requireThat(status?.sessionId === sessionId && status.obligationId === obligationId, 'NOT_FOUND');
        return status;
      }
    }
  };
}
