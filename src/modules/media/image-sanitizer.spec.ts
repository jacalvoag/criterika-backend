import sharp from 'sharp';
import {
  avatarImageProcessor,
  inspectImage,
  MAX_IMAGE_BYTES,
  MAX_IMAGE_DIMENSION,
} from './image-sanitizer.js';
import {
  MAX_MEDIA_BYTES,
  MAX_MEDIA_SIDE,
  MediaImageProcessor,
} from './media-image-processor.js';

const EXIF = { IFD0: { Copyright: 'Nombre Real', ImageDescription: 'GPS' } };

function canvas(width: number, height: number, alpha = false) {
  return sharp({
    create: {
      width,
      height,
      channels: alpha ? 4 : 3,
      background: alpha
        ? { r: 200, g: 10, b: 10, alpha: 0.5 }
        : { r: 200, g: 10, b: 10 },
    },
  });
}

async function expectNoMetadata(data: Buffer) {
  const meta = await sharp(data).metadata();
  expect(meta.exif).toBeUndefined();
  expect(meta.xmp).toBeUndefined();
  expect(meta.icc).toBeUndefined();
  expect(meta.orientation).toBeUndefined();
  expect(data.toString('latin1')).not.toContain('Nombre Real');
}

describe('inspectImage', () => {
  it('PNG: vuelve a codificar sin EXIF ni bytes posteriores al fin', async () => {
    const source = await canvas(3, 2).withExif(EXIF).png().toBuffer();
    expect((await sharp(source).metadata()).exif).toBeDefined();
    const result = await inspectImage(
      Buffer.concat([source, Buffer.from('<?php echo 1; ?>')]),
    );
    expect(result).toMatchObject({
      ok: true,
      contentType: 'image/png',
      width: 3,
      height: 2,
    });
    if (!result.ok) return;
    expect((await sharp(result.data).metadata()).format).toBe('png');
    expect(result.data.toString('latin1')).not.toContain('php');
    await expectNoMetadata(result.data);
  });

  it('JPEG: aplica la orientación EXIF y luego retira los metadatos', async () => {
    const source = await canvas(40, 20)
      .withExif(EXIF)
      .withMetadata({ orientation: 6 })
      .jpeg()
      .toBuffer();
    expect((await sharp(source).metadata()).orientation).toBe(6);
    const result = await inspectImage(source);
    expect(result).toMatchObject({
      ok: true,
      contentType: 'image/jpeg',
      width: 20,
      height: 40,
    });
    if (!result.ok) return;
    expect((await sharp(result.data).metadata()).format).toBe('jpeg');
    await expectNoMetadata(result.data);
  });

  it('WebP: conserva el canal alfa y retira EXIF e ICC', async () => {
    const source = await canvas(8, 8, true)
      .withExif(EXIF)
      .withIccProfile('p3')
      .webp()
      .toBuffer();
    expect((await sharp(source).metadata()).icc).toBeDefined();
    const result = await inspectImage(source);
    expect(result).toMatchObject({
      ok: true,
      contentType: 'image/webp',
      width: 8,
      height: 8,
    });
    if (!result.ok) return;
    const meta = await sharp(result.data).metadata();
    expect(meta.format).toBe('webp');
    expect(meta.hasAlpha).toBe(true);
    await expectNoMetadata(result.data);
  });

  it('WebP animado: conserva solo el primer cuadro', async () => {
    // Distinct colors: libwebp merges identical frames into one.
    const frames = await Promise.all(
      ['red', 'blue'].map((background) =>
        sharp({ create: { width: 6, height: 4, channels: 3, background } })
          .png()
          .toBuffer(),
      ),
    );
    const source = await sharp(frames, { join: { animated: true } })
      .webp()
      .toBuffer();
    expect((await sharp(source).metadata()).pages).toBe(2);
    const result = await inspectImage(source);
    expect(result).toMatchObject({ ok: true, width: 6, height: 4 });
    if (!result.ok) return;
    expect((await sharp(result.data).metadata()).pages ?? 1).toBe(1);
  });

  it('lo que sharp no puede decodificar es INVALID_IMAGE', async () => {
    const png = await canvas(4, 4).png().toBuffer();
    const jpeg = await canvas(4, 4).jpeg().toBuffer();
    for (const bytes of [
      Buffer.concat([png.subarray(0, 8), Buffer.from('basura')]),
      png.subarray(0, png.length / 2),
      Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(32)]),
      // JPEG body behind a PNG signature: the signature decides the type.
      Buffer.concat([png.subarray(0, 8), jpeg]),
    ])
      expect(await inspectImage(bytes)).toEqual({
        ok: false,
        reason: 'INVALID_IMAGE',
      });
  });

  it('un lado mayor a 4096 es DIMENSIONS_EXCEEDED aunque el total de píxeles quepa', async () => {
    const wide = await canvas(MAX_IMAGE_DIMENSION + 1, 1)
      .png()
      .toBuffer();
    expect(await inspectImage(wide)).toEqual({
      ok: false,
      reason: 'DIMENSIONS_EXCEEDED',
    });
  });

  it('no decodifica más de 5 MiB aunque la firma sea válida', async () => {
    const png = await canvas(1, 1).png().toBuffer();
    const huge = Buffer.concat([png, Buffer.alloc(MAX_IMAGE_BYTES)]);
    expect(await inspectImage(huge)).toEqual({
      ok: false,
      reason: 'INVALID_IMAGE',
    });
  });

  it('usa los mismos límites de bytes y píxeles que los medios de contenido', () => {
    expect(MAX_IMAGE_BYTES).toBe(MAX_MEDIA_BYTES);
    expect(MAX_IMAGE_DIMENSION).toBe(MAX_MEDIA_SIDE);
    expect(avatarImageProcessor).toBeInstanceOf(MediaImageProcessor);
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
