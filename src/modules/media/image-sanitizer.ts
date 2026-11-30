import { promisify } from 'node:util';
import { crc32, inflate } from 'node:zlib';

const inflateAsync = promisify(inflate);

/** OpenAPI `x-contract-decisions.defaultsTecnicos.dimensionImagenMax`. */
export const MAX_IMAGE_DIMENSION = 4096;

export type ImageContentType = 'image/png' | 'image/jpeg' | 'image/webp';

export type ImageInspection =
  | {
      ok: true;
      contentType: ImageContentType;
      width: number;
      height: number;
      /** Normalized bytes: only the chunks needed to render, nothing after the end marker. */
      data: Buffer;
    }
  | {
      ok: false;
      reason: 'UNSUPPORTED_TYPE' | 'INVALID_IMAGE' | 'DIMENSIONS_EXCEEDED';
    };

type Failure = Extract<ImageInspection, { ok: false }>;
const INVALID: Failure = { ok: false, reason: 'INVALID_IMAGE' };
const TOO_BIG: Failure = { ok: false, reason: 'DIMENSIONS_EXCEEDED' };

function dimensionsFailure(width: number, height: number): Failure | null {
  if (!Number.isInteger(width) || !Number.isInteger(height)) return INVALID;
  if (width < 1 || height < 1) return INVALID;
  if (width > MAX_IMAGE_DIMENSION || height > MAX_IMAGE_DIMENSION)
    return TOO_BIG;
  return null;
}

/**
 * Identifies PNG, JPEG or WebP by signature (never by name or declared type),
 * walks the whole container, rejects what cannot be rendered safely and
 * rebuilds the file with only the image data. Text, EXIF/GPS, XMP, ICC
 * profiles, comments and anything appended after the end marker are dropped.
 * PNG image data is inflated (bounded by the declared size) to prove it is
 * complete; JPEG and WebP entropy-coded data is kept as is.
 */
export async function inspectImage(bytes: Buffer): Promise<ImageInspection> {
  try {
    if (bytes.length >= 8 && bytes.subarray(0, 8).equals(PNG_SIGNATURE))
      return await inspectPng(bytes);
    if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8)
      return inspectJpeg(bytes);
    if (
      bytes.length >= 12 &&
      bytes.toString('latin1', 0, 4) === 'RIFF' &&
      bytes.toString('latin1', 8, 12) === 'WEBP'
    )
      return inspectWebp(bytes);
  } catch {
    return INVALID;
  }
  return { ok: false, reason: 'UNSUPPORTED_TYPE' };
}

// ---------------------------------------------------------------- PNG

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
/** Ancillary chunks that only affect color rendering; everything else is metadata. */
const PNG_KEPT_ANCILLARY = new Set(['tRNS', 'gAMA', 'cHRM', 'sRGB']);
const PNG_CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
const PNG_DEPTHS: Record<number, number[]> = {
  0: [1, 2, 4, 8, 16],
  2: [8, 16],
  3: [1, 2, 4, 8],
  4: [8, 16],
  6: [8, 16],
};
/** Adam7: [startX, startY, stepX, stepY]. */
const ADAM7 = [
  [0, 0, 8, 8],
  [4, 0, 8, 8],
  [0, 4, 4, 8],
  [2, 0, 4, 4],
  [0, 2, 2, 4],
  [1, 0, 2, 2],
  [0, 1, 1, 2],
] as const;

function pngPasses(width: number, height: number, interlaced: boolean) {
  if (!interlaced) return [[width, height]];
  return ADAM7.map(([x, y, sx, sy]) => [
    Math.max(0, Math.ceil((width - x) / sx)),
    Math.max(0, Math.ceil((height - y) / sy)),
  ]).filter(([w, h]) => w > 0 && h > 0);
}

async function inspectPng(bytes: Buffer): Promise<ImageInspection> {
  let offset = 8;
  const kept: Buffer[] = [PNG_SIGNATURE];
  const idat: Buffer[] = [];
  let header: {
    width: number;
    height: number;
    bits: number;
    interlaced: boolean;
  } | null = null;
  let palette = false;
  let idatClosed = false;
  let ended = false;
  while (!ended) {
    if (offset + 12 > bytes.length) return INVALID;
    const length = bytes.readUInt32BE(offset);
    const type = bytes.toString('latin1', offset + 4, offset + 8);
    const end = offset + 12 + length;
    if (
      length > 0x7fffffff ||
      end > bytes.length ||
      !/^[A-Za-z]{4}$/.test(type)
    )
      return INVALID;
    const data = bytes.subarray(offset + 8, offset + 8 + length);
    if (
      crc32(bytes.subarray(offset + 4, offset + 8 + length)) >>> 0 !==
      bytes.readUInt32BE(offset + 8 + length)
    )
      return INVALID;
    const whole = bytes.subarray(offset, end);
    offset = end;
    if (!header && type !== 'IHDR') return INVALID;
    if (type !== 'IDAT' && idat.length) idatClosed = true;
    switch (type) {
      case 'IHDR': {
        if (header || length !== 13) return INVALID;
        const width = data.readUInt32BE(0);
        const height = data.readUInt32BE(4);
        const [depth, color, compression, filter, interlace] = [
          data[8],
          data[9],
          data[10],
          data[11],
          data[12],
        ];
        const failure = dimensionsFailure(width, height);
        if (failure) return failure;
        if (
          !PNG_DEPTHS[color]?.includes(depth) ||
          compression !== 0 ||
          filter !== 0 ||
          interlace > 1
        )
          return INVALID;
        header = {
          width,
          height,
          bits: PNG_CHANNELS[color] * depth,
          interlaced: interlace === 1,
        };
        palette = color === 3;
        kept.push(whole);
        break;
      }
      case 'PLTE':
        if (idat.length || length === 0 || length % 3 !== 0 || length > 768)
          return INVALID;
        // Only indexed images need it; a suggested palette is dropped.
        if (palette) kept.push(whole);
        break;
      case 'IDAT':
        if (idatClosed) return INVALID;
        idat.push(data);
        kept.push(whole);
        break;
      case 'IEND':
        if (length !== 0 || !idat.length) return INVALID;
        kept.push(whole);
        ended = true;
        break;
      default:
        // An unknown critical chunk (uppercase first letter) cannot be skipped.
        if (type[0] === type[0].toUpperCase()) return INVALID;
        if (PNG_KEPT_ANCILLARY.has(type) && !idat.length) kept.push(whole);
    }
  }
  if (!header) return INVALID;
  if (palette && !kept.some((c) => c.toString('latin1', 4, 8) === 'PLTE'))
    return INVALID;
  const passes = pngPasses(header.width, header.height, header.interlaced);
  const rowBytes = (w: number) => 1 + Math.ceil((w * header!.bits) / 8);
  const expected = passes.reduce((sum, [w, h]) => sum + h * rowBytes(w), 0);
  let pixels: Buffer;
  try {
    pixels = await inflateAsync(Buffer.concat(idat), {
      maxOutputLength: expected,
    });
  } catch {
    return INVALID;
  }
  if (pixels.length !== expected) return INVALID;
  let row = 0;
  for (const [w, h] of passes)
    for (let y = 0; y < h; y++, row += rowBytes(w))
      if (pixels[row] > 4) return INVALID;
  return {
    ok: true,
    contentType: 'image/png',
    width: header.width,
    height: header.height,
    data: Buffer.concat(kept),
  };
}

// ---------------------------------------------------------------- JPEG

/** Baseline, extended sequential and progressive Huffman frames. */
const JPEG_FRAMES = new Set([0xc0, 0xc1, 0xc2]);
/** Tables and restart interval; every APPn and COM segment is metadata. */
const JPEG_KEPT = new Set([0xdb, 0xc4, 0xdd]);

function inspectJpeg(bytes: Buffer): ImageInspection {
  const kept: Buffer[] = [bytes.subarray(0, 2)];
  let offset = 2;
  let frame: { width: number; height: number } | null = null;
  let scans = 0;
  for (;;) {
    if (offset + 2 > bytes.length || bytes[offset] !== 0xff) return INVALID;
    while (bytes[offset + 1] === 0xff) offset++; // fill bytes
    const marker = bytes[offset + 1];
    if (marker === 0xd9) {
      if (!frame || !scans) return INVALID;
      kept.push(Buffer.from([0xff, 0xd9]));
      return {
        ok: true,
        contentType: 'image/jpeg',
        ...frame,
        data: Buffer.concat(kept),
      };
    }
    if (
      marker === 0xd8 ||
      marker === 0x01 ||
      marker === 0x00 ||
      (marker >= 0xd0 && marker <= 0xd7)
    )
      return INVALID;
    if (offset + 4 > bytes.length) return INVALID;
    const length = bytes.readUInt16BE(offset + 2);
    const end = offset + 2 + length;
    if (length < 2 || end > bytes.length) return INVALID;
    const segment = bytes.subarray(offset, end);
    const payload = bytes.subarray(offset + 4, end);
    offset = end;
    if (
      marker >= 0xc0 &&
      marker <= 0xcf &&
      marker !== 0xc4 &&
      marker !== 0xc8 &&
      marker !== 0xcc
    ) {
      if (frame || !JPEG_FRAMES.has(marker) || payload.length < 6)
        return INVALID;
      const height = payload.readUInt16BE(1);
      const width = payload.readUInt16BE(3);
      const components = payload[5];
      if (
        payload[0] !== 8 ||
        (components !== 1 && components !== 3) ||
        payload.length !== 6 + components * 3
      )
        return INVALID;
      const failure = dimensionsFailure(width, height);
      if (failure) return failure;
      frame = { width, height };
      kept.push(segment);
    } else if (marker === 0xda) {
      if (!frame || payload.length < 1 || payload.length !== 4 + payload[0] * 2)
        return INVALID;
      kept.push(segment);
      scans++;
      const start = offset;
      // Entropy-coded data ends at the first marker that is not a stuffed 0x00 or RSTn.
      while (offset + 1 < bytes.length) {
        if (bytes[offset] === 0xff) {
          const next = bytes[offset + 1];
          if (next !== 0x00 && !(next >= 0xd0 && next <= 0xd7) && next !== 0xff)
            break;
        }
        offset++;
      }
      if (offset + 1 >= bytes.length) return INVALID;
      kept.push(bytes.subarray(start, offset));
    } else if (JPEG_KEPT.has(marker)) {
      kept.push(segment);
    } else if (!((marker >= 0xe0 && marker <= 0xef) || marker === 0xfe)) {
      return INVALID;
    }
  }
}

// ---------------------------------------------------------------- WebP

const VP8X_ALPHA = 0x10;
const VP8X_ANIMATION = 0x02;

function riffChunk(type: string, data: Buffer) {
  const head = Buffer.alloc(8);
  head.write(type, 0, 'latin1');
  head.writeUInt32LE(data.length, 4);
  return Buffer.concat([
    head,
    data,
    data.length % 2 ? Buffer.alloc(1) : Buffer.alloc(0),
  ]);
}

function bitstreamSize(
  type: string,
  data: Buffer,
): { width: number; height: number } | null {
  if (type === 'VP8 ') {
    if (data.length < 10 || (data[0] & 1) !== 0) return null; // key frame only
    if (data[3] !== 0x9d || data[4] !== 0x01 || data[5] !== 0x2a) return null;
    return {
      width: data.readUInt16LE(6) & 0x3fff,
      height: data.readUInt16LE(8) & 0x3fff,
    };
  }
  if (data.length < 5 || data[0] !== 0x2f) return null;
  const bits = data.readUInt32LE(1);
  if (bits >>> 29 !== 0) return null; // version must be 0
  return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
}

function inspectWebp(bytes: Buffer): ImageInspection {
  const size = bytes.readUInt32LE(4);
  if (size + 8 > bytes.length || size % 2 !== 0 || size < 4 + 8) return INVALID;
  const chunks: { type: string; data: Buffer }[] = [];
  for (let offset = 12; offset < size + 8;) {
    if (offset + 8 > size + 8) return INVALID;
    const type = bytes.toString('latin1', offset, offset + 4);
    const length = bytes.readUInt32LE(offset + 4);
    const end = offset + 8 + length;
    if (end > size + 8) return INVALID;
    chunks.push({ type, data: bytes.subarray(offset + 8, end) });
    offset = end + (length % 2);
  }
  const first = chunks[0];
  if (!first) return INVALID;
  if (first.type === 'VP8 ' || first.type === 'VP8L') {
    const frame = bitstreamSize(first.type, first.data);
    if (!frame) return INVALID;
    const failure = dimensionsFailure(frame.width, frame.height);
    if (failure) return failure;
    return {
      ok: true,
      contentType: 'image/webp',
      ...frame,
      data: riffFile([riffChunk(first.type, first.data)]),
    };
  }
  if (first.type !== 'VP8X' || first.data.length !== 10) return INVALID;
  const flags = first.data[0];
  if (flags & VP8X_ANIMATION) return INVALID;
  const canvas = {
    width: first.data.readUIntLE(4, 3) + 1,
    height: first.data.readUIntLE(7, 3) + 1,
  };
  const failure = dimensionsFailure(canvas.width, canvas.height);
  if (failure) return failure;
  const images = chunks.filter((c) => c.type === 'VP8 ' || c.type === 'VP8L');
  const alpha = chunks.filter((c) => c.type === 'ALPH');
  if (
    images.length !== 1 ||
    alpha.length > 1 ||
    chunks.some((c) => c.type === 'ANIM' || c.type === 'ANMF')
  )
    return INVALID;
  const image = images[0];
  const frame = bitstreamSize(image.type, image.data);
  if (!frame || frame.width !== canvas.width || frame.height !== canvas.height)
    return INVALID;
  if (!alpha.length || image.type === 'VP8L')
    return {
      ok: true,
      contentType: 'image/webp',
      ...frame,
      data: riffFile([riffChunk(image.type, image.data)]),
    };
  const header = Buffer.from(first.data);
  header[0] = VP8X_ALPHA;
  return {
    ok: true,
    contentType: 'image/webp',
    ...frame,
    data: riffFile([
      riffChunk('VP8X', header),
      riffChunk('ALPH', alpha[0].data),
      riffChunk(image.type, image.data),
    ]),
  };
}

function riffFile(chunks: Buffer[]) {
  const body = Buffer.concat([Buffer.from('WEBP', 'latin1'), ...chunks]);
  const head = Buffer.alloc(8);
  head.write('RIFF', 0, 'latin1');
  head.writeUInt32LE(body.length, 4);
  return Buffer.concat([head, body]);
}
