// Filter containers without decoding or re-encoding their image data. Only keep chunks needed for display.
const EXIF = [0x45, 0x78, 0x69, 0x66, 0, 0];
const ascii = (bytes: Uint8Array, at: number, size: number) => String.fromCharCode(...bytes.subarray(at, at + size));
const viewOf = (bytes: Uint8Array) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

class InvalidImage extends Error {}
function requireImage(condition: unknown): asserts condition {
  if (!condition) throw new InvalidImage();
}

/** The rotation tag, or 0. Cameras and editors write odd Exif blocks; the block is dropped anyway, so one is no reason to refuse the photo. */
function orientationOf(bytes: Uint8Array): number {
  const tiff = viewOf(EXIF.every((byte, i) => bytes[i] === byte) ? bytes.subarray(EXIF.length) : bytes);
  if (tiff.byteLength < 8) return 0;
  const order = tiff.getUint16(0);
  const le = order === 0x4949;
  if ((!le && order !== 0x4d4d) || tiff.getUint16(2, le) !== 42) return 0;
  const ifd = tiff.getUint32(4, le);
  if (ifd < 8 || ifd + 2 > tiff.byteLength) return 0;
  const end = Math.min(ifd + 2 + tiff.getUint16(ifd, le) * 12, tiff.byteLength - 11);
  // The first directory describes the main image. Never follow offsets to other tags or thumbnails.
  for (let i = ifd + 2; i < end; i += 12) {
    if (tiff.getUint16(i, le) !== 0x0112) continue;
    const value = tiff.getUint16(i + 2, le) === 3 ? tiff.getUint16(i + 8, le) : 0;
    return value <= 8 ? value : 0;
  }
  return 0;
}

function orientationTiff(orientation: number): Uint8Array {
  // Little-endian TIFF, one SHORT in IFD0, no linked directory.
  return new Uint8Array([0x49, 0x49, 42, 0, 8, 0, 0, 0, 1, 0, 0x12, 1, 3, 0, 1, 0, 0, 0,
    orientation, 0, 0, 0, 0, 0, 0, 0]);
}

function stripJpeg(bytes: Uint8Array): Uint8Array {
  const view = viewOf(bytes);
  requireImage(bytes[0] === 0xff && bytes[1] === 0xd8);
  const out = new Uint8Array(bytes.length);
  let end = 2;
  let position = 2;
  let frame = false;
  let scan = false;
  let orientation = 0;
  out.set(bytes.subarray(0, 2));
  while (position < bytes.length) {
    requireImage(bytes[position++] === 0xff);
    while (bytes[position] === 0xff) position++;
    const marker = bytes[position++];
    if (marker === 0xd9) {
      requireImage(scan);
      out.set([0xff, 0xd9], end);
      end += 2;
      if (orientation) {
        // Insert after the JFIF header when present. Its display hint belongs immediately after SOI.
        const at = out[3] === 0xe0 ? 20 : 2;
        const tiff = orientationTiff(orientation);
        out.copyWithin(at + 36, at, end);
        out.set([0xff, 0xe1, 0, 34, ...EXIF, ...tiff], at);
        end += 36;
      }
      return out.subarray(0, end);
    }
    const sof = marker !== undefined && marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker);
    const app = marker !== undefined && marker >= 0xe0 && marker <= 0xef;
    requireImage(sof || app || [0xc4, 0xcc, 0xda, 0xdb, 0xdc, 0xdd, 0xfe].includes(marker!));
    requireImage(position + 2 <= bytes.length);
    const length = view.getUint16(position);
    const data = position + 2;
    const stop = position + length;
    requireImage(length >= 2 && stop <= bytes.length);

    if (marker === 0xe1 && EXIF.every((byte, i) => data + i < stop && bytes[data + i] === byte)) {
      const value = orientationOf(bytes.subarray(data, stop));
      orientation ||= value;
    }
    if (sof) {
      requireImage(length >= 11 && length === 8 + 3 * bytes[data + 5]! && view.getUint16(data + 3) > 0);
      frame = true;
    }
    const jfif = marker === 0xe0 && length >= 16 && ascii(bytes, data, 5) === 'JFIF\0';
    const icc = marker === 0xe2 && length >= 16 && ascii(bytes, data, 12) === 'ICC_PROFILE\0';
    const adobe = marker === 0xee && length === 14 && ascii(bytes, data, 5) === 'Adobe';
    if (jfif && end === 2) {
      out.set([0xff, 0xe0, 0, 16], end);
      out.set(bytes.subarray(data, data + 12), end + 4);
      // Drop the optional JFIF thumbnail, including its dimensions.
      end += 18;
    } else if ((!app && marker !== 0xfe) || icc || adobe) {
      out.set(bytes.subarray(position - 2, stop), end);
      end += length + 2;
    }
    position = stop;
    if (marker === 0xda) {
      requireImage(frame && length >= 8 && length === 6 + 2 * bytes[data]!);
      scan = true;
      // Byte stuffing and restart markers belong to the scan. Any other marker resumes segment parsing.
      while (position < bytes.length) {
        if (bytes[position++] !== 0xff) continue;
        const start = position - 1;
        while (bytes[position] === 0xff) position++;
        const code = bytes[position];
        if (code === 0 || (code !== undefined && code >= 0xd0 && code <= 0xd7)) {
          position++;
        } else {
          position = start;
          break;
        }
      }
      requireImage(position > stop);
      out.set(bytes.subarray(stop, position), end);
      end += position - stop;
    }
  }
  throw new InvalidImage();
}

const crcTable = Uint32Array.from({ length: 256 }, (_, byte) => {
  for (let i = 0; i < 8; i++) byte = (byte >>> 1) ^ (byte & 1 ? 0xedb88320 : 0);
  return byte >>> 0;
});
function crc32(bytes: Uint8Array, start: number, end: number): number {
  let crc = 0xffffffff;
  for (let i = start; i < end; i++) crc = (crc >>> 8) ^ crcTable[(crc ^ bytes[i]!) & 255]!;
  return (crc ^ 0xffffffff) >>> 0;
}

const pngDisplay = new Set([
  'PLTE', 'tRNS', 'IDAT', 'cHRM', 'gAMA', 'iCCP', 'sBIT', 'sRGB', 'bKGD',
  'cICP', 'mDCV', 'cLLI', 'acTL', 'fcTL', 'fdAT',
]);

function stripPng(bytes: Uint8Array): Uint8Array {
  requireImage(bytes[0] === 137 && ascii(bytes, 1, 7) === 'PNG\r\n\x1a\n');
  const view = viewOf(bytes);
  const out = new Uint8Array(bytes.length);
  const output = viewOf(out);
  out.set(bytes.subarray(0, 8));
  let end = 8;
  let data = false;
  let afterData = false;
  let orientation = 0;
  for (let at = 8; at + 12 <= bytes.length;) {
    const length = view.getUint32(at);
    const crcAt = at + 8 + length;
    const stop = crcAt + 4;
    requireImage(stop <= bytes.length);
    const type = ascii(bytes, at + 4, 4);
    requireImage(/^[A-Za-z]{2}[A-Z][A-Za-z]$/.test(type));
    requireImage(crc32(bytes, at + 4, crcAt) === view.getUint32(crcAt));
    if (at === 8) {
      requireImage(type === 'IHDR' && length === 13 && view.getUint32(at + 8) > 0 && view.getUint32(at + 12) > 0);
    } else {
      requireImage(type !== 'IHDR');
    }
    if (type === 'IDAT') {
      requireImage(!afterData);
      data = true;
    } else if (data) afterData = true;

    if (type === 'eXIf') {
      const value = orientationOf(bytes.subarray(at + 8, crcAt));
      orientation ||= value;
    } else if (type === 'IHDR' || type === 'IEND' || pngDisplay.has(type)) {
      out.set(bytes.subarray(at, stop), end);
      end += stop - at;
    } else {
      // Unrecognised critical chunks cannot safely be dropped.
      requireImage(type[0] === type[0]?.toLowerCase());
    }
    if (type === 'IEND') {
      requireImage(data && length === 0); // anything after the end is dropped
      if (orientation) {
        // Put the display tag before image data even when the source stored it after IDAT.
        const at = 33; // signature and IHDR
        const tiff = orientationTiff(orientation);
        out.copyWithin(at + 12 + tiff.length, at, end);
        output.setUint32(at, tiff.length);
        out.set([0x65, 0x58, 0x49, 0x66], at + 4);
        out.set(tiff, at + 8);
        output.setUint32(at + 8 + tiff.length, crc32(out, at + 4, at + 8 + tiff.length));
        end += 12 + tiff.length;
      }
      return out.subarray(0, end);
    }
    at = stop;
  }
  throw new InvalidImage();
}

function stripWebp(bytes: Uint8Array): Uint8Array {
  const view = viewOf(bytes);
  requireImage(bytes.length >= 12 && ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 4) === 'WEBP');
  const size = view.getUint32(4, true) + 8; // anything after the end is dropped
  requireImage(size <= bytes.length);
  const out = new Uint8Array(bytes.length);
  const output = viewOf(out);
  out.set(bytes.subarray(0, 12));
  let end = 12;
  let extended = false;
  let orientation = 0;
  let animation = false;
  let frames = false;
  let icc = false;
  let alpha = false;

  function copyChunk(at: number, stop: number) {
    out.set(bytes.subarray(at, stop), end);
    end += stop - at;
  }

  function readChunks(start: number, limit: number, frame: boolean) {
    let image = false;
    for (let at = start; at < limit;) {
      requireImage(at + 8 <= limit);
      const type = ascii(bytes, at, 4);
      const length = view.getUint32(at + 4, true);
      const payloadEnd = at + 8 + length;
      const stop = payloadEnd + (length % 2);
      requireImage(stop <= limit && (stop === payloadEnd || bytes[payloadEnd] === 0));
      if (type === 'VP8 ' || type === 'VP8L') {
        requireImage(!image);
        const data = at + 8;
        if (type === 'VP8 ') {
          requireImage(length >= 10 && (bytes[data]! & 1) === 0 && ascii(bytes, data + 3, 3) === '\x9d\x01\x2a');
        } else {
          requireImage(length >= 5 && bytes[data] === 0x2f && (bytes[data + 4]! & 0xe0) === 0);
          alpha ||= (bytes[data + 4]! & 0x10) !== 0;
        }
        image = true;
        copyChunk(at, stop);
      } else if (type === 'ALPH') {
        requireImage(extended && length >= 1 && !image);
        alpha = true;
        copyChunk(at, stop);
      } else if (!frame && type === 'VP8X') {
        requireImage(at === 12 && length === 10 && (view.getUint32(at + 8) & 0xc1ffffff) === 0);
        extended = true;
        copyChunk(at, stop);
      } else if (!frame && type === 'ICCP') {
        requireImage(extended && !icc && length > 0);
        icc = true;
        copyChunk(at, stop);
      } else if (!frame && type === 'ANIM') {
        requireImage(extended && !animation && !image && length === 6);
        animation = true;
        copyChunk(at, stop);
      } else if (!frame && type === 'ANMF') {
        requireImage(animation && length >= 16 && (bytes[at + 23]! & 0xfc) === 0);
        const frameAt = end;
        copyChunk(at, at + 24);
        requireImage(readChunks(at + 24, payloadEnd, true));
        output.setUint32(frameAt + 4, end - frameAt - 8, true);
        frames = true;
      } else if (!frame && type === 'EXIF') {
        requireImage(extended);
        const value = orientationOf(bytes.subarray(at + 8, payloadEnd));
        orientation ||= value;
      }
      // XMP, unknown chunks and metadata hidden inside animation frames are discarded.
      at = stop;
    }
    return image;
  }

  const still = readChunks(12, size, false);
  requireImage(animation ? frames && !still : still);
  if (orientation) {
    const tiff = orientationTiff(orientation);
    out.set([0x45, 0x58, 0x49, 0x46], end);
    output.setUint32(end + 4, tiff.length, true);
    out.set(tiff, end + 8);
    end += 8 + tiff.length;
  }
  if (extended) out[20] = (icc ? 0x20 : 0) | (alpha ? 0x10 : 0) | (orientation ? 0x08 : 0) | (animation ? 0x02 : 0);
  output.setUint32(4, end - 8, true);
  return out.subarray(0, end);
}

export function stripImageMetadata(bytes: Uint8Array, type: string): Uint8Array | null {
  try {
    if (type === 'image/jpeg') return stripJpeg(bytes);
    if (type === 'image/png') return stripPng(bytes);
    if (type === 'image/webp') return stripWebp(bytes);
  } catch (error) {
    if (!(error instanceof InvalidImage || error instanceof RangeError)) throw error;
  }
  return null;
}
