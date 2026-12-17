import { createHmac, randomBytes } from 'node:crypto';
import { type Authority, type Input, type Output } from '@rmz/contracts';
import { domain } from '@rmz/contracts/notifications';
import { ServiceError, type Context, type DurableContext } from '@rmz/service-runtime';
import { key } from './bindings.ts';
import type { NotificationIntent } from './delivery.ts';

type Preferences = Output<'getNotificationPreferences'>;
type Setting = Preferences['settings'][number];
type Activity = Output<'listActivityNotifications'>['items'][number];
type Observation = Pick<Activity, 'id' | 'recordedAt' | 'read'>;
type Owner = Pick<Authority, 'principal' | 'tenant' | 'campus' | 'role' | 'resource'>;
type ActivityRecord = Owner & Pick<Activity, 'title' | 'target' | 'targetId'> & { version: number };
type Operation = Input<'getNotificationOperation'>;

export interface PreferenceOptions {
  /** Resolve fresh records using the recipient's current, scoped source grants. */
  activity?: (actor: Authority) => Promise<readonly ActivityRecord[]>;
  /** Map an employee's originating resource to their preference grant, e.g.
   * a visit desk to the employee campus account. Undefined fails closed. */
  preferenceResource?: (intent: NotificationIntent) => string | undefined;
}

const shape = domain.operations.getNotificationPreferences.output.shape.settings.element.shape;
const topicByTarget = {
  VISIT: 'VISITS', PARCEL: 'VISITS', ORDER: 'ORDERS', BOOKING: 'BOOKINGS',
  EVENT: 'BOOKINGS', REPAIR: 'SERVICES', INCIDENT: 'SAFETY', NOTICE: 'COMMUNITY',
} as const satisfies Record<Activity['target'], Setting['topic']>;
const topicBySource = new Map<string, Setting['topic']>([
  ['visitors-and-parcels', 'VISITS'], ['food-ordering', 'ORDERS'], ['runner-delivery', 'ORDERS'],
  ['bookings', 'BOOKINGS'], ['events', 'BOOKINGS'], ['workplace-services', 'SERVICES'],
  ['access-and-safety', 'SAFETY'], ['identity-and-tenancy', 'SECURITY'], ['content-and-community', 'COMMUNITY'],
]);

function ownerKey(actor: Owner) {
  return key(actor, actor.principal, actor.role, actor.resource);
}

function employee(actor: Authority) {
  if (actor.role !== 'employee' || actor.shiftId !== undefined) throw new ServiceError('FORBIDDEN');
  return ownerKey(actor);
}

function receiptKey(actor: Authority, operation: string, id: string) {
  return JSON.stringify([employee(actor), actor.grantId, actor.grantVersion, operation, id]);
}

function mandatory(topic: Setting['topic']) {
  return topic === 'SAFETY' || topic === 'SECURITY';
}

function baseline(): Preferences {
  return {
    version: 1,
    settings: shape.topic.options.flatMap(topic => shape.channel.options.map(channel => ({
      topic, channel, enabled: mandatory(topic) || channel === 'IN_APP', locked: mandatory(topic),
    }))),
  };
}

function permits(record: Preferences, topic: Setting['topic'], channel: Setting['channel']) {
  return mandatory(topic) || record.settings.some(s => s.topic === topic && s.channel === channel && s.enabled);
}

export function createPreferences(options: PreferenceOptions, now: () => number, state?: DurableContext) {
  const choices = state?.map<string, Preferences>('notificationChoices') ?? new Map<string, Preferences>();
  const observed = state?.map<string, Observation[]>('notificationObserved') ?? new Map<string, Observation[]>();
  const receipts = state?.map<string, number>('notificationChanges') ?? new Map<string, number>();
  const secret = state?.secret('activity-ids-v1') ?? randomBytes(32);

  function get(actor: Authority) {
    return structuredClone(choices.get(employee(actor)) ?? baseline());
  }

  function update({ expectedVersion, changes }: Input<'updateNotificationPreferences'>, ctx: Context) {
    const current = get(ctx.authority);
    if (expectedVersion !== current.version) throw new ServiceError('VERSION_CONFLICT');
    const seen = new Set<Setting>();
    for (const change of changes) {
      const entry = current.settings.find(s => s.topic === change.topic && s.channel === change.channel);
      if (!entry || seen.has(entry)) throw new ServiceError('INVALID_INPUT');
      if (mandatory(entry.topic) || entry.locked) throw new ServiceError('FORBIDDEN');
      seen.add(entry);
      entry.enabled = change.enabled;
    }
    current.version++;
    choices.set(employee(ctx.authority), current);
    receipts.set(receiptKey(ctx.authority, ctx.operation, ctx.operationId!), current.version);
    return current;
  }

  // An optional preference never establishes eligibility or overrides consent,
  // revocation, a missing binding or expiry. Existing installations with no
  // employee settings resolver keep their independently verified routing policy.
  function permitsRoute(intent: NotificationIntent, owner?: Authority) {
    if (owner && owner.role !== 'employee') return true;
    const resource = options.preferenceResource ? options.preferenceResource(structuredClone(intent)) : intent.resource;
    if (!resource) return false;
    const record = choices.get(ownerKey({ ...intent, role: 'employee', principal: intent.recipientId, resource }));
    if (!record && !options.preferenceResource) return true;
    const topic = topicBySource.get(intent.source);
    return !!topic && permits(record ?? baseline(), topic, intent.channel);
  }

  // Only the time first seen, opaque version ID and read bit survive. Resolve
  // titles and navigation from current owners on every read and mark operation.
  async function snapshot(actor: Authority) {
    const scope = employee(actor);
    if (!options.activity) throw new ServiceError('UNAVAILABLE');
    let rows: readonly ActivityRecord[];
    try {
      rows = await options.activity(structuredClone(actor));
    } catch (error) {
      if (error instanceof ServiceError && ['UNAUTHENTICATED', 'FORBIDDEN'].includes(error.code)) throw error;
      throw new ServiceError('UNAVAILABLE');
    }
    const prefs = get(actor);
    const previous = new Map(observed.get(scope)?.map(item => [item.id, item]));
    const recordedAt = new Date(now()).toISOString();
    const records = new Map<string, Observation>();
    const items: Activity[] = [];
    for (const row of rows) {
      if (ownerKey(row) !== scope || !Number.isSafeInteger(row.version) || row.version < 1) {
        throw new ServiceError('FORBIDDEN');
      }
      const { target, targetId, title } = row;
      const topic = topicByTarget[target];
      const id = createHmac('sha256', secret).update(JSON.stringify([scope, target, targetId, row.version])).digest('hex');
      if (records.has(id)) throw new ServiceError('UNAVAILABLE');
      const observation = previous.get(id) ?? { id, recordedAt, read: false };
      records.set(id, observation);
      if (permits(prefs, topic, 'IN_APP')) items.push({ ...observation, topic, target, targetId, title });
    }
    items.sort((a, b) => b.recordedAt.localeCompare(a.recordedAt));
    const result = domain.operations.listActivityNotifications.output.safeParse({ items: items.slice(0, 100) });
    if (!result.success) throw new ServiceError('UNAVAILABLE');
    return { result: result.data, scope, records };
  }

  async function list(actor: Authority) {
    const { result, scope, records } = await snapshot(actor);
    observed.set(scope, Array.from(records.values()));
    return result;
  }

  async function verifyVisible(actor: Authority, ids: string[]) {
    if (new Set(ids).size !== ids.length) throw new ServiceError('INVALID_INPUT');
    const current = await snapshot(actor);
    const visible = new Set(current.result.items.map(item => item.id));
    if (ids.some(id => !visible.has(id))) throw new ServiceError('NOT_FOUND');
    return current;
  }

  async function mark({ ids }: Input<'markNotificationsRead'>, ctx: Context) {
    const { scope, records } = await verifyVisible(ctx.authority, ids);
    for (const id of ids) records.get(id)!.read = true;
    observed.set(scope, Array.from(records.values()));
    receipts.set(receiptKey(ctx.authority, ctx.operation, ctx.operationId!), 1);
    return { ids };
  }

  function outcome(actor: Authority, { id, operation }: Operation): Output<'getNotificationOperation'> {
    if (!actor.permissions.includes(domain.operations[operation].permission)) throw new ServiceError('FORBIDDEN');
    const version = receipts.get(receiptKey(actor, operation, id));
    return { outcome: version === undefined ? { status: 'MISSING' } : { status: 'COMMITTED', id, version } };
  }

  return { get, update, list, mark, outcome, permitsRoute, verifyVisible };
}
