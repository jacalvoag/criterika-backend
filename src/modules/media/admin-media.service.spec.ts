import { AdminMediaService } from './admin-media.service.js';
import { MediaImageProcessor } from './media-image-processor.js';

const admin = { accountId: 'a', sessionId: 's' } as never;

const service = (storage: unknown) =>
  new AdminMediaService({
    executor: { execute: vi.fn() } as never,
    runner: { run: vi.fn() } as never,
    sessions: {} as never,
    media: {} as never,
    processor: new MediaImageProcessor(),
    storage: storage as never,
  });

describe('AdminMediaService.upload', () => {
  it('sin almacenamiento privado configurado responde no disponible y no reclama la clave', async () => {
    const execute = vi.fn();
    const result = await new AdminMediaService({
      executor: { execute } as never,
      runner: { run: vi.fn() } as never,
      sessions: {} as never,
      media: {} as never,
      processor: new MediaImageProcessor(),
      storage: undefined,
    }).upload(admin, {
      uso: 'CARTA_BASE',
      file: Buffer.from('x'),
      key: 'k',
      requestId: 'r',
    });
    expect(result).toEqual({ kind: 'unavailable' });
    expect(execute).not.toHaveBeenCalled();
  });

  it('un archivo inválido se rechaza antes de reclamar la clave o escribir el binario', async () => {
    const put = vi.fn();
    const result = await service({
      prefix: 'privacy/',
      put,
      delete: vi.fn(),
    }).upload(admin, {
      uso: 'CARTA_BASE',
      file: Buffer.from('%PDF-1.7'),
      key: 'k',
      requestId: 'r',
    });
    expect(result).toMatchObject({
      kind: 'rejected',
      code: 'UNSUPPORTED_MEDIA_TYPE',
      errors: [{ path: 'archivo', code: 'MEDIA_TYPE_UNSUPPORTED' }],
    });
    expect(put).not.toHaveBeenCalled();
  });
});
