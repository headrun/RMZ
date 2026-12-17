import { randomUUID } from 'node:crypto';
import type { GrantBinding } from '@rmz/auth-rbac';
import type { Output } from '@rmz/contracts';
import { authority, commandHeaders, type Authority } from '@rmz/contracts/core';
import { domain, importReview, type ImportReviewQueue } from '@rmz/contracts/identity-and-tenancy';
import { discardChanges, UnknownCommitError, withRecords, type Records } from '@rmz/db-core';
import { committedReceipt, ServiceError, type PersistenceOptions } from '@rmz/service-runtime';
import { check, createState, iso, key, same, type Options, type State } from './state.ts';

const operation = 'importEmployees';
const spec = domain.operations[operation];
type Evidence = { receipt: Awaited<ReturnType<typeof committedReceipt>>; importRef?: string };
type Review = Evidence & {
  operation: typeof operation;
  id: string;
  caseId: string;
  requestedBy: GrantBinding;
  openedAt: string;
  accepted?: { by: GrantBinding; at: string };
};
type Batch = Pick<Output<'getEmployeeImport'>, 'importId' | 'version' | 'state'>;
type Outcome = Output<'getIdentityOperation'>;

// Preserve the existing S01 outcome index. The receipt additionally authenticates
// the grant version and the session that originally submitted the import.
export function identityOutcomeKey(a: GrantBinding, id: string) {
  return key(a, a.principal, a.grantId, a.role, a.resource, a.shiftId ?? '', id);
}

function reviewKey(a: GrantBinding, id: string) {
  // Match the receipt primary key. A shift or version change never makes the
  // same import dispatchable again, and cannot confer access to its case.
  return key(a, a.principal, a.grantId, a.role, a.resource, operation, id);
}

function sameAssignment(a: GrantBinding, b: GrantBinding) {
  return same(a, b) && a.principal === b.principal && a.grantId === b.grantId &&
    a.grantVersion === b.grantVersion && a.role === b.role && a.resource === b.resource && a.shiftId === b.shiftId;
}

function reviews(records: Records) {
  return records.map<string, Review>('importReviewCases');
}

// Called by the import writer under the same tenant/campus transaction lock.
// A missing request arriving after escalation must neither run nor leave a
// fabricated terminal refusal. Existing receipts are handled by the runtime.
export function checkImportDispatch(records: Records, id: string) {
  check(!reviews(records).has(reviewKey(records.actor, id)), 'UNKNOWN_OUTCOME');
}

function binding({ permissions: _permissions, ...scope }: Authority): GrantBinding {
  return scope;
}

function independent(reviewer: GrantBinding, requester: GrantBinding) {
  return reviewer.role === 'site-admin' && requester.role === 'tenant-admin' &&
    same(reviewer, requester) && reviewer.resource === requester.resource &&
    reviewer.grantId !== requester.grantId && reviewer.sessionId !== requester.sessionId;
}

async function evidence(records: Records, state: State, id: string): Promise<Evidence> {
  const { actor } = records;
  const outcome = state.map<Map<string, Outcome>>('outcomes').get(identityOutcomeKey(actor, id))?.get(operation);
  const receipt = await committedReceipt(records, operation, id, spec, value => {
    const original = spec.output.parse(value);
    const batch = state.map<Batch>('batches').get(key(actor, original.importId));
    return outcome?.operationId === id && outcome.state === 'COMMITTED' && outcome.resultRef === original.importId &&
      outcome.version === original.version && batch?.importId === original.importId && batch.version >= original.version &&
      (batch.state === 'REVIEW' || batch.state === 'COMMITTED');
  });
  if (receipt === 'CONFIRMED') {
    const permission = domain.operations.getEmployeeImport.permission;
    check(actor.permissions.includes(permission) && state.lookup(actor)?.authority.permissions.includes(permission));
    check(outcome?.resultRef, 'UNAVAILABLE');
    return { receipt, importRef: outcome.resultRef };
  }
  // A business refusal normally rolls back the domain record. Any conflicting
  // domain evidence must stay protected for investigation.
  check(!outcome || (outcome.operationId === id && outcome.state === receipt && !outcome.resultRef), 'UNAVAILABLE');
  return { receipt };
}

async function audit(records: Records, review: Review) {
  const accepted = !!review.accepted;
  const result = await records.client.query(
    `INSERT INTO audit (event_id, request_id, app, action, before_state, after_state, outcome, reason)
       VALUES ($1, $2, $3, $4, $5, $6, 'ALLOWED', $7)`,
    [randomUUID(), review.caseId, domain.name, domain.name + (accepted ? '.acceptImportReview' : '.requestImportReview'),
      accepted ? 'REQUESTED' : null, accepted ? 'TRANSFERRED' : 'REQUESTED', review.receipt],
  );
  check(result.rowCount === 1, 'UNAVAILABLE');
}

/** Private S01 adapter. The host supplies only the current authenticated grant.
 * The operation, tenant, resource and actors are never selected by a case body. */
export function importRecovery(options: Options, persistence: PersistenceOptions) {
  async function scoped<T>(actor: Authority, role: 'tenant-admin' | 'site-admin', write: boolean,
    work: (records: Records, state: State) => Promise<T>) {
    const parsed = authority.safeParse(actor);
    const permission = role === 'tenant-admin' ? spec.permission : domain.operations.decideVerification.permission;
    check(parsed.success && parsed.data.role === role && parsed.data.resource === parsed.data.tenant &&
      parsed.data.tenant !== 'identity-vault' && parsed.data.campus !== 'identity-vault' &&
      parsed.data.grantVersion > 0 && parsed.data.permissions.includes(permission));
    const current = parsed.data;
    const verify = async () => check(await persistence.verify(structuredClone(current), permission) === true);
    let state: State;
    function live() {
      const row = state.lookup(current);
      check(row?.adminAccount && row.mfaVerified && row.level === 3 && row.grantActive &&
        row.sessionActive && row.authority.permissions.includes(permission));
    }
    try {
      await verify();
      return await withRecords(persistence.pool, current, domain.name, persistence.key, async records => {
        await verify();
        check(records.set<string>('initialized').has('accounts'));
        state = createState(options, records);
        live();
        const result = await work(records, state);
        if (!write) discardChanges(records);
        return result;
      }, async () => {
        await verify();
        live();
      });
    } catch (error) {
      if (error instanceof UnknownCommitError) throw new ServiceError('UNKNOWN_OUTCOME');
      if (error instanceof ServiceError) throw error;
      throw new ServiceError('UNAVAILABLE');
    }
  }

  async function inspect(records: Records, state: State, id: string) {
    const result = await evidence(records, state, id);
    const index = reviewKey(records.actor, id);
    const review = reviews(records).get(index);
    if (review) {
      check(sameAssignment(review.requestedBy, records.actor));
      check(review.operation === operation && review.id === id && review.caseId !== id &&
        importReview.handover.shape.caseId.safeParse(review.caseId).success &&
        review.receipt === result.receipt &&
        review.importRef === result.importRef && (!review.accepted ||
          independent(review.accepted.by, review.requestedBy)), 'UNAVAILABLE');
    }
    return { result, index, review };
  }

  return {
    async status(actor: Authority, id: string) {
      check(commandHeaders.shape['idempotency-key'].safeParse(id).success, 'INVALID_INPUT');
      return scoped(actor, 'tenant-admin', false, async (records, state) => {
        const { result, review } = await inspect(records, state, id);
        return { status: review?.accepted ? 'TRANSFERRED' as const : result.receipt,
          ...(review && { caseId: review.caseId }), ...(result.importRef && { importRef: result.importRef }) };
      });
    },
    async request(actor: Authority, id: string) {
      check(importReview.request.shape.id.safeParse(id).success, 'INVALID_INPUT');
      return scoped(actor, 'tenant-admin', true, async (records, state) => {
        const { result, index, review } = await inspect(records, state, id);
        if (review) return { caseId: review.caseId };
        const row: Review = { ...result, operation, id, caseId: randomUUID(),
          requestedBy: binding(records.actor), openedAt: iso(state.clock()) };
        check(row.caseId !== id && ![...reviews(records).values()].some(item => item.caseId === row.caseId), 'UNAVAILABLE');
        reviews(records).set(index, row);
        await audit(records, row);
        return { caseId: row.caseId };
      });
    },
    async list(actor: Authority): Promise<ImportReviewQueue> {
      return scoped(actor, 'site-admin', false, async records => {
        const cases: ImportReviewQueue['cases'] = [];
        const accepted: NonNullable<ImportReviewQueue['accepted']> = [];
        for (const row of reviews(records).values()) {
          if (!independent(records.actor, row.requestedBy)) continue;
          const { caseId, id, openedAt, receipt } = row;
          const summary = { caseId, suffix: id.slice(-8), openedAt, receipt };
          if (!row.accepted) {
            if (cases.length < 100) cases.push(summary);
          } else if (sameAssignment(row.accepted.by, records.actor)) {
            // Renewed MFA on the same accepting assignment may recover a lost
            // handover reply. Other reviewers receive only the open queue.
            accepted.push({ ...summary, acceptedAt: row.accepted.at });
          }
        }
        accepted.sort((a, b) => b.acceptedAt.localeCompare(a.acceptedAt));
        return { cases, ...(accepted.length > 0 && { accepted: accepted.slice(0, 100) }) };
      });
    },
    async accept(actor: Authority, caseId: string) {
      check(importReview.handover.shape.caseId.safeParse(caseId).success, 'INVALID_INPUT');
      return scoped(actor, 'site-admin', true, async (records, state) => {
        const matches = [...reviews(records)].filter(([, row]) => row.caseId === caseId &&
          independent(records.actor, row.requestedBy));
        check(matches.length === 1, 'NOT_FOUND');
        const [[index, review]] = matches;
        check(review.operation === operation && reviewKey(review.requestedBy, review.id) === index, 'UNAVAILABLE');
        if (review.accepted) {
          check(sameAssignment(review.accepted.by, records.actor), 'CONFLICT');
        } else {
          review.accepted = { by: binding(records.actor), at: iso(state.clock()) };
          await audit(records, review);
        }
        return { caseId };
      });
    },
  };
}
