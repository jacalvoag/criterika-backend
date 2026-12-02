import type { PoolClient } from 'pg';
import { PlayerPersonalExportService } from './player-personal-export.service.js';

const player = {
  accountId: '00000000-0000-4000-8000-000000000011',
  sessionId: 's1',
  actor: {
    tipo: 'JUGADOR' as const,
    actorId: '00000000-0000-4000-8000-000000000011',
  },
  identityConfirmedAt: null,
};

function service(options: {
  active?: boolean[];
  recent?: boolean[];
  runner?: unknown;
}) {
  const active = [...(options.active ?? [true, true])];
  const recent = [...(options.recent ?? [true, true])];
  const tx = {} as PoolClient;
  const runner = options.runner ?? {
    runSnapshot: vi.fn((_context, work: (tx: PoolClient) => Promise<unknown>) =>
      work({ query: vi.fn().mockResolvedValue({ rows: [] }) } as never),
    ),
    read: vi.fn((work: (tx: PoolClient) => Promise<unknown>) => work(tx)),
  };
  const management = {
    isOwnedActive: vi.fn(async () => active.shift() ?? false),
    hasRecentConfirmation: vi.fn(async () => recent.shift() ?? false),
  };
  return {
    runner,
    management,
    instance: new PlayerPersonalExportService({
      runner: runner as never,
      management,
      objects: null,
    }),
  };
}

describe('PlayerPersonalExportService', () => {
  it('sin sesión activa responde AUTHENTICATION_REQUIRED y no lee datos', async () => {
    const { instance, management } = service({ active: [false] });
    await expect(instance.export(player, 'r1')).resolves.toEqual({
      kind: 'rejected',
      code: 'AUTHENTICATION_REQUIRED',
    });
    expect(management.hasRecentConfirmation).not.toHaveBeenCalled();
  });

  it('sin identidad reciente responde REAUTHENTICATION_REQUIRED', async () => {
    const { instance } = service({ recent: [false] });
    await expect(instance.export(player, 'r1')).resolves.toEqual({
      kind: 'rejected',
      code: 'REAUTHENTICATION_REQUIRED',
    });
  });

  it('un fallo al generar el reporte se informa como SERVICE_UNAVAILABLE sin filtrar detalles', async () => {
    const { instance } = service({});
    await expect(instance.export(player, 'r1')).resolves.toEqual({
      kind: 'rejected',
      code: 'SERVICE_UNAVAILABLE',
    });
  });
});
