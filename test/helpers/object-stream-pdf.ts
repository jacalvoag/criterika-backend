/** Page 3 of the fixture: a link-free page whose action holds an empty script. */
export const EMPTY_SCRIPT_PAGE =
  '3 0 << /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /AA << /O << /S /JavaScript /JS () >> >> >>';

/** Page 3 of the fixture without any action. */
export const CLEAN_PAGE =
  '3 0 << /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>';

export function asciiHex(text: string): Buffer {
  return Buffer.from(
    Buffer.from(text, 'latin1').toString('hex') + '>',
    'latin1',
  );
}

/**
 * A readable one-page PDF whose page lives in an object stream and whose
 * cross-reference is a stream too, so an independent reader resolves it.
 * `dictionary` adds entries to the object stream and `objects` adds plain
 * objects by number (4 and 9 are taken).
 */
export function objectStreamPdf(options: {
  dictionary: string;
  body: Buffer;
  objects?: Record<number, string>;
}): Buffer {
  const head = Buffer.from('%PDF-1.7\n%\xe2\xe3\xcf\xd3\n', 'latin1');
  const plain: Record<number, string> = {
    1: '<< /Type /Catalog /Pages 2 0 R >>',
    2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    ...(options.objects ?? {}),
  };
  const chunks: Buffer[] = [head];
  const offsets = new Map<number, number>();
  let length = head.length;
  const add = (number: number, content: Buffer) => {
    const object = Buffer.concat([
      Buffer.from(`${number} 0 obj\n`, 'latin1'),
      content,
      Buffer.from('\nendobj\n', 'latin1'),
    ]);
    offsets.set(number, length);
    chunks.push(object);
    length += object.length;
  };
  for (const [number, body] of Object.entries(plain))
    add(Number(number), Buffer.from(body, 'latin1'));
  add(
    4,
    Buffer.concat([
      Buffer.from(
        `<< /Type /ObjStm /N 1 /First 4 ${options.dictionary} /Length ${options.body.length} >>\nstream\n`,
        'latin1',
      ),
      options.body,
      Buffer.from('\nendstream', 'latin1'),
    ]),
  );
  const entry = (type: number, field: number, generation: number) => {
    const row = Buffer.alloc(7);
    row.writeUInt8(type, 0);
    row.writeUInt32BE(field, 1);
    row.writeUInt16BE(generation, 5);
    return row;
  };
  const rows = [entry(0, 0, 65535)];
  for (let number = 1; number <= 9; number += 1) {
    if (number === 3) rows.push(entry(2, 4, 0));
    else if (number === 9) rows.push(entry(1, length, 0));
    else
      rows.push(
        entry(offsets.has(number) ? 1 : 0, offsets.get(number) ?? 0, 0),
      );
  }
  const table = Buffer.concat(rows);
  const xref = length;
  chunks.push(
    Buffer.from(
      `9 0 obj\n<< /Type /XRef /Size 10 /W [1 4 2] /Root 1 0 R /Length ${table.length} >>\nstream\n`,
      'latin1',
    ),
    table,
    Buffer.from(`\nendstream\nendobj\nstartxref\n${xref}\n%%EOF\n`, 'latin1'),
  );
  return Buffer.concat(chunks);
}
