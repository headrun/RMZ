import { ApiError, type ApiClient } from '@rmz/api-clients';
import { authority, commandHeaders, operations, type Authority, type ErrorCode, type Input, type Output } from '@rmz/contracts';
import {
  createBootstrapSession, createQuerySession, InactiveSessionError,
  type MutationName, type QueryName, type QuerySession,
} from '@rmz/query-hooks';

export type Binding = { authority: Authority; api: ApiClient };
/** Supplied by the trusted adapter from S01's employee resource grant, never a route parameter. */
export type ResourceBinding = Binding & { employmentId: string; parentGrantId: string };
type Payer = Input<'createPaymentIntent'>['sourceType'];
type Assignment = Payer | 'FOUND_DESK';
type SignedIn = Extract<Output<'verifySignIn'>['result'], { state: 'SIGNED_IN' }>;
export type SignInReceipt = Readonly<SignedIn & { tenant: string; campus: string }>;
type Area = 'access-and-safety' | 'mobility' | 'food-ordering' | 'visitors-and-parcels' | 'workplace-services'
  | 'bookings' | 'runner-delivery' | 'payments-and-finance' | 'content-and-community' | 'events' | 'notifications';

export type Effect = 'createVisit' | 'revokeVisitMember' | 'placeFoodOrder' | 'createPaymentIntent'
  | 'startPaymentAttempt' | 'createBookingHold' | 'confirmBooking' | 'cancelBooking' | 'requestValetReturn'
  | 'setConsentChoice' | 'requestIdentityPrivacy' | 'requestAccessReview'
  | 'createServiceRequest' | 'reportWorkplaceItem' | 'createItemClaim' | 'openHelpCase' | 'replyToHelpCase'
  | 'registerForEvent' | 'cancelEventRegistration' | 'submitSurveyResponse' | 'submitRating'
  | 'reserveEvSlot' | 'confirmEvReservation' | 'cancelEvReservation'
  | 'preapproveVehicleVisit' | 'revokeVehiclePreapproval' | 'decideParcelRelease' | 'requestParcelPickupCode'
  | 'bindNotificationDevice' | 'revokeNotificationDevice' | 'updateNotificationPreferences' | 'markNotificationsRead'
  | 'acknowledgeCampusAlert' | 'reissueVisitMember' | 'requestValetDropoff' | 'reconcileEvSession';
export type Pending = Readonly<Pick<Authority, 'principal' | 'tenant' | 'campus' | 'resource' | 'grantId'> & {
  operation: Effect | 'createIncident';
  operationId: string;
  businessId: string;
  slotId?: string;
  payer?: Payer;
  foundDesk?: true;
  createdAt: number;
  expiresAt: number;
  status: 'PENDING';
}>;

export interface EmployeeOptions {
  identity: Binding;
  /** Bind the initial generation to the exact scope and session that completed sign-in. */
  signIn?: SignInReceipt;
  /** Pre-verified bindings only. Never derive a grant from a selected outlet, route or slot. */
  domains?: Partial<Record<Area, ResourceBinding>>;
  /** Select a different approved area for a particular action, e.g. campus shuttles vs tower repairs. */
  actions?: Partial<Record<QueryName | MutationName, ResourceBinding>>;
  /** A funding source can have a narrower payer grant than its inventory grant. */
  payers?: Partial<Record<Payer, ResourceBinding>>;
  /** Separately granted matched catalogue and claims. Never replace the employee's own tower reports. */
  foundDesk?: ResourceBinding;
  now?: () => number;
  /** Supply a cryptographically strong UUID generator on platforms without crypto.randomUUID. */
  newId?: () => string;
  /** The caller hides UI synchronously and completes the device wipe before the next bind. */
  onLock: () => Promise<void>;
  /** Only opaque references in a protected store. Atomically refuse a second outstanding effect. */
  journal?: {
    ttlMs: number;
    reserve: (ref: Pending) => Promise<boolean>;
    settle: (ref: Pending) => Promise<void>;
  };
  staffedHelp: string;
  pass?: {
    display: (credential: Output<'issueCampusCredential'>, signal: AbortSignal) => Promise<void>;
    clear: () => void;
  };
  checkout?: (attempt: Output<'startPaymentAttempt'>, signal: AbortSignal) => Promise<void>;
  /** A new sign-in, cancellation or native lock can interrupt verification as well as active work. */
  signal?: AbortSignal;
}

export function check(ok: unknown, code: ErrorCode = 'FORBIDDEN'): asserts ok {
  if (!ok) throw new ApiError(code, 'local');
}

/** Absence is meaningful only after a complete, acyclic traversal. */
export async function findAcrossPages<T>(read: (cursor?: string) => Promise<{
  match: T | undefined; nextCursor?: string | null;
}>) {
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await read(cursor);
    if (page.match !== undefined) return page.match;
    cursor = page.nextCursor ?? undefined;
    if (cursor) {
      check(!seen.has(cursor), 'CONFLICT');
      seen.add(cursor);
    }
  } while (cursor);
  return undefined;
}
function fresh(generate: () => string) {
  let value: string;
  try { value = generate(); }
  catch { throw new ApiError('UNAVAILABLE', 'local'); }
  check(commandHeaders.shape['idempotency-key'].safeParse(value).success, 'UNAVAILABLE');
  return value;
}
const uuid = () => globalThis.crypto.randomUUID();
export class PendingAction extends ApiError {
  constructor(readonly reference: Pending, correlationId = 'local') {
    super('UNKNOWN_OUTCOME', correlationId);
  }
}

export function employeeSignIn(api: ApiClient, tenant: string, campus: string, newId: () => string = uuid) {
  const session = createBootstrapSession(tenant, campus, api);
  let busy = false;
  return {
    async requestOtp(target: Input<'requestOtp'>['target']) {
      check(!busy, 'CONFLICT');
      busy = true;
      try {
        return await session.submit('requestOtp', { input: { target }, idempotencyKey: fresh(newId) });
      } finally { busy = false; }
    },
    async verify(proof: Exclude<Input<'verifySignIn'>['proof'], { kind: 'VISITOR' }>) {
      check(!busy, 'CONFLICT');
      check(['ADMIN', 'OTP', 'CODE'].includes(proof.kind));
      busy = true;
      // Verification consumes this bootstrap generation, even on a lost response.
      try {
        const result = await session.submit('verifySignIn', { input: { proof }, idempotencyKey: fresh(newId) });
        if (result.result.state === 'REVIEW') return result.result;
        return Object.freeze({ ...result.result, tenant, campus });
      } finally { session.close(); }
    },
    close: session.close,
  };
}

type Actor = { actor: Authority; session: QuerySession; api: ApiClient };
export type Context = Awaited<ReturnType<typeof verifiedContext>>;

export async function verifiedContext(options: EmployeeOptions, previous?: Authority) {
  const now = options.now ?? Date.now;
  const id = () => fresh(options.newId ?? uuid);
  const bound = new Map<ApiClient, Actor>();
  const domain = new Map<string, Actor>();
  const actions = new Map<string, Actor>();
  const payers = new Map<string, Actor>();
  const desks = new Map<string, Actor>();
  const abort = new AbortController();
  const busy = new Set<string>();
  let cleanup: Promise<void> | undefined;
  let expires = Number.POSITIVE_INFINITY;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const primary = options.identity;
  const supplied = [
    [domain, Object.entries(options.domains ?? {})], [actions, Object.entries(options.actions ?? {})],
    [payers, Object.entries(options.payers ?? {})],
    [desks, Object.entries({ found: options.foundDesk })],
  ] as const;
  const ownClients = new Set([primary.api, ...supplied.flatMap(([, entries]) =>
    entries.flatMap(([, value]) => value ? [value.api] : []))]);
  let root: Authority;
  const dispose = () => { void lock(); };
  function lock(revoking = false) {
    if (cleanup) return cleanup;
    let complete!: (result: Promise<void>) => void;
    let failed!: (error: unknown) => void;
    cleanup = new Promise<void>((resolve, reject) => { complete = resolve; failed = reject; });
    void cleanup.catch(() => {}); // close() still reports a failed wipe to the binding owner.
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', dispose);
    // Fence outstanding promises synchronously, including a transport which ignores abort.
    for (const api of ownClients) {
      const session = bound.get(api)?.session;
      if (!session) api.close();
      else if (revoking && api === primary.api) session.suspend();
      else session.close();
    }
    abort.abort();
    try { complete(options.onLock()); }
    catch (error) { failed(error); }
    return cleanup;
  }
  function assertActive() {
    if (abort.signal.aborted || options.signal?.aborted || now() >= expires ||
        [...bound.values()].some(({ actor, api }) => !api.matches(actor))) {
      dispose();
      throw new InactiveSessionError();
    }
  }
  function scheduleExpiry() {
    const remaining = expires - now();
    if (remaining <= 0) return dispose();
    timer = setTimeout(scheduleExpiry, Math.min(remaining, 86_400_000));
  }
  function bind(binding: Binding): Actor {
    const parsed = authority.safeParse(binding.authority);
    check(parsed.success);
    const actor = parsed.data;
    const api = binding.api;
    check(actor.role === 'employee' && !actor.shiftId && actor.principal === root.principal &&
      actor.sessionId === root.sessionId && actor.tenant === root.tenant && actor.campus === root.campus && api.matches(actor));
    const previous = bound.get(api);
    if (previous) return previous;
    const item = { actor, api, session: createQuerySession(actor, api) };
    bound.set(api, item);
    return item;
  }
  function target(operation: QueryName | MutationName, assignment?: Assignment): Actor {
    assertActive();
    const permission = operations[operation].permission;
    const area = permission.split('.')[0];
    const desk = assignment === 'FOUND_DESK';
    if (desk) check(['listWorkplaceItems', 'createItemClaim', 'getItemClaim', 'listItemClaims',
      'getWorkplaceOperation'].includes(operation));
    else check(!assignment || area === 'payments-and-finance');
    const item = desk ? desks.get('found') : area === 'identity-and-tenancy' ? identity :
      (assignment && payers.size ? payers.get(assignment) : actions.get(operation) ?? domain.get(area) ?? identity);
    // This is a client capability hint. Each request still goes through the active writer.
    check(item && item.actor.permissions.includes(permission));
    return item;
  }
  async function live<T>(work: () => Promise<T>): Promise<T> {
    assertActive();
    try { return await work(); }
    finally { assertActive(); }
  }
  function read<K extends QueryName>(operation: K, input: Input<K>, assignment?: Assignment) {
    return live(() => {
      const provider = target(operation, assignment);
      if (operation === 'getDeliveryProgress') {
        // An explicit outlet binding supports the server's own-order lookup. A
        // regular runner-domain binding must still cover the exact order.
        check('id' in input && (provider.actor.resource === input.id ||
          (actions.get(operation) === provider && provider === target('getFoodOrder'))));
      }
      // QuerySession.read routes temporary credentials through a one-shot,
      // foreground-only request, outside the cache and conditional snapshots.
      return provider.session.read(operation, input);
    });
  }
  function submit<K extends MutationName>(operation: K, input: Input<K>, operationId = id(), assignment?: Assignment) {
    return live(() => target(operation, assignment).session.submit(operation, { input, idempotencyKey: operationId }));
  }

  let identity: Actor;
  let sessionVersion = -1;
  let level: 1 | 2 | 3;
  try {
    const parsed = authority.safeParse(primary.authority);
    check(parsed.success);
    root = parsed.data;
    if (previous) check(root.principal === previous.principal && root.sessionId === previous.sessionId &&
      root.campus === previous.campus && root.tenant === previous.tenant && root.grantId === previous.grantId &&
      root.grantVersion === previous.grantVersion && root.resource === previous.resource);
    const receipt = options.signIn;
    if (receipt) {
      check(receipt.state === 'SIGNED_IN' && receipt.uid === root.principal && receipt.sessionId === root.sessionId &&
        receipt.tenant === root.tenant && receipt.campus === root.campus);
      sessionVersion = receipt.version;
      expires = Date.parse(receipt.expiresAt);
      check(expires > now(), 'EXPIRED');
    }
    identity = bind(primary);
    for (const [table, entries] of supplied) for (const [key, value] of entries) if (value) {
      check(value.employmentId === root.resource && value.parentGrantId === root.grantId);
      table.set(key, bind(value));
    }
    options.signal?.addEventListener('abort', dispose, { once: true });
    level = (await verifyMembership()).level;
  } catch (error) {
    await lock();
    throw error;
  }

  async function verifyMembership() {
    let employment: Output<'getIdentitySession'>['grants'][number] | undefined;
    const unverified = new Set(bound.values());
    const cursors = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = await read('getIdentitySession', { cursor });
      check(page.uid === root.principal && page.sessionId === root.sessionId &&
        (sessionVersion < 0 || sessionVersion === page.version));
      sessionVersion = page.version;
      expires = Math.min(expires, Date.parse(page.expiresAt));
      for (const item of unverified) {
        const grant = page.grants.find(entry => entry.grantId === item.actor.grantId);
        if (!grant) continue;
        check(grant.role === 'employee' && !grant.shiftId && grant.version === item.actor.grantVersion &&
          grant.resourceId === item.actor.resource && Date.parse(grant.startsAt) <= now());
        if (grant.endsAt) expires = Math.min(expires, Date.parse(grant.endsAt));
        if (item === identity) employment = grant;
        unverified.delete(item);
      }
      cursor = page.nextCursor;
      if (cursor) {
        check(!cursors.has(cursor));
        cursors.add(cursor);
      }
    } while (cursor && unverified.size);
    check(!unverified.size && employment);
    assertActive();
    clearTimeout(timer);
    scheduleExpiry();
    return { ...employment };
  }
  async function membership() {
    try {
      const current = await verifyMembership();
      check(current.level === level);
      assertActive();
      return current;
    } catch (error) {
      await lock();
      throw error;
    }
  }

  function reference(operation: Pending['operation'], businessId: string, slotId?: string, assignment?: Assignment): Pending {
    const { principal, tenant, campus, resource, grantId } = target(operation, assignment).actor;
    const createdAt = now();
    // SOS bypasses the journal. Keep its in-memory lookup bounded by this session.
    const expiresAt = operation === 'createIncident' ? expires : createdAt + (options.journal?.ttlMs ?? 0);
    check(Number.isSafeInteger(expiresAt) && expiresAt > createdAt, 'UNAVAILABLE');
    return Object.freeze({ principal, tenant, campus, resource, grantId, operation, operationId: id(), businessId,
      ...(slotId ? { slotId } : {}), ...(assignment === 'FOUND_DESK' ? { foundDesk: true as const }
        : assignment ? { payer: assignment } : {}), createdAt, expiresAt, status: 'PENDING' });
  }
  function validateReference(ref: Pending) {
    check(ref.status === 'PENDING' && Object.hasOwn(operations, ref.operation));
    check(!ref.foundDesk || (!ref.payer && ref.operation === 'createItemClaim'));
    const provider = target(ref.operation, ref.foundDesk ? 'FOUND_DESK' : ref.payer);
    const { actor } = provider;
    check(ref.principal === actor.principal && ref.tenant === actor.tenant && ref.campus === actor.campus &&
      ref.resource === actor.resource && ref.grantId === actor.grantId);
    check(ref.createdAt <= now() && ref.expiresAt > now(), 'EXPIRED');
    return provider;
  }
  /** A cross-resource workflow must look up the exact grant that sent the original command. */
  function lookup<K extends QueryName>(ref: Pending, operation: K, input: Input<K>) {
    return live(() => {
      const provider = validateReference(ref);
      check(provider.actor.permissions.includes(operations[operation].permission));
      return provider.session.read(operation, input);
    });
  }
  async function withReference<K extends Effect, R>(operation: K, businessId: string, input: Input<K>,
    confirm: (result: Output<K>) => Promise<R> | R, assignment?: Assignment) {
    const journal = options.journal;
    check(journal, 'UNAVAILABLE');
    const parsed = operations[operation].input.safeParse(input);
    check(parsed.success, 'INVALID_INPUT');
    const ref = reference(operation, businessId, operation === 'createBookingHold' &&
      'slotId' in parsed.data ? parsed.data.slotId : undefined, assignment);
    check(await live(() => journal.reserve(ref)), 'CONFLICT');
    validateReference(ref);
    let result: Output<K>;
    try {
      result = await submit(operation, parsed.data as Input<K>, ref.operationId, assignment);
    } catch (error) {
      if (error instanceof ApiError && error.retry === 'LOOKUP') throw new PendingAction(ref, error.correlationId);
      // An unconfirmed handoff retains its reference. Only a definitive refusal clears it.
      if (error instanceof ApiError) await live(() => journal.settle(ref));
      throw error;
    }
    try {
      // Preserve the opaque reference across a provider transition or interrupted readback.
      const verified = await live(async () => confirm(result));
      await live(() => journal.settle(ref));
      return verified;
    } catch (error) {
      assertActive();
      throw new PendingAction(ref, error instanceof ApiError ? error.correlationId : 'local');
    }
  }
  function reserve<K extends Effect>(operation: K, businessId: string, input: Input<K>) {
    return withReference(operation, businessId, input, result => result);
  }
  async function exclusive<T>(name: string, task: () => Promise<T>) {
    check(!busy.has(name), 'CONFLICT');
    busy.add(name);
    try { return await live(task); }
    finally { busy.delete(name); }
  }
  async function signOut() {
    assertActive();
    const wipe = lock(true);
    try {
      const revocation = createQuerySession(root, identity.api);
      try {
        const result = await revocation.submit('revokeIdentitySession', {
          input: { id: root.sessionId, expectedVersion: sessionVersion }, idempotencyKey: id(),
        });
        check(result.sessionId === root.sessionId);
        return result;
      } finally { revocation.close(); }
    } finally {
      identity.api.close();
      await wipe;
    }
  }
  return {
    id, now, signOut, level, membership, read, submit, exclusive, reserve, withReference, reference, validateReference, lookup, live, assertActive,
    resourceFor: (operation: QueryName | MutationName, assignment?: Assignment) => target(operation, assignment).actor.resource,
    identity: root, signal: abort.signal, close: () => lock(),
    guard<A extends unknown[], T>(callback: (...args: A) => T) {
      return (...args: A) => {
        try { assertActive(); } catch { return; }
        return callback(...args);
      };
    },
  };
}
