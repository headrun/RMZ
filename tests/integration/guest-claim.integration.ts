import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { withDatabases } from '../postgres/harness.ts';
import { command, guestClaimFixture } from './guest-claim-fixtures.ts';
import { site } from './guest-claim-owners.ts';

const forbidden = { code: 'FORBIDDEN' };
const denied = { status: 403, ...forbidden };
const signedOut = { status: 401, code: 'UNAUTHENTICATED' };
const domains = ['identity-and-tenancy', 'visitors-and-parcels', 'access-and-safety', 'workplace-services'];

void withDatabases(domains, async db => {
  const h = await guestClaimFixture(db);
  const { services, members } = h;
  type Session = Awaited<ReturnType<typeof h.exchange>>;
  const issue = (session: Session) => session.main.api.call('issueCampusCredential', {
    issuanceId: randomUUID(), medium: 'ROTATING_QR',
  }, command());
  const detail = (session: Session, id: string, previous?: unknown) =>
    session.desk.api.call('getItemClaim', { id }, { previous });

  async function file(guest: typeof members[number]) {
    const session = await h.exchange(h.link(guest));
    const visit = { id: guest.visitId, memberId: guest.memberId };
    const itinerary = await session.main.api.call('getVisitorItinerary', visit);
    assert.equal(itinerary.entitlementId, guest.entitlementId);
    await services.arrive(guest.memberId, (await issue(session)).presentationRef);
    const unused = await issue(session);
    const item = await services.receive(guest.holder);
    const filing = { itemId: item.id, ownership: 'Synthetic private description', evidenceRef: 'sample-OWNERSHIP' };
    const claim = await session.desk.api.call('createItemClaim', filing, command());
    assert.equal(claim.state, 'SUBMITTED');
    const full = await detail(session, claim.id);
    assert.equal(full.ownership, filing.ownership);
    assert.equal(full.evidenceRef, filing.evidenceRef);
    const status = { ...visit, kind: 'CLAIM', resourceId: claim.id } as const;
    const lookup = { ...site, ...status, guestId: guest.holder };
    await assert.rejects(services.outstanding(lookup), forbidden);
    return { guest, session, visit, unused, item, filing, claim, full, status, lookup };
  }

  try {
    const first = await file(members[0]);
    const other = await file(members[1]);
    assert.equal(first.visit.id, other.visit.id);
    assert.notEqual(first.guest.holder, other.guest.holder);
    h.advance(1000);
    await services.checkout(first.guest.memberId);
    await services.checkout(other.guest.memberId);
    await h.restart();
    for (const row of [first, other]) {
      await assert.rejects(services.active(row.guest.memberId), forbidden);
      assert.equal(await h.writer(row.session.main.actor), null);
      assert.equal(await h.writer(row.session.desk.actor), null);
      await assert.rejects(detail(row.session, row.claim.id, row.full), denied);
      await assert.rejects(issue(row.session), denied);
      const previous = services.checks.readerEligibility;
      await assert.rejects(services.scan(row.guest.memberId, row.unused.presentationRef), forbidden);
      assert(services.checks.readerEligibility > previous);
    }

    // Same visit and tower, different claimant. S05 must verify ownership with S10.
    const previous = services.checks.claimOwner;
    await assert.rejects(services.outstanding({ ...other.lookup, resourceId: first.claim.id }), forbidden);
    assert(services.checks.claimOwner > previous);
    await assert.rejects(h.exchange(h.link(other.guest, first.claim.id)), signedOut);
    const owner = await services.outstanding(first.lookup);
    assert.equal(owner.openedAt, first.claim.updatedAt);
    assert.equal(owner.checkedOutAt, new Date(h.now()).toISOString());
    assert.equal(owner.guestId, first.guest.holder);
    assert.equal(owner.entitlementId, first.guest.entitlementId);
    assert.equal(owner.version, first.claim.version);
    const link = h.link(first.guest, first.claim.id);
    const reader = await h.exchange(link);
    const control = await h.exchange(h.link(other.guest, other.claim.id));
    assert.notEqual(reader.main.actor.sessionId, first.session.main.actor.sessionId);
    await h.restart();
    await assert.rejects(h.exchange(link), signedOut);
    await assert.rejects(h.exchange(h.link(first.guest)), signedOut);
    assert.deepEqual(await reader.main.api.call('getOutstandingVisitService', first.status), {
      kind: 'CLAIM', resourceId: first.claim.id, version: owner.version, expiresAt: owner.expiresAt,
    });
    const summary = await detail(reader, first.claim.id);
    assert.deepEqual(summary, { ...first.claim, ownership: 'Withheld' });
    const secondSummary = await detail(control, other.claim.id);
    assert.deepEqual(secondSummary, { ...other.claim, ownership: 'Withheld' });
    await assert.rejects(detail(reader, other.claim.id), denied);
    await assert.rejects(reader.main.api.call('getOutstandingVisitService', other.status), denied);
    await assert.rejects(reader.main.api.call('getVisitorItinerary', first.visit), denied);
    await assert.rejects(reader.main.api.call('getIdentitySession', {}), denied);
    await assert.rejects(reader.desk.api.call('listItemClaims', {}), denied);
    await assert.rejects(reader.desk.api.call('createItemClaim', first.filing, command()), denied);
    await assert.rejects(issue(reader), denied);

    // Review changes the version stamp. A fresh status link can follow the same claim until return.
    h.advance(1000);
    const verified = await services.verifyClaim(first.claim.id, first.claim.version);
    assert.equal(verified.state, 'VERIFIED');
    assert.equal(await h.writer(reader.desk.actor), null);
    await assert.rejects(detail(reader, first.claim.id, summary), denied);
    const renewed = await h.exchange(h.link(first.guest, first.claim.id));
    const updated = await detail(renewed, first.claim.id);
    assert.deepEqual(updated, { ...verified, ownership: 'Withheld' });
    const operationId = randomUUID();
    const receipt = { id: verified.id, expectedVersion: verified.version, expectedItemVersion: first.item.version,
      receiptRef: 'sample-RETURN' };
    const returned = await services.returnItem(receipt, operationId);
    await h.restart();
    assert.deepEqual(await services.returnItem(receipt, operationId), returned);
    await assert.rejects(services.outstanding(first.lookup), forbidden);
    assert.equal(await h.writer(renewed.main.actor), null);
    assert.equal(await h.writer(renewed.desk.actor), null);
    await assert.rejects(detail(renewed, first.claim.id, updated), denied);
    await assert.rejects(h.exchange(h.link(first.guest, first.claim.id)), signedOut);

    assert.deepEqual(await detail(control, other.claim.id), secondSummary);
    const { expiresAt } = await services.outstanding(other.lookup);
    h.advance(Date.parse(expiresAt) - h.now());
    await assert.rejects(services.outstanding(other.lookup), forbidden);
    assert.equal(await h.writer(control.desk.actor), null);
    await assert.rejects(detail(control, other.claim.id, secondSummary), signedOut);
    await assert.rejects(h.exchange(h.link(other.guest, other.claim.id)), signedOut);
    console.log('PASS W-03/04 · S01 → S05 → S10 guest claim, S03 entry denied after checkout, return and expiry enforced');
  } finally { await h.close(); }
});
