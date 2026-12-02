import { constants, inflateSync } from 'node:zlib';
import {
  inspectImage,
  type ImageContentType,
} from '../media/image-sanitizer.js';

/** PrivacyAttachmentInput: 10 MiB per file. */
export const EVIDENCE_MAX_BYTES = 10 * 1024 * 1024;
/** Total bytes a PDF may inflate to while its compressed streams are inspected. */
const INFLATE_BUDGET_BYTES = 32 * 1024 * 1024;
const TAIL_BYTES = 1024;

export type EvidenceContentType = ImageContentType | 'application/pdf';
export type EvidenceInspection =
  | {
      ok: true;
      contentType: EvidenceContentType;
      /** PDFs are kept byte for byte; images are re-encoded without metadata. */
      data: Buffer;
      width: number | null;
      height: number | null;
    }
  | {
      ok: false;
      reason:
        | 'UNSUPPORTED_TYPE'
        | 'INVALID_FILE'
        | 'ACTIVE_CONTENT'
        | 'DIMENSIONS_EXCEEDED';
    };
type Failure = Extract<EvidenceInspection, { ok: false }>;
const INVALID: Failure = { ok: false, reason: 'INVALID_FILE' };
const ACTIVE: Failure = { ok: false, reason: 'ACTIVE_CONTENT' };

/**
 * PDF names that run code, open other files or carry other files. A PDF
 * evidence is read by a person, so none of them is needed. URI links are kept.
 */
const ACTIVE_NAMES = new Set([
  'JavaScript',
  'JS',
  'AA',
  'OpenAction',
  'Launch',
  'EmbeddedFile',
  'EmbeddedFiles',
  'FileAttachment',
  'RichMedia',
  'XFA',
  'SubmitForm',
  'ImportData',
  'GoToR',
  'GoToE',
  'Sound',
  'Movie',
]);
/** Filters whose output cannot be inspected here; image codecs carry no names. */
const OPAQUE_FILTERS = new Set([
  'ASCIIHexDecode',
  'ASCII85Decode',
  'LZWDecode',
  'RunLengthDecode',
  'Crypt',
  'AHx',
  'A85',
  'LZW',
  'RL',
]);

/** Filters whose output is inspected here (Flate) or is an image codec that carries no names. */
const ALLOWED_FILTERS = new Set([
  'FlateDecode',
  'Fl',
  'DCTDecode',
  'DCT',
  'CCITTFaxDecode',
  'CCF',
  'JBIG2Decode',
  'JPXDecode',
]);
/** Keys that move the stream data or its decoding out of the file. */
const EXTERNAL_KEYS = new Set(['F', 'FFilter', 'FDecodeParms']);

type PdfValue =
  | { kind: 'name'; name: string }
  | { kind: 'ref' }
  | { kind: 'null' }
  | { kind: 'other' }
  | { kind: 'array'; items: PdfValue[] }
  | { kind: 'dict'; entries: Map<string, PdfValue> };

const BLANK = /[\0\t\n\f\r ]/;
const DELIMITER = /[()<>[\]{}/%]/;
const MAX_DEPTH = 16;

function decodeName(raw: string): string {
  return raw.replace(/#([0-9A-Fa-f]{2})/g, (_, hex: string) =>
    String.fromCharCode(parseInt(hex, 16)),
  );
}

/**
 * Reads one direct PDF object from a stream dictionary. Anything it does not
 * recognize returns null, so the caller refuses the file instead of guessing.
 */
function readValue(
  text: string,
  at: number,
  depth: number,
): { value: PdfValue; next: number } | null {
  if (depth > MAX_DEPTH) return null;
  let i = at;
  while (i < text.length && BLANK.test(text[i])) i += 1;
  if (i >= text.length) return null;
  if (text.startsWith('<<', i)) {
    const entries = new Map<string, PdfValue>();
    i += 2;
    for (;;) {
      while (i < text.length && BLANK.test(text[i])) i += 1;
      if (text.startsWith('>>', i))
        return { value: { kind: 'dict', entries }, next: i + 2 };
      const key = readValue(text, i, depth + 1);
      if (!key || key.value.kind !== 'name') return null;
      const item = readValue(text, key.next, depth + 1);
      if (!item) return null;
      entries.set(key.value.name, item.value);
      i = item.next;
    }
  }
  if (text[i] === '[') {
    const items: PdfValue[] = [];
    i += 1;
    for (;;) {
      while (i < text.length && BLANK.test(text[i])) i += 1;
      if (text[i] === ']')
        return { value: { kind: 'array', items }, next: i + 1 };
      const item = readValue(text, i, depth + 1);
      if (!item) return null;
      items.push(item.value);
      i = item.next;
    }
  }
  if (text[i] === '/') {
    let j = i + 1;
    while (j < text.length && !BLANK.test(text[j]) && !DELIMITER.test(text[j]))
      j += 1;
    return {
      value: { kind: 'name', name: decodeName(text.slice(i + 1, j)) },
      next: j,
    };
  }
  if (text[i] === '(') {
    let nesting = 0;
    for (let j = i; j < text.length; j += 1) {
      if (text[j] === '\\') j += 1;
      else if (text[j] === '(') nesting += 1;
      else if (text[j] === ')' && --nesting === 0)
        return { value: { kind: 'other' }, next: j + 1 };
    }
    return null;
  }
  if (text[i] === '<') {
    const close = text.indexOf('>', i);
    return close < 0 ? null : { value: { kind: 'other' }, next: close + 1 };
  }
  const reference =
    /^\d+[\0\t\n\f\r ]+\d+[\0\t\n\f\r ]+R(?![^\0\t\n\f\r ()<>[\]{}/%])/.exec(
      text.slice(i, i + 48),
    );
  if (reference)
    return { value: { kind: 'ref' }, next: i + reference[0].length };
  const word =
    /^(?:[+-]?(?:\d+\.?\d*|\.\d+)|true|false|null)(?![^\0\t\n\f\r ()<>[\]{}/%])/.exec(
      text.slice(i, i + 48),
    );
  if (!word) return null;
  return {
    value: { kind: word[0] === 'null' ? 'null' : 'other' },
    next: i + word[0].length,
  };
}

/**
 * The decoders a stream asks for, read only from direct objects. A filter or
 * its parameters held in another object, a chain of decoders, an unknown
 * decoder or data kept in an external file cannot be inspected here, so they
 * return null and the file is refused.
 */
function streamFilters(dictionary: string): string[] | null {
  const read = readValue(dictionary, 0, 0);
  if (!read || read.value.kind !== 'dict') return null;
  if (dictionary.slice(read.next).trim() !== '') return null;
  const { entries } = read.value;
  for (const key of entries.keys()) if (EXTERNAL_KEYS.has(key)) return null;
  const parameters = (value: PdfValue | undefined): boolean =>
    value === undefined ||
    value.kind === 'null' ||
    value.kind === 'dict' ||
    (value.kind === 'array' &&
      value.items.every((i) => i.kind === 'null' || i.kind === 'dict'));
  if (!parameters(entries.get('DecodeParms')) || !parameters(entries.get('DP')))
    return null;
  const filter = entries.get('Filter');
  if (filter === undefined) return [];
  const used = filter.kind === 'array' ? filter.items : [filter];
  const found: string[] = [];
  for (const item of used) {
    if (item.kind !== 'name' || !ALLOWED_FILTERS.has(item.name)) return null;
    found.push(item.name);
  }
  return found.length > 1 ? null : found;
}

/** Decodes `#xx` escapes, so `/J#61vaScript` is read as `/JavaScript`. */
function names(text: string): string[] {
  const found: string[] = [];
  for (const match of text.matchAll(/\/([^\s/<>[\]()%{}]*)/g))
    found.push(
      match[1].replace(/#([0-9A-Fa-f]{2})/g, (_, hex: string) =>
        String.fromCharCode(parseInt(hex, 16)),
      ),
    );
  return found;
}

function hasActiveName(text: string): boolean | 'ENCRYPTED' {
  for (const name of names(text)) {
    if (name === 'Encrypt') return 'ENCRYPTED';
    if (ACTIVE_NAMES.has(name)) return true;
  }
  return false;
}

/**
 * The dictionary of the object that owns a stream: from the first `n g obj`
 * after the previous `endobj` up to the `stream` keyword. It must be a
 * complete `<< ... >>`, so a name like `/obj` inside it cannot cut it short
 * and hide a filter; anything else is refused by the caller.
 */
function streamDictionary(text: string, keyword: number): string | null {
  const previous = text.lastIndexOf('endobj', keyword);
  const header = /\d+\s+\d+\s+obj\b/g;
  header.lastIndex = previous < 0 ? 0 : previous + 6;
  const match = header.exec(text);
  if (!match || match.index + match[0].length > keyword) return null;
  const dictionary = text.slice(match.index + match[0].length, keyword).trim();
  return dictionary.startsWith('<<') && dictionary.endsWith('>>')
    ? dictionary
    : null;
}

/**
 * Signature `%PDF-1.0`..`%PDF-2.0`, a final `startxref` that points to a
 * cross-reference table or stream inside the file, `%%EOF` at the end and a
 * document catalog. Then every name of the file and of its Flate streams is
 * read: active content, encryption or filters that hide content are refused.
 */
function inspectPdf(bytes: Buffer): EvidenceInspection {
  if (!/^%PDF-(?:1\.[0-7]|2\.0)[\r\n\s%]/.test(bytes.toString('latin1', 0, 10)))
    return INVALID;
  const tail = bytes.toString('latin1', Math.max(0, bytes.length - TAIL_BYTES));
  const end = /startxref\s+(\d{1,10})\s+%%EOF\s*$/.exec(tail);
  if (!end) return INVALID;
  const xref = Number(end[1]);
  if (!(xref > 0 && xref < bytes.length)) return INVALID;
  const atXref = bytes.toString('latin1', xref, xref + 32);
  if (!/^(?:xref\s|\d+\s+\d+\s+obj\b)/.test(atXref)) return INVALID;

  const text = bytes.toString('latin1');
  // Stream bodies are binary: names are read only outside them, and inside
  // the Flate ones once inflated, so random bytes never look like `/JS`.
  const streams: { start: number; stop: number; keyword: number }[] = [];
  const pattern = /\bstream(\r\n|\n|\r)/g;
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    const start = match.index + match[0].length;
    const stop = text.indexOf('endstream', start);
    if (stop < 0) return INVALID;
    streams.push({ start, stop, keyword: match.index });
    pattern.lastIndex = stop;
  }
  let outside = '';
  let cursor = 0;
  for (const s of streams) {
    outside += text.slice(cursor, s.start);
    cursor = s.stop;
  }
  outside += text.slice(cursor);
  const outer = hasActiveName(outside);
  if (outer === 'ENCRYPTED') return INVALID;
  if (outer) return ACTIVE;
  if (!names(outside).includes('Root') || !/\/Type\s*\/Catalog\b/.test(outside))
    return INVALID;

  let budget = INFLATE_BUDGET_BYTES;
  for (const { start, stop, keyword } of streams) {
    const dictionary = streamDictionary(text, keyword);
    if (dictionary === null) return INVALID;
    const filters = names(dictionary);
    if (filters.some((f) => OPAQUE_FILTERS.has(f))) return INVALID;
    const decoders = streamFilters(dictionary);
    if (decoders === null) return INVALID;
    const flate = decoders.filter((f) => f === 'FlateDecode' || f === 'Fl');
    // Object streams hold dictionaries, so they are always read, compressed
    // or not, and only as plain Flate: a predictor rewrites the bytes after
    // inflating and would hide the names from this check.
    const holdsObjects = filters.includes('ObjStm');
    if (holdsObjects && filters.includes('Predictor')) return INVALID;
    if (!flate.length && !holdsObjects) continue;
    let content: Buffer;
    if (!flate.length) content = bytes.subarray(start, stop);
    else {
      try {
        // Partial output like lenient readers: a truncated stream is still read.
        content = inflateSync(bytes.subarray(start, stop), {
          finishFlush: constants.Z_SYNC_FLUSH,
          maxOutputLength: budget,
        });
      } catch (error) {
        if ((error as { code?: string }).code === 'ERR_BUFFER_TOO_LARGE')
          return INVALID;
        if (holdsObjects) return INVALID;
        continue;
      }
      budget -= content.length;
      if (budget <= 0) return INVALID;
    }
    const inner = hasActiveName(content.toString('latin1'));
    if (inner === 'ENCRYPTED') return INVALID;
    if (inner) return ACTIVE;
  }
  return {
    ok: true,
    contentType: 'application/pdf',
    data: bytes,
    width: null,
    height: null,
  };
}

/**
 * Evidence attached to a privacy case: PNG/JPEG/WebP or PDF, identified by
 * signature, never by name or declared type. Images reuse the avatar
 * sanitizer (decoded, re-encoded, metadata removed); PDFs are checked by
 * structure and refused when they carry active content.
 */
export async function inspectEvidence(
  bytes: Buffer,
): Promise<EvidenceInspection> {
  if (bytes.length > EVIDENCE_MAX_BYTES) return INVALID;
  if (bytes.toString('latin1', 0, 5) === '%PDF-') return inspectPdf(bytes);
  const image = await inspectImage(bytes, EVIDENCE_MAX_BYTES);
  if (image.ok)
    return {
      ok: true,
      contentType: image.contentType,
      data: image.data,
      width: image.width,
      height: image.height,
    };
  if (image.reason === 'UNSUPPORTED_TYPE')
    return { ok: false, reason: 'UNSUPPORTED_TYPE' };
  return image.reason === 'DIMENSIONS_EXCEEDED'
    ? { ok: false, reason: 'DIMENSIONS_EXCEEDED' }
    : INVALID;
}
