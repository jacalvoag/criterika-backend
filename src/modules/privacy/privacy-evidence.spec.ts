import { deflateSync } from 'node:zlib';
import sharp from 'sharp';
import { EVIDENCE_MAX_BYTES, inspectEvidence } from './privacy-evidence.js';

/** Builds a structurally valid PDF with a real cross-reference table. */
function pdf(
  options: {
    catalogExtra?: string;
    extraObjects?: (string | Buffer)[];
    trailerExtra?: string;
    xrefOffset?: (real: number) => number;
    eof?: boolean;
  } = {},
): Buffer {
  const objects: (string | Buffer)[] = [
    `<< /Type /Catalog /Pages 2 0 R ${options.catalogExtra ?? ''}>>`,
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>',
    ...(options.extraObjects ?? []),
  ];
  const chunks: Buffer[] = [Buffer.from('%PDF-1.7\n%\xe2\xe3\xcf\xd3\n', 'latin1')];
  const offsets: number[] = [];
  let length = chunks[0].length;
  objects.forEach((body, index) => {
    offsets.push(length);
    const object = Buffer.concat([
      Buffer.from(`${index + 1} 0 obj\n`, 'latin1'),
      Buffer.isBuffer(body) ? body : Buffer.from(body, 'latin1'),
      Buffer.from('\nendobj\n', 'latin1'),
    ]);
    chunks.push(object);
    length += object.length;
  });
  const xref = length;
  const table =
    `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n` +
    offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('') +
    `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R ${options.trailerExtra ?? ''}>>\n` +
    `startxref\n${(options.xrefOffset ?? ((x) => x))(xref)}\n` +
    (options.eof === false ? '' : '%%EOF\n');
  chunks.push(Buffer.from(table, 'latin1'));
  return Buffer.concat(chunks);
}

function flateStream(text: string): Buffer {
  const data = deflateSync(Buffer.from(text, 'latin1'));
  return Buffer.concat([
    Buffer.from(
      `<< /Type /ObjStm /N 1 /First 4 /Filter /FlateDecode /Length ${data.length} >>\nstream\n`,
      'latin1',
    ),
    data,
    Buffer.from('\nendstream', 'latin1'),
  ]);
}

describe('inspectEvidence', () => {
  it('acepta un PDF con firma, tabla de referencias y catálogo, sin reescribirlo', async () => {
    const file = pdf();
    const result = await inspectEvidence(file);
    expect(result).toEqual({
      ok: true,
      contentType: 'application/pdf',
      data: file,
      width: null,
      height: null,
    });
  });

  it('identifica el tipo por firma: texto o extensiones engañosas son 415', async () => {
    expect(await inspectEvidence(Buffer.from('hola, soy un pdf'))).toEqual({
      ok: false,
      reason: 'UNSUPPORTED_TYPE',
    });
    expect(
      await inspectEvidence(Buffer.from('<html><script>x</script></html>')),
    ).toEqual({ ok: false, reason: 'UNSUPPORTED_TYPE' });
  });

  it.each([
    ['sin %%EOF', pdf({ eof: false })],
    ['startxref fuera del archivo', pdf({ xrefOffset: () => 999_999 })],
    ['startxref que no apunta a la tabla', pdf({ xrefOffset: (x) => x - 7 })],
    ['solo cabecera', Buffer.from('%PDF-1.4\n%%EOF\n', 'latin1')],
    ['versión desconocida', Buffer.concat([Buffer.from('%PDF-9.9'), pdf().subarray(8)])],
  ])('rechaza estructura inválida: %s', async (_name, file) => {
    expect(await inspectEvidence(file)).toEqual({
      ok: false,
      reason: 'INVALID_FILE',
    });
  });

  it('rechaza PDF cifrado: su contenido no puede inspeccionarse', async () => {
    expect(
      await inspectEvidence(pdf({ trailerExtra: '/Encrypt 9 0 R ' })),
    ).toEqual({ ok: false, reason: 'INVALID_FILE' });
  });

  it.each([
    ['JavaScript en OpenAction', { catalogExtra: '/OpenAction << /S /JavaScript /JS (app.alert(1)) >> ' }],
    ['nombre escapado /J#61vaScript', { catalogExtra: '/OpenAction << /S /J#61vaScript /JS (x) >> ' }],
    ['acción adicional /AA', { catalogExtra: '/AA << >> ' }],
    ['lanzamiento de programa', { extraObjects: ['<< /S /Launch /F (calc.exe) >>'] }],
    ['archivo incrustado', { extraObjects: ['<< /Type /EmbeddedFile /Length 0 >>'] }],
    ['formulario XFA', { catalogExtra: '/AcroForm << /XFA 9 0 R >> ' }],
    ['envío de formulario', { extraObjects: ['<< /S /SubmitForm /F (https://x.invalid) >>'] }],
  ])('rechaza contenido activo: %s', async (_name, options) => {
    expect(await inspectEvidence(pdf(options))).toEqual({
      ok: false,
      reason: 'ACTIVE_CONTENT',
    });
  });

  it('inspecciona flujos comprimidos: JavaScript dentro de un ObjStm se rechaza', async () => {
    const hidden = flateStream('5 0 << /S /JavaScript /JS (app.alert(1)) >>');
    expect(await inspectEvidence(pdf({ extraObjects: [hidden] }))).toEqual({
      ok: false,
      reason: 'ACTIVE_CONTENT',
    });
    const clean = flateStream('5 0 << /Type /Font /Subtype /Type1 >>');
    expect((await inspectEvidence(pdf({ extraObjects: [clean] }))).ok).toBe(
      true,
    );
  });

  it('rechaza un flujo que se infla por encima del presupuesto (bomba de compresión)', async () => {
    const bomb = deflateSync(Buffer.alloc(40 * 1024 * 1024));
    const stream = Buffer.concat([
      Buffer.from(
        `<< /Filter /FlateDecode /Length ${bomb.length} >>\nstream\n`,
        'latin1',
      ),
      bomb,
      Buffer.from('\nendstream', 'latin1'),
    ]);
    expect(await inspectEvidence(pdf({ extraObjects: [stream] }))).toEqual({
      ok: false,
      reason: 'INVALID_FILE',
    });
  });

  it('las imágenes se validan y se recodifican con el sanitizador compartido', async () => {
    const png = await sharp({
      create: { width: 3, height: 2, channels: 3, background: '#ffffff' },
    })
      .withMetadata({ exif: { IFD0: { Copyright: 'dato personal' } } })
      .png()
      .toBuffer();
    const result = await inspectEvidence(png);
    expect(result).toMatchObject({
      ok: true,
      contentType: 'image/png',
      width: 3,
      height: 2,
    });
    if (!result.ok) return;
    expect(result.data.includes(Buffer.from('dato personal'))).toBe(false);
    expect(await inspectEvidence(png.subarray(0, 40))).toEqual({
      ok: false,
      reason: 'INVALID_FILE',
    });
  });

  it('nada mayor que 10 MiB llega al análisis', async () => {
    const big = Buffer.concat([pdf(), Buffer.alloc(EVIDENCE_MAX_BYTES)]);
    expect(await inspectEvidence(big)).toEqual({
      ok: false,
      reason: 'INVALID_FILE',
    });
  });
});
