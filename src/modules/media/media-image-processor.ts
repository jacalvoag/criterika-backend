import { createHash } from 'node:crypto';
import sharp from 'sharp';

export const MAX_MEDIA_BYTES = 5 * 1024 * 1024;
export const MAX_MEDIA_SIDE = 4096;
const MAX_PIXELS = MAX_MEDIA_SIDE * MAX_MEDIA_SIDE;
const PROCESSING_SECONDS = 15;

export type MediaContentType = 'image/png' | 'image/jpeg' | 'image/webp';

export interface ProcessedImage {
  bytes: Buffer;
  contentType: MediaContentType;
  width: number;
  height: number;
  sha256: Buffer;
}

export type MediaRejectionCode =
  'PAYLOAD_TOO_LARGE' | 'UNSUPPORTED_MEDIA_TYPE' | 'VALIDATION_FAILED';

/** A rejected upload: `reason` is a stable code for the Problem `errors` entry, never decoder output. */
export class MediaRejected extends Error {
  constructor(
    readonly code: MediaRejectionCode,
    readonly reason: string,
  ) {
    super(reason);
  }
}

const FORMATS = {
  png: 'image/png',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
} as const satisfies Record<string, MediaContentType>;

export type MediaFormat = keyof typeof FORMATS;

/**
 * How a multi-frame image is handled: content media rejects it (`reject`,
 * the default); the avatar contract keeps only the first frame.
 */
export interface ProcessOptions {
  animated?: 'reject' | 'firstFrame';
  /** Ceiling for the input and the re-encoded output; content media keeps 5 MiB. */
  maxBytes?: number;
}

/** The real type comes from the bytes, never from the file name or the declared type. */
export function sniffImage(bytes: Buffer): MediaFormat | null {
  if (
    bytes.length >= 8 &&
    bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))
  )
    return 'png';
  if (
    bytes.length >= 3 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff
  )
    return 'jpeg';
  if (
    bytes.length >= 12 &&
    bytes.toString('latin1', 0, 4) === 'RIFF' &&
    bytes.toString('latin1', 8, 12) === 'WEBP'
  )
    return 'webp';
  return null;
}

/**
 * The single place where uploaded images are decoded. The input is decoded
 * and encoded again, so the stored bytes never carry the uploaded container:
 * no EXIF, XMP, ICC profile, comments or trailing data. Pixels and
 * concurrency are bounded because a small file can decode to a huge raster.
 */
export class MediaImageProcessor {
  private active = 0;
  private readonly waiting: (() => void)[] = [];

  constructor(private readonly maxConcurrent = 2) {
    if (!Number.isInteger(maxConcurrent) || maxConcurrent < 1)
      throw new RangeError('maxConcurrent');
    sharp.cache(false);
    sharp.concurrency(1);
  }

  async process(
    input: Buffer,
    options: ProcessOptions = {},
  ): Promise<ProcessedImage> {
    if (input.length === 0)
      throw new MediaRejected('VALIDATION_FAILED', 'MEDIA_EMPTY');
    const maxBytes = options.maxBytes ?? MAX_MEDIA_BYTES;
    if (input.length > maxBytes)
      throw new MediaRejected('PAYLOAD_TOO_LARGE', 'MEDIA_TOO_LARGE');
    const declared = sniffImage(input);
    if (!declared)
      throw new MediaRejected(
        'UNSUPPORTED_MEDIA_TYPE',
        'MEDIA_TYPE_UNSUPPORTED',
      );
    await this.acquire();
    try {
      return await this.run(
        input,
        declared,
        options.animated ?? 'reject',
        maxBytes,
      );
    } finally {
      this.release();
    }
  }

  private async run(
    input: Buffer,
    declared: MediaFormat,
    animated: 'reject' | 'firstFrame',
    maxBytes: number,
  ): Promise<ProcessedImage> {
    try {
      const options = {
        limitInputPixels: MAX_PIXELS,
        failOn: 'error',
        animated: false,
      } as const;
      const meta = await sharp(input, options).metadata();
      if (meta.format !== declared)
        throw new MediaRejected(
          'UNSUPPORTED_MEDIA_TYPE',
          'MEDIA_TYPE_UNSUPPORTED',
        );
      // `animated: false` already decodes only the first frame.
      if (animated === 'reject' && (meta.pages ?? 1) > 1)
        throw new MediaRejected('VALIDATION_FAILED', 'MEDIA_ANIMATED');
      if (!meta.width || !meta.height)
        throw new MediaRejected('VALIDATION_FAILED', 'MEDIA_CORRUPT');
      if (meta.width > MAX_MEDIA_SIDE || meta.height > MAX_MEDIA_SIDE)
        throw new MediaRejected('VALIDATION_FAILED', 'MEDIA_DIMENSIONS');
      let pipeline = sharp(input, options)
        .timeout({ seconds: PROCESSING_SECONDS })
        .rotate();
      pipeline =
        declared === 'png'
          ? pipeline.png({ compressionLevel: 9 })
          : declared === 'jpeg'
            ? pipeline.jpeg({ quality: 90 })
            : pipeline.webp({ quality: 90 });
      const { data, info } = await pipeline.toBuffer({
        resolveWithObject: true,
      });
      if (data.length > maxBytes)
        throw new MediaRejected('PAYLOAD_TOO_LARGE', 'MEDIA_TOO_LARGE');
      return {
        bytes: data,
        contentType: FORMATS[declared],
        width: info.width,
        height: info.height,
        sha256: createHash('sha256').update(data).digest(),
      };
    } catch (error) {
      if (error instanceof MediaRejected) throw error;
      // The decoder message can echo parts of the file; only a code leaves.
      throw new MediaRejected('VALIDATION_FAILED', 'MEDIA_CORRUPT');
    }
  }

  private acquire(): Promise<void> {
    if (this.active < this.maxConcurrent) {
      this.active += 1;
      return Promise.resolve();
    }
    return new Promise((resolve) => this.waiting.push(resolve));
  }

  private release(): void {
    const next = this.waiting.shift();
    if (next) next();
    else this.active -= 1;
  }
}
