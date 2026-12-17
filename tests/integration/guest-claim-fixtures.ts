import assert from 'node:assert/strict';
import { operations } from '@rmz/contracts';
import { domain as workplace } from '@rmz/contracts/workplace-services';
import { site, tower, type Databases } from './guest-claim-owners.ts';
import { guestShared, type Link, type Visit } from './guest-shared.ts';

export { command } from './guest-shared.ts';

export async function guestClaimFixture(db: Databases) {
  let clock = Math.floor(Date.now() / 1000) * 1000;
  const h = await guestShared(db, () => clock, {
    domains: [workplace],
    proof: async (row, services) => {
      const a = row.assignment;
      assert(a);
      if (a.kind === 'VISIT') return services.active(a.memberId);
      if (a.kind !== 'CLAIM') return false;
      return services.outstanding({
        ...site, guestId: row.uid, id: a.visitId, memberId: a.memberId, kind: 'CLAIM', resourceId: a.claimId,
      });
    },
    authorize: ({ input }, { actor, proof }) => actor.resource === proof.resource &&
      (proof.kind === 'VISITOR' || (proof.kind === 'CLAIM' && proof.resourceId === input.id)),
    dispatch: (call, verified, services) => services.workplace(verified).dispatch(call),
  });
  function link(guest: Visit, claimId?: string) {
    const member = { visitId: guest.visitId, memberId: guest.memberId, entitlementId: guest.entitlementId, towerId: guest.resource };
    return h.link(guest, claimId ? { ...member, kind: 'CLAIM', claimId } : { ...member, kind: 'VISIT' });
  }
  async function exchange(row: Link) {
    const { assignment, grants, bind } = await h.exchange(row);
    assert.equal(grants.length, 2);
    assert(assignment.kind === 'VISIT' || assignment.kind === 'CLAIM');
    const main = bind(assignment.kind === 'CLAIM' ? assignment.claimId : assignment.memberId);
    const desk = bind(tower);
    if (assignment.kind === 'CLAIM') {
      assert.deepEqual(main.actor.permissions, [operations.getOutstandingVisitService.permission]);
      assert.deepEqual(desk.actor.permissions, [operations.getItemClaim.permission]);
    }
    return { main, desk };
  }
  return { ...h, link, exchange, advance(ms: number) { assert(ms > 0); clock += ms; } };
}
