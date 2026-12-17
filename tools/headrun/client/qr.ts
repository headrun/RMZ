import jsQR from 'jsqr';

interface Detector {
  new(options: { formats: string[] }): {
    detect(bitmap: ImageBitmap): Promise<{ rawValue: string }[]>;
  };
}

// Matches the issuer in options/operations/access.ts. Only the service can
// verify entitlement, reader scope, expiry and previous use.
const presentation = /^pilot-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const invalid = () => new Error('Present a single pilot pass');

async function readPixels(bitmap: ImageBitmap, signal: AbortSignal, valid: (value: string) => boolean) {
  // Bound both RGBA readback and the decoder's intermediate matrices.
  const scale = Math.min(1, 1536 / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement('canvas');
  const width = canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  const height = canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  try {
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) throw invalid();
    context.fillStyle = 'white';
    context.fillRect(0, 0, width, height);
    context.drawImage(bitmap, 0, 0, width, height);
    const scan = () => {
      const { data } = context.getImageData(0, 0, width, height);
      try {
        return jsQR(data, width, height);
      } finally {
        data.fill(0);
      }
    };

    // jsQR returns only its first match. Remove that symbol alone and
    // reject any second readable code, even an identical or unrelated one.
    const first = scan();
    if (!first || !valid(first.data) || first.binaryData.length !== first.data.length ||
        first.binaryData.some((byte, i) => byte !== first.data.charCodeAt(i))) throw invalid();
    const { topLeftCorner, topRightCorner, bottomRightCorner, bottomLeftCorner } = first.location;
    context.beginPath();
    context.moveTo(topLeftCorner.x, topLeftCorner.y);
    context.lineTo(topRightCorner.x, topRightCorner.y);
    context.lineTo(bottomRightCorner.x, bottomRightCorner.y);
    context.lineTo(bottomLeftCorner.x, bottomLeftCorner.y);
    context.fill();
    // Give a pending lock or handover a chance to cancel between CPU passes.
    await new Promise(resolve => setTimeout(resolve, 0));
    signal.throwIfAborted();
    if (scan()) throw invalid();
    return first.data;
  } finally {
    canvas.width = canvas.height = 0;
  }
}

/** Decode locally. The caller closes its bitmap in finally, including on abort. */
async function decodeOne(bitmap: ImageBitmap, signal: AbortSignal, valid: (value: string) => boolean): Promise<string> {
  signal.throwIfAborted();
  const { width, height } = bitmap;
  if (![width, height].every(side => Number.isSafeInteger(side) && side > 0 && side <= 4096) ||
      width * height > 4096 * 3072) throw invalid();

  const BarcodeDetector = (globalThis as typeof globalThis & { BarcodeDetector?: Detector }).BarcodeDetector;
  if (BarcodeDetector) {
    let results;
    try {
      results = await new BarcodeDetector({ formats: ['qr_code'] }).detect(bitmap);
    } catch {
      // Some browsers expose BarcodeDetector without QR support.
    }
    signal.throwIfAborted();
    if (results !== undefined) {
      const value = Array.isArray(results) && results.length === 1 ? results[0]?.rawValue : undefined;
      if (typeof value !== 'string' || !valid(value)) throw invalid();
      return value;
    }
  }

  try {
    const value = await readPixels(bitmap, signal, valid);
    signal.throwIfAborted();
    return value;
  } catch {
    signal.throwIfAborted();
    throw invalid();
  }
}

export function decodePilotQR(bitmap: ImageBitmap, signal: AbortSignal) {
  return decodeOne(bitmap, signal, value => presentation.test(value));
}

// This is a public location marker. Never return arbitrary QR text to a
// navigation handler or permit this format at a credential reader.
export async function verifyOutletQR(bitmap: ImageBitmap, signal: AbortSignal, expected: string) {
  await decodeOne(bitmap, signal, value => value === expected);
}
