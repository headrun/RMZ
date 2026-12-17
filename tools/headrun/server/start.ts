import { createHmac } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { loadSite } from '../assets/index.ts';
import { createCampusRuntime } from '../runtime/index.ts';
import { pilotPools } from '../database/pools.ts';
import { createOtpSender } from '../edge/sender.ts';
import { staffDirectory } from '../staff/index.ts';
import { pilotAccess } from './access.ts';
import { createHost, portals } from './host.ts';

function required(value: string | undefined) {
  if (!value) throw Error('Missing environment setting');
  return value;
}

async function start() {
  const db = pilotPools(JSON.parse(required(process.env.HEADRUN_DATABASE_CONFIG)));
  const settings = JSON.parse(required(process.env.HEADRUN_CREDENTIALS));
  const { memberDomain, staffEnabled, firstAdministrator } = pilotAccess(process.env, settings.email);
  const firstAdministratorEmail = firstAdministrator?.workEmail;
  const binary = (key: string) => {
    if (!/^[0-9a-f]{64}$/.test(settings[key])) throw Error('Invalid pilot key');
    return Buffer.from(settings[key], 'hex');
  };
  const base = process.cwd();
  const site = await loadSite(base, Object.keys(portals));
  const domainKey = binary('master');
  let host: ReturnType<typeof createHost> | undefined;
  const campus = await createCampusRuntime({
    admin: { totpSecret: binary('totp'), passwordVerifier: { salt: binary('salt'), digest: binary('digest') } },
    memberDomain, firstAdministrator,
    staffDirectory: staffEnabled ? (directory, signal) => staffDirectory(db.auth, directory, signal) : undefined,
    pool: db.pool,
    key: service => createHmac('sha256', domainKey).update('rmz-pilot-domain-v1/' + service).digest(),
    bindDuty: (session, grantId, signal) => host ? host.auth.bindDuty(session, grantId, signal) : Promise.resolve(false),
    current: (session, signal) => host ? host.auth.currentBySessionId(session.sessionId, signal, session) : Promise.resolve(false),
  });
  host = createHost({
    auth: { pool: db.auth, secret: settings.session, email: settings.email,
      memberDomain, staffEnabled, firstAdministratorEmail,
      sendCode: createOtpSender({ secret: settings.relay, email: settings.email,
        companyDomain: memberDomain, staffEnabled, firstAdministratorEmail }) },
    campus, site, edgeSecret: settings.edge,
    loginScript: await readFile(join(base, 'entry/login.js')),
    campusPhoto: await readFile(join(base, 'entry/campus.jpg')),
  });
  const { app } = host;
  app.addHook('onClose', async () => {
    try { await campus.close(); } finally { await db.close(); }
  });
  process.once('SIGTERM', () => { void app.close(); });
  await app.listen({ host: '0.0.0.0', port: Number(process.env.PORT || 8080) });
  console.log('Headrun portal service ready');
}
start().catch(() => {
  console.error('Portal startup failed. Check the application bundle, service role and database installation.');
  process.exit(1);
});
