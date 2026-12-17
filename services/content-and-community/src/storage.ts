import { isDeepStrictEqual } from 'node:util';
import type { Output, Input } from '@rmz/contracts';
import { domain } from '@rmz/contracts/content-and-community';
import { ServiceError, type DurableContext, type GatewayCall } from '@rmz/service-runtime';
import { sameSite, type Publisher, type Site } from './policy.ts';

export type Vote = Input<'submitSurveyResponse'>['answers'];
export type Publication = Output<'previewPublication'> & {
  owner: Publisher;
  correlationId: string;
  cause: string;
  votes: Map<string, Vote>;
};
type Row = {
  id: string; version: string; state: string; title: string; content: unknown;
  starts_at: Date | null; ends_at: Date | null;
  owner_role: string; owner_resource_id: string; publisher_id: string;
  publisher_shift_id: string | null; grant_id: string; grant_version: string;
  correlation_id: string; cause_id: string;
};

export const schedulePermission = domain.name + '.runDue';

/** The common runtime leases a single RLS-scoped client for the entire command. */
export function createRepository(state: DurableContext) {
  const { actor, client } = state;
  const { tenant, campus } = actor;
  const scope = [tenant, campus];
  const posts = new Map<string, Publication>();

  async function load(id: string | null, due: boolean) {
    const { rows } = await client.query<Row>(`
      SELECT id, version, state, title, content, starts_at, ends_at, owner_role, owner_resource_id,
             publisher_id, publisher_shift_id, grant_id, grant_version, correlation_id, cause_id
        FROM content_publications
       WHERE tenant_id=$1 AND campus_id=$2 AND ($3::text IS NULL OR id=$3)
         AND (NOT $4::boolean OR (owner_resource_id=$5 AND
           ((state='SCHEDULED' AND starts_at<=statement_timestamp())
             OR (state='LIVE' AND ends_at<=statement_timestamp()))))
         AND ($4::boolean OR $3::text IS NOT NULL OR
           (state='LIVE' AND starts_at<=statement_timestamp() AND ends_at>statement_timestamp()))`,
    [...scope, id, due, actor.resource]);
    for (const row of rows) {
      const post = domain.operations.previewPublication.output.parse({
        id: row.id, version: Number(row.version), state: row.state,
        draft: { title: row.title, content: row.content },
        schedule: row.starts_at && row.ends_at
          ? { startsAt: row.starts_at.toISOString(), endsAt: row.ends_at.toISOString() } : null,
      });
      posts.set(row.id, {
        ...post, votes: new Map(), correlationId: row.correlation_id, cause: row.cause_id,
        owner: {
          tenant, campus, principal: row.publisher_id, role: row.owner_role, resource: row.owner_resource_id,
          grantId: row.grant_id, grantVersion: Number(row.grant_version), shiftId: row.publisher_shift_id ?? undefined,
        },
      });
    }
  }

  async function prepare(call: GatewayCall) {
    if (!sameSite(actor, call) || !isDeepStrictEqual(actor, call.authority)) throw new ServiceError('FORBIDDEN');
    if (['getContentOperation', 'createPublication', 'submitRating', 'getRatingSummary'].includes(call.operation)) return;
    const id = typeof call.input.id === 'string' ? call.input.id : null;
    await load(id, false);
    if (!id || call.operation !== 'getSurveyResults' || actor.role !== 'content') return;
    const post = posts.get(id);
    if (!post) return;
    const { rows } = await client.query<{ id: string; answers: unknown }>(
      'SELECT id, answers FROM content_responses WHERE tenant_id=$1 AND campus_id=$2 AND publication_id=$3',
      [...scope, id],
    );
    for (const row of rows) {
      post.votes.set(row.id, domain.operations.submitSurveyResponse.input.shape.answers.parse(row.answers));
    }
  }

  async function loadDue(site: Site) {
    if (!sameSite(actor, site) || actor.role !== 'content-scheduler' || !actor.permissions.includes(schedulePermission)) {
      throw new ServiceError('FORBIDDEN');
    }
    await load(null, true);
  }

  async function insert(post: Publication, businessKey: string) {
    const { rowCount } = await client.query(`
      INSERT INTO content_publications
        (tenant_id, campus_id, id, publication_key, owner_role, owner_resource_id, grant_id, grant_version,
         publisher_id, publisher_shift_id, title, content, correlation_id, cause_id)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13,$14)
      ON CONFLICT DO NOTHING`, [
      ...scope, post.id, businessKey, actor.role, actor.resource, actor.grantId, actor.grantVersion,
      actor.principal, actor.shiftId ?? null, post.draft.title, JSON.stringify(post.draft.content),
      post.correlationId, post.cause,
    ]);
    if (rowCount !== 1) throw new ServiceError('CONFLICT');
  }

  async function save(post: Publication) {
    const values = [...scope, post.id, post.version - 1, post.state];
    // Timer and withdrawal transitions leave the original authority and precise times intact.
    const result = actor.role === 'content-scheduler' || post.state === 'WITHDRAWN'
      ? await client.query(`
          UPDATE content_publications SET state=$5, version=version+1
           WHERE tenant_id=$1 AND campus_id=$2 AND id=$3 AND version=$4`, values)
      : await client.query(`
          UPDATE content_publications
             SET state=$5, version=version+1, title=$6, content=$7::jsonb,
                 starts_at=CASE WHEN state='LIVE' THEN starts_at ELSE $8::timestamptz END,
                 ends_at=CASE WHEN state='LIVE' THEN ends_at ELSE $9::timestamptz END,
                 grant_id=$10, grant_version=$11, publisher_id=$12, publisher_shift_id=$13,
                 correlation_id=$14, cause_id=$15
           WHERE tenant_id=$1 AND campus_id=$2 AND id=$3 AND version=$4`, [
        ...values, post.draft.title, JSON.stringify(post.draft.content),
        post.schedule?.startsAt ?? null, post.schedule?.endsAt ?? null,
        actor.grantId, actor.grantVersion, actor.principal, actor.shiftId ?? null, post.correlationId, post.cause,
      ]);
    if (result.rowCount !== 1) throw new ServiceError('VERSION_CONFLICT');
  }

  async function vote(post: Publication, responseId: string, answers: Vote) {
    const { rowCount } = await client.query(`
      INSERT INTO content_responses (tenant_id,campus_id,id,publication_id,publication_version,actor_id,answers)
      SELECT tenant_id,campus_id,$3,id,version,$4,$5::jsonb FROM content_publications
       WHERE tenant_id=$1 AND campus_id=$2 AND id=$6 AND version=$7 AND state='LIVE'
      ON CONFLICT DO NOTHING`, [...scope, responseId, actor.principal, JSON.stringify(answers), post.id, post.version]);
    if (rowCount !== 1) throw new ServiceError('CONFLICT');
  }

  return { posts, state, prepare, loadDue, insert, save, vote };
}

export type Repository = ReturnType<typeof createRepository>;
