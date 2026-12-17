import type { Authority, Input } from '@rmz/contracts';
import { ServiceError, type DurableContext } from '@rmz/service-runtime';
import { allow, key, sameSite, type Site } from './policy.ts';

type Rating = Input<'submitRating'>;
type Query = Input<'getRatingSummary'>;
type Evidence = Site & Pick<Rating, 'kind' | 'evidenceId'> & {
  requester: string;
  subjectId: string;
  status: string;
};
type Target = Site & Query & { recipient: string; lobbyTower?: string };
type Lookup<T> = T | undefined | Promise<T | undefined>;

export interface RatingSources {
  /** Fresh owner records from Food, Events and Workplace. A missing adapter denies access. */
  evidence?: (site: Site, kind: Rating['kind'], evidenceId: string, actor?: Authority) => Lookup<Evidence>;
  target?: (site: Site, kind: Query['kind'], id: string, actor?: Authority, proof?: Evidence) => Lookup<Target>;
}

const eligibleStates = { OUTLET: ['COLLECTED', 'DELIVERED'], EVENT: ['ADMITTED'], SERVICE: ['CLOSED'] };

async function fromOwner<T>(lookup: () => Lookup<T>): Promise<T | undefined> {
  try {
    return await lookup();
  } catch (error) {
    if (error instanceof ServiceError && ['NOT_FOUND', 'FORBIDDEN'].includes(error.code)) throw error;
    throw new ServiceError('UNAVAILABLE');
  }
}

export function createRatings(sources: RatingSources, state?: DurableContext) {
  const submitted = new Set<string>();
  const totals = new Map<string, { count: number; scoreSum: number }>();
  const comments = state?.map<string, string>('ratingComments') ?? new Map<string, string>();

  async function resolve(actor: Authority, { kind, id }: Query, proof?: Evidence) {
    const { tenant, campus } = actor;
    const find = sources.target;
    if (!find) throw new ServiceError('UNAVAILABLE');
    const target = await fromOwner(() => find({ tenant, campus }, kind, id, structuredClone(actor), structuredClone(proof)));
    if (!target || !sameSite(target, { tenant, campus }) || target.kind !== kind || target.id !== id
      || !target.recipient || (kind === 'OUTLET' && target.recipient !== id)
      || (kind === 'SERVICE' && !target.lobbyTower)) throw new ServiceError('NOT_FOUND');
    return target;
  }

  function bucket(target: Target, resource: string, audience: 'recipient' | 'lobby') {
    return key(target.tenant, target.campus, target.kind, target.id, audience, resource);
  }

  function add(bucketKey: string, score: number) {
    const total = totals.get(bucketKey) ?? { count: 0, scoreSum: 0 };
    totals.set(bucketKey, { count: total.count + 1, scoreSum: total.scoreSum + score });
  }

  async function authorize(actor: Authority, { kind, evidenceId }: Rating) {
    allow(actor, ...(kind === 'SERVICE' ? ['employee', 'tenant-admin'] : ['employee']));
    const find = sources.evidence;
    if (!find) throw new ServiceError('UNAVAILABLE');
    const { tenant, campus } = actor;
    const proof = await fromOwner(() => find({ tenant, campus }, kind, evidenceId, structuredClone(actor)));
    if (!proof || !sameSite(actor, proof) || proof.requester !== actor.principal
      || proof.kind !== kind || proof.evidenceId !== evidenceId
      || (kind === 'SERVICE' && proof.subjectId !== evidenceId)) throw new ServiceError('NOT_FOUND');
    if (!eligibleStates[kind].includes(proof.status)) throw new ServiceError('CONFLICT');
    return resolve(actor, { kind, id: proof.subjectId }, proof);
  }

  return {
    authorize,
    async submit(actor: Authority, input: Rating, ratingId: string) {
      const target = await authorize(actor, input);
      const { tenant, campus } = actor;
      const { kind, evidenceId, score, comment } = input;
      // Free text remains in the encrypted repository and never joins partner
      // aggregates, outbox records, operation receipts or diagnostic messages.
      function storeComment() {
        if (comment !== undefined) comments.set(key(tenant, campus, actor.principal, actor.role, actor.resource, ratingId), comment);
      }
      if (state) {
        const { rowCount } = await state.client.query(`
          INSERT INTO content_ratings
            (tenant_id,campus_id,id,kind,subject_id,evidence_id,actor_id,recipient_resource_id,lobby_resource_id,score)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT DO NOTHING`, [
          tenant, campus, ratingId, kind, target.id, evidenceId, actor.principal, target.recipient,
          kind === 'SERVICE' ? target.lobbyTower : null, score,
        ]);
        if (rowCount !== 1) throw new ServiceError('CONFLICT');
        storeComment();
        state.beforeCommit(async () => {
          const current = await authorize(actor, input);
          if (current.id !== target.id || current.recipient !== target.recipient || current.lobbyTower !== target.lobbyTower) {
            throw new ServiceError('FORBIDDEN');
          }
        });
        return;
      }
      const proofKey = key(tenant, campus, kind, evidenceId);
      if (submitted.has(proofKey)) throw new ServiceError('CONFLICT');
      submitted.add(proofKey);
      storeComment();
      add(bucket(target, target.recipient, 'recipient'), score);
      if (kind === 'SERVICE' && target.lobbyTower) add(bucket(target, target.lobbyTower, 'lobby'), score);
    },
    async summary(actor: Authority, input: Query) {
      if (input.kind === 'SERVICE') {
        allow(actor, 'facilities', 'lobby-manager');
        if (!actor.shiftId) throw new ServiceError('FORBIDDEN');
      } else {
        allow(actor, input.kind === 'OUTLET' ? 'outlet' : 'organiser');
      }
      const target = await resolve(actor, input);
      const lobby = actor.role === 'lobby-manager';
      if (actor.resource !== (lobby ? target.lobbyTower : target.recipient)) throw new ServiceError('NOT_FOUND');
      if (state) {
        const { rows } = await state.client.query<{ count: string; sum: string }>(`
          SELECT count(*), coalesce(sum(score),0) AS sum FROM content_ratings
           WHERE tenant_id=$1 AND campus_id=$2 AND kind=$3 AND subject_id=$4
             AND (CASE WHEN $5::boolean THEN lobby_resource_id ELSE recipient_resource_id END)=$6`,
        [actor.tenant, actor.campus, input.kind, input.id, lobby, actor.resource]);
        return { ...input, count: Number(rows[0].count), scoreSum: Number(rows[0].sum) };
      }
      const total = totals.get(bucket(target, actor.resource, lobby ? 'lobby' : 'recipient'));
      return { ...input, ...(total ?? { count: 0, scoreSum: 0 }) };
    },
  };
}
