import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { operations, type Authority } from '@rmz/contracts';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import { ApiError, createApiClient } from '../../../packages/api-clients/src/index.ts';
import type { PilotSession } from '../auth/store.ts';
import type { CampusRequest, createCampusRuntime } from '../runtime/index.ts';
import { isRepairPhoto, photoPortal, read, upload, type PhotoTarget } from './contracts.ts';
import { repairEvidence, type PhotoBinding } from './evidence.ts';
import { cleanPhoto } from './image.ts';
import { repairPhotoStore } from './store.ts';

type Routes = { Params: { portal: string; '*': string } };
type Campus = Pick<Awaited<ReturnType<typeof createCampusRuntime>>, 'context' | 'request'>;
interface Options {
  pool: Pool;
  secret: string;
  campus: Campus;
  authorize(request: FastifyRequest<Routes>): Promise<{ session: PilotSession; grant: string } | undefined>;
}

function bind(actor: Authority, target: PhotoTarget): PhotoBinding | undefined {
  if ('requestId' in target) {
    if (actor.role === 'facilities' && actor.permissions.includes(operations.closeRepair.permission)) {
      return { recordId: target.requestId, expectedVersion: target.expectedVersion, purpose: 'REPAIR_PHOTO' };
    }
  } else if (actor.role !== 'facilities' && actor.permissions.includes(operations.createServiceRequest.permission)) {
    return { recordId: target.requestRef, purpose: 'REQUEST_PHOTO' };
  }
}

// Recognize the exact public command before attaching the private proof.
// Other operations and invalid input continue through the ordinary gateway.
function command(input: CampusRequest) {
  if (input.method !== 'POST' || !input.body) return;
  const create = operations.createServiceRequest;
  const close = operations.closeRepair;
  if (input.path === create.path) {
    const value = create.input.safeParse(JSON.parse(input.body)).data;
    if (value && isRepairPhoto(value.photoRef)) {
      return { reference: value.photoRef, target: { requestRef: value.requestRef } };
    }
  } else if (input.path.startsWith(create.path + '/') && input.path.endsWith('/close')) {
    const requestId = input.path.slice(create.path.length + 1, -'/close'.length);
    const body = close.input.omit({ id: true }).safeParse(JSON.parse(input.body)).data;
    if (body && isRepairPhoto(body.repairPhotoRef) && close.input.shape.id.safeParse(requestId).success &&
      input.path === close.path.replace('{id}', requestId)) {
      return { reference: body.repairPhotoRef, target: { requestId, expectedVersion: body.expectedVersion } };
    }
  }
}

export function registerRepairMedia(app: FastifyInstance, { campus, secret, pool, authorize }: Options) {
  const store = repairPhotoStore(pool, secret);
  const stop = new AbortController();
  let cleanup: Promise<void> | undefined;
  // RLS denies reads at expiry even when all instances are asleep. Delete
  // expired ciphertext on cold start and every 10 minutes while running.
  async function expirePhotos() {
    try {
      while (!stop.signal.aborted) {
        await delay(600_000, undefined, { ref: false, signal: stop.signal });
        if (stop.signal.aborted) return;
        await store.purge().catch(() => { process.emitWarning('Pilot repair photo cleanup unavailable'); });
      }
    } catch (error) {
      if (!stop.signal.aborted) throw error;
    }
  }
  app.addHook('onReady', async () => {
    await store.purge();
    cleanup = expirePhotos();
  });
  app.addHook('onClose', async () => {
    stop.abort();
    await cleanup;
    store.close();
  });

  async function current(session: PilotSession, grant: string, headers: CampusRequest['headers']) {
    if (session.tenant !== 'headrun' || session.campus !== 'headrun-pilot' ||
      headers['x-tenant-id'] !== session.tenant || headers['x-campus-id'] !== session.campus ||
      headers['x-rmz-session-id'] !== session.sessionId || headers['x-rmz-grant-id'] !== grant ||
      session.expiresAtMs <= Date.now() || session.portal === 'tenant' && !session.mfaVerified) return;
    const { authorities } = await campus.context(session);
    const matches = authorities.filter(actor => actor.sessionId === session.sessionId &&
      actor.grantId === grant && photoPortal(actor) === session.portal);
    if (matches.length === 1) return matches[0];
  }

  // Fetch the resource under the reader's own authority. The workplace
  // writer checks requester/assignment and revalidates duty at each hop.
  async function job(session: PilotSession, actor: Authority, id: string) {
    const client = createApiClient({
      authority: actor, correlationId: randomUUID,
      async transport(call) {
        const headers = { ...call.headers, 'x-rmz-grant-id': actor.grantId, 'x-rmz-session-id': session.sessionId };
        const result = await campus.request(session, { ...call, headers });
        return { status: result.status, headers: result.headers, body: JSON.parse(result.body) };
      },
    });
    try {
      const value = await client.call('getServiceRequest', { id });
      if (value.id === id && value.towerId === actor.resource &&
        (actor.role !== 'facilities' || value.assigneeId === actor.principal)) return value;
    } catch (error) {
      if (!(error instanceof ApiError && ['FORBIDDEN', 'UNAUTHENTICATED', 'NOT_FOUND'].includes(error.code))) throw error;
    } finally { client.close(); }
  }

  const deny = (reply: FastifyReply, status = 403) => reply.code(status).send({ ok: false });
  async function verify(req: FastifyRequest<Routes>, reply: FastifyReply) {
    const headers = req.headers;
    if (req.url.includes('?') || (headers['sec-fetch-site'] && headers['sec-fetch-site'] !== 'same-origin') ||
      headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      deny(reply, 400);
      return;
    }
    const access = await authorize(req);
    if (!access) {
      deny(reply, 401);
      return;
    }
    const { session, grant } = access;
    const scope = {
      'x-tenant-id': String(headers['x-tenant-id']), 'x-campus-id': String(headers['x-campus-id']),
      'x-rmz-session-id': session.sessionId, 'x-rmz-grant-id': grant,
    };
    const actor = await current(session, grant, scope);
    if (!actor || req.params.portal !== session.portal) {
      deny(reply);
      return;
    }
    return { session, actor, valid: async () => isDeepStrictEqual(await current(session, grant, scope), actor) };
  }

  let processing = 0;
  app.post<Routes>('/_pilot/:portal/media/upload', { bodyLimit: 2_800_000 }, async (req, reply) => {
    const access = await verify(req, reply);
    if (!access) return reply;
    const body = upload.safeParse(req.body);
    if (!body.success) return deny(reply, 400);
    const { actor, session, valid } = access;
    const proof = bind(actor, body.data.target);
    if (!proof) return deny(reply);
    if (processing >= 2) return deny(reply, 429);
    processing++;
    try {
      const data = await cleanPhoto(body.data.png);
      if (!data) return deny(reply, 400);
      if (proof.purpose === 'REPAIR_PHOTO') {
        const active = await job(session, actor, proof.recordId);
        if (!active || active.state !== 'IN_PROGRESS' || active.version !== proof.expectedVersion) return deny(reply);
      }
      if (!await valid()) return deny(reply);
      const reference = await store.save(actor, proof, data);
      if (!reference) return deny(reply, 429);
      if (!await valid()) return deny(reply);
      return reply.send({ reference });
    } finally { processing--; }
  });

  app.post<Routes>('/_pilot/:portal/media/read', { bodyLimit: 512 }, async (req, reply) => {
    const access = await verify(req, reply);
    if (!access) return reply;
    const input = read.safeParse(req.body);
    if (!input.success) return deny(reply, 400);
    const { actor, session, valid } = access;
    const { requestId, reference } = input.data;
    const active = await job(session, actor, requestId);
    const purpose = active?.photoRef === reference ? 'REQUEST_PHOTO' :
      active?.state === 'CLOSED' && active.repairPhotoRef === reference ? 'REPAIR_PHOTO' : undefined;
    if (!purpose) return deny(reply);
    const photo = await store.load(actor, reference);
    if (!photo || photo.purpose !== purpose || purpose === 'REPAIR_PHOTO' && photo.recordId !== requestId ||
      !await valid() || photo.expiresAt <= Date.now()) return deny(reply);
    // A dispatcher can change the assignee without changing that technician's
    // grant. Recheck an open order after the asynchronous image lookup.
    if (actor.role === 'facilities' && active?.state !== 'CLOSED' &&
      (await job(session, actor, requestId))?.photoRef !== reference) return deny(reply);
    if (photo.expiresAt <= Date.now()) return deny(reply);
    return reply.send({ png: photo.data.toString('base64') });
  });

  async function request(session: PilotSession, input: CampusRequest) {
    const dispatch = () => campus.request(session, input);
    const media = command(input);
    if (!media) return dispatch();
    const actor = await current(session, input.headers['x-rmz-grant-id'], input.headers);
    const proof = actor && bind(actor, media.target);
    // Missing/expired evidence is rejected by the service adapter. Its
    // original idempotency receipt can still answer an already-committed call.
    if (!actor || !proof) return dispatch();
    const row = await store.load(actor, media.reference, proof);
    if (!row) return dispatch();
    return repairEvidence.run({ actor, proof, reference: media.reference, expiresAt: row.expiresAt }, dispatch);
  }

  return { request };
}
