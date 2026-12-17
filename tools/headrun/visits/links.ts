import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { PilotAuthOptions, PilotSession } from '../auth/store.ts';
import type { CampusSession } from '../runtime/types.ts';
import type { GuestLinkAssignment, GuestSessionReader } from './binding.ts';
import { guestProof, guestRequest } from './guest-client.ts';
import { guestStore } from './guest-store.ts';
import { ifEligible } from './proof.ts';

type Routes = { Params: { portal: string; '*': string } };
type Options = Pick<PilotAuthOptions, 'pool' | 'secret'> & {
  origin: string;
  campus: { guestLinks?: {
    bindReader?(reader: GuestSessionReader): void;
    prepare(session: CampusSession, grant: string, input: z.output<typeof guestRequest>): Promise<GuestLinkAssignment | undefined>;
    validate(link: GuestLinkAssignment): Promise<boolean>;
  } };
  authorize(req: FastifyRequest<Routes>): Promise<{ session: PilotSession; grant: string } | undefined>;
};
const redeemRequest = z.strictObject({ proof: guestProof });
const reject = (reply: FastifyReply, status = 403) => reply.code(status).send({ ok: false });
const endpoint = { bodyLimit: 512 } as const;

// This public document never looks up an invitation. Link-preview crawlers
// and browser prefetches cannot exchange a proof by visiting it.
const landing = `<!doctype html>
<html lang="en-IN"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer"><meta name="robots" content="noindex,nofollow,noarchive">
<title>Guest invitation · RMZ Campus</title>
<script src="/_entry/guest.js"></script>
<link rel="stylesheet" href="/_entry/style.css"></head>
<body><main class="entry"><header class="campus"><strong class="brand">RMZ</strong></header>
<form autocomplete="off" method="post">
<h1>Your campus invitation</h1>
<p id="intro">Open your guest pass on this device during your visit. No sign-up is needed.</p>
<button class="primary" disabled type="button">Open my visit</button>
<p role="status" id="status"></p><p role="alert" id="error"></p>
<noscript>Enable JavaScript and open the original invitation again.</noscript>
<div class="pilot"><div><strong>Headrun pilot</strong>
<p>This private link works once. Keep it to yourself. A secure cookie keeps your visit open on this browser.</p>
<p>Pilot passes cannot open a physical gate.</p></div></div>
<p><a href="/visitor" hidden>Continue an open visit</a></p>
</form></main></body></html>`;

const script = String.raw`(() => {
  let proof = location.hash.slice(1);
  history.replaceState(null, '', '/invitation');
  addEventListener('pagehide', () => { proof = ''; }, { once: true });
  addEventListener('DOMContentLoaded', () => {
    const button = document.querySelector('button');
    const status = document.getElementById('status');
    const error = document.getElementById('error');
    const resume = document.querySelector('a');
    function unavailable() {
      error.textContent = 'Open the original link during your visit. If it has expired or been used, ask your host for a new link.';
      resume.hidden = false;
    }
    if (!/^[A-Za-z0-9_-]{123}$/.test(proof)) return unavailable();
    button.disabled = false;
    button.addEventListener('click', async () => {
      button.disabled = true;
      if (!proof) return unavailable();
      status.textContent = 'Checking your invitation…';
      const body = JSON.stringify({ proof });
      proof = '';
      try {
        const result = await fetch('/_pilot/visitor/redeem', {
          method: 'POST', mode: 'same-origin', credentials: 'same-origin', cache: 'no-store',
          redirect: 'error', referrerPolicy: 'no-referrer', headers: { 'content-type': 'application/json' },
          body, signal: AbortSignal.timeout(15000),
        });
        if (result.status === 409) {
          error.textContent = 'Another campus session is open. Sign out first or open the original link in a private browser window.';
          resume.href = '/';
          resume.textContent = 'Go to my current session';
          resume.hidden = false;
        } else if (result.status === 200 && (await result.json()).ok === true) {
          location.replace('/visitor');
        } else unavailable();
      } catch {
        error.textContent = 'We could not confirm your visit. Check your connection and continue an open visit, or reopen the original invitation.';
        resume.hidden = false;
      } finally { status.textContent = ''; }
    }, { once: true });
  }, { once: true });
})();`;

export function registerGuestLinks(app: FastifyInstance, options: Options) {
  const { origin, campus, authorize } = options;
  const secure = origin.startsWith('https:');
  const prefix = secure ? '__Host-rmz-' : 'rmz-local-';
  const store = guestStore(options, origin);
  campus.guestLinks?.bindReader?.(store.reader);
  const valid = (request: FastifyRequest) => !request.url.includes('?') && request.headers.origin === origin &&
    (!request.headers['sec-fetch-site'] || request.headers['sec-fetch-site'] === 'same-origin') &&
    request.headers['content-type']?.split(';')[0].trim().toLowerCase() === 'application/json';
  app.get('/invitation', (request, reply) => request.url.includes('?') ? reject(reply, 400) :
    reply.type('text/html; charset=utf-8').send(landing));
  app.get('/_entry/guest.js', (_request, reply) => reply.type('text/javascript; charset=utf-8').send(script));
  app.post<Routes>('/_pilot/:portal/guest-link', endpoint, async (request, reply) => {
    const { guestLinks } = campus;
    if (!guestLinks || !valid(request) || request.params.portal !== 'customer') return reject(reply);
    const input = guestRequest.safeParse(request.body);
    if (!input.success) return reject(reply, 400);
    const authorized = await authorize(request);
    if (!authorized) return reject(reply, 401);
    const { session, grant } = authorized;
    if (session.portal !== 'customer' || session.role !== 'employee' || session.evaluator || session.staff ||
      session.guestLink || !z.uuid().safeParse(session.principal).success) return reject(reply);
    const link = await ifEligible(() => guestLinks.prepare(session, grant, input.data));
    if (!link || link.hostId !== session.principal || link.grantId !== grant ||
      link.visitId !== input.data.id || link.memberId !== input.data.memberId) return reject(reply);
    const issued = await store.issue(link);
    return issued ? reply.send(issued) : reject(reply);
  });
  app.post('/_pilot/visitor/redeem', endpoint, async (request, reply) => {
    const { guestLinks } = campus;
    if (!guestLinks || !valid(request)) return reject(reply);
    const input = redeemRequest.safeParse(request.body);
    if (!input.success) return reject(reply);
    const cookies = request.headers.cookie?.split(';').map(item => item.trim())
      .filter(item => item.startsWith(prefix + 'session-')) ?? [];
    const visitor = prefix + 'session-visitor=';
    if (cookies.length && (cookies.length !== 1 || !cookies[0].startsWith(visitor) ||
      !await store.stale(cookies[0].slice(visitor.length)))) {
      return reject(reply, 409);
    }
    const credential = await ifEligible(() => store.redeem(input.data.proof, link => guestLinks.validate(link)));
    if (!credential) return reject(reply);
    return reply.header('set-cookie', prefix + 'session-visitor=' + credential +
      '; Path=/; HttpOnly; SameSite=Strict; Max-Age=28800' + (secure ? '; Secure' : '')).send({ ok: true });
  });
}
