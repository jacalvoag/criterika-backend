import { createHash } from 'node:crypto';
import { crc32, deflateSync } from 'node:zlib';
import type { PoolClient } from 'pg';
import type { VerifiedPlayer } from '../security/player-session-verifier.js';
import {
  AVATAR_ROUTE,
  PlayerMediaService,
  type PlayerMediaDependencies,
} from './player-media.service.js';

const PLAYER = {
  accountId: '00000000-0000-4000-8000-000000000011',
  sessionId: '00000000-0000-4000-8000-0000000000aa',
} as VerifiedPlayer;
const KEY = '018f2d6e-0000-7000-8000-000000000001';
const NOW = new Date('2026-11-30T12:00:00.000Z');
const tx = {} as PoolClient;

function chunk(type: string, data = Buffer.alloc(0)) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length);
  head.write(type, 4, 'latin1');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])) >>> 0);
  return Buffer.concat([head, data, crc]);
}
const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(2, 0);
ihdr.writeUInt32BE(1, 4);
ihdr[8] = 8;
const PNG = Buffer.concat([
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
  chunk('IHDR', ihdr),
  chunk('tEXt', Buffer.from('Author\0Nombre', 'latin1')),
  chunk('IDAT', deflateSync(Buffer.from([0, 1, 2]))),
  chunk('IEND'),
]);
const INFO = {
  id: '00000000-0000-4000-8000-000000007000',
  tipoContenido: 'image/png',
  bytes: 0,
  creadoEn: NOW.toISOString(),
  ancho: 2,
  alto: 1,
};
const sha = (b: Buffer) => createHash('sha256').update(b).digest();

function setup(overrides: Partial<PlayerMediaDependencies> = {}) {
  const stored = new Map<string, { body: Buffer; type: string }>();
  const active = vi.fn().mockResolvedValue(true);
  const d = {
    runner: {
      read: vi.fn((work: (t: PoolClient) => Promise<unknown>) => work(tx)),
      run: vi.fn((_c: unknown, work: (t: PoolClient) => Promise<unknown>) =>
        work(tx),
      ),
    },
    management: {
      lockOwned: vi.fn().mockResolvedValue(undefined),
      isOwnedActive: active,
    },
    idempotency: {
      probe: vi.fn().mockResolvedValue({ kind: 'UNKNOWN' }),
      claim: vi.fn().mockResolvedValue({ kind: 'NEW', id: 'claim-1' }),
      confirm: vi.fn().mockResolvedValue(undefined),
    },
    media: {
      stageAvatar: vi.fn(
        (_t: PoolClient, _o: string, file: { bytes: number }, _at: Date) =>
          Promise.resolve({ ...INFO, bytes: file.bytes }),
      ),
      lockReservation: vi.fn().mockResolvedValue(true),
      abandonAvatar: vi.fn().mockResolvedValue(undefined),
      activateAvatar: vi.fn().mockResolvedValue('ACTIVATED'),
      removeAvatar: vi.fn().mockResolvedValue(true),
      findReadable: vi.fn().mockResolvedValue(null),
    },
    objects: {
      prefix: 'privacy/',
      put: vi.fn((key: string, body: Buffer, type: string, _s?: unknown) => {
        stored.set(key, { body, type });
        return Promise.resolve();
      }),
      read: vi.fn((key: string) =>
        Promise.resolve(stored.get(key)?.body ?? Buffer.alloc(0)),
      ),
    },
    clock: () => NOW,
    newObjectId: () => 'opaque-id',
  };
  // Mocks lose the generic signatures of the runner; the shape is the same.
  const deps = { ...d, ...overrides } as unknown as PlayerMediaDependencies;
  return { d, service: new PlayerMediaService(deps), stored, active };
}

const replace = (service: PlayerMediaService, upload = PNG) =>
  service.replaceAvatar(PLAYER, { upload, key: KEY, requestId: 'req-1' });

describe('PlayerMediaService.replaceAvatar', () => {
  it('guarda la imagen normalizada con clave del servidor, la activa y confirma la respuesta', async () => {
    const { d, service, stored } = setup();
    const result = await replace(service);
    expect(result).toMatchObject({ kind: 'replaced', replayed: false });
    const [key] = [...stored.keys()];
    expect(key).toBe('privacy/media/avatar/opaque-id');
    const saved = stored.get(key)!;
    expect(saved.type).toBe('image/png');
    expect(saved.body.toString('latin1')).not.toContain('Nombre');
    const staged = d.media.stageAvatar.mock.calls[0];
    expect(staged[1]).toBe(PLAYER.accountId);
    expect(staged[2]).toMatchObject({
      objectKey: key,
      contentType: 'image/png',
      bytes: saved.body.length,
      width: 2,
      height: 1,
      sha256: sha(saved.body),
    });
    expect(staged).toHaveLength(3);
    expect(d.media.lockReservation).toHaveBeenCalledWith(
      tx,
      PLAYER.accountId,
      INFO.id,
      key,
    );
    expect(d.objects.put.mock.calls[0][3]).toBeInstanceOf(AbortSignal);
    expect(d.media.abandonAvatar).not.toHaveBeenCalled();
    // The key fingerprint is the original upload: same intention, same body.
    expect(d.idempotency.claim).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({
        metodo: 'PUT',
        ruta: AVATAR_ROUTE,
        clave: KEY,
      }),
      { archivoSha256: sha(PNG).toString('hex') },
      NOW,
      expect.any(Function),
    );
    expect(d.media.activateAvatar).toHaveBeenCalledWith(
      tx,
      PLAYER.accountId,
      INFO.id,
      NOW,
    );
    expect(d.idempotency.confirm).toHaveBeenCalledWith(
      tx,
      'claim-1',
      200,
      expect.objectContaining({ id: INFO.id }),
    );
  });

  it('imagen ilegible o demasiado grande en píxeles: 422 sin tocar base ni almacenamiento', async () => {
    const { d, service } = setup();
    // Cut inside the image data: the decoder cannot finish it.
    const broken = PNG.subarray(0, PNG.length - 20);
    expect(await replace(service, broken)).toEqual({
      kind: 'rejected',
      code: 'VALIDATION_FAILED',
      errors: [
        {
          path: 'archivo',
          code: 'IMAGE_INVALID',
          message: 'La imagen está dañada o no se puede procesar.',
        },
      ],
    });
    expect(d.runner.run).not.toHaveBeenCalled();
    expect(d.objects.put).not.toHaveBeenCalled();
  });

  it('contenido que no es PNG, JPEG ni WebP: 415', async () => {
    const { d, service } = setup();
    expect(await replace(service, Buffer.from('%PDF-1.7'))).toEqual({
      kind: 'rejected',
      code: 'UNSUPPORTED_MEDIA_TYPE',
    });
    expect(d.runner.run).not.toHaveBeenCalled();
  });

  it('sin almacenamiento configurado: 503 sin registrar archivo', async () => {
    const { d, service } = setup({ objects: null });
    expect(await replace(service)).toEqual({
      kind: 'rejected',
      code: 'SERVICE_UNAVAILABLE',
    });
    expect(d.media.stageAvatar).not.toHaveBeenCalled();
  });

  it('sesión no vigente antes de subir: 401 sin registrar ni subir', async () => {
    const { d, service, active } = setup();
    active.mockResolvedValue(false);
    expect(await replace(service)).toEqual({
      kind: 'rejected',
      code: 'AUTHENTICATION_REQUIRED',
    });
    expect(d.media.stageAvatar).not.toHaveBeenCalled();
    expect(d.objects.put).not.toHaveBeenCalled();
  });

  it('fallo al subir: 503 sin activar ni confirmar; la reserva queda para la limpieza', async () => {
    const { d, service } = setup();
    d.objects.put.mockRejectedValueOnce(new Error('S3 caído'));
    expect(await replace(service)).toEqual({
      kind: 'rejected',
      code: 'SERVICE_UNAVAILABLE',
    });
    expect(d.media.stageAvatar).toHaveBeenCalledOnce();
    expect(d.media.activateAvatar).not.toHaveBeenCalled();
    expect(d.idempotency.confirm).not.toHaveBeenCalled();
    expect(d.media.abandonAvatar).toHaveBeenCalledWith(
      tx,
      PLAYER.accountId,
      INFO.id,
      new Date(NOW.getTime() + 5 * 60_000),
    );
  });

  it('reserva ya retirada por mantenimiento: 409 sin escribir', async () => {
    const { d, service } = setup();
    d.media.lockReservation.mockResolvedValueOnce(false);
    expect(await replace(service)).toEqual({
      kind: 'rejected',
      code: 'STATE_CONFLICT',
    });
    expect(d.objects.put).not.toHaveBeenCalled();
    expect(d.media.abandonAvatar).toHaveBeenCalledOnce();
  });

  it('sesión vencida mientras esperaba la reserva: 401 sin escribir', async () => {
    const { d, service, active } = setup();
    active
      .mockResolvedValueOnce(true) // reservation
      .mockResolvedValueOnce(true) // after the claim
      .mockResolvedValueOnce(false); // after the reservation lock
    expect(await replace(service)).toEqual({
      kind: 'rejected',
      code: 'AUTHENTICATION_REQUIRED',
    });
    expect(d.objects.put).not.toHaveBeenCalled();
    expect(d.media.activateAvatar).not.toHaveBeenCalled();
  });

  it('la compensación falla: el resultado no cambia y la reserva queda para el barrido', async () => {
    const { d, service } = setup();
    d.objects.put.mockRejectedValueOnce(new Error('acuse perdido'));
    d.media.abandonAvatar.mockRejectedValueOnce(new Error('base caída'));
    expect(await replace(service)).toEqual({
      kind: 'rejected',
      code: 'SERVICE_UNAVAILABLE',
    });
  });

  it('la intención se resuelve antes de reservar o escribir: el probe va antes que la reserva', async () => {
    const { d, service } = setup();
    await replace(service);
    const probe = d.idempotency.probe.mock.invocationCallOrder[0];
    expect(probe).toBeLessThan(d.media.stageAvatar.mock.invocationCallOrder[0]);
    expect(d.idempotency.claim.mock.invocationCallOrder[0]).toBeLessThan(
      d.objects.put.mock.invocationCallOrder[0],
    );
  });

  it('clave ya confirmada: el mismo recibo sin reserva ni escritura', async () => {
    const { d, service } = setup();
    d.idempotency.probe.mockResolvedValueOnce({
      kind: 'REPLAY',
      codigoHttp: 200,
      respuesta: INFO,
    });
    expect(await replace(service)).toEqual({
      kind: 'replaced',
      media: INFO,
      replayed: true,
    });
    expect(d.media.stageAvatar).not.toHaveBeenCalled();
    expect(d.objects.put).not.toHaveBeenCalled();
    expect(d.idempotency.claim).not.toHaveBeenCalled();
  });

  it.each([
    ['MISMATCH', 'IDEMPOTENCY_KEY_REUSED'],
    ['IN_PROGRESS', 'REQUEST_IN_PROGRESS'],
    ['EXPIRED', 'STATE_CONFLICT'],
  ])(
    'clave conocida %s antes de reservar: %s sin reserva ni escritura',
    async (kind, code) => {
      const { d, service } = setup();
      d.idempotency.probe.mockResolvedValueOnce({ kind });
      expect(await replace(service)).toEqual({ kind: 'rejected', code });
      expect(d.media.stageAvatar).not.toHaveBeenCalled();
      expect(d.objects.put).not.toHaveBeenCalled();
    },
  );

  it('repetición concurrente al reclamar: respuesta guardada sin escribir ni activar', async () => {
    const { d, service } = setup();
    d.idempotency.claim.mockResolvedValueOnce({
      kind: 'REPLAY',
      codigoHttp: 200,
      respuesta: INFO,
    });
    expect(await replace(service)).toEqual({
      kind: 'replaced',
      media: INFO,
      replayed: true,
    });
    expect(d.objects.put).not.toHaveBeenCalled();
    expect(d.media.activateAvatar).not.toHaveBeenCalled();
    expect(d.idempotency.confirm).not.toHaveBeenCalled();
  });

  it.each([
    ['MISMATCH', 'IDEMPOTENCY_KEY_REUSED'],
    ['IN_PROGRESS', 'REQUEST_IN_PROGRESS'],
    ['EXPIRED', 'STATE_CONFLICT'],
  ])('clave %s: %s sin efecto', async (kind, code) => {
    const { d, service } = setup();
    d.idempotency.claim.mockResolvedValueOnce({ kind });
    expect(await replace(service)).toEqual({ kind: 'rejected', code });
    expect(d.media.activateAvatar).not.toHaveBeenCalled();
  });

  it('registro vencido o reservado por el worker: 409 y se revierte', async () => {
    const { d, service } = setup();
    d.media.activateAvatar.mockResolvedValueOnce('GONE');
    expect(await replace(service)).toEqual({
      kind: 'rejected',
      code: 'STATE_CONFLICT',
    });
    expect(d.idempotency.confirm).not.toHaveBeenCalled();
  });

  it('sesión revocada mientras esperaba bloqueos: 401 y se revierte el cambio', async () => {
    const { d, service, active } = setup();
    active
      .mockResolvedValueOnce(true) // reservation
      .mockResolvedValueOnce(true) // after the claim
      .mockResolvedValueOnce(true) // after the reservation lock
      .mockResolvedValueOnce(false); // after the effect
    expect(await replace(service)).toEqual({
      kind: 'rejected',
      code: 'AUTHENTICATION_REQUIRED',
    });
    expect(d.idempotency.confirm).not.toHaveBeenCalled();
  });
});

describe('PlayerMediaService.removeAvatar', () => {
  it('retira con clave de idempotencia y confirma 204', async () => {
    const { d, service } = setup();
    expect(
      await service.removeAvatar(PLAYER, { key: KEY, requestId: 'r' }),
    ).toEqual({ kind: 'removed', replayed: false });
    expect(d.idempotency.claim).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({ metodo: 'DELETE', ruta: AVATAR_ROUTE }),
      {},
      NOW,
      expect.any(Function),
    );
    expect(d.media.removeAvatar).toHaveBeenCalledWith(
      tx,
      PLAYER.accountId,
      NOW,
    );
    expect(d.idempotency.confirm).toHaveBeenCalledWith(
      tx,
      'claim-1',
      204,
      null,
    );
  });

  it('sin avatar también responde 204: el estado final es el pedido', async () => {
    const { d, service } = setup();
    d.media.removeAvatar.mockResolvedValueOnce(false);
    expect(
      await service.removeAvatar(PLAYER, { key: KEY, requestId: 'r' }),
    ).toEqual({ kind: 'removed', replayed: false });
  });
});

describe('PlayerMediaService.read', () => {
  const MEDIA = '00000000-0000-4000-8000-000000005000';

  it('medio no autorizado o inexistente: 404 sin leer el almacenamiento', async () => {
    const { d, service } = setup();
    expect(await service.read(PLAYER, MEDIA)).toEqual({
      kind: 'rejected',
      code: 'RESOURCE_NOT_FOUND',
    });
    expect(d.objects.read).not.toHaveBeenCalled();
  });

  it('entrega bytes verificados y revalida el derecho después de leerlos', async () => {
    const { d, service, stored } = setup();
    const body = Buffer.from('imagen');
    stored.set('privacy/media/avatar/x', { body, type: 'image/png' });
    d.media.findReadable.mockResolvedValue({
      objectKey: 'privacy/media/avatar/x',
      contentType: 'image/png',
      bytes: body.length,
      sha256: sha(body),
    });
    expect(await service.read(PLAYER, MEDIA)).toEqual({
      kind: 'media',
      contentType: 'image/png',
      data: body,
    });
    expect(d.media.findReadable).toHaveBeenCalledTimes(2);
  });

  it('derecho perdido mientras se leía el objeto: 404', async () => {
    const { d, service, stored } = setup();
    const body = Buffer.from('imagen');
    stored.set('k', { body, type: 'image/png' });
    d.media.findReadable
      .mockResolvedValueOnce({
        objectKey: 'k',
        contentType: 'image/png',
        bytes: body.length,
        sha256: sha(body),
      })
      .mockResolvedValueOnce(null);
    expect(await service.read(PLAYER, MEDIA)).toEqual({
      kind: 'rejected',
      code: 'RESOURCE_NOT_FOUND',
    });
  });

  it('objeto distinto del registrado: error interno, nunca bytes inesperados', async () => {
    const { d, service } = setup();
    d.media.findReadable.mockResolvedValue({
      objectKey: 'k',
      contentType: 'image/png',
      bytes: 3,
      sha256: sha(Buffer.from('otro')),
    });
    await expect(service.read(PLAYER, MEDIA)).rejects.toThrow(
      'MEDIA_INTEGRITY',
    );
  });

  it('sesión no vigente: 401', async () => {
    const { service, active } = setup();
    active.mockResolvedValue(false);
    expect(await service.read(PLAYER, MEDIA)).toEqual({
      kind: 'rejected',
      code: 'AUTHENTICATION_REQUIRED',
    });
  });

  it('almacenamiento caído: 503', async () => {
    const { d, service } = setup();
    d.media.findReadable.mockResolvedValue({
      objectKey: 'k',
      contentType: 'image/png',
      bytes: 1,
      sha256: sha(Buffer.from('a')),
    });
    d.objects.read.mockRejectedValueOnce(new Error('caído'));
    expect(await service.read(PLAYER, MEDIA)).toEqual({
      kind: 'rejected',
      code: 'SERVICE_UNAVAILABLE',
    });
  });
});
