import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deflateSync } from 'node:zlib';
import { PNG } from 'pngjs';
import { chunk, picture } from './fixtures.ts';
import { cleanPhoto } from './image.ts';

test('ingestion retains only pixels and rejects malformed, oversized, animated and over-inflated images', async () => {
  const png = picture();
  const result = await cleanPhoto(png.toString('base64'));
  assert(result);
  assert(!result.includes('synthetic-marker'));
  assert.deepEqual(PNG.sync.read(result).data, PNG.sync.read(png).data);
  const header = png.subarray(16, 29);
  const frame = (ihdr: Buffer, body: Buffer) =>
    Buffer.concat([png.subarray(0, 8), chunk('IHDR', ihdr), body, chunk('IEND', Buffer.alloc(0))]);
  const large = Buffer.from(header);
  large.writeUInt32BE(4096);
  const bad = Buffer.from(png);
  bad[30] ^= 1;
  const invalidFilter = Buffer.alloc((1 + 8 * 4) * 5);
  invalidFilter[0] = 9;
  for (const bytes of [Buffer.from('<svg/>'), png.subarray(0, -1), bad, Buffer.concat([png, png]),
    frame(large, png.subarray(33, -12)), frame(header, png.subarray(8, -12)),
    frame(header, chunk('IDAT', deflateSync(invalidFilter))),
    frame(header, Buffer.concat([chunk('acTL', Buffer.alloc(8)), png.subarray(33, -12)])),
    frame(header, chunk('IDAT', deflateSync(Buffer.alloc(3 * 1024 * 1024))))]) {
    assert.equal(await cleanPhoto(bytes.toString('base64')), undefined);
  }
  assert.equal(await cleanPhoto(png.toString('base64') + '='), undefined);
});
