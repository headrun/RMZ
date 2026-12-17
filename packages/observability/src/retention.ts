import { id, instant, type Scope } from '@rmz/contracts/core';
import type { Stream } from './metadata.ts';

export interface RetentionRule extends Pick<Scope, 'tenant' | 'campus'> {
  stream: Stream;
  /** References to the protected register, signed off by the relevant owners. */
  approvalId: string;
  legalBasisId: string;
  effectiveAt: string;
  days: number;
  deletionOwner: 'SECURITY' | 'PRIVACY' | 'FINANCE';
  personalDataReview: 'COVERED' | 'OUT_OF_SCOPE' | 'PENDING';
  /** The effective floor from the privacy owner's assessment, including transitional rules. */
  personalDataMinimumDays?: number;
}
export type Hold = 'CLEAR' | 'LEGAL_HOLD' | 'OPEN_CASE' | 'UNKNOWN';
export type Disposal =
  | { decision: 'REVIEW' | 'RESTRICT' }
  | { decision: 'RETAIN' | 'ELIGIBLE'; eligibleAt: string; owner: RetentionRule['deletionOwner'] };

// Local planning thresholds from §20.2. Finance supplies a period explicitly.
// The register must include all applicable personal-data obligations in days.
const thresholds = { application: 180, security: 180, audit: 365, business: 1 };

export function policyFor(
  stream: Stream, occurredAt: string, now: number, rule: RetentionRule | undefined, hold: Hold,
): Disposal {
  if (hold === 'LEGAL_HOLD' || hold === 'OPEN_CASE') return { decision: 'RESTRICT' };
  if (hold !== 'CLEAR' || !rule || rule.stream !== stream
    || !id.safeParse(rule.approvalId).success || !id.safeParse(rule.legalBasisId).success
    || !instant.safeParse(rule.effectiveAt).success || !(Date.parse(rule.effectiveAt) <= now)
    || !Number.isSafeInteger(rule.days) || rule.days < thresholds[stream]
    || !['COVERED', 'OUT_OF_SCOPE'].includes(rule.personalDataReview)
    || (rule.personalDataReview === 'COVERED' && (!Number.isSafeInteger(rule.personalDataMinimumDays)
      || (rule.personalDataMinimumDays ?? 0) <= 0 || rule.days < (rule.personalDataMinimumDays ?? 0)))
    || !['SECURITY', 'PRIVACY', 'FINANCE'].includes(rule.deletionOwner)
    || (stream === 'business' && rule.deletionOwner !== 'FINANCE')) {
    return { decision: 'REVIEW' };
  }
  const eligible = Date.parse(occurredAt) + rule.days * 86_400_000;
  if (!Number.isSafeInteger(eligible) || eligible > 8.64e15) return { decision: 'REVIEW' };
  return {
    decision: now >= eligible ? 'ELIGIBLE' : 'RETAIN',
    eligibleAt: new Date(eligible).toISOString(), owner: rule.deletionOwner,
  };
}
