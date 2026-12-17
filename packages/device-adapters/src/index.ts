import type { Authority, Input, Output, Scope } from '@rmz/contracts';
import { authority } from '@rmz/contracts/core';
import { domain } from '@rmz/contracts/notifications';

const { bindNotificationDevice, getNotificationBinding, resolveNotificationHint } = domain.operations;
type Installation = Pick<Input<'bindNotificationDevice'>, 'app' | 'platform'>;
type Resolution = Output<'resolveNotificationHint'>;
export type PushTarget = Readonly<Pick<Resolution, 'target' | 'targetId'>>;

export interface InstalledPushSource extends Installation {
  /** Provide only the data object. Disable OS previews and automatic routing. */
  subscribe(listener: (data: unknown) => Promise<void>): () => void;
}

type ShiftHint = Readonly<Scope & {
  app: Exclude<Installation['app'], 'employee'>;
  bindingId: string;
  shiftId: string;
  operation: string;
  version: number;
}>;

export interface PushOwner extends Installation {
  authority: Readonly<Authority>;
  binding: Readonly<Output<'getNotificationBinding'>>;
  generation: number;
  signal: AbortSignal;
  isCurrent(): boolean;
  /** Required on every operational app. Use the active shift's acceptsHint. */
  acceptsHint?(hint: ShiftHint, lastVersion: number): boolean;
}

export interface PushOptions {
  source: InstalledPushSource;
  /** Return null while locked, offline, revalidating, or without an active binding. */
  current(): PushOwner | null;
  /** Supply useQuerySession().read from this generation. */
  read(operation: 'resolveNotificationHint', input: Input<'resolveNotificationHint'>,
    signal: AbortSignal): Promise<Resolution>;
  /** Perform a fresh target-domain read using the same scoped query actions. */
  authorizeTarget(target: PushTarget, signal: AbortSignal): Promise<boolean>;
  /** Synchronous notification to the current view. No raw push or server record. */
  onTarget(target: PushTarget): void;
  now?: () => number;
}

const fields = ['principal', 'tenant', 'campus', 'role', 'resource', 'grantId',
  'grantVersion', 'sessionId', 'shiftId'] as const;
const permission = resolveNotificationHint.permission;

function snapshot(options: PushOptions) {
  const owner = options.current();
  if (!owner || owner.signal.aborted || !owner.isCurrent() || !Number.isSafeInteger(owner.generation)) return;
  const { app, platform, generation, signal } = owner;
  if (app !== options.source.app || platform !== options.source.platform
    || !bindNotificationDevice.input.shape.app.safeParse(app).success
    || !bindNotificationDevice.input.shape.platform.safeParse(platform).success) return;
  const actor = authority.parse(owner.authority);
  const binding = getNotificationBinding.output.parse(owner.binding);
  if (!actor.permissions.includes(permission) || binding.state !== 'ACTIVE'
    || !((options.now ?? Date.now)() < Date.parse(binding.expiresAt))) return;
  if (app === 'employee' ? actor.role !== 'employee' || actor.shiftId !== undefined
    : !actor.shiftId || typeof owner.acceptsHint !== 'function') return;
  return { app, platform, generation, signal, actor, binding, acceptsHint: owner.acceptsHint };
}

function parseHint(data: unknown, bindingId: string) {
  if (!data || typeof data !== 'object' || Array.isArray(data)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(data)) || Reflect.ownKeys(data).length !== 1) return;
  const value = Object.getOwnPropertyDescriptor(data, 'hintId');
  if (!value || !('value' in value)) return;
  return resolveNotificationHint.input.parse({ id: value.value, bindingId });
}

function accepts(session: NonNullable<ReturnType<typeof snapshot>>, version: number, previous: number) {
  if (session.app === 'employee') return true;
  const { principal, tenant, campus, resource, role, shiftId } = session.actor;
  return !!shiftId && session.acceptsHint?.({
    principal, tenant, campus, resource, role, shiftId, app: session.app,
    bindingId: session.binding.id, operation: permission, version,
  }, previous) === true;
}

// Some native or query integrations cannot cancel an already issued call.
// Release the listener on lock even if the underlying work never settles.
async function untilStopped<T>(work: Promise<T>, signal: AbortSignal) {
  let cancel!: () => void;
  const stopped = new Promise<void>(resolve => { cancel = resolve; });
  if (signal.aborted) cancel();
  else signal.addEventListener('abort', cancel, { once: true });
  try { return await Promise.race([work, stopped]); }
  finally { signal.removeEventListener('abort', cancel); }
}

/** A single installation and session generation. Call stop on unmount or background. */
export function connectPushSource(options: PushOptions) {
  const stopSignal = new AbortController();
  const hints = new Set<string>();
  const versions = new Map<string, number>();
  let detach: (() => void) | undefined;
  let sessionSignal: AbortSignal | undefined;
  let cleaned = true;

  function stop() {
    if (!stopSignal.signal.aborted) {
      sessionSignal?.removeEventListener('abort', stop);
      stopSignal.abort();
      hints.clear();
      versions.clear();
      try { detach?.(); } catch { cleaned = false; }
    }
    return cleaned;
  }

  function connect() {
    const initial = snapshot(options);
    if (!initial) return stop();
    const { signal } = stopSignal;
    sessionSignal = initial.signal;
    sessionSignal.addEventListener('abort', stop, { once: true });

    const active = () => {
      if (signal.aborted) return;
      let session: ReturnType<typeof snapshot>;
      try { session = snapshot(options); } catch { stop(); return; }
      if (session && session.signal === initial.signal && session.generation === initial.generation
        && session.app === initial.app && session.platform === initial.platform
        && session.binding.id === initial.binding.id && session.binding.version === initial.binding.version
        && fields.every(field => session.actor[field] === initial.actor[field])) return session;
      stop();
    };

    async function receive(data: unknown) {
      try {
        const owner = active();
        if (!owner || hints.size >= 1024) return;
        const input = parseHint(data, owner.binding.id);
        if (!input || hints.has(input.id)) return;
        hints.add(input.id);
        const raw = await untilStopped(options.read('resolveNotificationHint', input, signal), signal);
        const current = active();
        if (!current) return;
        const result = resolveNotificationHint.output.parse(raw);
        // A notification version is local to that message. Reserve it before
        // the target lookup so a slower, older resolution cannot win the race.
        const previous = versions.get(result.id) ?? -1;
        if (result.version <= previous || !accepts(current, result.version, previous)) return;
        versions.set(result.id, result.version);
        const target = Object.freeze({ target: result.target, targetId: result.targetId });
        if (await untilStopped(options.authorizeTarget(target, signal), signal) !== true) return;
        const latest = active();
        if (!latest || versions.get(result.id) !== result.version || !accepts(latest, result.version, previous)) return;
        options.onTarget(target);
      } catch {
        // Native data, hook errors and target details never reach logs or previews.
      }
    }

    detach = options.source.subscribe(receive);
    if (typeof detach !== 'function') return stop();
    if (signal.aborted) detach();
  }

  try { connect(); } catch { stop(); }
  return { stop };
}
