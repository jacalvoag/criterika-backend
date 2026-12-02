import type { PoolClient } from 'pg';
import type { VerifiedPlayer } from '../security/player-session-verifier.js';
import {
  EVIDENCE_PUT_TIMEOUT_MS,
  PrivacyAttachmentService,
  type AttachmentActor,
  type PrivacyAttachmentDependencies,
} from './privacy-attachments.js';
import type { VerifiedIntake } from './privacy-intake.js';

const DATA = Buffer.from('imagen-valida');

vi.mock('./privacy-evidence.js', () => ({
  inspectEvidence: vi.fn(() =>
    Promise.resolve({
      ok: true,
      contentType: 'image/png',
      data: DATA,
      width: 2,
      height: 1,
    }),
  ),
}));

const CASE = '00000000-0000-4000-8000-000000009100';
const KEY = '018f2d6e-0000-7000-8000-000000000002';
const NOW = new Date('2026-12-01T12:00:00.000Z');
const PLAYER = {
  accountId: '00000000-0000-4000-8000-000000000011',
  sessionId: '00000000-0000-4000-8000-0000000000aa',
} as VerifiedPlayer;
const INTAKE = {
  credentialId: '00000000-0000-4000-8000-0000000000bb',
  email: 'titular@example.test',
} as VerifiedIntake;
const STAGED = {
  id: '00000000-0000-4000-8000-000000009200',
  tipoContenido: 'image/png',
  bytes: DATA.length,
  creadoEn: NOW.toISOString(),
  ancho: 2,
  alto: 1,
};

function setup() {
  const calls: string[] = [];
  const tx = {
    query: vi.fn((sql: string) => {
      calls.push(sql.split(' ')[0] + ' ' + (sql.split(' ')[1] ?? ''));
      return Promise.resolve({ rows: [], rowCount: 0 });
    }),
  } as unknown as PoolClient;
  const active = vi.fn().mockResolvedValue(true);
  const intakeActive = vi.fn().mockResolvedValue(INTAKE.email as string | null);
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
      claim: vi.fn().mockResolvedValue({ kind: 'NEW', id: 'claim-1' }),
      confirm: vi.fn().mockResolvedValue(undefined),
    },
    unitOfWork: {
      probe: vi.fn().mockResolvedValue({ kind: 'UNKNOWN' }),
      execute: vi.fn(
        async (
          _i: unknown,
          _f: unknown,
          work: (t: PoolClient, c: () => Date) => Promise<unknown>,
        ) => ({
          kind: 'EXECUTED',
          ...((await work(tx, () => NOW)) as object),
        }),
      ),
    },
    publicIdempotency: { fingerprint: vi.fn(() => Buffer.alloc(32)) },
    intake: { stillActive: intakeActive },
    evidence: {
      reachable: vi.fn().mockResolvedValue('OPEN'),
      stage: vi.fn().mockImplementation(() => {
        calls.push('stage');
        return Promise.resolve(STAGED);
      }),
      lockStaged: vi.fn().mockImplementation(() => {
        calls.push('lockStaged');
        return Promise.resolve(true);
      }),
      attach: vi.fn().mockImplementation(() => {
        calls.push('attach');
        return Promise.resolve('ATTACHED');
      }),
    },
    objects: {
      prefix: 'privacy/',
      put: vi.fn().mockImplementation(() => {
        calls.push('put');
        return Promise.resolve();
      }),
      read: vi.fn(),
    },
    clock: () => NOW,
    newObjectId: () => 'opaque-id',
  };
  const service = new PrivacyAttachmentService(
    d as unknown as PrivacyAttachmentDependencies,
  );
  return { d, service, calls, active, intakeActive };
}

const player: AttachmentActor = { kind: 'player', player: PLAYER };
const intake: AttachmentActor = { kind: 'intake', intake: INTAKE };
const attach = (service: PrivacyAttachmentService, actor: AttachmentActor) =>
  service.attach(actor, {
    caseId: CASE.toUpperCase(),
    upload: DATA,
    key: KEY,
    requestId: 'req-1',
  });

describe('PrivacyAttachmentService: la clave se resuelve antes de reservar o escribir', () => {
  it.each([
    ['REPLAY', 201, true],
    ['MISMATCH', 409, undefined],
    ['IN_PROGRESS', 409, undefined],
    ['EXPIRED', 409, undefined],
  ] as const)(
    'jugador: una clave conocida (%s) responde sin crear archivo ni tocar el almacenamiento',
    async (kind, status, replayed) => {
      const { d, service } = setup();
      d.idempotency.claim.mockResolvedValue({
        kind,
        respuesta: { id: STAGED.id },
      });
      const result = await attach(service, player);
      expect(result.status).toBe(status);
      expect(result.replayed).toBe(replayed);
      expect(d.evidence.stage).not.toHaveBeenCalled();
      expect(d.evidence.lockStaged).not.toHaveBeenCalled();
      expect(d.objects.put).not.toHaveBeenCalled();
      expect(d.idempotency.confirm).not.toHaveBeenCalled();
    },
  );

  it('jugador: una clave nueva se sondea y se libera, reserva, reclama, bloquea el archivo, escribe y adjunta en ese orden', async () => {
    const { d, service, calls } = setup();
    const result = await attach(service, player);
    expect(result).toMatchObject({ status: 201, replayed: false });
    expect(calls.filter((c) => !c.startsWith('SELECT'))).toEqual([
      'SAVEPOINT attachment_probe',
      'ROLLBACK TO',
      'RELEASE SAVEPOINT',
      'stage',
      'lockStaged',
      'put',
      'attach',
    ]);
    expect(d.idempotency.claim).toHaveBeenCalledTimes(2);
    expect(d.idempotency.confirm).toHaveBeenCalledWith(
      expect.anything(),
      'claim-1',
      201,
      STAGED,
    );
  });

  it('la escritura lleva una señal de tiempo límite y el archivo se bloquea con su clave de objeto', async () => {
    const { d, service } = setup();
    await attach(service, player);
    const [key, body, type, signal] = d.objects.put.mock.calls[0];
    expect(key).toBe('privacy/media/evidence/opaque-id');
    expect(body).toBe(DATA);
    expect(type).toBe('image/png');
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(EVIDENCE_PUT_TIMEOUT_MS).toBeLessThanOrEqual(30_000);
    expect(d.evidence.lockStaged).toHaveBeenCalledWith(
      expect.anything(),
      STAGED.id,
      key,
      NOW,
    );
  });

  it('si la depuración ya retiró la reserva no se escribe nada', async () => {
    const { d, service } = setup();
    d.evidence.lockStaged.mockResolvedValue(false);
    const result = await attach(service, player);
    expect(result.status).toBe(409);
    expect(d.objects.put).not.toHaveBeenCalled();
    expect(d.evidence.attach).not.toHaveBeenCalled();
    expect(d.idempotency.confirm).not.toHaveBeenCalled();
  });

  it('una sesión revocada durante la espera del bloqueo no escribe', async () => {
    const { d, service, active } = setup();
    active
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(true)
      .mockResolvedValue(false);
    const result = await attach(service, player);
    expect(result.status).toBe(401);
    expect(d.objects.put).not.toHaveBeenCalled();
  });

  it('un fallo del almacenamiento es 503, no adjunta ni confirma la clave', async () => {
    const { d, service } = setup();
    d.objects.put.mockRejectedValue(new Error('caído'));
    const result = await attach(service, player);
    expect(result.status).toBe(503);
    expect(d.evidence.attach).not.toHaveBeenCalled();
    expect(d.idempotency.confirm).not.toHaveBeenCalled();
  });

  it('canal externo: una clave conocida no crea archivo ni escribe', async () => {
    const { d, service } = setup();
    d.unitOfWork.probe.mockResolvedValue({
      kind: 'REPLAY',
      status: 201,
      body: { id: STAGED.id },
    });
    const result = await attach(service, intake);
    expect(result).toMatchObject({ status: 201, replayed: true });
    expect(d.evidence.stage).not.toHaveBeenCalled();
    expect(d.objects.put).not.toHaveBeenCalled();
    expect(d.unitOfWork.execute).not.toHaveBeenCalled();
  });

  it('canal externo: una clave nueva reserva antes de reclamar y escribe con el archivo bloqueado', async () => {
    const { d, service, calls } = setup();
    const result = await attach(service, intake);
    expect(result).toMatchObject({ status: 201, replayed: false });
    expect(calls.filter((c) => !c.startsWith('SELECT'))).toEqual([
      'stage',
      'lockStaged',
      'put',
      'attach',
    ]);
    expect(d.unitOfWork.probe).toHaveBeenCalledTimes(1);
    expect(d.unitOfWork.execute).toHaveBeenCalledTimes(1);
  });

  it('canal externo: la repetición con una credencial ya no vigente es 401 y no devuelve el archivo', async () => {
    const { d, service, intakeActive } = setup();
    d.unitOfWork.probe.mockResolvedValue({
      kind: 'REPLAY',
      status: 201,
      body: { id: STAGED.id },
    });
    intakeActive.mockResolvedValue(null);
    const result = await attach(service, intake);
    expect(result.status).toBe(401);
    expect(result.replayed).toBeUndefined();
  });
});
