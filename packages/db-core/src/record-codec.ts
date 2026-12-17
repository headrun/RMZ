import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes } from 'node:crypto';
import type { Authority } from '@rmz/contracts/core';

// Additional discriminator for an already leased client. Keep session IDs and
// permission arrays out of SQL parameters and out of durable record identities.
export function authorityFingerprint(actor: Authority) {
  return createHash('sha256').update(JSON.stringify(actor)).digest('hex');
}

type Part = string | number;

function invalid(): never {
  throw new Error('Invalid repository value');
}

// All containers use explicit tags, including ordinary arrays and objects. A
// domain object's keys cannot be confused with a decoder instruction. Inspect
// descriptors, never invoke a domain getter, setter, toJSON or constructor.
function pack(value: unknown, parents: Set<object>): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (value === undefined) return ['undefined'];
  if (typeof value === 'bigint') return ['bigint', String(value)];
  if (typeof value === 'number') {
    if (Object.is(value, -0)) return ['negative-zero'];
    if (Number.isFinite(value)) return value;
    return invalid();
  }
  if (typeof value !== 'object' || parents.has(value)) return invalid();
  parents.add(value);
  const nested = (child: unknown) => pack(child, parents);
  try {
    const proto = Object.getPrototypeOf(value);
    if (Buffer.isBuffer(value) && proto === Buffer.prototype) return ['buffer', Buffer.prototype.toString.call(value, 'base64')];
    const keys = Reflect.ownKeys(value);
    if (proto === Date.prototype && !keys.length) return ['date', Date.prototype.toISOString.call(value)];
    if (value instanceof Map && proto === Map.prototype && !keys.length) {
      return ['map', Array.from(value, ([k, v]) => [nested(k), nested(v)])];
    }
    if (value instanceof Set && proto === Set.prototype && !keys.length) return ['set', Array.from(value, nested)];
    const field = (name: PropertyKey) => {
      const descriptor = Object.getOwnPropertyDescriptor(value, name);
      if (!descriptor?.enumerable || !('value' in descriptor)) return invalid();
      return nested(descriptor.value);
    };
    if (Array.isArray(value) && proto === Array.prototype) {
      if (keys.length !== value.length + 1) return invalid();
      return ['array', Array.from({ length: value.length }, (_, i) => field(i))];
    }
    if (proto !== Object.prototype && proto !== null) return invalid();
    return [proto === null ? 'dict' : 'object', keys.map(key => {
      if (typeof key !== 'string') return invalid();
      return [key, field(key)];
    })];
  } finally {
    parents.delete(value);
  }
}

function unpack(node: unknown): unknown {
  if (node === null || ['number', 'boolean', 'string'].includes(typeof node)) return node;
  if (!Array.isArray(node)) return invalid();
  const [tag, body] = node;
  switch (tag) {
    case 'undefined': return undefined;
    case 'negative-zero': return -0;
    case 'bigint': return BigInt(body);
    case 'buffer': return Buffer.from(body, 'base64');
    case 'date': return new Date(body);
    case 'array': return body.map(unpack);
    case 'set': return new Set(body.map(unpack));
    case 'map': return new Map(body.map(([k, v]: unknown[]) => [unpack(k), unpack(v)]));
    case 'object':
    case 'dict': {
      const value = Object.fromEntries(body.map(([key, v]: [string, unknown]) => [key, unpack(v)]));
      return tag === 'dict' ? Object.setPrototypeOf(value, null) : value;
    }
    default: return invalid();
  }
}

export function encode(value: unknown): Buffer {
  return Buffer.from(JSON.stringify([1, pack(value, new Set())]));
}

export function decode(bytes: Buffer): unknown {
  try {
    const [version, node] = JSON.parse(bytes.toString('utf8'));
    if (version !== 1) return invalid();
    const result = unpack(node);
    // Reject ambiguous or lossy representations, duplicate fields and unknown shapes.
    if (!encode(result).equals(bytes)) return invalid();
    return result;
  } catch {
    return invalid();
  }
}

// Separate HKDF labels keep exported domain secrets, opaque row IDs, row
// ciphertext and sealed application values independent even for equal purposes.
export function scopedCodec(root: Buffer, scope: readonly string[]) {
  const salt = Buffer.from('rmz/records/v1');
  const context = (parts: Part[]) => Buffer.from(JSON.stringify([1, ...scope, ...parts]));
  let live = true;
  function derive(label: string, purpose: string) {
    if (!live || typeof purpose !== 'string' || !purpose.length) return invalid();
    return Buffer.from(hkdfSync('sha256', root, salt, context([label, purpose]), 32));
  }
  const hashKey = derive('index', 'row');
  const rowKey = derive('cipher', 'row');
  function encrypt(key: Buffer, parts: Part[], value: Buffer) {
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, nonce);
    cipher.setAAD(context(parts));
    const data = Buffer.concat([cipher.update(value), cipher.final()]);
    return Buffer.concat([Buffer.from([1]), nonce, cipher.getAuthTag(), data]);
  }
  function decrypt(key: Buffer, parts: Part[], data: Buffer) {
    if (data.length <= 29 || data[0] !== 1) return invalid();
    const cipher = createDecipheriv('aes-256-gcm', key, data.subarray(1, 13));
    cipher.setAAD(context(parts));
    cipher.setAuthTag(data.subarray(13, 29));
    try {
      return Buffer.concat([cipher.update(data.subarray(29)), cipher.final()]);
    } catch {
      return invalid();
    }
  }
  return {
    secret: (purpose: string) => derive('secret', purpose),
    seal(purpose: string, value: unknown) {
      const key = derive('seal', purpose);
      try { return encrypt(key, ['sealed', purpose], encode(value)).toString('base64url'); }
      finally { key.fill(0); }
    },
    open<T>(purpose: string, encoded: string): T {
      const key = derive('seal', purpose);
      try {
        if (typeof encoded !== 'string') return invalid();
        const bytes = Buffer.from(encoded, 'base64url');
        if (bytes.toString('base64url') !== encoded) return invalid();
        return decode(decrypt(key, ['sealed', purpose], bytes)) as T;
      } finally { key.fill(0); }
    },
    identity(name: string, kind: string, key: unknown) {
      return createHmac('sha256', hashKey).update(encode([name, kind, key])).digest('hex');
    },
    encrypt: (parts: Part[], data: Buffer) => encrypt(rowKey, ['record', ...parts], data),
    decrypt: (parts: Part[], data: Buffer) => decrypt(rowKey, ['record', ...parts], data),
    close() {
      live = false;
      hashKey.fill(0);
      rowKey.fill(0);
    },
  };
}
