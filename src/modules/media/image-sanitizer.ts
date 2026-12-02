import {
  MAX_MEDIA_BYTES,
  MAX_MEDIA_SIDE,
  type MediaContentType,
  MediaImageProcessor,
  MediaRejected,
  sniffImage,
} from './media-image-processor.js';

/** OpenAPI `x-contract-decisions.defaultsTecnicos.dimensionImagenMax`. */
export const MAX_IMAGE_DIMENSION = MAX_MEDIA_SIDE;
/** Same ceiling as the multipart limit; nothing larger reaches the decoder. */
export const MAX_IMAGE_BYTES = MAX_MEDIA_BYTES;

export type ImageContentType = MediaContentType;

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

/**
 * Avatars have their own pool so player uploads cannot starve administrative
 * content uploads (and the other way round). Same per-instance limit of 2.
 */
export const avatarImageProcessor = new MediaImageProcessor();

/**
 * Avatar contract on top of the shared content-media processor, which owns
 * decoding, re-encoding, metadata removal and every limit: 5 MiB in and out,
 * 4096 px per side (and its pixel product), bounded concurrency and a 15 s
 * processing timeout. Formats are the same: PNG, JPEG and WebP by signature.
 *
 * What differs from content media, on purpose:
 * - An animated image keeps its first frame instead of being rejected.
 * - Failures are a result, not an exception, with three reasons only:
 *   no known signature (empty input included) is UNSUPPORTED_TYPE; a side
 *   over 4096 px is DIMENSIONS_EXCEEDED; anything else (too many bytes,
 *   a body that does not match its signature, undecodable data) is
 *   INVALID_IMAGE. Content media answers with `MediaRejected` codes.
 */
export async function inspectImage(
  bytes: Buffer,
  /** Privacy evidence allows 10 MiB; avatars keep the 5 MiB default. */
  maxBytes = MAX_IMAGE_BYTES,
): Promise<ImageInspection> {
  if (!sniffImage(bytes)) return { ok: false, reason: 'UNSUPPORTED_TYPE' };
  try {
    const image = await avatarImageProcessor.process(bytes, {
      animated: 'firstFrame',
      maxBytes,
    });
    return {
      ok: true,
      contentType: image.contentType,
      width: image.width,
      height: image.height,
      data: image.bytes,
    };
  } catch (error) {
    if (error instanceof MediaRejected && error.reason === 'MEDIA_DIMENSIONS')
      return { ok: false, reason: 'DIMENSIONS_EXCEEDED' };
    return { ok: false, reason: 'INVALID_IMAGE' };
  }
}
