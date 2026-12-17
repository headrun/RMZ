import { isDeepStrictEqual } from 'node:util';
import { version } from '@rmz/contracts/core';
import { domain } from '@rmz/contracts/payments-and-finance';
import type { DurableContext } from '@rmz/service-runtime';
import { emptyState, find, key, ref, requireState, uid, type Attempt, type Bill, type Payout, type State } from './model.ts';
import { project } from './projection.ts';

type Header = Omit<Bill, 'attempts' | 'ledger' | 'decisions' | 'payout' | 'terms'> & {
  latestAttemptId?: string;
  termsId?: string;
};
const indexes = [
  'refs', 'terms', 'approvals', 'vouchers', 'issued', 'points', 'captures', 'extraReversals',
  'refunds', 'disputes', 'claims', 'transfers', 'cases', 'days', 'operations', 'verifiedAttempts',
  'refundReferences', 'resolutions',
] as const;

function tables(db: DurableContext) {
  return {
    headers: db.map<string, Header>('obligations'),
    attempts: db.map<string, { obligationId: string; attempt: Attempt }>('attempts'),
    decisions: db.map<string, { obligationId: string; decisionId: string; decision: string }>('decisions'),
    payouts: db.map<string, Payout>('payouts'),
    entries: db.map<string, { obligationId: string; entry: Bill['ledger'][number] }>('entries'),
  };
}

// Reload independent encrypted entities. Re-establish references used by the synchronous engine.
export function loadState(db: DurableContext): State {
  const s = emptyState();
  for (const name of indexes) {
    const target: Map<string, unknown> = s[name];
    for (const [k, v] of db.map<string, unknown>(name)) target.set(k, v);
  }
  s.endedEmployments = new Set(db.set<string>('endedEmployments'));
  s.events = [...db.list<State['events'][number]>('events')];
  s.recovery = [...db.list<State['recovery'][number]>('recovery')];
  const rows = tables(db);
  for (const [id, header] of rows.headers) {
    const { termsId, latestAttemptId, ...bill } = header;
    const { source, intent } = bill;
    requireState(id === intent.obligationId && source.tenant === db.actor.tenant &&
      source.campus === db.actor.campus && ref(source) === ref(intent) && s.refs.get(ref(source)) === id);
    const latest = latestAttemptId ? find(rows.attempts.get(latestAttemptId)) : undefined;
    requireState(!latest || latest.obligationId === id);
    s.bills.set(id, {
      ...bill, terms: termsId ? find(s.terms.get(termsId)) : undefined, attempts: [],
      ledger: [], decisions: new Map(), intent: { ...intent, ...(latest && { latestAttempt: latest.attempt }) },
    });
  }
  for (const { obligationId, attempt } of rows.attempts.values()) find(s.bills.get(obligationId)).attempts.push(attempt);
  for (const { obligationId, entry } of rows.entries.values()) find(s.bills.get(obligationId)).ledger.push(entry);
  for (const { obligationId, decisionId, decision } of rows.decisions.values()) {
    find(s.bills.get(obligationId)).decisions.set(decisionId, decision);
  }
  for (const payout of rows.payouts.values()) find(s.bills.get(payout.obligationId)).payout = payout;
  return s;
}

function saveState(db: DurableContext, s: State) {
  const rows = tables(db);
  for (const [obligationId, bill] of s.bills) {
    const { attempts, ledger, decisions, terms, payout, intent: { latestAttempt, ...intent }, ...rest } = bill;
    rows.headers.set(obligationId, { ...rest, intent, latestAttemptId: latestAttempt?.attemptId, termsId: terms?.termsId });
    for (const attempt of attempts) rows.attempts.set(attempt.attemptId, { obligationId, attempt });
    for (const entry of ledger) rows.entries.set(key(entry.journalId, entry.legNo), { obligationId, entry });
    for (const [decisionId, decision] of decisions) {
      rows.decisions.set(key(obligationId, decisionId), { obligationId, decisionId, decision });
    }
    if (payout) rows.payouts.set(payout.payoutId, payout);
  }
  for (const name of indexes) {
    const target = db.map<string, unknown>(name);
    for (const [k, v] of s[name]) target.set(k, v);
  }
  for (const employment of s.endedEmployments) db.set('endedEmployments').add(employment);
  for (const name of ['events', 'recovery'] as const) {
    const target = db.list(name);
    for (const row of s[name].slice(target.length)) target.push(row);
  }
}

export function bindRecords(db: DurableContext, stores: Map<string, State>, now: () => number) {
  const { tenant, campus } = db.actor;
  const partition = key(tenant, campus);
  const before = loadState(db);
  stores.set(partition, before);
  const trace: { correlationId?: string; operationId?: string } = {};
  db.beforeCommit(async () => {
    const after = find(stores.get(partition));
    if (isDeepStrictEqual(after, before)) return;
    await project(db, before, after);
    saveState(db, after);
    for (const event of after.events.slice(before.events.length)) {
      const data = domain.emits[event.type].parse(event.data);
      const businessKey = 'reversalId' in data ? data.reversalId : 'attemptId' in data ? data.attemptId : data.obligationId;
      requireState(typeof businessKey === 'string');
      db.publish({
        specversion: '1.0', source: '/services/' + domain.name, type: event.type, id: uid(),
        subject: data.obligationId, time: new Date(now()).toISOString(), datacontenttype: 'application/json',
        tenantid: tenant, campusid: campus, entityversion: event.version, schemaversion: version,
        correlationid: trace.correlationId ?? data.obligationId, causationid: trace.operationId ?? businessKey, data,
      }, businessKey);
    }
  });
  return trace;
}
