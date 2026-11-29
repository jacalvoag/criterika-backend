import { IntegralRetentionService } from './integral-retention.service.js';
const coreResult = {
  registrations: 0,
  challenges: 0,
  sessions: 0,
  responses: 0,
  marks: 0,
  sessionsBlocked: 0,
  skipped: 0,
  partial: false,
  failures: [] as string[],
};
function build(storage = true) {
  const runner = {
    run: vi.fn(async (_ctx: unknown, work: (tx: unknown) => unknown) =>
      work({}),
    ),
    read: vi.fn(async (work: (tx: unknown) => unknown) => work({})),
  };
  const core = { cycle: vi.fn(async () => structuredClone(coreResult)) };
  const repository = {
    purgeAcceptanceIps: vi.fn().mockResolvedValue(0),
    purgeAudit: vi.fn().mockResolvedValue(0),
    purgeClosedCases: vi.fn().mockResolvedValue(0),
    purgeArcoChallenges: vi.fn().mockResolvedValue(0),
    scheduleAttachments: vi.fn().mockResolvedValue(0),
    cleanupAttachments: vi.fn().mockResolvedValue(0),
    pending: vi.fn().mockResolvedValue(0),
  };
  const status = { record: vi.fn().mockResolvedValue(undefined) };
  const files = {
    cycle: vi.fn().mockResolvedValue({
      deleted: 1,
      alreadyAbsent: 0,
      held: 0,
      partial: false,
      failures: [],
    }),
  };
  const controls = {
    cycle: vi.fn().mockResolvedValue({ pending: 0, failures: [] }),
  };
  const service = new IntegralRetentionService(
    runner as never,
    core as never,
    repository as never,
    status as never,
    storage ? (files as never) : undefined,
    controls,
  );
  return { service, repository, status, files, controls };
}
it('solo registra OK después de todas las categorías y del borrado físico', async () => {
  const { service, status, files } = build();
  await service.cycle(20);
  expect(files.cycle).toHaveBeenCalledOnce();
  expect(status.record).toHaveBeenLastCalledWith(
    expect.anything(),
    'DEPURACION',
    { estado: 'OK', pendientes: 0, codigoError: null },
    expect.any(Date),
  );
});
it('sin adaptador real de archivos no declara cobertura', async () => {
  const { service, status } = build(false);
  expect((await service.cycle(20)).uncovered).toEqual(['ADJUNTOS']);
  expect(status.record.mock.calls[0]![2].estado).toBe('PENDIENTE');
});
it('un borrado externo fallido no figura como éxito SQL global', async () => {
  const { service, status, files } = build();
  files.cycle.mockResolvedValue({
    deleted: 0,
    alreadyAbsent: 0,
    held: 0,
    partial: true,
    failures: ['FILE_STORAGE_DELETE_FAILED'],
  });
  const result = await service.cycle(20);
  expect(result.partial).toBe(true);
  expect(status.record.mock.calls[0]![2]).toMatchObject({
    estado: 'ERROR',
    codigoError: 'FILE_STORAGE_DELETE_FAILED',
  });
});
it('la conservación justificada pendiente se distingue de un error', async () => {
  const { service, status, repository } = build();
  repository.pending.mockResolvedValue(2);
  await service.cycle(20);
  expect(status.record.mock.calls[0]![2]).toEqual({
    estado: 'PENDIENTE',
    pendientes: 2,
    codigoError: null,
  });
});
