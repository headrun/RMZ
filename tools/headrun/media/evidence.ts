import { AsyncLocalStorage } from 'node:async_hooks';
import { isDeepStrictEqual } from 'node:util';
import type { Authority } from '@rmz/contracts';
import type { CampusOptions } from '../runtime/types.ts';

type Evidence = NonNullable<CampusOptions['workplace-services']['evidence']>;
export interface PhotoBinding {
  recordId: string;
  purpose: 'REQUEST_PHOTO' | 'REPAIR_PHOTO';
  expectedVersion?: number;
}

// The service's evidence adapter is synchronous. Only a host-verified row
// may enter this request-local context, never a field forwarded by the user.
export const repairEvidence = new AsyncLocalStorage<{
  actor: Authority;
  proof: PhotoBinding;
  reference: string;
  expiresAt: number;
}>();

export function withRepairEvidence(sample: Evidence | undefined): Evidence {
  return (actor, evidence) => {
    if (!evidence.reference.startsWith('photo-')) return sample?.(actor, evidence) === true;
    const active = repairEvidence.getStore();
    return !!active && active.expiresAt > Date.now() && isDeepStrictEqual(actor, active.actor)
      && evidence.reference === active.reference && evidence.recordId === active.proof.recordId
      && evidence.purpose === active.proof.purpose;
  };
}
