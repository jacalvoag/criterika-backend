import { PassThrough } from 'node:stream';
import { readSingleFileUpload } from './multipart-upload.js';

const BOUNDARY = 'criterikaBoundary7MA4YWxk';
const OPTIONS = { field: 'archivo', maxFileBytes: 64 };

function part(name: string, content: Buffer | string, filename?: string) {
  return Buffer.concat([
    Buffer.from(
      `--${BOUNDARY}\r\nContent-Disposition: form-data; name="${name}"` +
        (filename ? `; filename="${filename}"` : '') +
        '\r\nContent-Type: image/png\r\n\r\n',
    ),
    Buffer.isBuffer(content) ? content : Buffer.from(content),
    Buffer.from('\r\n'),
  ]);
}

function body(...parts: Buffer[]) {
  return Buffer.concat([...parts, Buffer.from(`--${BOUNDARY}--\r\n`)]);
}

function request(
  payload: Buffer,
  headers: Record<string, string | undefined> = {},
) {
  const stream = new PassThrough() as PassThrough & {
    headers: Record<string, string | undefined>;
  };
  stream.headers = {
    'content-type': `multipart/form-data; boundary=${BOUNDARY}`,
    'content-length': String(payload.length),
    ...headers,
  };
  // Small chunks: the reader must assemble the body across several events.
  for (let i = 0; i < payload.length; i += 7)
    stream.write(payload.subarray(i, i + 7));
  stream.end();
  return stream;
}

describe('readSingleFileUpload', () => {
  it('devuelve exactamente los bytes del único archivo declarado', async () => {
    const content = Buffer.from([0, 13, 10, 45, 45, 255, 1, 2]);
    const result = await readSingleFileUpload(
      request(body(part('archivo', content, 'foto.png'))),
      OPTIONS,
    );
    expect(result).toEqual({ ok: true, file: content });
  });

  it('acepta el límite de multipart entre comillas', async () => {
    const result = await readSingleFileUpload(
      request(body(part('archivo', 'abc', 'a')), {
        'content-type': `multipart/form-data; boundary="${BOUNDARY}"`,
      }),
      OPTIONS,
    );
    expect(result).toEqual({ ok: true, file: Buffer.from('abc') });
  });

  it('otro tipo de cuerpo o sin límite: 415', async () => {
    for (const type of [
      'application/json',
      'image/png',
      'multipart/form-data',
      undefined,
    ])
      expect(
        await readSingleFileUpload(
          request(body(part('archivo', 'x', 'a')), { 'content-type': type }),
          OPTIONS,
        ),
      ).toEqual({ ok: false, code: 'UNSUPPORTED_MEDIA_TYPE' });
  });

  it('Content-Length mayor al límite: 413 sin leer el cuerpo', async () => {
    const stream = request(body(part('archivo', 'x', 'a')), {
      'content-length': String(64 + 16 * 1024 + 1),
    });
    const result = await readSingleFileUpload(stream, OPTIONS);
    expect(result).toEqual({ ok: false, code: 'PAYLOAD_TOO_LARGE' });
    expect(stream.readableLength).toBeGreaterThan(0);
  });

  it('cuerpo real mayor al límite aunque no declare longitud: 413 al cruzarlo', async () => {
    const huge = Buffer.alloc(64 + 16 * 1024 + 200, 1);
    const result = await readSingleFileUpload(
      request(body(part('archivo', huge, 'a')), {
        'content-length': undefined,
      }),
      OPTIONS,
    );
    expect(result).toEqual({ ok: false, code: 'PAYLOAD_TOO_LARGE' });
  });

  it('archivo mayor al máximo dentro de un cuerpo permitido: 413', async () => {
    const result = await readSingleFileUpload(
      request(body(part('archivo', Buffer.alloc(65, 1), 'a'))),
      OPTIONS,
    );
    expect(result).toEqual({ ok: false, code: 'PAYLOAD_TOO_LARGE' });
  });

  it('sin archivo o vacío: 422', async () => {
    for (const payload of [
      Buffer.from(`--${BOUNDARY}--\r\n`),
      body(part('archivo', '', 'a')),
    ])
      expect(await readSingleFileUpload(request(payload), OPTIONS)).toEqual({
        ok: false,
        code: 'VALIDATION_FAILED',
      });
  });

  it('campos no declarados, duplicados o multipart mal formado: 400', async () => {
    for (const payload of [
      body(part('archivo', 'a', 'a'), part('extra', 'b')),
      body(part('archivo', 'a', 'a'), part('archivo', 'b', 'b')),
      body(part('otro', 'a', 'a')),
      Buffer.from(`--${BOUNDARY}\r\nsin cabeceras`),
      Buffer.from('basura sin límite'),
    ])
      expect(await readSingleFileUpload(request(payload), OPTIONS)).toEqual({
        ok: false,
        code: 'INVALID_REQUEST',
      });
  });
});
