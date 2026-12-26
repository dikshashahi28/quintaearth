// Run with node --experimental-strip-types --test scripts/test-image-metadata.mjs.
// Sharp is used only to make and decode test images.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { crc32 } from 'node:zlib';
import sharp from 'sharp';
import { stripImageMetadata } from '../src/lib/image-metadata.ts';

const marker = Buffer.from('private metadata');
const raw = Buffer.from([255, 20, 50, 255, 0, 10, 100, 120, 5, 200, 10, 255, 255, 5, 0, 50, 75, 9, 12, 255, 40, 0, 9, 255]);
const source = () => sharp(raw, { raw: { width: 3, height: 2, channels: 4 } });
const concat = (...parts) => Buffer.concat(parts);
const uint32 = (number, littleEndian = false) => {
  const out = Buffer.alloc(4);
  if (littleEndian) out.writeUInt32LE(number);
  else out.writeUInt32BE(number);
  return out;
};
const pngChunk = (kind, data) => {
  const payload = concat(Buffer.from(kind), data);
  return concat(uint32(data.length), payload, uint32(crc32(payload)));
};
const riffChunk = (kind, data) => concat(Buffer.from(kind), uint32(data.length, true), data, Buffer.alloc(data.length % 2));
const riff = (chunks) => concat(Buffer.from('RIFF'), uint32(chunks.length + 4, true), Buffer.from('WEBP'), chunks);
const jpegSegment = (code, data) => {
  const size = data.length + 2;
  return concat(Buffer.from([255, code, size >> 8, size & 255]), data);
};

async function compare(before, after) {
  assert.deepEqual(await sharp(after).raw().toBuffer(), await sharp(before).raw().toBuffer());
  assert.deepEqual(await sharp(after).autoOrient().raw().toBuffer(), await sharp(before).autoOrient().raw().toBuffer());
  assert.deepEqual((await sharp(after).metadata()).icc, (await sharp(before).metadata()).icc);
}

test('JPEG discards APP metadata, comments, MPF and trailing images', async () => {
  const original = await source().jpeg({ progressive: true }).withIccProfile('srgb').withExif({
    IFD0: { ImageDescription: marker.toString() },
    IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '10/1 20/1 30/1' },
  }).withMetadata({ orientation: 6 }).toBuffer();
  const injected = concat(original.subarray(0, 2),
    jpegSegment(0xe1, concat(Buffer.from('http://ns.adobe.com/xmp/extension/\0'), marker)),
    jpegSegment(0xe2, concat(Buffer.from('MPF\0'), marker)),
    jpegSegment(0xed, concat(Buffer.from('Photoshop 3.0\0'), marker)),
    jpegSegment(0xfe, marker), original.subarray(2), original);
  const clean = stripImageMetadata(injected, 'image/jpeg');
  assert.ok(clean);
  assert.equal(Buffer.from(clean).includes(marker), false);
  assert.equal(Buffer.from(clean).includes(Buffer.from('MPF\0')), false);
  assert.equal(Buffer.from(clean).indexOf(Buffer.from([255, 216]), 2), -1);
  assert.equal((await sharp(clean).metadata()).orientation, 6);
  await compare(original, clean);
  assert.equal(stripImageMetadata(original.subarray(0, -1), 'image/jpeg'), null);
  assert.equal(stripImageMetadata(Buffer.from([255, 216, 255, 225, 0, 0]), 'image/jpeg'), null);
});

test('PNG keeps ICC, transparency and orientation, and drops all text and time', async () => {
  const original = await source().png().withIccProfile('srgb').withExif({
    IFD0: { ImageDescription: marker.toString() },
  }).withMetadata({ orientation: 6 }).toBuffer();
  const noisy = concat(original.subarray(0, 33),
    ...['tEXt', 'zTXt', 'iTXt', 'tIME'].map((tag) => pngChunk(tag, marker)), original.subarray(33));
  const clean = stripImageMetadata(noisy, 'image/png');
  assert.ok(clean);
  for (const tag of ['tEXt', 'zTXt', 'iTXt', 'tIME', marker.toString()]) {
    assert.equal(Buffer.from(clean).includes(Buffer.from(tag)), false);
  }
  assert.equal((await sharp(clean).metadata()).orientation, 6);
  await compare(original, clean);
  assert.equal(stripImageMetadata(original.subarray(0, -1), 'image/png'), null);
  assert.equal(stripImageMetadata(concat(original.subarray(0, 8), uint32(0xffffffff), original.subarray(12)), 'image/png'), null);
});

test('WebP preserves alpha, ICC, orientation and animation chunks', async () => {
  const original = await source().webp({ lossless: true }).withIccProfile('srgb').withExif({
    IFD0: { ImageDescription: marker.toString() },
  }).withMetadata({ orientation: 6 }).toBuffer();
  const body = Buffer.from(original.subarray(12));
  body[8] |= 4; // XMP flag on VP8X
  const clean = stripImageMetadata(riff(concat(body, riffChunk('XMP ', marker))), 'image/webp');
  assert.ok(clean);
  const output = Buffer.from(clean);
  assert.equal(output[20] & 4, 0);
  assert.equal(output.readUInt32LE(4), output.length - 8);
  assert.equal(output.includes(marker), false);
  assert.equal((await sharp(clean).metadata()).orientation, 6);
  await compare(original, clean);
  assert.equal(stripImageMetadata(original.subarray(0, -1), 'image/webp'), null);
  assert.equal(stripImageMetadata(riff(concat(body, Buffer.from('EXIF'), uint32(0xffffffff, true))), 'image/webp'), null);

  const animated = await sharp(concat(raw, Buffer.from(raw).reverse()), { raw: { width: 3, height: 4, channels: 4, pageHeight: 2 } })
    .webp({ lossless: true, loop: 3, delay: [100, 200] }).toBuffer();
  const animation = stripImageMetadata(animated, 'image/webp');
  assert.ok(animation);
  const metadata = await sharp(animation, { animated: true }).metadata();
  assert.equal(metadata.loop, 3);
  assert.ok(metadata.pages > 1);
  assert.deepEqual(await sharp(animation, { animated: true }).raw().toBuffer(),
    await sharp(animated, { animated: true }).raw().toBuffer());
});

test('an odd rotation tag or stray bytes at the end do not refuse a photo', async () => {
  for (const type of ['jpeg', 'webp']) {
    const photo = await source()[type]().withMetadata({ orientation: 6 }).toBuffer();
    const tag = photo.indexOf(Buffer.from([0x12, 1, 3, 0, 1, 0, 0, 0]));
    for (const value of [0, 99]) {
      photo[tag + 8] = value;
      const clean = stripImageMetadata(photo, `image/${type}`);
      assert.ok(clean, `${type} rotation ${value}`);
      assert.equal((await sharp(clean).metadata()).orientation, undefined);
    }
  }
  for (const type of ['jpeg', 'png', 'webp']) {
    const photo = await source()[type]().toBuffer();
    const clean = Buffer.from(stripImageMetadata(concat(photo, marker), `image/${type}`));
    assert.ok(!clean.includes(marker), type);
    await compare(photo, clean);
  }
});
