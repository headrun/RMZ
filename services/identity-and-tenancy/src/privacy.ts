import { randomBytes, randomUUID } from 'node:crypto';
import type { Output } from '@rmz/contracts';
import type { domain } from '@rmz/contracts/identity-and-tenancy';
import type { Context, Handlers } from '@rmz/service-runtime';
import { validAssignment, type Visitor } from './visitor.ts';
import { check, iso, key, page, same, scope, version, type Site, type State } from './state.ts';

type Choice = Output<'setConsentChoice'>;
type GuestLink = { host: string; guestId: string; expiresAt: number; maskedLabel: string; contact: string };
type VisitorProof = Visitor & { expiresAt: number; sessionId?: string };
type PrivacyRequest = {
  state: Output<'requestIdentityPrivacy'>; waiting: Set<string>; kind: string; evidenceRef?: string;
};

export function privacy(store: State) {
  const { options, clock, active, engine, digest, sessions } = store;
  const notices = options.notices ?? [];
  const choices = store.map<Choice>('choices');
  const history = store.map<Choice>('choiceHistory');
  const receipts = store.map<string>('privacyReceipts');
  const requests = store.map<PrivacyRequest>('requests');
  const guests = store.map<GuestLink>('guests');
  const proofs = store.map<VisitorProof>('proofs');
  const handoffs = store.map<string>('handoffs');
  const initialized = store.set('initialized');
  const registered = store.set('visitorInvitations');
  const issued = store.set('visitorProofs');
  function register() {
    for (const { proof, ...visitor } of options.visitors ?? []) {
      if (store.records && !same(store.records.actor, visitor)) continue;
      if (!visitor.assignment && initialized.has('visitors')) continue;
      const ref = key(visitor, visitor.invitationId);
      if (registered.has(ref)) continue;
      const token = digest(proof);
      check(!issued.has(token) && (!visitor.assignment || validAssignment(visitor.assignment)), 'CONFLICT');
      registered.add(ref);
      issued.add(token);
      proofs.set(key(visitor, visitor.invitationId, token), structuredClone(visitor));
    }
    initialized.add('visitors');
  }
  register();
  function exchange(site: Context, invitationId: string, proof: string) {
    // A status proof can only be provisioned after the claim exists. Accept
    // a new server-supplied invitation, never a replacement for a spent one.
    register();
    const k = key(site, invitationId, digest(proof));
    const visitor = proofs.get(k);
    check(visitor && clock() < visitor.expiresAt && visitor.invitationId === invitationId && same(site, visitor),
      'UNAUTHENTICATED');
    proofs.delete(k);
    if (visitor.sessionId) {
      const previous = sessions.get(visitor.sessionId);
      check(previous && same(previous, site) && handoffs.get(visitor.sessionId) === k &&
        previous.invitationId === invitationId && previous.uid === visitor.uid, 'UNAUTHENTICATED');
      check(store.bindings(previous).length, 'UNAUTHENTICATED');
      handoffs.delete(visitor.sessionId);
      // Invalidate the predecessor before the new session can reach its transport.
      // A failed exchange leaves both browsers signed out.
      engine.signOut(store.token(previous));
      sessions.delete(visitor.sessionId);
    }
    return store.signedIn(site, engine.beginVisit(visitor.uid, scope(site), visitor.assignment?.memberId), false, visitor);
  }
  function request(site: Site, uid: string, kind: string, evidenceRef?: string) {
    const requestId = randomUUID();
    const waiting = new Set(['identity-and-tenancy', ...(options.privacyDestinations ?? [])]);
    const state: PrivacyRequest['state'] = { requestId, version: 1, state: 'REQUESTED', pendingAcknowledgements: waiting.size };
    requests.set(key(site, uid, requestId), { state, waiting, kind, evidenceRef });
    return state;
  }
  // Trusted service receipt only. A client cannot acknowledge its own erasure.
  function acknowledgePrivacy(site: Site, uid: string, id: string, destination: string, receiptRef: string) {
    store.requireReceipt(site, id, 'acknowledgePrivacy');
    const entry = requests.get(key(site, uid, id));
    check(entry && receiptRef && entry.waiting.delete(destination), 'CONFLICT');
    receipts.set(key(site, uid, id, destination), receiptRef);
    const { state, waiting } = entry;
    state.pendingAcknowledgements = waiting.size;
    state.version++;
    state.state = waiting.size ? 'PROCESSING' : 'COMPLETED';
    if (!waiting.size) state.resultRef = receiptRef;
  }
  const handlers = {
    resolveGuestContacts({ contacts }, c) {
      store.active(c);
      const host = key(c, c.authority.principal);
      check(new Set(contacts.map(t => t.rowRef)).size === contacts.length, 'INVALID_INPUT');
      const seen = new Set<string>();
      return { rows: contacts.map(item => {
        const contact = 'email' in item ? item.email.toLowerCase() : item.phone;
        const ref = key(c, host, digest(contact));
        const { rowRef } = item;
        if (seen.has(ref)) return { rowRef, issue: 'DUPLICATE' };
        seen.add(ref);
        const match = guests.get(ref);
        if (match && match.expiresAt > clock()) return { rowRef, guestId: match.guestId };
        const guestId = randomUUID();
        const maskedLabel = 'email' in item ? contact[0] + '***@***' : '***' + contact.slice(-2);
        guests.set(ref, { guestId, host, contact, maskedLabel, expiresAt: clock() + 86400000 });
        return { rowRef, guestId };
      }) };
    },
    listRecentGuests(query, c) {
      store.active(c);
      const host = key(c, c.authority.principal);
      const { items, ...cursor } = page([...guests.values()].filter(g => g.host === host && clock() < g.expiresAt), query);
      return { guests: items.map(({ guestId, maskedLabel }) => ({ guestId, maskedLabel })), ...cursor };
    },
    issueVisitorHandoff({ id, expectedVersion }, c) {
      const s = active(c);
      check(id === s.sessionId && s.invitationId);
      version(s, expectedVersion);
      const proof = randomBytes(32).toString('base64url');
      const expiresAt = Math.min(clock() + 60000, s.visit?.until ?? engine.inspect(store.token(s)).expiresAt);
      const previous = handoffs.get(id);
      if (previous) proofs.delete(previous);
      const token = digest(proof);
      issued.add(token);
      const ref = key(c, s.invitationId, token);
      handoffs.set(id, ref);
      proofs.set(ref, { tenant: c.tenant, campus: c.campus, uid: s.uid, invitationId: s.invitationId, assignment: s.visit?.assignment, expiresAt, sessionId: id });
      return { invitationId: s.invitationId, proof, expiresAt: iso(expiresAt), version: ++s.version };
    },
    getConsentChoices(query, c) {
      store.active(c);
      const { items, ...cursor } = page(notices.filter(n => same(n, c)), query);
      return { choices: items.map(({ purposeId, title, text, noticeVersion }) => {
        const last = choices.get(key(c, c.authority.principal, purposeId));
        const decision = last?.noticeVersion === noticeVersion ? last.decision : 'UNANSWERED';
        return { purposeId, title, text, noticeVersion, decision, version: last?.version ?? 0,
          ...(last && decision !== 'UNANSWERED' ? { recordedAt: last.recordedAt } : {}) };
      }), ...cursor };
    },
    setConsentChoice({ id, expectedVersion, noticeVersion, decision }, c) {
      store.active(c);
      const subject = c.authority.principal;
      const k = key(c, subject, id);
      check(notices.some(n => same(c, n) && n.purposeId === id && n.noticeVersion === noticeVersion), 'VERSION_CONFLICT');
      const last = choices.get(k);
      check(expectedVersion === (last?.version ?? 0), 'VERSION_CONFLICT');
      // A revised notice is unanswered even if a previous version was accepted.
      check(decision !== 'WITHDRAWN' || (last?.decision === 'ACCEPTED' && last.noticeVersion === noticeVersion), 'CONFLICT');
      const next = { purposeId: id, noticeVersion, decision, recordedAt: iso(clock()), version: expectedVersion + 1 };
      history.set(key(c, subject, id, String(next.version)), next);
      choices.set(k, next);
      if (decision === 'WITHDRAWN') request(c, subject, 'WITHDRAWAL', id);
      return next;
    },
    requestIdentityPrivacy({ request: action }, c) {
      store.active(c);
      return request(c, c.authority.principal, action.kind, action.kind === 'CORRECTION' ? action.evidenceRef : undefined);
    },
    getIdentityPrivacy({ id }, c) {
      store.active(c);
      const entry = requests.get(key(c, c.authority.principal, id));
      check(entry);
      return entry.state;
    },
  } satisfies Partial<Handlers<typeof domain>>;
  return { handlers, exchange, acknowledgePrivacy };
}
