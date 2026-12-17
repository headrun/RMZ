import { useEffect, useId, useRef } from 'react';
import type { Authority } from '@rmz/contracts';
import { importReview } from '@rmz/contracts/identity-and-tenancy';
import { ApiError } from '../../../../packages/api-clients/src';
import type { BrowserJournal } from '../../../../packages/api-clients/src/browser-journal';
import { Action, Card, PortalShell, Status } from '../../../../packages/web-ui/src';
import type { PilotSession } from '../../client';

const labels = {
  identity: 'Tenant administration', parking: 'Parking', workplace: 'Workplace', finance: 'Finance',
  import: 'Employee import',
};
const guidance = {
  key: 'This browser can’t unlock its submission key. Keep the browser data intact and contact campus support.',
  storage: 'Secure browser storage is unavailable. Allow site storage and check again. Do not clear browser data.',
  authorization: 'Your access could not be verified. Sign out and sign back in with multi-factor authentication.',
  assignment: 'Your campus assignment could not be verified. Ask your site administrator to check your access.',
  lookup: 'We couldn’t verify the original result. Check again or ask campus support to investigate.',
  pending: 'The original result is still unconfirmed. Do not send the request again.',
  expired: 'This reference has expired. Campus support must accept the case before you can continue.',
};
export type Resource = Exclude<keyof typeof labels, 'import'>;
export type Block = {
  area: keyof typeof labels;
  reason: keyof typeof guidance;
  reference?: string;
  caseId?: string;
  supportFailed?: boolean;
};
export type Attempt = { support?: boolean; previous?: Block };
export type Notice = { area: keyof typeof labels; status: 'TRANSFERRED' | 'REJECTED' | 'CONFIRMED'; caseId?: string };
type Review = { block: Block } | { notice?: Notice; importRef?: string; acknowledgeImport?: () => Promise<void> };

export function blocked(area: Resource, error: unknown): Block {
  if (error instanceof ApiError) {
    if (error.code === 'FORBIDDEN' || error.code === 'UNAUTHENTICATED') return { area, reason: 'authorization' };
    if ('stage' in error) {
      const stage = error.stage;
      if (stage === 'key' || stage === 'storage' || stage === 'authorization' || stage === 'lookup') {
        return { area, reason: stage };
      }
    }
  }
  return { area, reason: 'lookup' };
}

// Only the journal can retire a reference. Asking for a case repeats the
// read-only review first, in case another tab has since changed the slot.
export async function reviewSubmission(
  session: PilotSession, grant: Authority, resource: Resource, journal: BrowserJournal,
  attempt: Attempt, signal: AbortSignal,
): Promise<Review> {
  if (!journal.reviewWithProof) {
    return await journal.review() === 'RESOLVED' ? {} : { block: { area: resource, reason: 'pending' } };
  }
  const { resolved, entry, proof, acknowledgeImport } = await journal.reviewWithProof({ deferImport: true });
  signal.throwIfAborted();
  const mismatch: Review = { block: { area: resource, reason: 'lookup' } };
  if (!entry) return resolved && !proof ? {} : mismatch;
  if (!importReview.request.shape.id.safeParse(entry.id).success ||
      (proof && (proof.id !== entry.id || proof.operation !== entry.operation))) {
    return mismatch;
  }
  const area = resource === 'identity' && entry.operation === 'importEmployees' ? 'import' : resource;
  if (area === 'import' && proof && !importReview.outcome.safeParse(proof).success) return mismatch;
  const previous = attempt.previous;
  const knownCase = previous?.area === area && previous.reference === entry.id ? previous.caseId : undefined;
  const caseId = proof?.caseId;
  if (caseId === entry.id || (knownCase && proof && caseId !== knownCase)) return mismatch;
  if (resolved) {
    if (!proof || !(proof.status === 'CONFIRMED' || proof.status === 'REJECTED' || proof.status === 'TRANSFERRED')
        || (proof.status === 'TRANSFERRED' && !caseId)
        || (entry.state === 'EXPIRED' && proof.status !== 'TRANSFERRED')) return mismatch;
    const importRef = area === 'import' && 'importRef' in proof ? proof.importRef : undefined;
    if (importRef && (importRef === entry.id || !acknowledgeImport)) return mismatch;
    return { notice: { area, status: proof.status, caseId }, importRef,
      acknowledgeImport: importRef ? acknowledgeImport : undefined };
  }

  const block: Block = { area, reason: entry.state === 'EXPIRED' ? 'expired' : 'pending',
    reference: entry.id, caseId: caseId ?? knownCase };
  if (attempt.support && area === 'import' && previous?.area === area && previous.reference === entry.id
      && !block.caseId && session.requestImportReview) {
    try {
      const result = await session.requestImportReview(grant, entry.id, signal);
      if (!importReview.handover.safeParse(result).success || result.caseId === entry.id) return mismatch;
      block.caseId = result.caseId;
    } catch (error) {
      if (blocked(resource, error).reason === 'authorization') return { block: { area, reason: 'authorization' } };
      block.supportFailed = true;
    }
  }
  return { block };
}

export function Recovery({ block, busy, canRequest, check }: {
  block: Block; busy?: 'check' | 'support'; canRequest: boolean; check: (support: boolean) => void;
}) {
  const status = useId();
  const original = useRef<HTMLButtonElement>(null);
  const support = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!busy) (block.supportFailed ? support.current : original.current)?.focus();
  }, [block, busy]);
  const request = canRequest && block.area === 'import' && block.reference && !block.caseId;
  return <PortalShell eyebrow="Tenant administration" title="Check pending submissions">
    <Card title={labels[block.area]}>
      <Status id={status} role="status" state={busy ? 'loading' : 'locked'}>
        {busy ? busy === 'support' ? 'Checking the original request with campus support…' : 'Checking the original status…'
          : <>
            {guidance[block.reason]}
            {block.reference && <> Reference ending in <strong>{block.reference.slice(-8)}</strong>.</>}
            {block.caseId ? <> Support case <strong>{block.caseId}</strong> is open. Check again after campus support reviews it.</>
              : block.supportFailed ? <> We couldn’t confirm a support case. Check the original status before trying again.</>
              : block.reference && !request && <> Contact campus support for help.</>}
          </>}
      </Status>
      <div className="rmz-actions">
        <Action ref={original} aria-describedby={status} busy={busy === 'check'} disabled={!!busy}
          onClick={() => check(false)}>Check original status</Action>
        {request && <Action ref={support} aria-describedby={status} tone="secondary" busy={busy === 'support'}
          disabled={!!busy} onClick={() => check(true)}>Request support</Action>}
      </div>
    </Card>
  </PortalShell>;
}

export function RecoveryNotice({ notice, reopening }: { notice: Notice; reopening: boolean }) {
  const target = useRef<HTMLDivElement>(null);
  useEffect(() => { if (!reopening) target.current?.focus(); }, [reopening]);
  return <Status ref={target} tabIndex={-1} state={notice.status === 'CONFIRMED' ? 'success' : 'default'}>
    {labels[notice.area]}{notice.status === 'REJECTED'
      ? ' was rejected. Check the details before submitting a corrected request.'
      : notice.status === 'TRANSFERRED'
        ? <> was transferred to campus support. Support case <strong>{notice.caseId}</strong>. Do not repeat the original request.</>
        : ' was confirmed. Do not repeat the original request.'}
  </Status>;
}
