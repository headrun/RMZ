import { id, paise } from '@rmz/contracts/core';
import { z } from 'zod';
import { check, digest, sameScope, type Cohort } from './import.ts';

// Dates are campus-local calendar labels, never instants or inferred from machine time.
const day = z.iso.date();
export const criteria = [
  'uniqueCharges', 'uniqueBookings', 'accessControlled', 'noCriticalOrHighDefects',
  'performanceWithinAgreement', 'dailyClose', 'noUnexplainedDifferences', 'handover',
  'auditDelivery', 'backupIntegrity', 'fallbackCurrent', 'staffedSupport', 'escalation', 'rollbackReady',
] as const;

export type Observation = {
  scope: Cohort;
  date: string;
  checks: Record<typeof criteria[number], boolean>;
  carriedPaise: number;
  balanceCase?: string;
  verifiedCorrection?: { failureDate: string; evidenceRef: string };
};
type Calendar = { first: string; through: string; holidays: string[] };
type SignOff = { scope: Cohort; evidence: string; rmzRef: string };

export function evaluate(scope: Cohort, calendar: Calendar, days: readonly Observation[], approval?: SignOff) {
  const first = Date.parse(day.parse(calendar.first));
  const until = Date.parse(day.parse(calendar.through));
  check(first <= until, 'INVALID_CALENDAR');
  const holidays = new Set(calendar.holidays.map(date => day.parse(date)));
  const expected = new Set<string>();
  for (let instant = first; instant <= until; instant += 86_400_000) {
    const date = new Date(instant);
    const key = date.toISOString().slice(0, 10);
    const weekday = date.getUTCDay();
    if (weekday >= 1 && weekday <= 5 && !holidays.has(key)) expected.add(key);
  }

  const byDate = new Map<string, Observation>();
  for (const row of days) {
    sameScope(scope, row.scope);
    check(expected.has(row.date) && !byDate.has(row.date), 'INVALID_OBSERVATION');
    byDate.set(row.date, row);
  }
  let streak = 0;
  let awaitingCorrection: string | undefined;
  const missing: string[] = [];
  for (const date of expected) {
    const entry = byDate.get(date);
    if (!entry) {
      streak = 0;
      missing.push(date);
      continue;
    }
    const correction = entry.verifiedCorrection;
    if (correction && correction.failureDate === awaitingCorrection && id.safeParse(correction.evidenceRef).success) {
      awaitingCorrection = undefined;
    }
    const balanced = paise.safeParse(entry.carriedPaise).success &&
      (entry.carriedPaise === 0 || id.safeParse(entry.balanceCase).success);
    if (!balanced || !criteria.every(flag => entry.checks[flag] === true)) awaitingCorrection = date;
    streak = awaitingCorrection ? 0 : streak + 1;
  }
  const evidence = digest([scope, calendar, [...expected].map(key => byDate.get(key))]);
  if (approval) sameScope(scope, approval.scope);
  const ready = streak >= 5;
  const signed = approval?.evidence === evidence && id.safeParse(approval.rmzRef).success;
  return { streak, missing, awaitingCorrection, evidence, ready, canExpand: ready && signed };
}

export function emergencyAudience(campus: string, population: readonly {
  tenant: string; campus: string; subject: string; source: 'LEGACY' | 'PLATFORM' | 'VISITOR'; active: boolean;
}[]) {
  const recipients = population.filter(person => person.active && person.campus === campus);
  return new Set(recipients.map(person => JSON.stringify([person.tenant, person.subject])));
}
