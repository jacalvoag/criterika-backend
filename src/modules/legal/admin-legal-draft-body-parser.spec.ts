import express from 'express';
import request from 'supertest';
import {
  LEGAL_DRAFT_BODY_LIMIT_BYTES,
  configureBodyParsing,
} from './admin-legal-draft-body-parser.js';

const ID = '5a3d816f-a27e-4ebf-8183-cf6071829304';

function app() {
  const server = express();
  configureBodyParsing(server);
  server.all(/.*/, (req, res) => {
    res.json({ bytes: JSON.stringify(req.body ?? null).length });
  });
  server.use(
    (
      error: { status?: number },
      _req: express.Request,
      res: express.Response,
      _next: express.NextFunction,
    ) => {
      res.status(error.status ?? 500).json({ status: error.status });
    },
  );
  return server;
}
const body = (bytes: number) => ({ texto: 'x'.repeat(bytes) });

describe('analizador JSON de los borradores', () => {
  it('amplía el límite solo para POST y PUT de las dos rutas', async () => {
    const big = body(300_000);
    expect(
      (await request(app()).post('/api/v1/admin/legal/documents').send(big))
        .status,
    ).toBe(200);
    expect(
      (
        await request(app())
          .put(`/api/v1/admin/legal/documents/${ID}`)
          .send(big)
      ).status,
    ).toBe(200);
    for (const [method, path] of [
      ['get', '/api/v1/admin/legal/documents'],
      ['patch', `/api/v1/admin/legal/documents/${ID}`],
      ['post', '/api/v1/admin/legal/documents/x'],
      ['post', `/api/v1/admin/legal/documents/${ID}/otra`],
      ['post', '/api/v1/me'],
      ['put', '/api/v1/admin/legal/documents'],
    ] as const) {
      const r =
        method === 'get'
          ? await request(app()).get(path)
          : await request(app())[method](path).send(big);
      if (method === 'get') expect(r.status).toBe(200);
      else
        expect(r.status, `${method} ${path}`).toBe(
          method === 'put' && path.endsWith('documents') ? 200 : 413,
        );
    }
  });

  it('acepta el máximo contractual con caracteres de varios bytes y rechaza el exceso', async () => {
    const maxValid = { texto: '😀'.repeat(100000) };
    const wire = Buffer.byteLength(JSON.stringify(maxValid));
    expect(wire).toBeGreaterThan(100 * 1024);
    expect(wire).toBeLessThan(LEGAL_DRAFT_BODY_LIMIT_BYTES);
    expect(
      (
        await request(app())
          .post('/api/v1/admin/legal/documents')
          .send(maxValid)
      ).status,
    ).toBe(200);
    const escaped = `{"texto":"${'\\ud83d\\ude00'.repeat(100000)}"}`;
    expect(Buffer.byteLength(escaped)).toBeLessThan(
      LEGAL_DRAFT_BODY_LIMIT_BYTES,
    );
    expect(
      (
        await request(app())
          .post('/api/v1/admin/legal/documents')
          .set('Content-Type', 'application/json')
          .send(escaped)
      ).status,
    ).toBe(200);
    const excess = await request(app())
      .post('/api/v1/admin/legal/documents')
      .send(body(LEGAL_DRAFT_BODY_LIMIT_BYTES + 1024));
    expect(excess.status).toBe(413);
    expect(excess.headers['content-type']).toMatch(/problem\+json/);
    expect(excess.headers['cache-control']).toBe('no-store');
    expect(excess.body).toMatchObject({
      status: 413,
      code: 'PAYLOAD_TOO_LARGE',
      requestId: excess.headers['x-request-id'],
    });
    expect(JSON.stringify(excess.body)).not.toContain('xxxxxxxx');
  });

  it('un JSON mal formado no se convierte en 413: sigue al manejo global', async () => {
    const r = await request(app())
      .post('/api/v1/admin/legal/documents')
      .set('Content-Type', 'application/json')
      .send('{"a": roto');
    expect(r.status).toBe(400);
  });

  it('el resto de la API conserva el límite por defecto', async () => {
    expect((await request(app()).post('/otra').send(body(90_000))).status).toBe(
      200,
    );
    expect(
      (await request(app()).post('/otra').send(body(110_000))).status,
    ).toBe(413);
  });
});
