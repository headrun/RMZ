import { ApiError, type ApiClient } from '@rmz/api-clients';
import type { BrowserJournalPort } from '@rmz/api-clients/src/browser-journal';
import { operations, type Authority, type Input, type OperationName, type Output } from '@rmz/contracts';
import {
  createQuerySession, useQuerySession, type Command, type MutationName,
} from '@rmz/query-hooks';
import { Action, Status } from '@rmz/web-ui';
import { useEffect, useRef, useState, type ReactNode } from 'react';

export type VisitServices = {
  services?: readonly ('FOOD' | 'FOOD_PAYMENT' | 'PARKING' | 'PARKING_PAYMENT')[];
  outletIds?: readonly string[];
  eligibilityVersion?: number;
  eligibilityExpiresAtMs?: number;
};

export type AccessWindow = {
  version: number;
  grantActive: boolean;
  sessionActive: boolean;
  sessionExpiresAtMs: number;
  grantStartsAtMs: number;
  grantEndsAtMs: number;
  entitlementId: string;
  invitationId: string;
  towerId: string;
};

export function expiresAt(access: AccessWindow) {
  if (access.grantActive !== true || access.sessionActive !== true || !Number.isSafeInteger(access.version) || access.version < 1 ||
      !access.entitlementId || !access.invitationId || !access.towerId ||
      !Number.isSafeInteger(access.grantStartsAtMs) || !Number.isSafeInteger(access.sessionExpiresAtMs) ||
      !Number.isSafeInteger(access.grantEndsAtMs) || access.grantStartsAtMs > Date.now()) return 0;
  const end = Math.min(access.grantEndsAtMs, access.sessionExpiresAtMs);
  return end > Date.now() && end <= 8_640_000_000_000_000 ? end : 0;
}

export type WorkplaceGrant = AccessWindow & {
  api: ApiClient;
  authority: Authority;
  kind: 'VISIT_TOWER' | 'CLAIM_TOWER';
  visitId: string;
  memberId: string;
  parentGrantId: string;
  claimId?: string;
  journal?: BrowserJournalPort;
};

export type ParkingGrant = AccessWindow & VisitServices & {
  kind: 'VISIT_PARKING_PAYMENT';
  api: ApiClient;
  authority: Authority;
  parentGrantId: string;
  visitId: string;
  memberId: string;
  resourceId: string;
  parkingVersion: number;
  obligationId: string;
  journal?: BrowserJournalPort;
};

export function serviceDeadline(record: VisitServices) {
  const end = record.eligibilityExpiresAtMs;
  return record.eligibilityVersion && Number.isSafeInteger(record.eligibilityVersion) && record.eligibilityVersion > 0 &&
    end && Number.isSafeInteger(end) && end > Date.now() && end <= 8_640_000_000_000_000 ? end : 0;
}

export function guestScope(api: ApiClient, actor: Authority, record: AccessWindow & VisitServices, journal?: BrowserJournalPort) {
  const rights = new Set(actor.permissions);
  const until = serviceDeadline(record);
  const expires = expiresAt(record);
  const services = new Set(until && Array.isArray(record.services) ? record.services : []);
  const outlets = new Set(Array.isArray(record.outletIds) ? record.outletIds : []);
  return {
    resource: actor.resource,
    proofVersion: record.version,
    current: (key: MutationName) => Date.now() < expires && (!until ||
      !['requestValetReturn', 'quoteFoodCart', 'placeFoodOrder', 'createPaymentIntent', 'startPaymentAttempt'].includes(key) ||
      Date.now() < until),
    serviceExpiry: until ? new Date(until).toISOString() : undefined,
    parking: services.has('PARKING'),
    menu: (outlet: string) => services.has('FOOD') && outlets.has(outlet) && rights.has(operations.getOutletMenu.permission),
    pickup: (outlet: string) => services.has('FOOD') && services.has('FOOD_PAYMENT') && outlets.has(outlet),
    // Never put a handover secret in a query cache, journal or persistent store.
    // These reads belong to the same SDK generation as the ticket or order.
    async reveal<K extends 'getValetPin' | 'getFoodPickupCode'>(operation: K, input: Input<K>, signal: AbortSignal) {
      const allowed = () => rights.has(operations[operation].permission) && api.matches(actor) &&
        !signal.aborted && Date.now() < expires && (!until || Date.now() < until);
      if (!allowed()) return;
      const record = await api.call(operation, input, { signal, refresh: true });
      return allowed() && Date.parse(record.expiresAt) > Date.now() ? record : undefined;
    },
    session: createQuerySession(actor, api), journal,
    can: (...keys: OperationName[]) => keys.every(key => rights.has(operations[key].permission)),
  };
}
export type GuestScope = ReturnType<typeof guestScope>;

type Phase<K extends MutationName> =
  | { state: 'idle' } | { state: 'saving' } | { state: 'blocked' }
  | { state: 'confirmed'; result: Output<K> }
  | { state: 'unknown'; operationId: string }
  | { state: 'failed'; error: Error };

export function useRecorded<K extends MutationName>(scope: GuestScope, operation: K, mutation: {
  mutateAsync: (command: Command<K>) => Promise<Output<K>>;
}) {
  const { guard } = useQuerySession();
  const [phase, set] = useState<Phase<K>>({ state: 'idle' });
  const started = useRef(false);
  async function submit(input: Input<K>, verify: (result: Output<K>) => boolean = () => true) {
    const { journal } = scope;
    if (started.current) return;
    started.current = true;
    if (!journal || !scope.can(operation) || !scope.current(operation)) return set({ state: 'blocked' });
    set({ state: 'saving' });
    let id: string;
    try { id = crypto.randomUUID(); await journal.reserve(id, operation); }
    catch { return guard(() => set({ state: 'blocked' }))(); }
    if (!guard(() => true)()) return;
    if (!scope.current(operation)) return set({ state: 'blocked' });
    let result: Output<K>;
    try {
      result = await mutation.mutateAsync({ idempotencyKey: id, input });
    } catch (error) {
      if (!guard(() => true)()) return;
      if (error instanceof ApiError && error.retry !== 'LOOKUP') {
        try { await journal.acknowledge(id, 'REJECTED'); }
        catch { return guard(() => set({ state: 'blocked' }))(); }
        return guard(() => set({ state: 'failed', error }))();
      }
      return set({ state: 'unknown', operationId: id });
    }
    if (!guard(() => true)()) return;
    if (!verify(result)) return set({ state: 'unknown', operationId: id });
    try { await journal.acknowledge(id, 'CONFIRMED'); }
    catch { return guard(() => set({ state: 'unknown', operationId: id }))(); }
    return guard(() => { set({ state: 'confirmed', result }); return result; })();
  }
  function reset() {
    if (phase.state !== 'confirmed') return;
    started.current = false;
    set({ state: 'idle' });
  }
  return { phase, submit, reset };
}

export function ReviewPending({ scope }: { scope: GuestScope }) {
  const { guard } = useQuerySession();
  const [state, set] = useState<'idle' | 'pending' | 'waiting' | 'resolved' | 'blocked'>('idle');
  const journal = scope.journal;
  useEffect(() => {
    if (!journal) return;
    let active = true;
    void journal.pending().then(guard(ref => {
      if (active && ref) set(ref.state === 'EXPIRED' ? 'blocked' : 'pending');
    }), guard(() => { if (active) set('blocked'); }));
    return () => { active = false; };
  }, [guard, journal]);
  if (!journal || state === 'idle') return null;
  if (state === 'blocked') return <Blocked />;
  if (state === 'resolved') return <Status state="success">The previous request was checked. Refresh its status before continuing.</Status>;
  return <Status state="pending">A previous request needs checking. Please do not submit it again.
    <Action tone="secondary" busy={state === 'waiting'} onClick={() => {
      set('waiting');
      void journal.review().then(guard(status => set(status === 'RESOLVED' ? 'resolved' : 'pending')),
        guard(() => set('blocked')));
    }}>Check previous request</Action>
  </Status>;
}

export function Blocked() {
  return <Status state="locked">We can’t safely submit this request. Ask reception to check any outstanding request.</Status>;
}

export function NotGranted() {
  return <Status state="denied">This service isn’t available for this visit. Ask reception for help.</Status>;
}

export function Expiring({ until, children, stop }: { until: string; children: ReactNode; stop?: () => void }) {
  const [expired, setExpired] = useState(() => Date.parse(until) <= Date.now());
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const check = () => {
      const remaining = Date.parse(until) - Date.now();
      if (remaining <= 0) {
        setExpired(true);
        stop?.();
      }
      else timer = setTimeout(check, Math.min(remaining, 86_400_000));
    };
    check();
    return () => clearTimeout(timer);
  }, [until, stop]);
  return expired ? <Status state="denied">Access expired. Ask reception for help.</Status> : children;
}

