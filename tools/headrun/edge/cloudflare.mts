import { DurableObject } from 'cloudflare:workers';
import { handleRequest } from './worker.ts';
import { isFresh } from './otp.ts';

// One replay window across both relay versions, all recipients and portals.
// Store only random nonces and timestamps. The synchronous insert commits
// before the RPC returns, even if the subsequent email result is unknown.
export class OtpNonces extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS seen (nonce TEXT PRIMARY KEY, issued INTEGER NOT NULL)');
  }

  async claim(nonce: string, issued: number): Promise<boolean> {
    const now = Date.now();
    if (!isFresh(issued, now)) return false;
    const sql = this.ctx.storage.sql;
    sql.exec('DELETE FROM seen WHERE issued < ?', now - 120_000);
    return sql.exec('INSERT OR IGNORE INTO seen (nonce, issued) VALUES (?, ?) RETURNING issued', nonce, issued).toArray().length === 1;
  }
}

export default {
  fetch(request, env) {
    return handleRequest(request, {
      origin: env.ORIGIN_URL,
      originSecret: env.ORIGIN_SECRET,
      relaySecret: env.RELAY_SECRET,
      email: env.TESTER_EMAIL,
      companyDomain: env.COMPANY_DOMAIN,
      staffEnabled: env.STAFF_OTP === 'enabled',
      firstAdministratorEmail: env.FIRST_ADMIN_EMAIL,
      authMaintenance: env.AUTH_MAINTENANCE === 'enabled',
      claim: (nonce, issued) => env.OTP_NONCES.getByName('headrun-pilot').claim(nonce, issued),
      send: env.EMAIL ? message => env.EMAIL.send(message) : undefined,
      cookies: headers => headers.getAll('Set-Cookie'),
    });
  },
} satisfies ExportedHandler<Env & {
  COMPANY_DOMAIN?: string; STAFF_OTP?: string; FIRST_ADMIN_EMAIL?: string; AUTH_MAINTENANCE?: string;
}>;
