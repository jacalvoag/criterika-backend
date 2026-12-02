import sharp from 'sharp';
import {
  MAX_MEDIA_BYTES,
  MediaImageProcessor,
  MediaRejected,
  sniffImage,
} from './media-image-processor.js';

const raster = (width = 8, height = 6) =>
  sharp({
    create: {
      width,
      height,
      channels: 3,
      background: { r: 200, g: 30, b: 30 },
    },
  });

const reject = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(MediaRejected);
    return error as MediaRejected;
  }
  throw new Error('Se esperaba un rechazo.');
};

describe('MediaImageProcessor', () => {
  const processor = new MediaImageProcessor();

  it.each([
    ['png', 'image/png'],
    ['jpeg', 'image/jpeg'],
    ['webp', 'image/webp'],
  ] as const)(
    'acepta %s, lo recodifica y mide sus dimensiones',
    async (format, type) => {
      const input = await raster(8, 6).toFormat(format).toBuffer();
      const out = await processor.process(input);
      expect(out).toMatchObject({ contentType: type, width: 8, height: 6 });
      expect((await sharp(out.bytes).metadata()).format).toBe(format);
      expect(out.sha256).toHaveLength(32);
    },
  );

  it('elimina EXIF y comentarios del original', async () => {
    const input = await raster()
      .jpeg()
      .withExif({ IFD0: { Copyright: 'dato-de-prueba-privado' } })
      .toBuffer();
    expect(input.includes(Buffer.from('dato-de-prueba-privado'))).toBe(true);
    const out = await processor.process(input);
    expect(out.bytes.includes(Buffer.from('dato-de-prueba-privado'))).toBe(
      false,
    );
    expect((await sharp(out.bytes).metadata()).exif).toBeUndefined();
  });

  it('aplica la orientación EXIF antes de quitarla', async () => {
    const input = await raster(10, 4)
      .jpeg()
      .withMetadata({ orientation: 6 })
      .toBuffer();
    const out = await processor.process(input);
    expect([out.width, out.height]).toEqual([4, 10]);
  });

  it('descarta datos añadidos tras el final de la imagen', async () => {
    const png = await raster().png().toBuffer();
    const out = await processor.process(
      Buffer.concat([png, Buffer.from('SECRETO-AL-FINAL')]),
    );
    expect(out.bytes.includes(Buffer.from('SECRETO-AL-FINAL'))).toBe(false);
  });

  it('rechaza tipos no admitidos aunque el contenido sea legible', async () => {
    const gif = await raster().gif().toBuffer();
    expect((await reject(processor.process(gif))).code).toBe(
      'UNSUPPORTED_MEDIA_TYPE',
    );
    for (const bytes of [
      Buffer.from('%PDF-1.7\n'),
      Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'),
      Buffer.from('texto'),
    ])
      expect((await reject(processor.process(bytes))).code).toBe(
        'UNSUPPORTED_MEDIA_TYPE',
      );
  });

  it('rechaza vacío, corrupto y truncado con códigos estables', async () => {
    expect((await reject(processor.process(Buffer.alloc(0)))).reason).toBe(
      'MEDIA_EMPTY',
    );
    const png = await raster(64, 64).png().toBuffer();
    const truncated = png.subarray(0, Math.floor(png.length / 2));
    expect((await reject(processor.process(truncated))).reason).toBe(
      'MEDIA_CORRUPT',
    );
    const jpeg = Buffer.concat([
      Buffer.from([0xff, 0xd8, 0xff]),
      Buffer.alloc(64, 7),
    ]);
    expect((await reject(processor.process(jpeg))).reason).toBe(
      'MEDIA_CORRUPT',
    );
  });

  it('rechaza animaciones', async () => {
    const frames = await sharp(
      Buffer.concat([
        await raster(8, 8).raw().toBuffer(),
        await sharp({
          create: { width: 8, height: 8, channels: 3, background: 'blue' },
        })
          .raw()
          .toBuffer(),
      ]),
      { raw: { width: 8, height: 16, channels: 3, pageHeight: 8 } },
    )
      .webp({ loop: 0, delay: [100, 100] })
      .toBuffer();
    expect((await reject(processor.process(frames))).reason).toBe(
      'MEDIA_ANIMATED',
    );
    // The avatar contract keeps only the first frame instead of rejecting.
    const first = await processor.process(frames, { animated: 'firstFrame' });
    expect([first.width, first.height]).toEqual([8, 8]);
    expect((await sharp(first.bytes).metadata()).pages ?? 1).toBe(1);
  });

  it('identifica el formato solo por la firma', () => {
    expect(sniffImage(Buffer.from('89504e470d0a1a0a00', 'hex'))).toBe('png');
    expect(sniffImage(Buffer.from([0xff, 0xd8, 0xff]))).toBe('jpeg');
    expect(sniffImage(Buffer.from([0xff, 0xd8, 0x00]))).toBeNull();
    expect(sniffImage(Buffer.from('RIFF0000WEBP', 'latin1'))).toBe('webp');
    expect(sniffImage(Buffer.alloc(0))).toBeNull();
  });

  it('rechaza más de 4096 por lado antes de decodificar el raster', async () => {
    const wide = await raster(4097, 1).png().toBuffer();
    expect((await reject(processor.process(wide))).reason).toBe(
      'MEDIA_DIMENSIONS',
    );
    const bomb = await raster(8000, 8000)
      .png({ compressionLevel: 9 })
      .toBuffer();
    expect(bomb.length).toBeLessThan(MAX_MEDIA_BYTES);
    expect((await reject(processor.process(bomb))).code).toBe(
      'VALIDATION_FAILED',
    );
    const exact = await raster(4096, 1).png().toBuffer();
    expect((await processor.process(exact)).width).toBe(4096);
  });

  it('rechaza más de 5 MiB sin procesarlos', async () => {
    const big = Buffer.concat([
      Buffer.from('89504e470d0a1a0a', 'hex'),
      Buffer.alloc(MAX_MEDIA_BYTES),
    ]);
    expect((await reject(processor.process(big))).code).toBe(
      'PAYLOAD_TOO_LARGE',
    );
  });

  it('limita la concurrencia y atiende a todos', async () => {
    const limited = new MediaImageProcessor(1);
    const input = await raster(64, 64).png().toBuffer();
    const results = await Promise.all(
      Array.from({ length: 5 }, () => limited.process(input)),
    );
    expect(results).toHaveLength(5);
    expect(() => new MediaImageProcessor(0)).toThrow();
  });
});
