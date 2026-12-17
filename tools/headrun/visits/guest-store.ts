import { createHmac, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { withScope } from '../../../packages/db-core/src/index.ts';
import { cookieRouter } from '../auth/routing.ts';
import type { PilotAuthOptions, PilotSession } from '../auth/store.ts';
import { iso, site } from '../options/operations/site.ts';
import { guestAssignment, guestEpoch, type GuestLinkAssignment, type GuestSessionReader } from './binding.ts';
import { privacyLink } from './privacy-binding.ts';

type Expected = Pick<PilotSession, 'portal' | 'mfaVerified' | 'expiresAtMs'> &
  Partial<Pick<PilotSession, 'guestLink' | 'principal' | 'staff' | 'evaluator'>>;
type Session = { session_id: string; assignment: unknown; idle_until: Date; expires_at: Date };
const live = 'NOT revoked AND consumed_at IS NOT NULL AND idle_until > clock_timestamp() AND expires_at > clock_timestamp()';

// A guest has no employee account. The same authenticated routing format as
// member logins uses independent keys for invitations and browser sessions.
export function guestStore({ secret, pool }: Pick<PilotAuthOptions, 'pool' | 'secret'>, origin: string) {
  const digest = (purpose: string, ...values: string[]) => createHmac('sha256', secret)
    .update(JSON.stringify(['headrun-guest-v1', origin, site.tenant, site.campus, purpose, ...values])).digest();
  const hash = (purpose: string, ...values: string[]) => digest(purpose, ...values).toString('hex');
  const router = cookieRouter('', portal => portal === 'visitor', (portal, kind) => digest('route', portal, kind));
  const subject = (link: Pick<GuestLinkAssignment, 'visitId' | 'memberId'>) => hash('member', link.visitId, link.memberId);
  function parse(row: unknown) {
    const fixture = privacyLink(pool, origin, row);
    return fixture ? { success: true as const, data: fixture.link } : guestAssignment.safeParse(row);
  }
  const scope = (principal: string) => ({ ...site, principal, role: 'visitor', resource: 'visitor',
    grantId: 'guest-link', grantVersion: 1, sessionId: 'bootstrap', permissions: [] });
  function open(value: string, kind: 'session' | 'challenge') {
    const key = router.open('visitor', kind, value);
    if (!key?.subject.startsWith('member-')) return;
    return { principal: key.subject.slice('member-'.length), verifier: hash(kind, key.subject, key.secret) };
  }

  async function issue(input: GuestLinkAssignment) {
    // Only the private fixture can present the original frozen S05 assignment.
    // HTTP issuance still requires a named host and the standard UUID schema.
    const fixture = privacyLink(pool, origin, input);
    const assignment = fixture && fixture.link === input ? input : guestAssignment.parse(input);
    const principal = subject(assignment);
    const { browser } = router.challenge('visitor', 'member-' + principal);
    const proof = open(browser, 'challenge')!;
    const expiresAt = iso(Math.min(assignment.end, Math.max(Date.now(), assignment.start) + 8 * 3_600_000));
    const issued = await withScope(pool, scope(principal), async db => db.query(`
      INSERT INTO pilot_auth.guest_links (proof_hash, assignment, expires_at)
      SELECT $1, $2::jsonb, $3::timestamptz WHERE $3::timestamptz > clock_timestamp()
      ON CONFLICT (tenant, campus, subject) DO UPDATE
      SET proof_hash = EXCLUDED.proof_hash, assignment = EXCLUDED.assignment, expires_at = EXCLUDED.expires_at,
        session_id = NULL, credential_hash = NULL, idle_until = NULL, revoked = false, consumed_at = NULL
      WHERE (guest_links.assignment->>'memberVersion')::bigint <= ($2::jsonb->>'memberVersion')::bigint
        AND guest_links.assignment->>'hostId' = $2::jsonb->>'hostId'
        AND guest_links.assignment->>'entitlementId' = $2::jsonb->>'entitlementId'`,
    [proof.verifier, assignment, expiresAt]));
    if (issued.rowCount === 1) return { url: origin + '/invitation#' + browser, expiresAt };
  }

  async function redeem(value: string, validate: (link: GuestLinkAssignment) => Promise<boolean>) {
    const proof = open(value, 'challenge');
    if (!proof) return;
    const actor = scope(proof.principal);
    const unspent = 'proof_hash = $1 AND NOT revoked AND consumed_at IS NULL AND expires_at > clock_timestamp()';
    const { rows } = await withScope(pool, actor, db => db.query<{ assignment: unknown }>(
      'SELECT assignment FROM pilot_auth.guest_links WHERE ' + unspent, [proof.verifier]));
    const parsed = parse(rows[0]?.assignment);
    if (!parsed.success || subject(parsed.data) !== proof.principal || parsed.data.start > Date.now() ||
      parsed.data.end <= Date.now() || !await validate(Object.freeze(parsed.data))) return;
    // No host transaction spans the S01/S05 lookup. A single conditional update
    // serializes simultaneous exchanges and rejects superseded proofs.
    const credential = router.session('visitor', 'member-' + proof.principal);
    const session = open(credential, 'session')!;
    const fixture = privacyLink(pool, origin, parsed.data);
    const sessionId = fixture ? await fixture.exchange(async () => {
      const check = await withScope(pool, actor, db => db.query(
        'SELECT 1 FROM pilot_auth.guest_links WHERE ' + unspent + ' AND assignment = $2::jsonb',
        [proof.verifier, parsed.data]));
      return check.rowCount === 1;
    }) : randomUUID();
    if (!sessionId) return;
    const taken = await withScope(pool, actor, db => db.query(`
      UPDATE pilot_auth.guest_links SET consumed_at = clock_timestamp(), session_id = $2, credential_hash = $3,
        idle_until = least(expires_at, clock_timestamp() + interval '15 minutes')
      WHERE ${unspent} AND assignment = $4::jsonb`, [proof.verifier, sessionId, session.verifier, parsed.data]));
    if (taken.rowCount === 1) return credential;
  }

  async function current(credential: string, touch: boolean, expected?: string): Promise<PilotSession | null> {
    const key = open(credential, 'session');
    if (!key || (expected !== undefined && !z.uuid().safeParse(expected).success)) return null;
    const fields = 'session_id, assignment, expires_at, idle_until';
    const where = ' WHERE credential_hash=$1 AND ($2::uuid IS NULL OR session_id=$2) AND ' + live;
    const { rows } = await withScope(pool, scope(key.principal), db => db.query<Session>(touch
      ? "UPDATE pilot_auth.guest_links SET idle_until=least(expires_at, clock_timestamp() + interval '15 minutes')" +
        where + ' RETURNING ' + fields
      : 'SELECT ' + fields + ' FROM pilot_auth.guest_links' + where, [key.verifier, expected ?? null]));
    const row = rows[0];
    const link = parse(row?.assignment);
    if (!row || !link.success || subject(link.data) !== key.principal || link.data.start > Date.now() ||
      link.data.end < row.expires_at.getTime() || row.idle_until.getTime() <= Date.now()) return null;
    const session: PilotSession = {
      ...site, portal: 'visitor', role: 'visitor', principal: link.data.guestId, sessionId: row.session_id,
      mfaVerified: false, expiresAt: row.expires_at.toISOString(), expiresAtMs: row.expires_at.getTime(),
      idleUntilMs: row.idle_until.getTime(), portals: Object.freeze(['visitor']),
    };
    Object.defineProperty(session, 'guestLink', { value: Object.freeze(link.data) });
    return Object.freeze(session);
  }

  const reader: GuestSessionReader = async (visitId, memberId) => {
    if (!z.uuid().safeParse(visitId).success || !z.uuid().safeParse(memberId).success) return;
    const principal = subject({ visitId, memberId });
    const { rows } = await withScope(pool, scope(principal), db => db.query<Session>(
      'SELECT session_id, assignment, expires_at FROM pilot_auth.guest_links WHERE ' + live));
    const parsed = parse(rows[0]?.assignment);
    if (rows.length !== 1 || !parsed.success || parsed.data.visitId !== visitId || parsed.data.memberId !== memberId ||
        parsed.data.start > Date.now() || parsed.data.end < rows[0].expires_at.getTime()) return;
    return { assignment: Object.freeze(parsed.data), epoch: guestEpoch(rows[0].session_id) };
  };
  // Only a genuine but expired or replaced *guest* session may be overwritten.
  // A malformed credential, an evaluator or any live session blocks exchange.
  async function stale(credential: string) {
    return !!open(credential, 'session') && !await current(credential, false);
  }

  async function byId(sessionId: string, expected: Expected, signal?: AbortSignal) {
    const parsed = parse(expected.guestLink);
    if (signal?.aborted || !parsed.success || !z.uuid().safeParse(sessionId).success || expected.evaluator ||
        expected.staff || expected.portal !== 'visitor' || expected.principal !== parsed.data.guestId || expected.mfaVerified ||
        parsed.data.start > Date.now() || parsed.data.end < expected.expiresAtMs || expected.expiresAtMs <= Date.now()) {
      return false;
    }
    const { rows } = await withScope(pool, scope(subject(parsed.data)), db => db.query<Session>(
      'SELECT assignment, expires_at FROM pilot_auth.guest_links WHERE session_id = $1 AND ' + live, [sessionId]));
    return !signal?.aborted && rows[0]?.expires_at.getTime() === expected.expiresAtMs &&
      isDeepStrictEqual(rows[0].assignment, parsed.data);
  }

  async function logout(credential: string, expected?: string): Promise<'cleared' | 'conflict'> {
    const key = open(credential, 'session');
    if (expected !== undefined && !z.uuid().safeParse(expected).success) return 'conflict';
    if (!key) return expected ? 'conflict' : 'cleared';
    const result = await withScope(pool, scope(key.principal), db => db.query(`
      UPDATE pilot_auth.guest_links SET revoked=true
      WHERE credential_hash=$1 AND ($2::uuid IS NULL OR session_id=$2)`, [key.verifier, expected ?? null]));
    return expected && result.rowCount !== 1 ? 'conflict' : 'cleared';
  }
  return { issue, redeem, current, reader, stale, byId, logout };
}
