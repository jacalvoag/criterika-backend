import type { Readable } from 'node:stream';

/** Room for the boundaries and part headers around the file. */
export const MULTIPART_OVERHEAD_BYTES = 16 * 1024;
const MAX_HEADER_BYTES = 2048;
const CRLF = Buffer.from('\r\n');
const HEADER_END = Buffer.from('\r\n\r\n');

export type UploadRejection =
  | 'UNSUPPORTED_MEDIA_TYPE'
  | 'PAYLOAD_TOO_LARGE'
  | 'INVALID_REQUEST'
  | 'VALIDATION_FAILED';

export type UploadResult =
  { ok: true; file: Buffer } | { ok: false; code: UploadRejection };

type UploadRequest = Readable & {
  headers: Record<string, string | string[] | undefined>;
};

function boundaryOf(contentType: unknown): string | null {
  if (typeof contentType !== 'string') return null;
  const match =
    /^multipart\/form-data\s*;\s*boundary=(?:"([^"]{1,70})"|([0-9A-Za-z'()+_,./:=?-]{1,70}))\s*$/i.exec(
      contentType.trim(),
    );
  return match ? (match[1] ?? match[2]) : null;
}

/**
 * Reads a `multipart/form-data` body that carries exactly one file field.
 * The body is never read past `maxFileBytes` plus a small overhead: a larger
 * Content-Length is rejected before reading, and an undeclared or lying length
 * stops at the limit. On a 413 the rest of the body stays unread, so the
 * caller must answer with `Connection: close`.
 */
export async function readSingleFileUpload(
  request: UploadRequest,
  options: { field: string; maxFileBytes: number },
): Promise<UploadResult> {
  const boundary = boundaryOf(request.headers['content-type']);
  if (!boundary) return { ok: false, code: 'UNSUPPORTED_MEDIA_TYPE' };
  const limit = options.maxFileBytes + MULTIPART_OVERHEAD_BYTES;
  const declared = request.headers['content-length'];
  if (typeof declared === 'string' && Number(declared) > limit)
    return { ok: false, code: 'PAYLOAD_TOO_LARGE' };
  const raw = await readBounded(request, limit);
  if (raw === 'TOO_LARGE') return { ok: false, code: 'PAYLOAD_TOO_LARGE' };
  if (raw === 'FAILED') return { ok: false, code: 'INVALID_REQUEST' };
  const parts = parseParts(raw, boundary);
  if (!parts) return { ok: false, code: 'INVALID_REQUEST' };
  if (parts.length > 1 || parts.some((p) => p.name !== options.field))
    return { ok: false, code: 'INVALID_REQUEST' };
  const file = parts[0]?.content;
  if (!file?.length) return { ok: false, code: 'VALIDATION_FAILED' };
  if (file.length > options.maxFileBytes)
    return { ok: false, code: 'PAYLOAD_TOO_LARGE' };
  return { ok: true, file };
}

function readBounded(
  request: Readable,
  limit: number,
): Promise<Buffer | 'TOO_LARGE' | 'FAILED'> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    const finish = (value: Buffer | 'TOO_LARGE' | 'FAILED') => {
      request.off('data', onData);
      request.off('end', onEnd);
      request.off('error', onError);
      request.off('aborted', onError);
      if (value !== 'FAILED' && !Buffer.isBuffer(value)) request.pause();
      resolve(value);
    };
    const onData = (chunk: Buffer) => {
      total += chunk.length;
      if (total > limit) return finish('TOO_LARGE');
      chunks.push(chunk);
    };
    const onEnd = () => finish(Buffer.concat(chunks, total));
    const onError = () => finish('FAILED');
    request.on('data', onData);
    request.on('end', onEnd);
    request.on('error', onError);
    request.on('aborted', onError);
  });
}

function parseParts(
  raw: Buffer,
  boundary: string,
): { name: string; content: Buffer }[] | null {
  const delimiter = Buffer.from(`--${boundary}`);
  const separator = Buffer.concat([CRLF, delimiter]);
  if (raw.indexOf(delimiter) !== 0) return null;
  const parts: { name: string; content: Buffer }[] = [];
  let offset = delimiter.length;
  for (;;) {
    if (raw.toString('latin1', offset, offset + 2) === '--') return parts;
    if (!raw.subarray(offset, offset + 2).equals(CRLF)) return null;
    offset += 2;
    const headerEnd = raw.indexOf(HEADER_END, offset);
    if (headerEnd < 0 || headerEnd - offset > MAX_HEADER_BYTES) return null;
    const name = dispositionName(raw.toString('utf8', offset, headerEnd));
    if (name === null) return null;
    const contentStart = headerEnd + HEADER_END.length;
    const next = raw.indexOf(separator, contentStart);
    if (next < 0) return null;
    parts.push({ name, content: raw.subarray(contentStart, next) });
    offset = next + separator.length;
  }
}

function dispositionName(headers: string): string | null {
  let name: string | null = null;
  for (const line of headers.split('\r\n')) {
    const colon = line.indexOf(':');
    if (colon < 1) return null;
    if (line.slice(0, colon).trim().toLowerCase() !== 'content-disposition')
      continue;
    const value = line.slice(colon + 1).trim();
    if (!/^form-data\s*(;|$)/i.test(value)) return null;
    const match = /;\s*name="([^"]{1,100})"/i.exec(value);
    if (!match || name !== null) return null;
    name = match[1];
  }
  return name;
}
