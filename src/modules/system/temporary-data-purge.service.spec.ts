import type { PoolClient } from 'pg';
import type { TransactionRunner } from '../../database/transaction-runner.js';
import type { PostgresTemporaryDataPurgeRepository } from './repositories/temporary-data-purge.repository.js';
import type { PostgresIdempotencyRetentionRepository } from './repositories/idempotency-retention.repository.js';
import type { PostgresTaskStatusRepository } from './repositories/task-status.repository.js';
import type { PostgresSessionRetentionRepository } from './repositories/session-retention.repository.js';
import { TemporaryDataPurgeService } from './temporary-data-purge.service.js';

const now = new Date('2026-11-28T12:00:00Z');
const policy = {
  registrationGraceMs: 600_000,
  challengeGraceMs: 3_600_000,
  sessionRetentionMs: 30 * 86_400_000,
  idempotencyMarkRetentionMs: 30 * 86_400_000,
};
const tx = {} as PoolClient;

function build() {
  const contexts: unknown[] = [];
  const runner = {
    run: vi.fn((context: unknown, work: (client: PoolClient) => unknown) => {
      contexts.push(context);
      return Promise.resolve(work(tx));
    }),
  } as unknown as TransactionRunner;
  const repository = {
    purgeExpiredRegistrations: vi.fn(),
    purgeInvalidatedChallenges: vi.fn(),
  };
  const sessions = {
    purgeInactiveSessions: vi.fn().mockResolvedValue(0),
    countBlockedByIdempotency: vi.fn().mockResolvedValue(0),
  };
  const idempotency = {
    retireExpired: vi.fn().mockResolvedValue(0),
    purgeExpiredMarks: vi.fn().mockResolvedValue(0),
  };
  const status = { record: vi.fn().mockResolvedValue(undefined) };
  const service = new TemporaryDataPurgeService(
    runner,
    repository as unknown as PostgresTemporaryDataPurgeRepository,
    sessions as unknown as PostgresSessionRetentionRepository,
    idempotency as unknown as PostgresIdempotencyRetentionRepository,
    status as unknown as PostgresTaskStatusRepository,
    policy,
  );
  return { service, repository, sessions, idempotency, status, contexts };
}

const none = { registrations: 0, challenges: 0, skipped: 0 };

describe('TemporaryDataPurgeService', () => {
  it('aplica el margen propio de cada categoría sobre el reloj recibido', async () => {
    const { service, repository } = build();
    repository.purgeExpiredRegistrations.mockResolvedValue(none);
    repository.purgeInvalidatedChallenges.mockResolvedValue(0);
    await service.cycle(50, () => now);
    expect(repository.purgeExpiredRegistrations).toHaveBeenCalledWith(
      tx,
      new Date('2026-11-28T11:50:00Z'),
      50,
    );
    expect(repository.purgeInvalidatedChallenges).toHaveBeenCalledWith(
      tx,
      new Date('2026-11-28T11:00:00Z'),
      50,
    );
  });

  it('usa contexto de mantenimiento con motivo en cada transacción', async () => {
    const { service, repository, contexts } = build();
    repository.purgeExpiredRegistrations.mockResolvedValue(none);
    repository.purgeInvalidatedChallenges.mockResolvedValue(0);
    await service.cycle(10, () => now);
    expect(contexts).toHaveLength(7);
    for (const context of contexts)
      expect(context).toMatchObject({
        tipo: 'MANTENIMIENTO',
        motivo: expect.stringContaining('Depuración'),
      });
  });

  it('repite lotes completos y se detiene en el primero incompleto', async () => {
    const { service, repository } = build();
    repository.purgeExpiredRegistrations
      .mockResolvedValueOnce({ registrations: 5, challenges: 7, skipped: 0 })
      .mockResolvedValueOnce({ registrations: 5, challenges: 5, skipped: 1 })
      .mockResolvedValueOnce({ registrations: 2, challenges: 2, skipped: 0 });
    repository.purgeInvalidatedChallenges.mockResolvedValueOnce(3);
    expect(await service.cycle(5, () => now)).toEqual({
      registrations: 12,
      challenges: 17,
      sessions: 0,
      responses: 0,
      marks: 0,
      sessionsBlocked: 0,
      skipped: 1,
      partial: false,
      failures: [],
    });
    expect(repository.purgeExpiredRegistrations).toHaveBeenCalledTimes(3);
    expect(repository.purgeInvalidatedChallenges).toHaveBeenCalledTimes(1);
  });

  it('limita los lotes por ciclo y avisa que puede quedar trabajo', async () => {
    const { service, repository } = build();
    repository.purgeExpiredRegistrations.mockResolvedValue(none);
    repository.purgeInvalidatedChallenges.mockResolvedValue(4);
    const result = await service.cycle(4, () => now);
    expect(repository.purgeInvalidatedChallenges).toHaveBeenCalledTimes(20);
    expect(result).toMatchObject({ challenges: 80, partial: true });
  });

  it('un fallo en una categoría no impide la otra y no filtra su mensaje', async () => {
    const { service, repository } = build();
    repository.purgeExpiredRegistrations.mockRejectedValue(
      new Error('contraseña=secreto host=interno'),
    );
    repository.purgeInvalidatedChallenges.mockResolvedValue(2);
    const result = await service.cycle(10, () => now);
    expect(result).toEqual({
      registrations: 0,
      challenges: 2,
      sessions: 0,
      responses: 0,
      marks: 0,
      sessionsBlocked: 0,
      skipped: 0,
      partial: true,
      failures: ['PURGE_REGISTRATIONS_FAILED'],
    });
    expect(JSON.stringify(result)).not.toContain('secreto');
  });

  it('no inicia otro lote tras una interrupción', async () => {
    const { service, repository } = build();
    const stop = new AbortController();
    repository.purgeExpiredRegistrations.mockImplementation(() => {
      stop.abort();
      return Promise.resolve({ registrations: 5, challenges: 5, skipped: 0 });
    });
    const result = await service.cycle(5, () => now, stop.signal);
    expect(repository.purgeExpiredRegistrations).toHaveBeenCalledTimes(1);
    expect(repository.purgeInvalidatedChallenges).not.toHaveBeenCalled();
    expect(result).toMatchObject({ registrations: 5, partial: true });
  });

  it('aplica los 30 días de conservación a las sesiones', async () => {
    const { service, repository, sessions } = build();
    repository.purgeExpiredRegistrations.mockResolvedValue(none);
    repository.purgeInvalidatedChallenges.mockResolvedValue(0);
    await service.cycle(50, () => now);
    expect(sessions.purgeInactiveSessions).toHaveBeenCalledWith(
      tx,
      new Date('2026-10-29T12:00:00Z'),
      50,
    );
    expect(sessions.countBlockedByIdempotency).toHaveBeenCalledWith(
      tx,
      new Date('2026-10-29T12:00:00Z'),
    );
  });

  it('informa las sesiones que una marca de idempotencia impide borrar', async () => {
    const { service, repository, sessions } = build();
    repository.purgeExpiredRegistrations.mockResolvedValue(none);
    repository.purgeInvalidatedChallenges.mockResolvedValue(0);
    sessions.purgeInactiveSessions.mockResolvedValueOnce(2);
    sessions.countBlockedByIdempotency.mockResolvedValue(7);
    expect(await service.cycle(50, () => now)).toMatchObject({
      sessions: 2,
      sessionsBlocked: 7,
      partial: false,
    });
  });

  it('un fallo de sesiones no oculta lo ya depurado ni filtra el mensaje', async () => {
    const { service, repository, sessions } = build();
    repository.purgeExpiredRegistrations.mockResolvedValue(none);
    repository.purgeInvalidatedChallenges.mockResolvedValue(3);
    sessions.purgeInactiveSessions.mockRejectedValue(new Error('secreto'));
    const result = await service.cycle(50, () => now);
    expect(result).toMatchObject({
      challenges: 3,
      sessions: 0,
      partial: true,
      failures: ['PURGE_SESSIONS_FAILED'],
    });
    expect(sessions.countBlockedByIdempotency).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).not.toContain('secreto');
  });

  it('registra DEPURACION al terminar cada ciclo con la hora del reloj', async () => {
    const { service, repository, status } = build();
    repository.purgeExpiredRegistrations.mockResolvedValue(none);
    repository.purgeInvalidatedChallenges.mockResolvedValue(0);
    await service.cycle(50, () => now);
    expect(status.record).toHaveBeenCalledOnce();
    expect(status.record).toHaveBeenCalledWith(
      tx,
      'DEPURACION',
      { estado: 'PENDIENTE', pendientes: 0, codigoError: null },
      now,
    );
  });

  it('registra ERROR con el código sanitizado cuando una categoría falla', async () => {
    const { service, repository, status } = build();
    repository.purgeExpiredRegistrations.mockRejectedValue(new Error('x'));
    repository.purgeInvalidatedChallenges.mockResolvedValue(0);
    await service.cycle(50, () => now);
    expect(status.record).toHaveBeenCalledWith(
      tx,
      'DEPURACION',
      expect.objectContaining({
        estado: 'ERROR',
        codigoError: 'PURGE_REGISTRATIONS_FAILED',
      }),
      now,
    );
  });

  it('si no puede registrar el estado lo informa sin ocultar el resultado', async () => {
    const { service, repository, status } = build();
    repository.purgeExpiredRegistrations.mockResolvedValue({
      registrations: 1,
      challenges: 1,
      skipped: 0,
    });
    repository.purgeInvalidatedChallenges.mockResolvedValue(0);
    status.record.mockRejectedValue(new Error('secreto'));
    const result = await service.cycle(50, () => now);
    expect(result).toMatchObject({
      registrations: 1,
      partial: true,
      failures: ['PURGE_STATUS_FAILED'],
    });
    expect(JSON.stringify(result)).not.toContain('secreto');
  });

  it('retira las claves idempotentes vencidas con la hora del reloj', async () => {
    const { service, repository, idempotency } = build();
    repository.purgeExpiredRegistrations.mockResolvedValue(none);
    repository.purgeInvalidatedChallenges.mockResolvedValue(0);
    idempotency.retireExpired.mockResolvedValueOnce(5).mockResolvedValueOnce(2);
    const result = await service.cycle(5, () => now);
    expect(idempotency.retireExpired).toHaveBeenCalledWith(
      tx,
      now,
      5,
      policy.idempotencyMarkRetentionMs,
    );
    expect(result).toMatchObject({ responses: 7, partial: false });
    expect(idempotency.retireExpired).toHaveBeenCalledTimes(2);
  });

  it('elimina las marcas retiradas al terminar su propia retención', async () => {
    const { service, repository, idempotency } = build();
    repository.purgeExpiredRegistrations.mockResolvedValue(none);
    repository.purgeInvalidatedChallenges.mockResolvedValue(0);
    idempotency.purgeExpiredMarks.mockResolvedValueOnce(3);
    const result = await service.cycle(5, () => now);
    expect(idempotency.purgeExpiredMarks).toHaveBeenCalledWith(tx, now, 5);
    expect(result).toMatchObject({ marks: 3, partial: false, failures: [] });
  });

  it('un fallo al depurar marcas se aísla con su código y sin mensaje', async () => {
    const { service, repository, idempotency } = build();
    repository.purgeExpiredRegistrations.mockResolvedValue(none);
    repository.purgeInvalidatedChallenges.mockResolvedValue(0);
    idempotency.purgeExpiredMarks.mockRejectedValue(new Error('secreto'));
    const result = await service.cycle(5, () => now);
    expect(result.failures).toEqual(['PURGE_MARKS_FAILED']);
    expect(result.partial).toBe(true);
    expect(JSON.stringify(result)).not.toContain('secreto');
  });

  it('un fallo al depurar respuestas se aísla y no filtra el mensaje', async () => {
    const { service, repository, idempotency } = build();
    repository.purgeExpiredRegistrations.mockResolvedValue(none);
    repository.purgeInvalidatedChallenges.mockResolvedValue(1);
    idempotency.retireExpired.mockRejectedValue(new Error('secreto'));
    const result = await service.cycle(5, () => now);
    expect(result).toMatchObject({
      challenges: 1,
      responses: 0,
      partial: true,
      failures: ['PURGE_RESPONSES_FAILED'],
    });
    expect(JSON.stringify(result)).not.toContain('secreto');
  });
});
