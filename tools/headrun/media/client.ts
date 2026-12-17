import { authority, type Authority } from '@rmz/contracts';
import { ApiError } from '../../../packages/api-clients/src/index.ts';
import { parseContext } from '../client/context.ts';
import {
  image, maxEdge, maxPhotoBytes, photoPortal, photoTarget, pngPrefix, read, upload, uploaded, type PhotoTarget,
} from './contracts.ts';

export { isRepairPhoto, type PhotoTarget } from './contracts.ts';
const denied = () => new ApiError('FORBIDDEN', 'photo');
const invalid = () => new ApiError('INVALID_INPUT', 'photo');

// Opening a file dialog needs the original user gesture. The input never
// persists in the page or carries over to the next operator.
function pick(signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<File | null>((resolve, reject) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'image/jpeg,image/png';
    const done = () => {
      signal.removeEventListener('abort', done);
      const file = input.files?.item(0) ?? null;
      input.value = '';
      input.onchange = input.oncancel = null;
      if (signal.aborted) reject(denied());
      else resolve(file);
    };
    signal.addEventListener('abort', done, { once: true });
    input.onchange = input.oncancel = done;
    try { input.click(); }
    catch { done(); }
  });
}

async function raster(file: File, signal: AbortSignal) {
  if (!['image/jpeg', 'image/png'].includes(file.type) || file.size <= 0 || file.size > 8 * 1024 * 1024) throw invalid();
  const bitmap = await createImageBitmap(file);
  const canvas = document.createElement('canvas');
  try {
    signal.throwIfAborted();
    const context = canvas.getContext('2d', { alpha: false });
    if (!context || !bitmap.width || !bitmap.height) throw invalid();
    // Original filenames, metadata, opaque bytes and URLs never leave this device.
    for (const edge of [maxEdge, 768, 512]) {
      const scale = Math.min(1, edge / Math.max(bitmap.width, bitmap.height));
      canvas.width = Math.max(1, Math.round(bitmap.width * scale));
      canvas.height = Math.max(1, Math.round(bitmap.height * scale));
      context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      const uri = canvas.toDataURL('image/png');
      if (!uri.startsWith(pngPrefix)) throw invalid();
      if (uri.length - pngPrefix.length <= Math.floor(maxPhotoBytes / 3) * 4) return uri;
    }
    throw invalid();
  } finally {
    bitmap.close();
    canvas.width = canvas.height = 0;
  }
}

async function submit(candidate: Authority, path: 'upload' | 'read', body: unknown, caller: AbortSignal) {
  const actor = authority.parse(candidate);
  const portal = photoPortal(actor);
  if (!portal) throw denied();
  const signal = AbortSignal.any([caller, AbortSignal.timeout(20_000)]);
  signal.throwIfAborted();
  const base = '/_pilot/' + portal;
  const options: RequestInit = {
    credentials: 'same-origin', mode: 'same-origin', redirect: 'error', cache: 'no-store',
    referrerPolicy: 'no-referrer', signal,
  };
  const session = { 'x-rmz-session-id': actor.sessionId };
  const response = await fetch(base + '/context', { ...options, headers: session });
  const csrf = response.headers.get('x-csrf-token');
  if (response.status !== 200 || response.redirected || !csrf || !/^[\w-]{43}$/.test(csrf)) throw denied();
  const current = parseContext(portal, await response.json());
  if (!current.authorities.some(item => JSON.stringify(item) === JSON.stringify(actor))) throw denied();
  signal.throwIfAborted();
  const result = await fetch(base + '/media/' + path, {
    ...options, method: 'POST', body: JSON.stringify(body),
    headers: { ...session, 'x-rmz-grant-id': actor.grantId, 'x-csrf-token': csrf,
      'x-tenant-id': actor.tenant, 'x-campus-id': actor.campus, 'content-type': 'application/json' },
  });
  if (result.status === 429) throw new ApiError('RATE_LIMITED', 'photo');
  if (result.status !== 200 || result.redirected ||
    !/^application\/json(?:\s*;|$)/i.test(result.headers.get('content-type') ?? '')) throw denied();
  const value: unknown = await result.json();
  signal.throwIfAborted();
  return value;
}

export async function chooseRepairPhoto(actor: Authority, target: PhotoTarget, signal: AbortSignal) {
  if (!photoPortal(actor) || !photoTarget.safeParse(target).success ||
    ('requestId' in target) !== (actor.role === 'facilities')) throw denied();
  const file = await pick(signal);
  if (!file) return null;
  const uri = await raster(file, signal);
  const body = upload.parse({ target, png: uri.slice(pngPrefix.length) });
  const { reference } = uploaded.parse(await submit(actor, 'upload', body, signal));
  signal.throwIfAborted();
  return { reference, uri };
}

export async function readRepairPhoto(actor: Authority, requestId: string, reference: string, signal: AbortSignal) {
  const body = read.parse({ requestId, reference });
  const { png } = image.parse(await submit(actor, 'read', body, signal));
  signal.throwIfAborted();
  return pngPrefix + png;
}
