import { domains } from '@rmz/contracts';

export type ServiceName = (typeof domains)[number]['name'];
export type PilotService = ServiceName | 'pilot_auth';
export type PilotConfig = { host: string; port: number; passwords: Record<string, string> };
export type InstallConfig = PilotConfig & { adminPassword: string };

export const pilotHost = '/cloudsql/rmz-headrun-pilot:asia-south1:rmz-eval-pg';
export const targets = [
  ...domains.map(({ name }) => {
    const database = name.replaceAll('-', '_');
    return { service: name, database, owner: 'owner_' + database, runtime: 'app_' + database };
  }),
  { service: 'pilot_auth' as const, database: 'pilot_auth', owner: 'owner_pilot_auth', runtime: 'rmz_pilot_runtime' },
];

export const pilotRoles: readonly string[] = Object.freeze(targets.map(t => t.runtime));

// Only the in-process, socket-only fixture can register a local target. A target
// supplied in JSON can never add itself to this set or redirect pg via a URL.
export const scratchSockets = new Set<string>();

export function validated(input: PilotConfig): PilotConfig {
  if (!input || (input.host !== pilotHost && !scratchSockets.has(input.host)) || input.port !== 5432) {
    throw new Error('Expected the dedicated Headrun pilot socket');
  }
  const passwords = { ...input.passwords };
  if (Object.keys(passwords).length !== pilotRoles.length || new Set(Object.values(passwords)).size !== pilotRoles.length ||
      pilotRoles.some(role => typeof passwords[role] !== 'string' || !/^[a-zA-Z0-9_-]{43,128}$/.test(passwords[role]))) {
    throw new Error('Expected separate random pilot runtime credentials');
  }
  return { host: input.host, port: input.port, passwords };
}

export function connection({ host, port }: Pick<PilotConfig, 'host' | 'port'>, user: string, database: string, password: string) {
  // Cloud Run supplies a mounted Cloud SQL Auth Proxy socket. No TCP fallback.
  return {
    host, port, user, database, password, ssl: false, connectionTimeoutMillis: 10_000,
    options: '-c row_security=on -c search_path=public,pg_temp', application_name: 'headrun-pilot',
    statement_timeout: 15_000, idle_in_transaction_session_timeout: 30_000,
  };
}
