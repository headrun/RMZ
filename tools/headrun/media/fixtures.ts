import { crc32 } from 'node:zlib';
import { PNG } from 'pngjs';

export function chunk(kind: string, data: Buffer) {
  const result = Buffer.alloc(data.length + 12);
  result.writeUInt32BE(data.length);
  result.write(kind, 4, 'latin1');
  data.copy(result, 8);
  result.writeUInt32BE(crc32(result.subarray(4, -4)), result.length - 4);
  return result;
}

// Tiny solid-colour synthetic evidence, with a metadata marker that must
// never survive a trip through the upload service.
export function picture(red = 64) {
  const image = new PNG({ width: 8, height: 5 });
  for (let offset = 0; offset < image.data.length; offset += 4) {
    image.data.set([red, 40, 12, 255], offset);
  }
  const png = PNG.sync.write(image);
  return Buffer.concat([png.subarray(0, 33), chunk('tEXt', Buffer.from('Author\0synthetic-marker')), png.subarray(33)]);
}
