import sharp from 'sharp';

/** OpenAPI `x-contract-decisions.defaultsTecnicos.dimensionImagenMax`. */
export const MAX_IMAGE_DIMENSION = 4096;
/** Same ceiling as the multipart limit; nothing larger reaches the decoder. */
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

export type ImageContentType = 'image/png' | 'image/jpeg' | 'image/webp';

export type ImageInspection =
  | {
      ok: true;
      contentType: ImageContentType;
      width: number;
      height: number;
      /** Re-encoded bytes: first frame only, EXIF orientation applied, no metadata. */
      data: Buffer;
    }
  | {
      ok: false;
      reason: 'UNSUPPORTED_TYPE' | 'INVALID_IMAGE' | 'DIMENSIONS_EXCEEDED';
    };

type Failure = Extract<ImageInspection, { ok: false }>;
const INVALID: Failure = { ok: false, reason: 'INVALID_IMAGE' };
const TOO_BIG: Failure = { ok: false, reason: 'DIMENSIONS_EXCEEDED' };

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const SHARP_FORMAT = {
  'image/png': 'png',
  'image/jpeg': 'jpeg',
  'image/webp': 'webp',
} as const;

/** Identifies the type by signature, never by name or declared Content-Type. */
function sniff(bytes: Buffer): ImageContentType | null {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(PNG_SIGNATURE))
    return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8)
    return 'image/jpeg';
  if (
    bytes.length >= 12 &&
    bytes.toString('latin1', 0, 4) === 'RIFF' &&
    bytes.toString('latin1', 8, 12) === 'WEBP'
  )
    return 'image/webp';
  return null;
}

function decoder(bytes: Buffer) {
  return sharp(bytes, {
    failOn: 'error',
    limitInputPixels: MAX_IMAGE_DIMENSION * MAX_IMAGE_DIMENSION,
    pages: 1,
  });
}

/**
 * Checks signature and size before decoding, then fully decodes with sharp
 * and re-encodes in the same format. The output keeps only the first frame,
 * applies the EXIF orientation and carries no metadata (EXIF/GPS, XMP, ICC,
 * text, comments or trailing bytes). Anything sharp cannot decode is
 * INVALID_IMAGE; a side over 4096 px is DIMENSIONS_EXCEEDED.
 */
export async function inspectImage(
  bytes: Buffer,
  /** Privacy evidence allows 10 MiB; avatars keep the 5 MiB default. */
  maxBytes = MAX_IMAGE_BYTES,
): Promise<ImageInspection> {
  const contentType = sniff(bytes);
  if (!contentType) return { ok: false, reason: 'UNSUPPORTED_TYPE' };
  if (bytes.length > maxBytes) return INVALID;
  try {
    const meta = await decoder(bytes).metadata();
    if (meta.format !== SHARP_FORMAT[contentType]) return INVALID;
    if (
      (meta.width ?? 0) > MAX_IMAGE_DIMENSION ||
      (meta.height ?? 0) > MAX_IMAGE_DIMENSION
    )
      return TOO_BIG;
    const { data, info } = await decoder(bytes)
      .rotate()
      .toFormat(SHARP_FORMAT[contentType])
      .toBuffer({ resolveWithObject: true });
    return {
      ok: true,
      contentType,
      width: info.width,
      height: info.height,
      data,
    };
  } catch (error) {
    return error instanceof Error && /pixel limit/i.test(error.message)
      ? TOO_BIG
      : INVALID;
  }
}
