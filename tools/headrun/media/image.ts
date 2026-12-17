import { promisify } from 'node:util';
import { crc32, inflate } from 'node:zlib';
import { PNG } from 'pngjs';
import { maxEdge, maxPhotoBytes } from './contracts.ts';

const expand = promisify(inflate);
const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

// Only a single non-interlaced, 8-bit RGB(A) raster. Check dimensions,
// lengths and checksums before letting the decoder allocate from a header.
// Discard ancillary chunks, including EXIF and compressed text, unparsed.
function raster(bytes: Buffer) {
  if (!bytes.subarray(0, 8).equals(signature)) return;
  const chunks: Buffer[] = [signature];
  const compressed: Buffer[] = [];
  let inflatedSize = 0, stride = 0;
  for (let offset = 8, count = 0; offset + 12 <= bytes.length && ++count <= 512;) {
    const length = bytes.readUInt32BE(offset);
    const end = offset + 8 + length;
    if (end + 4 > bytes.length || crc32(bytes.subarray(offset + 4, end)) !== bytes.readUInt32BE(end)) return;
    const type = bytes.toString('latin1', offset + 4, offset + 8);
    const data = bytes.subarray(offset + 8, end);
    const chunk = bytes.subarray(offset, end + 4);
    offset = end + 4;
    if (count === 1) {
      if (type !== 'IHDR' || length !== 13 || data[8] !== 8 || ![2, 6].includes(data[9]) ||
        data[10] || data[11] || data[12]) return;
      const width = data.readUInt32BE(0);
      const height = data.readUInt32BE(4);
      if (!width || !height || width > maxEdge || height > maxEdge) return;
      stride = 1 + width * (data[9] === 2 ? 3 : 4);
      inflatedSize = height * stride;
      chunks.push(chunk);
    } else if (type === 'IDAT') {
      compressed.push(data);
      chunks.push(chunk);
    } else if (type === 'IEND') {
      if (length || offset !== bytes.length || !compressed.length) return;
      return { png: Buffer.concat([...chunks, chunk]), stream: Buffer.concat(compressed), inflatedSize, stride };
    } else if (!/^[a-z][A-Za-z]{3}$/.test(type) || ['acTL', 'fcTL', 'fdAT', 'tRNS'].includes(type)) return;
  }
}

export async function cleanPhoto(base64: string) {
  try {
    const bytes = Buffer.from(base64, 'base64');
    if (bytes.length > maxPhotoBytes || bytes.toString('base64') !== base64) return;
    const input = raster(bytes);
    if (!input) return;
    // Some decoders stop after the expected pixels. Reject extra inflated
    // data as well as truncated streams without allocating unbounded output.
    const raw = await expand(input.stream, { maxOutputLength: input.inflatedSize });
    if (raw.byteLength !== input.inflatedSize) return;
    for (let row = 0; row < raw.length; row += input.stride) if (raw[row] > 4) return;
    const parsed = await new Promise<PNG>((resolve, reject) => {
      new PNG({ checkCRC: true }).parse(input.png, (error, result) => error ? reject(error) : resolve(result));
    });
    const output = new PNG({ width: parsed.width, height: parsed.height, colorType: 2, deflateLevel: 6 });
    output.data = parsed.data;
    const result = await new Promise<Buffer>((resolve, reject) => {
      const chunks: Buffer[] = [];
      output.on('data', data => chunks.push(data)).once('error', reject)
        .once('end', () => resolve(Buffer.concat(chunks))).pack();
    });
    if (result.byteLength <= maxPhotoBytes) return result;
  } catch { /* Malformed uploads are indistinguishable to the sender. */ }
}
