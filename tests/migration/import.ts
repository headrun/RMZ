import { createHash } from 'node:crypto';
import { id, paise } from '@rmz/contracts/core';
import { domain as identity } from '@rmz/contracts/identity-and-tenancy';
import { z } from 'zod';

// Private rehearsal format. Credential records carry only an opaque lookup reference.
const cohort = z.strictObject({ tenant: id, campus: id, cohort: id });
export type Cohort = z.infer<typeof cohort>;
const person = { user: id };
const source = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('tenant'), id }),
  z.strictObject({ kind: z.literal('outlet'), id }),
  z.strictObject({ kind: z.literal('user'), id, sessions: z.array(id), invitations: z.array(id),
    wallet: id.optional(), bay: id.optional(), voucher: id.optional() }),
  z.strictObject({ kind: z.literal('permission'), id, ...person, active: z.boolean() }),
  z.strictObject({ kind: z.literal('credential'), id, ...person }),
  z.strictObject({ kind: z.literal('history'), id, ...person, event: id }),
  z.strictObject({ kind: z.literal('payment'), id, ...person, amount: paise }),
  z.strictObject({ kind: z.literal('booking'), id, ...person, unit: id, payment: id.optional(),
    voucher: id.optional(), state: z.enum(['CONFIRMED', 'FULFILLED', 'CANCELLED']) }),
]);
const change = z.strictObject({ scope: cohort, sequence: z.int().positive(), row: source });
export type Change = z.infer<typeof change>;
export type Row = Change['row'];
export const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function check(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new Error(reason);
}

export function sameScope(expected: Cohort, actual: Cohort) {
  check(expected.tenant === actual.tenant && expected.campus === actual.campus && expected.cohort === actual.cohort,
    'OUT_OF_SCOPE');
}

function stableId(scope: Cohort, kind: string, ref: string) {
  return digest([scope.tenant, scope.campus, scope.cohort, kind, ref]);
}

// Supply the initial export followed by ordered deltas. Overlapping delivery is
// safe. A missing sequence or divergent replay blocks the whole candidate.
export function planImport(target: Cohort, feed: readonly Change[]) {
  const scope = cohort.parse(target);
  const seen = new Map<number, string>();
  const records = new Map<string, Row>();
  for (const candidate of feed) {
    const { scope: origin, sequence, row } = change.parse(candidate);
    sameScope(scope, origin);
    const fingerprint = digest(row);
    if (seen.has(sequence)) {
      check(seen.get(sequence) === fingerprint, 'CHANGED_REPLAY');
      continue;
    }
    check(sequence === seen.size + 1, 'MISSED_DELTA');
    seen.set(sequence, fingerprint);
    const key = stableId(scope, row.kind, row.id);
    const previous = records.get(key);
    if (previous && digest(previous) !== fingerprint) {
      check(previous.kind === 'permission' && row.kind === 'permission' && previous.user === row.user ||
        previous.kind === 'booking' && row.kind === 'booking' && previous.state === 'CONFIRMED' &&
        digest({ ...previous, state: row.state }) === fingerprint, 'CONFLICTING_RECORD');
    }
    records.set(key, row);
  }

  const get = (kind: Row['kind'], ref: string) => records.get(stableId(scope, kind, ref));
  check(get('tenant', scope.tenant), 'MISSING_TENANT');
  const counts = { tenant: 0, outlet: 0, user: 0, permission: 0, credential: 0, history: 0, payment: 0, booking: 0 };
  let verifiedPaise = 0;
  let activeGrants = 0;
  const occupied = new Set<string>();
  for (const row of records.values()) {
    counts[row.kind]++;
    if ('user' in row) check(get('user', row.user), 'UNMAPPED_PERSON');
    if (row.kind === 'permission' && row.active) activeGrants++;
    if (row.kind === 'payment') {
      verifiedPaise += row.amount;
      check(Number.isSafeInteger(verifiedPaise), 'OVERFLOW');
    }
    if (row.kind === 'booking') {
      if (row.payment) {
        const payment = get('payment', row.payment);
        check(payment?.kind === 'payment' && payment.user === row.user, 'UNMATCHED_PAYMENT');
      }
      if (row.state === 'CONFIRMED') {
        check(!occupied.has(row.unit), 'DOUBLE_BOOKING');
        occupied.add(row.unit);
      }
    }
  }
  check(counts.tenant === 1, 'OUT_OF_SCOPE');
  const report = { scope, watermark: seen.size, counts, activeGrants, verifiedPaise, checksum: digest([...records]) };
  return {
    report: structuredClone(report), rows: structuredClone([...records.values()]),
    resolveCredential(request: Cohort, ref: string) {
      sameScope(scope, request);
      const found = get('credential', ref);
      check(found?.kind === 'credential', 'UNMAPPED_CREDENTIAL');
      return stableId(scope, 'user', found.user);
    },
  };
}

export type ImportPlan = ReturnType<typeof planImport>;

// W-08 is a separate new-hire batch, never a re-enrolment of the legacy users.
// The individual contract is the acceptance oracle for incomplete preview cells.
const input = identity.operations.importEmployees.input;
const employee = input.shape.source.options[0].shape.employee;
export function onboardingFixture() {
  const rows = Array.from({ length: 4000 }, (_, index) => {
    const n = index + 1;
    return { employeeNumber: 'synthetic-' + n, name: 'Synthetic ' + n,
      ...(n % 333 === 0 ? {} : { workEmail: 'user-' + n + '@example.invalid' }) };
  });
  return input.parse({ batchRef: 'bulk-w08', source: { kind: 'BULK', rows } });
}

export function invitationPlan(target: Cohort, batch: ReturnType<typeof onboardingFixture>) {
  const scope = cohort.parse(target);
  const { source } = input.parse(batch);
  const issues: number[] = [];
  const invitations = new Set<string>();
  const contacts = new Set<string>();
  if (source.kind === 'CODES') return { issues, invitations, codeSlots: source.count };
  const rows = source.kind === 'BULK' ? source.rows : [source.employee];
  for (const [index, row] of rows.entries()) {
    const result = employee.safeParse(row);
    const number = result.data?.employeeNumber.trim().toLowerCase();
    const key = number && stableId(scope, 'invitation', number);
    const email = result.data?.workEmail.toLowerCase();
    if (!key || !email || !result.data?.name.trim() || invitations.has(key) || contacts.has(email)) issues.push(index + 1);
    else {
      invitations.add(key);
      contacts.add(email);
    }
  }
  return { issues, invitations, codeSlots: 0 };
}
