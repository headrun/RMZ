import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from 'node:crypto';
import type { Records } from '@rmz/db-core';
import type { DurableContext } from '@rmz/service-runtime';
import type { Limits } from './authority.ts';

const context = 'identity-and-tenancy/factor-limits/v1';
const aad = (subject: string, version: number) => Buffer.from(JSON.stringify([context, subject, version]));

function open(key: Buffer, subject: string, revision: number, sealed: Buffer): Limits {
  const cipher = createDecipheriv('aes-256-gcm', key, sealed.subarray(0, 12));
  cipher.setAuthTag(sealed.subarray(12, 28));
  cipher.setAAD(aad(subject, revision));
  return JSON.parse(Buffer.concat([cipher.update(sealed.subarray(28)), cipher.final()]).toString('utf8'));
}

function seal(key: Buffer, subject: string, revision: number, value: Limits) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(aad(subject, revision));
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
  return Buffer.concat([nonce, cipher.getAuthTag(), encrypted]);
}

// Scope locks are acquired first, followed by at most one account lock. No
// scope may read another scope's challenge, credential, grants or destination.
export async function limitsFor(records: Records, root: Buffer, uid: string, write?: Pick<DurableContext, 'beforeCommit'>) {
  const subject = createHmac('sha256', root).update(context + '/subject\0').update(uid).digest('hex');
  const { client } = records;
  await client.query(`SELECT set_config('app.identity_factor', $1, true),
    pg_advisory_xact_lock(hashtextextended('factor:' || $1, 0))`, [subject]);
  const { rows: [row] } = await client.query<{ revision: string; sealed: Buffer }>(
    'SELECT revision, sealed FROM identity_factor_limits WHERE subject=$1', [subject]);
  const revision = row ? Number(row.revision) : 0;
  const derive = () => Buffer.from(hkdfSync('sha256', root, subject, context + '/ciphertext', 32));
  const key = derive();
  let limits: Limits;
  try {
    limits = row ? open(key, subject, revision, row.sealed) : { lastStep: -1, sends: [], failures: [] };
  } finally { key.fill(0); }

  write?.beforeCommit(async () => {
    const next = revision + 1;
    const key = derive();
    let sealed;
    try { sealed = seal(key, subject, next, limits); } finally { key.fill(0); }
    const result = row
      ? await client.query('UPDATE identity_factor_limits SET sealed=$2,revision=$3 WHERE subject=$1 AND revision=$4',
        [subject, sealed, next, revision])
      : await client.query('INSERT INTO identity_factor_limits (subject,sealed,revision) VALUES ($1,$2,$3)',
        [subject, sealed, next]);
    if (result.rowCount !== 1) throw new Error('Account factor state unavailable');
  });
  return limits;
}
