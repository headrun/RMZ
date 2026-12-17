import type { Input, Output } from '@rmz/contracts';
import { check, findAcrossPages, type Context, type EmployeeOptions, type Pending } from './scope.ts';

type Transcript = Output<'getHelpHistory'>;
type Message = Transcript['messages'][number];
type Receipt = Extract<Output<'getWorkplaceOperation'>['result'], { state: 'COMMITTED' }>;
const readback = {
  createServiceRequest: 'getServiceRequest',
  reportWorkplaceItem: 'listWorkplaceItems',
  createItemClaim: 'getItemClaim',
  openHelpCase: 'getHelpHistory',
  replyToHelpCase: 'getHelpHistory',
} as const;
type WorkplaceRef = Pending & { operation: keyof typeof readback };
type Catalogue = 'FOUND_DESK' | undefined;
function isWorkplace(ref: Pending): ref is WorkplaceRef {
  return Object.hasOwn(readback, ref.operation);
}

export function workplace(ctx: Context, options: EmployeeOptions) {
  function verifyScope(operation: keyof typeof readback, catalogue?: Catalogue) {
    const resource = ctx.resourceFor(operation, catalogue);
    check(resource === ctx.resourceFor(readback[operation], catalogue) &&
      resource === ctx.resourceFor('getWorkplaceOperation', catalogue));
    return resource;
  }
  // Keep revision floors only. The scoped query session owns the representations.
  const versions = new Map<string, number>();
  ctx.signal.addEventListener('abort', () => versions.clear(), { once: true });
  function observe(key: string, version: number, minimum = 1) {
    ctx.assertActive();
    check(version >= Math.max(minimum, versions.get(key) ?? 0), 'VERSION_CONFLICT');
    versions.set(key, version);
  }
  function page(kind: string, rows: { id: string; version: number }[]) {
    ctx.assertActive();
    check(new Set(rows.map(row => row.id)).size === rows.length, 'CONFLICT');
    check(rows.every(row => row.version >= (versions.get(kind + row.id) ?? 1)), 'VERSION_CONFLICT');
    for (const row of rows) versions.set(kind + row.id, row.version);
  }
  async function request(id: string, minimum = 1) {
    const record = await ctx.read('getServiceRequest', { id });
    check(record.id === id && record.towerId === ctx.resourceFor('getServiceRequest'));
    check((record.state === 'CLOSED') === (record.resolution !== null), 'CONFLICT');
    observe('repair/' + id, record.version, minimum);
    return record;
  }
  // A matched desk item and a personal report may share an ID. Do not blend
  // their revisions, details, claim readbacks or recovery grants.
  function catalogue(scope?: Catalogue) {
    const prefix = scope ? 'matched/' : 'own/';
    async function items(input: Input<'listWorkplaceItems'> = {}) {
      const result = await ctx.read('listWorkplaceItems', input, scope);
      if (scope) check(result.items.every(row => row.matched === true && row.kind === 'FOUND'));
      page(prefix + 'item/', result.items);
      return result;
    }
    async function listed(id: string, minimum: number) {
      const record = await findAcrossPages(async cursor => {
        const result = await items({ cursor });
        return { match: result.items.find(row => row.id === id), nextCursor: result.nextCursor };
      });
      check(record, 'NOT_FOUND');
      check(record.version >= minimum, 'VERSION_CONFLICT');
      return record;
    }
    async function claimStatus(id: string, minimum = 1) {
      const record = await ctx.read('getItemClaim', { id }, scope);
      check(record.id === id);
      observe(prefix + 'claim/' + id, record.version, minimum);
      return record;
    }
    async function claims(input: Input<'listItemClaims'> = {}) {
      const result = await ctx.read('listItemClaims', input, scope);
      page(prefix + 'claim/', result.claims);
      return result;
    }
    function claimFor(itemId: string) {
      return findAcrossPages(async cursor => {
        const result = await claims({ cursor });
        return { match: result.claims.find(row => row.itemId === itemId), nextCursor: result.nextCursor };
      });
    }
    async function claim({ itemId, ownership, evidenceRef }: Input<'createItemClaim'>) {
      const resource = verifyScope('createItemClaim', scope);
      return ctx.exclusive(prefix + 'claim/' + itemId, async () => {
        if (scope) {
          check(resource === ctx.resourceFor('listWorkplaceItems', scope));
          check((await listed(itemId, 1)).state === 'HELD', 'CONFLICT');
        }
        return ctx.withReference('createItemClaim', itemId, { itemId, ownership, evidenceRef }, async receipt => {
          check(receipt.itemId === itemId && receipt.state === 'SUBMITTED');
          const record = await claimStatus(receipt.id, receipt.version);
          check(record.itemId === itemId && record.ownership === ownership && record.evidenceRef === evidenceRef);
          return record;
        }, scope);
      });
    }
    return { listed, actions: { items, claims, claimFor, claimStatus, claim } };
  }
  const own = catalogue();
  const found = catalogue('FOUND_DESK').actions;
  const ownReport = own.listed;
  async function item(id: string) {
    check(ctx.resourceFor('getWorkplaceItem') === ctx.resourceFor('listWorkplaceItems'));
    const record = await ctx.read('getWorkplaceItem', { id });
    check(record.id === id);
    observe('own/item/' + id, record.version);
    return record;
  }
  // Reconstruct one authoritative revision on reconnect. Keep one copy of
  // overlapping pages and withhold an incomplete or mixed-version transcript.
  async function history(id: string, afterSequence = 0, minimum = 1) {
    check(Number.isSafeInteger(afterSequence) && afterSequence >= 0, 'INVALID_INPUT');
    const cursors = new Set<string>();
    const ids = new Set<string>();
    const messages: Message[] = [];
    let cursor: string | undefined;
    let header: Transcript['helpCase'] | undefined;
    do {
      const result = await ctx.read('getHelpHistory', { id, cursor });
      const { helpCase } = result;
      check(helpCase.id === id);
      if (header) {
        check(header.version === helpCase.version && header.updatedAt === helpCase.updatedAt && header.channel === helpCase.channel &&
          header.state === helpCase.state && header.subject === helpCase.subject, 'VERSION_CONFLICT');
      } else header = helpCase;
      for (const message of result.messages) {
        const prior = messages[message.sequence - 1];
        if (prior) {
          check(prior.id === message.id && prior.body === message.body && prior.sender === message.sender &&
            prior.sentAt === message.sentAt, 'VERSION_CONFLICT');
          continue;
        }
        check(!ids.has(message.id) && message.sequence === messages.length + 1, 'VERSION_CONFLICT');
        ids.add(message.id);
        messages.push(message);
      }
      cursor = result.nextCursor ?? undefined;
      if (cursor) {
        check(!cursors.has(cursor), 'CONFLICT');
        cursors.add(cursor);
      }
    } while (cursor);
    check(messages.length === header.version && messages[0]?.sender === 'REQUESTER' &&
      (header.state !== 'RESOLVED' || messages.at(-1)?.sender === 'LOBBY'), 'VERSION_CONFLICT');
    observe('help/' + id, header.version, Math.max(afterSequence, minimum));
    return { helpCase: header, messages: messages.slice(afterSequence), nextCursor: null };
  }

  const actions = {
    async locations(input: Input<'listWayfindingLocations'> = {}) {
      const { buildingId, floorId } = input;
      const result = await ctx.read('listWayfindingLocations', input);
      check(result.locations.every(place => (!buildingId || place.buildingId === buildingId) &&
        (!floorId || place.floorId === floorId)));
      observe('map', result.mapVersion);
      return result;
    },
    async route(input: Input<'getIndoorRoute'>) {
      // Origin can be a manually selected landmark. No device location required.
      const { fromLocationId, toLocationId, mapVersion } = input;
      check(ctx.resourceFor('listWayfindingLocations') === ctx.resourceFor('getIndoorRoute'));
      check(fromLocationId !== toLocationId, 'INVALID_INPUT');
      check(mapVersion >= (versions.get('map') ?? 0), 'VERSION_CONFLICT');
      const result = await ctx.read('getIndoorRoute', input);
      check(result.mapVersion === mapVersion, 'VERSION_CONFLICT');
      check(result.steps[0].location.id === fromLocationId && result.steps.at(-1)?.location.id === toLocationId);
      observe('map', result.mapVersion);
      return result;
    },
    async requests(input: Input<'listServiceRequests'> = { openOnly: false }) {
      const openOnly = input.openOnly;
      const result = await ctx.read('listServiceRequests', input);
      const tower = ctx.resourceFor('listServiceRequests');
      check(result.requests.every(row => row.towerId === tower));
      check(!openOnly || result.requests.every(row => row.state !== 'CLOSED'), 'CONFLICT');
      page('repair/', result.requests);
      return result;
    },
    request,
    async raise(input: Input<'createServiceRequest'>) {
      const tower = verifyScope('createServiceRequest');
      const { requestRef, locationId, title, details, photoRef } = input;
      return ctx.exclusive('repair/' + requestRef, () =>
        ctx.withReference('createServiceRequest', requestRef, input, async receipt => {
          check(receipt.towerId === tower && receipt.locationId === locationId && receipt.title === title &&
            receipt.state === 'OPEN');
          const record = await request(receipt.id, receipt.version);
          check(record.locationId === locationId && record.title === title && record.details === details &&
            record.photoRef === photoRef);
          return record;
        }));
    },
    ...own.actions, found, item,
    async report(input: Input<'reportWorkplaceItem'>) {
      verifyScope('reportWorkplaceItem');
      const { reportRef, kind, locationId, category, photoRef } = input;
      return ctx.exclusive('report/' + reportRef, () =>
        ctx.withReference('reportWorkplaceItem', reportRef, input, async receipt => {
          check(receipt.kind === kind && receipt.locationId === locationId && receipt.category === category &&
            receipt.state === 'REPORTED');
          const record = await ownReport(receipt.id, receipt.version);
          check(record.kind === kind && record.locationId === locationId && record.category === category);
          if (photoRef) check((await item(receipt.id)).photoRef === photoRef);
          return record;
        }));
    },
    async cases(input: Input<'listHelpCases'> = {}) {
      const result = await ctx.read('listHelpCases', input);
      page('help/', result.cases);
      return result;
    },
    history,
    async open(input: Input<'openHelpCase'>) {
      verifyScope('openHelpCase');
      const { caseRef, channel, subject, body } = input;
      return ctx.exclusive('help-open/' + caseRef, () =>
        ctx.withReference('openHelpCase', caseRef, input, async receipt => {
          check(receipt.channel === channel && receipt.subject === subject && receipt.state === 'OPEN');
          const thread = await history(receipt.id, 0, receipt.version);
          check(thread.helpCase.channel === channel && thread.helpCase.subject === subject && thread.messages[0].body === body);
          return thread;
        }));
    },
    async reply(input: Input<'replyToHelpCase'>) {
      verifyScope('replyToHelpCase');
      const command = { ...input };
      const { id, expectedVersion, messageRef, body } = command;
      return ctx.exclusive('help-reply/' + id, async () => {
        const current = await history(id);
        check(current.helpCase.state === 'OPEN', 'CONFLICT');
        check(current.helpCase.version === expectedVersion, 'VERSION_CONFLICT');
        check(!current.messages.some(message => message.id === messageRef), 'CONFLICT');
        return ctx.withReference('replyToHelpCase', id, command, async receipt => {
          check(receipt.id === id && receipt.version === expectedVersion + 1 && receipt.state === 'OPEN');
          const thread = await history(id, 0, receipt.version);
          const message = thread.messages[expectedVersion];
          check(message.id === messageRef && message.sender === 'REQUESTER' && message.body === body);
          return thread;
        });
      });
    },
    async shuttles(input: Input<'listShuttleTimetables'> = {}) {
      check(ctx.resourceFor('listShuttleTimetables') === ctx.identity.campus);
      const result = await ctx.read('listShuttleTimetables', input);
      page('shuttle/', result.timetables);
      return result;
    },
  };

  async function confirm(ref: WorkplaceRef, { recordId, version }: Receipt) {
    check(version > 0, 'VERSION_CONFLICT');
    switch (ref.operation) {
      case 'createServiceRequest': return request(recordId, version);
      case 'reportWorkplaceItem': return ownReport(recordId, version);
      case 'createItemClaim': {
        const record = await (ref.foundDesk ? found : own.actions).claimStatus(recordId, version);
        check(record.itemId === ref.businessId);
        return record;
      }
      case 'openHelpCase': return history(recordId, 0, version);
      case 'replyToHelpCase': {
        check(recordId === ref.businessId);
        const thread = await history(recordId, 0, version);
        check(version > 1 && thread.messages[version - 1].sender === 'REQUESTER');
        return thread;
      }
    }
  }
  async function recover(reference: Pending) {
    const ref = Object.freeze({ ...reference });
    ctx.validateReference(ref);
    check(isWorkplace(ref) && verifyScope(ref.operation, ref.foundDesk ? 'FOUND_DESK' : undefined) === ref.resource);
    return ctx.exclusive('workplace-recovery/' + ref.operationId, async () => {
      const { result } = await ctx.lookup(ref, 'getWorkplaceOperation', { id: ref.operationId });
      if (result.state !== 'COMMITTED') return result;
      const current = await confirm(ref, result);
      const journal = options.journal;
      check(journal, 'UNAVAILABLE');
      ctx.validateReference(ref);
      await ctx.live(() => journal.settle(ref));
      return current;
    });
  }
  return { actions, recover };
}
