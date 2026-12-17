import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { createApiClient } from '../../packages/api-clients/src/index.ts';
import { AuthError } from '../../packages/auth-rbac/src/index.ts';
import { operations, type Authority, type Input } from '../../packages/contracts/index.ts';
import { domain as content } from '../../packages/contracts/content-and-community/index.ts';
import { domain as reporting } from '../../packages/contracts/reporting/index.ts';
import type { Event } from '../../packages/events/src/index.ts';
import type { Service } from '../../packages/service-runtime/src/index.ts';
import { buildGateway } from '../../services/api-edge-bff/src/index.ts';
import {
  workerPermissions, type Delivery, type PostgresOptions, type Publication,
} from '../../services/reporting/src/index.ts';

export const scope = { tenant: 'analytics-tenant', campus: 'north', resource: 'marketing' };
const sameScope = (candidate: Publication['scope']) => candidate.tenant === scope.tenant &&
  candidate.campus === scope.campus && candidate.resource === scope.resource;
const dayInIndia = (ms: number) => new Date(ms + 330 * 60_000).toISOString().slice(0, 10);
const catalogue = { 'content.home.viewed': 'VIEWED', 'content.detail.opened': 'SUCCEEDED' } as const;
export const client = { client: 'employee', release: '1.0.0' };

// Each synthetic subscription has its own raw deliveries, ACKs and outage control.
// Recompute the digest at the receiver. Keep business changes out of interaction counts.
export function destination(sink: 'native-bigquery' | 'rmz-consumer') {
  const receipts: Delivery[] = [];
  const interactions = new Map<string, Publication['event']>();
  const changes = new Map<string, Event>();
  let available = true;
  return {
    sink, receipts, interactions, changes,
    setAvailable(value: boolean) { available = value; },
    async deliver(publication: Publication, receivedAt: number) {
      if (!available) throw new Error('synthetic destination unavailable');
      const { scope: source, event, payloadDigest } = structuredClone(publication);
      assert.deepEqual(source, scope);
      const parsed = operations.recordClientInteraction.input.parse(event);
      const hash = createHash('sha256').update(JSON.stringify(parsed)).digest('hex');
      assert.equal(hash, payloadDigest);
      const { eventId } = parsed;
      if (interactions.has(eventId)) assert.deepEqual(interactions.get(eventId), parsed);
      interactions.set(eventId, parsed);
      receipts.push({ scope: source, eventId, payloadDigest: hash, receivedAt: new Date(receivedAt).toISOString() });
      return 'ACK';
    },
    async business(event: Event) {
      if (!available) throw new Error('synthetic destination unavailable');
      assert.equal(event.type, 'content.withdrawn');
      assert.equal(event.tenantid, scope.tenant);
      assert.equal(event.campusid, scope.campus);
      assert.deepEqual(event.data, { publicationId: event.subject });
      if (changes.has(event.id)) assert.deepEqual(changes.get(event.id), event);
      changes.set(event.id, structuredClone(event));
      return 'ACK';
    },
  };
}

export function analyticsFixture() {
  const native = destination('native-bigquery');
  const rmz = destination('rmz-consumer');
  const grants = new Map<string, Authority>();
  function issue(role: string, permissions: string[]): Authority {
    const grant = { ...scope, principal: randomUUID(), sessionId: randomUUID(),
      grantId: randomUUID(), grantVersion: 1, role, permissions };
    grants.set(grant.grantId, structuredClone(grant));
    return grant;
  }
  const employee = issue('employee', [
    operations.getHome.permission, operations.getPublication.permission,
    operations.recordClientInteraction.permission, operations.getClientInteraction.permission,
  ]);
  const editor = issue('content', [
    operations.createPublication.permission, operations.schedulePublication.permission,
    operations.withdrawPublication.permission, operations.getContentOperation.permission,
    operations.getScopedReport.permission, operations.requestReportExport.permission, operations.getReportExport.permission,
  ]);
  const worker = issue('reporting-worker', Object.values(workerPermissions));
  const relay = issue('outbox-publisher', ['events.publish']);
  let editorActive = true;
  const verify = async (actor: Authority, permission: string) =>
    (editorActive || actor.grantId !== editor.grantId) &&
    isDeepStrictEqual(grants.get(actor.grantId), actor) && actor.permissions.includes(permission);

  // These local grants, consent and catalogue rules stand in for the active policy writer.
  // The item binding is supplied by the actual publication returned by S09.
  let publicationId: string | undefined;
  let consent = true;
  const clock = Date.now();
  const day = dayInIndia(clock);
  let warehouseRefreshes = 0;
  const now = () => clock + warehouseRefreshes * 1000;
  const options: PostgresOptions = {
    now, maxSnapshotAgeMs: 60_000, maximumBytesBilled: 1024,
    permitsInteraction: async (owner, event) => consent && sameScope(owner) && owner.grantId === employee.grantId &&
      owner.principal === employee.principal && owner.role === 'employee' &&
      event.client === client.client && event.release === client.release && publicationId !== undefined &&
      event.itemId === publicationId && Object.entries(catalogue).some(([id, outcome]) =>
        event.catalogueId === id && event.outcome === outcome),
    ownsEvent: async (target, event) => sameScope(target) && event.type === 'content.withdrawn' &&
      event.subject === publicationId && isDeepStrictEqual(event.data, { publicationId }),
    canAccessReport: async (owner, selection) => sameScope(owner) && owner.grantId === editor.grantId &&
      owner.principal === editor.principal &&
      selection.type === 'CONTENT_ENGAGEMENT' && selection.day === day &&
      publicationId !== undefined && selection.itemId === publicationId,
    bigQuery: {
      async read(query) {
        if (query.role !== editor.role || query.type !== 'CONTENT_ENGAGEMENT' || !publicationId ||
            query.tenant !== scope.tenant || query.campus !== scope.campus || query.resource !== scope.resource ||
            query.day !== day || query.itemId !== publicationId || query.maximumBytesBilled !== 1024) return null;
        // Curated synthetic view over received, unique native records only.
        const rows = [...native.interactions.values()].filter(event =>
          event.itemId === publicationId && dayInIndia(Date.parse(event.occurredAt)) === day);
        const report = {
          day, version: 1 + native.changes.size + warehouseRefreshes, asOf: new Date(now()).toISOString(), freshness: 'CURRENT',
          result: { type: query.type, publicationId, redemptions: 0,
            views: rows.filter(e => e.catalogueId === 'content.home.viewed').length,
            taps: rows.filter(e => e.catalogueId === 'content.detail.opened').length },
        };
        return { ...scope, role: editor.role, bytesProcessed: 128, report };
      },
    },
  };

  function connect(posts: Service, reports: Service) {
    // Run the real typed client, gateway decoder, permission checks and response validation
    // without opening a network listener or contacting an identity provider.
    const tokens = new Map<string, Authority>();
    const gateway = buildGateway({
      domains: [content, reporting],
      verify: async (token, request) => {
        const actor = tokens.get(token);
        if (!actor) throw new AuthError('UNAUTHENTICATED');
        if (!await verify(actor, request.permission)) throw new AuthError('FORBIDDEN');
        return actor;
      },
      // A receipt lookup uses a command reference. S09 resolves it within the editor's grant.
      authorizeResource: async ({ authority, operation, input }) => sameScope(authority) &&
        (operation === 'getContentOperation' ? authority.grantId === editor.grantId :
          input.id === undefined || input.id === publicationId) &&
        (input.itemId === undefined || input.itemId === publicationId),
      dispatch: { [content.name]: call => posts.dispatch(call), [reporting.name]: call => reports.dispatch(call) },
    });
    function api(authority: Authority) {
      const token = randomUUID();
      tokens.set(token, authority);
      return createApiClient({
        authority,
        transport: async request => {
          const reply = await gateway.inject({
            method: request.method, url: request.path, payload: request.body,
            headers: { ...request.headers, authorization: 'Bearer ' + token },
          });
          const headers = { 'x-correlation-id': String(reply.headers['x-correlation-id']), etag: reply.headers.etag };
          return { status: reply.statusCode, headers, body: reply.body ? reply.json() : undefined };
        },
      });
    }
    const reader = api(employee), author = api(editor);
    return { reader, author, async close() { reader.close(); author.close(); await gateway.close(); } };
  }
  function selection(itemId: string): Input<'getScopedReport'> {
    return { type: 'CONTENT_ENGAGEMENT', day, itemId };
  }
  return { native, rmz, verify, options, worker, relay, editor, connect, clock, selection,
    bindItem(id: string) { publicationId = id; },
    setConsent(value: boolean) { consent = value; },
    setEditorActive(value: boolean) { editorActive = value; },
    refreshWarehouse() { warehouseRefreshes++; },
  };
}
