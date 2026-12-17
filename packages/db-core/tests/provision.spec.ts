import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { domains } from '@rmz/contracts';
import { freshInstall, type ProvisionIdentity } from '../src/provision.ts';

const read = (path: string) => readFileSync(new URL('../../../' + path, import.meta.url), 'utf8');
const direct = freshInstall({ mode: 'direct' });
const managed = freshInstall({ mode: 'iam', project: 'synthetic-project' });

describe('offline fresh installation', () => {
  it('follows the deployment matrix exactly, with distinct role pairs and disabled access during installation', () => {
    const matrix = JSON.parse(read('specs/platform/platform.json'));
    const databases = direct.flatMap(p => p.databases);
    expect(databases.map(t => ({ name: t.service, database: t.database, primary: t.primary }))).toEqual(matrix.services);
    expect(databases.map(t => t.service).sort()).toEqual(domains.map(d => d.name).sort());
    expect(new Set(databases.flatMap(t => [t.owner, t.runtime])).size).toBe(26);
    expect(direct.map(p => p.databases.length)).toEqual([5, 8]);
    for (const group of direct) {
      for (const t of group.databases) {
        expect(t.login).toBe(t.runtime);
        expect(group.bootstrap).toContain('CREATE ROLE ' + t.runtime + ' NOLOGIN');
        expect(group.bootstrap).toContain('CREATE ROLE ' + t.owner + ' NOLOGIN');
        expect(group.bootstrap).toContain('REVOKE ALL ON DATABASE ' + t.database + ' FROM PUBLIC');
        expect(t.install).not.toContain('GRANT CONNECT ON DATABASE');
        expect(group.activate).toContain('ALTER ROLE ' + t.runtime + ' LOGIN');
        expect(group.activate).toContain('GRANT CONNECT ON DATABASE ' + t.database + ' TO ' + t.runtime);
      }
    }
  });

  it('maps the exact IAM session login into the registry and applies grants only to the private app role', () => {
    for (const cluster of managed) {
      expect(cluster.activate).not.toContain('ALTER ROLE');
      for (const t of cluster.databases) {
        const login = 'run-mum-' + t.service + '@synthetic-project.iam';
        expect(t.login).toBe(login);
        expect(t.runtime).toBe('app_' + t.database);
        expect(t.install).toContain(`INSERT INTO rmz_repository_roles(role_name, service_id) VALUES ('${login}', '${t.service}')`);
        expect(t.install).not.toContain(' TO ' + login);
        expect(t.install).not.toMatch(/\brmz_runtime\b/);
        const original = t.sources.find(s => s.path.endsWith('/003.sql'));
        if (original) {
          // Include generated policy SQL and the finance REVOKE, preserving every other byte.
          expect(t.install).toContain(read(original.path).replace(/\brmz_runtime\b/g, t.runtime));
        } else expect(['access-and-safety', 'visitors-and-parcels']).toContain(t.service);
      }
    }
    const finance = managed[1].databases.find(t => t.service === 'payments-and-finance')!;
    const grant = finance.install.indexOf('GRANT SELECT, INSERT, UPDATE, DELETE ON rmz_records');
    expect(grant).toBeGreaterThan(0);
    expect(finance.install.indexOf('REVOKE DELETE ON rmz_records FROM ' + finance.runtime)).toBeGreaterThan(grant);
  });

  it('binds activation to the exact ordered install and records the immutable source fingerprints', () => {
    expect(freshInstall({ mode: 'direct' })).toEqual(direct);
    const digest = (input: string) => createHash('sha256').update(input).digest('hex');
    for (const cluster of direct) {
      for (const t of cluster.databases) {
        const versions = t.sources.map(f => f.path.split('/').at(-1));
        expect(versions).toEqual(['000.sql', '001.sql', '002.sql', '003.sql'].slice(0, versions.length));
        for (const source of t.sources) expect(source.sha256).toBe(digest(read(source.path)));
        expect(t.schemaSha256).toBe(digest(t.install.split('\nCOMMENT ON DATABASE ')[0]));
        expect(cluster.activate).toContain('rmz-install-' + t.schemaSha256);
        expect(managed.find(c => c.primary === t.primary)?.activate).not.toContain(t.schemaSha256);
      }
    }
  });

  it('rejects unspecified auth, SQL fragments, malformed project names and identifier truncation', () => {
    for (const bad of [null, {}, { mode: 'unknown' }, { mode: 'iam' }, ...[
      1, "evil'; GRANT ALL", 'project.invalid', 'test-1-', 'a'.repeat(30),
    ].map(project => ({ mode: 'iam', project }))]) {
      expect(() => freshInstall(bad as ProvisionIdentity)).toThrow();
    }
  });
});
