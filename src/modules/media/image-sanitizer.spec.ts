import { crc32, deflateSync } from 'node:zlib';
import { inspectImage, MAX_IMAGE_DIMENSION } from './image-sanitizer.js';

function chunk(type: string, data: Buffer = Buffer.alloc(0)) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'latin1');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])) >>> 0);
  return Buffer.concat([head, data, crc]);
}

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

/** Grayscale 8-bit, non-interlaced: one filter byte plus `width` bytes per row. */
function png(
  width: number,
  height: number,
  options: {
    extra?: Buffer[];
    rows?: Buffer;
    trailer?: Buffer;
    interlace?: number;
  } = {},
) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 0;
  ihdr[12] = options.interlace ?? 0;
  // Filter byte 0 followed by `width` gray samples on every row.
  const rows =
    options.rows ??
    Buffer.concat(
      Array.from({ length: height }, () =>
        Buffer.concat([Buffer.from([0]), Buffer.alloc(width, 7)]),
      ),
    );
  return Buffer.concat([
    PNG_SIGNATURE,
    chunk('IHDR', ihdr),
    ...(options.extra ?? []),
    chunk('IDAT', deflateSync(rows)),
    chunk('IEND'),
    options.trailer ?? Buffer.alloc(0),
  ]);
}

function segment(marker: number, payload: Buffer) {
  const head = Buffer.from([0xff, marker, 0, 0]);
  head.writeUInt16BE(payload.length + 2, 2);
  return Buffer.concat([head, payload]);
}

function jpeg(
  width: number,
  height: number,
  options: { sof?: number; components?: number; trailer?: Buffer } = {},
) {
  const components = options.components ?? 3;
  const sof = Buffer.alloc(6 + components * 3);
  sof[0] = 8;
  sof.writeUInt16BE(height, 1);
  sof.writeUInt16BE(width, 3);
  sof[5] = components;
  for (let i = 0; i < components; i++) sof.set([i + 1, 0x11, 0], 6 + i * 3);
  const sos = Buffer.alloc(4 + components * 2);
  sos[0] = components;
  for (let i = 0; i < components; i++) sos.set([i + 1, 0], 1 + i * 2);
  sos.set([0, 63, 0], 1 + components * 2);
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    segment(0xe0, Buffer.from('JFIF\0\x01\x01\0\0\x01\0\x01\0\0', 'latin1')),
    segment(0xe1, Buffer.from('Exif\0\0GPS 19.4326,-99.1332', 'latin1')),
    segment(0xfe, Buffer.from('comentario privado', 'utf8')),
    segment(0xdb, Buffer.alloc(65, 1)),
    segment(options.sof ?? 0xc0, sof),
    segment(0xc4, Buffer.alloc(29, 0)),
    segment(0xda, sos),
    Buffer.from([0x12, 0xff, 0x00, 0x34, 0xff, 0xd0, 0x56]),
    Buffer.from([0xff, 0xd9]),
    options.trailer ?? Buffer.alloc(0),
  ]);
}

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

function riff(chunks: Buffer[]) {
  const body = Buffer.concat([Buffer.from('WEBP', 'latin1'), ...chunks]);
  const head = Buffer.alloc(8);
  head.write('RIFF', 0, 'latin1');
  head.writeUInt32LE(body.length, 4);
  return Buffer.concat([head, body]);
}

function vp8l(width: number, height: number) {
  const data = Buffer.alloc(10, 0);
  data[0] = 0x2f;
  data.writeUInt32LE(((width - 1) | ((height - 1) << 14)) >>> 0, 1);
  return riffChunk('VP8L', data);
}

function vp8(width: number, height: number) {
  const data = Buffer.alloc(14, 0);
  data[0] = 0x10; // key frame, version 0, show_frame
  data.set([0x9d, 0x01, 0x2a], 3);
  data.writeUInt16LE(width, 6);
  data.writeUInt16LE(height, 8);
  return riffChunk('VP8 ', data);
}

function vp8x(width: number, height: number, flags: number) {
  const data = Buffer.alloc(10, 0);
  data[0] = flags;
  data.writeUIntLE(width - 1, 4, 3);
  data.writeUIntLE(height - 1, 7, 3);
  return riffChunk('VP8X', data);
}

describe('inspectImage', () => {
  it('acepta PNG válido, conserva píxeles y retira texto, EXIF y bytes sobrantes', async () => {
    const original = png(3, 2, {
      extra: [
        chunk('tEXt', Buffer.from('Author\0Nombre Real', 'latin1')),
        chunk('eXIf', Buffer.from('MM\0*GPS', 'latin1')),
        chunk('gAMA', Buffer.from([0, 0, 0xb1, 0x8f])),
      ],
      trailer: Buffer.from('<?php echo 1; ?>'),
    });
    const result = await inspectImage(original);
    expect(result).toMatchObject({
      ok: true,
      contentType: 'image/png',
      width: 3,
      height: 2,
    });
    if (!result.ok) return;
    const text = result.data.toString('latin1');
    expect(text).not.toContain('Nombre Real');
    expect(text).not.toContain('eXIf');
    expect(text).not.toContain('php');
    expect(text).toContain('gAMA');
    expect(result.data.subarray(-12)).toEqual(chunk('IEND'));
  });

  it('rechaza PNG con CRC alterado, datos comprimidos incompletos o filtros inválidos', async () => {
    const broken = png(2, 2);
    broken[PNG_SIGNATURE.length + 8 + 13] ^= 0xff;
    expect(await inspectImage(broken)).toEqual({
      ok: false,
      reason: 'INVALID_IMAGE',
    });
    expect(
      await inspectImage(png(4, 4, { rows: Buffer.alloc(3 * 5) })),
    ).toEqual({ ok: false, reason: 'INVALID_IMAGE' });
    expect(await inspectImage(png(2, 2, { rows: Buffer.alloc(6, 9) }))).toEqual(
      { ok: false, reason: 'INVALID_IMAGE' },
    );
  });

  it('acepta PNG entrelazado con el tamaño exacto de sus siete pasadas', async () => {
    // 2x2 grayscale Adam7: passes 1 (1x1), 6 (1x1), 7 (2x1) -> 2 + 2 + 3 bytes.
    const rows = Buffer.from([0, 1, 0, 2, 0, 3, 4]);
    expect(await inspectImage(png(2, 2, { rows, interlace: 1 }))).toMatchObject(
      { ok: true, width: 2, height: 2 },
    );
  });

  it('rechaza dimensiones mayores a 4096 antes de descomprimir', async () => {
    const result = await inspectImage(
      png(MAX_IMAGE_DIMENSION + 1, 1, { rows: Buffer.alloc(1) }),
    );
    expect(result).toEqual({ ok: false, reason: 'DIMENSIONS_EXCEEDED' });
  });

  it('acepta JPEG base y progresivo sin segmentos APPn ni comentarios', async () => {
    for (const sof of [0xc0, 0xc2]) {
      const result = await inspectImage(
        jpeg(640, 480, { sof, trailer: Buffer.from('zip') }),
      );
      expect(result).toMatchObject({
        ok: true,
        contentType: 'image/jpeg',
        width: 640,
        height: 480,
      });
      if (!result.ok) return;
      const text = result.data.toString('latin1');
      expect(text).not.toContain('Exif');
      expect(text).not.toContain('JFIF');
      expect(text).not.toContain('comentario');
      expect(result.data.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
      expect(result.data.subarray(-2)).toEqual(Buffer.from([0xff, 0xd9]));
      // Entropy-coded data, stuffed bytes and restart markers are preserved.
      expect(result.data.includes(Buffer.from([0x12, 0xff, 0x00, 0x34]))).toBe(
        true,
      );
    }
  });

  it('rechaza JPEG sin fin, aritmético, CMYK o con dimensiones excesivas', async () => {
    const truncated = jpeg(10, 10).subarray(0, -2);
    expect(await inspectImage(truncated)).toEqual({
      ok: false,
      reason: 'INVALID_IMAGE',
    });
    expect(await inspectImage(jpeg(10, 10, { sof: 0xc9 }))).toEqual({
      ok: false,
      reason: 'INVALID_IMAGE',
    });
    expect(await inspectImage(jpeg(10, 10, { components: 4 }))).toEqual({
      ok: false,
      reason: 'INVALID_IMAGE',
    });
    expect(await inspectImage(jpeg(5000, 10))).toEqual({
      ok: false,
      reason: 'DIMENSIONS_EXCEEDED',
    });
    expect(await inspectImage(jpeg(10, 0))).toEqual({
      ok: false,
      reason: 'INVALID_IMAGE',
    });
  });

  it('acepta WebP simple con pérdida y sin pérdida', async () => {
    expect(await inspectImage(riff([vp8(320, 200)]))).toMatchObject({
      ok: true,
      contentType: 'image/webp',
      width: 320,
      height: 200,
    });
    expect(await inspectImage(riff([vp8l(17, 9)]))).toMatchObject({
      ok: true,
      width: 17,
      height: 9,
    });
  });

  it('WebP extendido: retira EXIF, XMP e ICC y conserva el canal alfa', async () => {
    const original = riff([
      vp8x(8, 8, 0x10 | 0x08 | 0x04 | 0x20),
      riffChunk('ICCP', Buffer.from('perfil')),
      riffChunk('ALPH', Buffer.from([0, 1, 2])),
      vp8(8, 8),
      riffChunk('EXIF', Buffer.from('GPS privado')),
      riffChunk('XMP ', Buffer.from('<x:xmpmeta/>')),
    ]);
    const result = await inspectImage(original);
    expect(result).toMatchObject({ ok: true, width: 8, height: 8 });
    if (!result.ok) return;
    const text = result.data.toString('latin1');
    expect(text).not.toContain('GPS');
    expect(text).not.toContain('xmpmeta');
    expect(text).not.toContain('perfil');
    expect(text).toContain('ALPH');
    expect(result.data[20]).toBe(0x10);
    expect(result.data.readUInt32LE(4)).toBe(result.data.length - 8);
  });

  it('rechaza WebP animado, con lienzo distinto o con tamaño RIFF falso', async () => {
    expect(await inspectImage(riff([vp8x(8, 8, 0x02), vp8(8, 8)]))).toEqual({
      ok: false,
      reason: 'INVALID_IMAGE',
    });
    expect(await inspectImage(riff([vp8x(9, 8, 0), vp8(8, 8)]))).toEqual({
      ok: false,
      reason: 'INVALID_IMAGE',
    });
    const lying = riff([vp8l(4, 4)]);
    lying.writeUInt32LE(lying.length + 100, 4);
    expect(await inspectImage(lying)).toEqual({
      ok: false,
      reason: 'INVALID_IMAGE',
    });
  });

  it('identifica el tipo por contenido, no por extensión o encabezados declarados', async () => {
    for (const bytes of [
      Buffer.from('GIF89a........'),
      Buffer.from('%PDF-1.7\n'),
      Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'),
      Buffer.alloc(0),
    ])
      expect(await inspectImage(bytes)).toEqual({
        ok: false,
        reason: 'UNSUPPORTED_TYPE',
      });
  });
});
