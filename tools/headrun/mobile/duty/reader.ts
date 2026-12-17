import { operations } from '@rmz/contracts';
import { decodePilotQR } from '../../client/qr';

// Ask for one image, only at the user's request. Decode locally, never upload
// the file and never accept a typed credential or a substitute on failure.
function chooseImage(signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<File>((resolve, reject) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'image/png,image/jpeg,image/webp';
    function clear() {
      input.value = '';
      input.onchange = input.oncancel = null;
      signal.removeEventListener('abort', cancel);
    }
    function cancel() {
      clear();
      reject(new Error('Scan cancelled'));
    }
    signal.addEventListener('abort', cancel, { once: true });
    input.oncancel = cancel;
    input.onchange = () => {
      const file = input.files?.[0];
      if (!file || !input.accept.split(',').includes(file.type) || file.size > 8 * 1024 * 1024) return cancel();
      clear();
      resolve(file);
    };
    try { input.click(); } catch { cancel(); }
  });
}

async function readPresentation(readerId: string, signal: AbortSignal) {
  const file = await chooseImage(signal);
  signal.throwIfAborted();
  const bitmap = await createImageBitmap(file);
  try {
    signal.throwIfAborted();
    const presentationRef = await decodePilotQR(bitmap, signal);
    signal.throwIfAborted();
    return operations.validateCampusPass.input.parse({
      readerId, scanId: crypto.randomUUID(), presentationRef,
    });
  } finally {
    bitmap.close();
  }
}

export function pilotReader() {
  const pending = new Set<Promise<unknown>>();
  function scan(readerId: string, signal: AbortSignal) {
    const request = readPresentation(readerId, signal);
    pending.add(request);
    return request.finally(() => pending.delete(request));
  }
  return {
    scan: typeof createImageBitmap === 'function' ? scan : undefined,
    // The controller has already aborted the generation. Await disposal of
    // any decoder bitmap before another operator can use the desk.
    async drain() { await Promise.allSettled(pending); },
  };
}
