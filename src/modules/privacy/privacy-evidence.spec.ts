import { deflateSync } from 'node:zlib';
import sharp from 'sharp';
import {
  CLEAN_PAGE,
  EMPTY_SCRIPT_PAGE,
  asciiHex,
  objectStreamPdf,
} from '../../../test/helpers/object-stream-pdf.js';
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
  const chunks: Buffer[] = [
    Buffer.from('%PDF-1.7\n%\xe2\xe3\xcf\xd3\n', 'latin1'),
  ];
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
    [
      'versión desconocida',
      Buffer.concat([Buffer.from('%PDF-9.9'), pdf().subarray(8)]),
    ],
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
    [
      'JavaScript en OpenAction',
      { catalogExtra: '/OpenAction << /S /JavaScript /JS (app.alert(1)) >> ' },
    ],
    [
      'nombre escapado /J#61vaScript',
      { catalogExtra: '/OpenAction << /S /J#61vaScript /JS (x) >> ' },
    ],
    ['acción adicional /AA', { catalogExtra: '/AA << >> ' }],
    [
      'lanzamiento de programa',
      { extraObjects: ['<< /S /Launch /F (calc.exe) >>'] },
    ],
    [
      'archivo incrustado',
      { extraObjects: ['<< /Type /EmbeddedFile /Length 0 >>'] },
    ],
    ['formulario XFA', { catalogExtra: '/AcroForm << /XFA 9 0 R >> ' }],
    [
      'envío de formulario',
      { extraObjects: ['<< /S /SubmitForm /F (https://x.invalid) >>'] },
    ],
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

  describe('contenido activo escondido en flujos', () => {
    const JS = '5 0 << /S /JavaScript /JS (app.alert(1)) >>';
    const objectStream = (
      dictionary: string,
      body: Buffer,
      eol = '\n',
    ): Buffer =>
      Buffer.concat([
        Buffer.from(
          `<< /Type /ObjStm /N 1 /First 4 ${dictionary} /Length ${body.length} >>stream${eol}`,
          'latin1',
        ),
        body,
        Buffer.from('\nendstream', 'latin1'),
      ]);
    const ACTIVE = { ok: false, reason: 'ACTIVE_CONTENT' };
    const INVALID = { ok: false, reason: 'INVALID_FILE' };

    it.each([
      ['solo CR', '\r'],
      ['CRLF', '\r\n'],
      ['LF', '\n'],
    ])(
      'un ObjStm comprimido con JavaScript se rechaza con salto %s tras stream',
      async (_name, eol) => {
        const file = pdf({
          extraObjects: [
            objectStream(
              '/Filter /FlateDecode',
              deflateSync(Buffer.from(JS, 'latin1')),
              eol,
            ),
          ],
        });
        expect(await inspectEvidence(file)).toEqual(ACTIVE);
      },
    );

    it('un ObjStm sin filtro también se lee y se rechaza', async () => {
      const file = pdf({
        extraObjects: [objectStream('', Buffer.from(JS, 'latin1'))],
      });
      expect(await inspectEvidence(file)).toEqual(ACTIVE);
    });

    it('un ObjStm con predictor se rechaza: sus bytes inflados no son el texto', async () => {
      const columns = 44;
      const text = Buffer.from(JS.padEnd(columns, ' '), 'latin1');
      const first = Buffer.concat([
        Buffer.from([2]),
        Buffer.alloc(columns, 0x20),
      ]);
      const second = Buffer.concat([
        Buffer.from([2]),
        Buffer.from(text.map((byte) => (byte - 0x20 + 256) % 256)),
      ]);
      const body = deflateSync(Buffer.concat([first, second]));
      const file = pdf({
        extraObjects: [
          objectStream(
            `/Filter /FlateDecode /DecodeParms << /Predictor 12 /Columns ${columns} >>`,
            body,
          ),
        ],
      });
      expect(await inspectEvidence(file)).toEqual(INVALID);
    });

    it('un flujo con dos veces FlateDecode se rechaza: la segunda capa no se inspecciona', async () => {
      const inner = deflateSync(Buffer.from(JS, 'latin1'));
      const file = pdf({
        extraObjects: [
          objectStream(
            '/Filter [/FlateDecode /FlateDecode]',
            deflateSync(inner),
          ),
        ],
      });
      expect(await inspectEvidence(file)).toEqual(INVALID);
    });

    it('un nombre /obj dentro del diccionario no oculta el filtro opaco anterior', async () => {
      const hex = Buffer.from(
        Buffer.from(JS, 'latin1').toString('hex') + '>',
        'latin1',
      );
      const body = Buffer.concat([
        Buffer.from(
          `<< /Type /ObjStm /Filter /ASCIIHexDecode /Marca /obj /N 1 /First 4 /Length ${hex.length} >>\nstream\n`,
          'latin1',
        ),
        hex,
        Buffer.from('\nendstream', 'latin1'),
      ]);
      expect(await inspectEvidence(pdf({ extraObjects: [body] }))).toEqual(
        INVALID,
      );
    });

    it('un ObjStm limpio sigue aceptándose', async () => {
      const file = pdf({
        extraObjects: [
          objectStream(
            '/Filter /FlateDecode',
            deflateSync(Buffer.from('5 0 << /Type /Font /Subtype /Type1 >>')),
            '\r\n',
          ),
        ],
      });
      expect((await inspectEvidence(file)).ok).toBe(true);
    });
  });
  describe('filtros que no se pueden resolver ni inspeccionar', () => {
    const REFUSED = { ok: false, reason: 'INVALID_FILE' };
    const hexScript = asciiHex(EMPTY_SCRIPT_PAGE);

    it('un filtro indirecto sobre un ObjStm con una acción de cuerpo vacío se rechaza', async () => {
      const file = objectStreamPdf({
        dictionary: '/Filter 5 0 R',
        body: hexScript,
        objects: { 5: '/ASCIIHexDecode' },
      });
      expect(await inspectEvidence(file)).toEqual(REFUSED);
    });

    it('el mismo contenido con el filtro directo también se rechaza', async () => {
      const file = objectStreamPdf({
        dictionary: '/Filter /ASCIIHexDecode',
        body: hexScript,
      });
      expect(await inspectEvidence(file)).toEqual(REFUSED);
    });

    it('un filtro indirecto dentro de un arreglo se rechaza', async () => {
      const file = objectStreamPdf({
        dictionary: '/Filter [5 0 R]',
        body: hexScript,
        objects: { 5: '/ASCIIHexDecode' },
      });
      expect(await inspectEvidence(file)).toEqual(REFUSED);
    });

    it('parámetros de decodificación indirectos se rechazan aunque el filtro sea Flate', async () => {
      const file = objectStreamPdf({
        dictionary: '/Filter /FlateDecode /DecodeParms 5 0 R',
        body: deflateSync(Buffer.from(EMPTY_SCRIPT_PAGE, 'latin1')),
        objects: { 5: '<< /Predictor 12 /Columns 44 >>' },
      });
      expect(await inspectEvidence(file)).toEqual(REFUSED);
    });

    it.each([
      ['hexadecimal y Flate', '[/ASCIIHexDecode /FlateDecode]'],
      ['dos capas Flate', '[/FlateDecode /FlateDecode]'],
      ['Flate y un códec de imagen', '[/FlateDecode /DCTDecode]'],
    ])('una cadena de filtros (%s) se rechaza', async (_name, filter) => {
      const file = objectStreamPdf({
        dictionary: `/Filter ${filter}`,
        body: hexScript,
      });
      expect(await inspectEvidence(file)).toEqual(REFUSED);
    });

    it('un filtro desconocido y los datos en un archivo externo se rechazan', async () => {
      for (const dictionary of [
        '/Filter /FiltroNuevo',
        '/F (otro.bin)',
        '/FFilter /FlateDecode',
      ])
        expect(
          await inspectEvidence(
            objectStreamPdf({ dictionary, body: hexScript }),
          ),
        ).toEqual(REFUSED);
    });

    it('un flujo que no es ObjStm con filtro indirecto también se rechaza', async () => {
      const file = pdf({
        extraObjects: [
          Buffer.concat([
            Buffer.from(
              '<< /Filter 5 0 R /Length 4 >>\nstream\n4142\n',
              'latin1',
            ),
            Buffer.from('endstream', 'latin1'),
          ]),
        ],
      });
      expect(await inspectEvidence(file)).toEqual(REFUSED);
    });

    it('un nombre con escapes en el filtro se decodifica antes de decidir', async () => {
      const file = objectStreamPdf({
        dictionary: '/Filter /ASCII#48exDecode',
        body: hexScript,
      });
      expect(await inspectEvidence(file)).toEqual(REFUSED);
    });

    it('un PDF sencillo sin filtros se acepta', async () => {
      const file = objectStreamPdf({
        dictionary: '',
        body: Buffer.from(CLEAN_PAGE, 'latin1'),
      });
      expect((await inspectEvidence(file)).ok).toBe(true);
    });

    it('un PDF con compresión Flate directa y página limpia se acepta', async () => {
      const file = objectStreamPdf({
        dictionary: '/Filter /FlateDecode /DecodeParms << /Columns 1 >>',
        body: deflateSync(Buffer.from(CLEAN_PAGE, 'latin1')),
      });
      expect((await inspectEvidence(file)).ok).toBe(true);
    });

    it('la misma página con acción y Flate directa sigue rechazándose como contenido activo', async () => {
      const file = objectStreamPdf({
        dictionary: '/Filter /FlateDecode',
        body: deflateSync(Buffer.from(EMPTY_SCRIPT_PAGE, 'latin1')),
      });
      expect(await inspectEvidence(file)).toEqual({
        ok: false,
        reason: 'ACTIVE_CONTENT',
      });
    });
  });
});
