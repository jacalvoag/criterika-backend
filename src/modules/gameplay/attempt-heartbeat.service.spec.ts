import type { PoolClient } from 'pg';
import { describe, expect, it, vi } from 'vitest';
import type { VerifiedPlayer } from '../security/player-session-verifier.js';
import type { AttemptRow } from './repositories/gameplay.rows.js';
import type { PlayerStateRow } from '../economy/repositories/game-economy.repository.js';
import { AttemptHeartbeatService } from './attempt-heartbeat.service.js';

const now = new Date('2026-11-29T12:00:00Z');
const player: VerifiedPlayer = {
  accountId: 'player',
  sessionId: 'session',
  actor: { tipo: 'JUGADOR', actorId: 'player' },
  identityConfirmedAt: null,
};
const state: PlayerStateRow = {
  cuentaId: 'player',
  gemasSaldo: 0,
  xpTotal: 0,
  vidasTotales: 5,
  proximaRegeneracionEn: null,
  rachaUltimoDia: null,
  rachaContadorHito: 0,
  rachaZona: 'UTC',
};
const active = {
  id: 'attempt',
  estado: 'EN_CURSO',
  ultimaComunicacionEn: new Date(now.getTime() - 30_000),
} as AttemptRow;

function setup() {
  const sessions = {
    lock: vi.fn().mockResolvedValue(undefined),
    isActive: vi.fn().mockResolvedValue(true),
  };
  const lives = {
    lock: vi.fn().mockResolvedValue(state),
    update: vi.fn().mockResolvedValue(undefined),
  };
  const attempts = {
    lockOwnAttempt: vi.fn().mockResolvedValue(active),
    touchAttempt: vi.fn().mockResolvedValue(undefined),
    finishAttempt: vi.fn().mockResolvedValue(true),
  };
  const accounts = {
    authorize: vi.fn().mockResolvedValue({ ok: true, estado: 'ACTIVA' }),
  };
  const tx = {} as PoolClient;
  const service = new AttemptHeartbeatService({
    runner: { run: async (_context, work) => work(tx) },
    sessions,
    lives,
    attempts,
    accounts,
    clock: () => now,
  });
  return { service, sessions, lives, attempts, accounts, tx };
}

describe('heartbeat transaccional', () => {
  it('renueva un intento vigente sin consumir vidas', async () => {
    const { service, attempts, lives, sessions, tx } = setup();
    expect(await service.execute(player, 'attempt', 'request')).toEqual({
      kind: 'heartbeat',
      heartbeat: {
        intentoId: 'attempt',
        estado: 'EN_CURSO',
        servidorEn: now.toISOString(),
        limiteComunicacionEn: new Date(now.getTime() + 60_000).toISOString(),
      },
    });
    expect(sessions.isActive).toHaveBeenCalledWith(
      tx,
      'player',
      'session',
      now,
    );
    expect(attempts.touchAttempt).toHaveBeenCalledWith(tx, 'attempt', now);
    expect(lives.update).not.toHaveBeenCalled();
  });
  it('cierra al cumplirse el plazo y aplica el consumo a ese instante', async () => {
    const { service, attempts, lives, tx } = setup();
    attempts.lockOwnAttempt.mockResolvedValue({
      ...active,
      ultimaComunicacionEn: new Date(now.getTime() - 60_000),
    });
    expect(await service.execute(player, 'attempt', 'request')).toMatchObject({
      kind: 'heartbeat',
      heartbeat: { estado: 'ABANDONADO' },
    });
    expect(attempts.finishAttempt).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({
        estado: 'ABANDONADO',
        motivoFinalizacion: 'TIMEOUT',
        finalizadoEn: now,
      }),
    );
    expect(lives.update).toHaveBeenCalledWith(tx, 'player', {
      vidasTotales: 4,
      proximaRegeneracionEn: new Date(now.getTime() + 3_600_000),
    });
    expect(attempts.touchAttempt).not.toHaveBeenCalled();
  });
  it('no consume una segunda vida al consultar un resultado final', async () => {
    const { service, attempts, lives, accounts } = setup();
    attempts.lockOwnAttempt.mockResolvedValue({
      ...active,
      estado: 'ABANDONADO',
    });
    expect(await service.execute(player, 'attempt', 'request')).toMatchObject({
      heartbeat: { estado: 'ABANDONADO' },
    });
    expect(lives.update).not.toHaveBeenCalled();
    expect(attempts.finishAttempt).not.toHaveBeenCalled();
    expect(attempts.touchAttempt).not.toHaveBeenCalled();
    expect(accounts.authorize).not.toHaveBeenCalled();
  });
  it('mantiene autenticación y titularidad al recuperar un intento terminado', async () => {
    const { service, sessions, attempts, lives, accounts } = setup();
    attempts.lockOwnAttempt.mockResolvedValue({
      ...active,
      estado: 'ABANDONADO',
    });
    sessions.isActive.mockResolvedValueOnce(false);
    expect(await service.execute(player, 'attempt', 'request')).toEqual({
      kind: 'rejected',
      code: 'AUTHENTICATION_REQUIRED',
    });
    attempts.lockOwnAttempt.mockResolvedValueOnce(null);
    expect(await service.execute(player, 'attempt', 'request')).toEqual({
      kind: 'rejected',
      code: 'RESOURCE_NOT_FOUND',
    });
    expect(accounts.authorize).not.toHaveBeenCalled();
    expect(attempts.finishAttempt).not.toHaveBeenCalled();
    expect(attempts.touchAttempt).not.toHaveBeenCalled();
    expect(lives.update).not.toHaveBeenCalled();
  });
  it('rechaza sesión inactiva, intento ajeno y cuenta restringida sin escribir', async () => {
    const { service, sessions, lives, attempts, accounts } = setup();
    sessions.isActive.mockResolvedValueOnce(false);
    expect(await service.execute(player, 'attempt', 'request')).toEqual({
      kind: 'rejected',
      code: 'AUTHENTICATION_REQUIRED',
    });
    attempts.lockOwnAttempt.mockResolvedValueOnce(null);
    expect(await service.execute(player, 'attempt', 'request')).toEqual({
      kind: 'rejected',
      code: 'RESOURCE_NOT_FOUND',
    });
    accounts.authorize.mockResolvedValueOnce({
      ok: false,
      reason: 'ACCOUNT_RESTRICTED',
      estado: 'SUSPENDIDA',
    });
    expect(await service.execute(player, 'attempt', 'request')).toEqual({
      kind: 'rejected',
      code: 'ACCOUNT_RESTRICTED',
    });
    expect(lives.update).not.toHaveBeenCalled();
    expect(attempts.touchAttempt).not.toHaveBeenCalled();
  });
  it('revierte si la reserva es inconsistente o la transición no se confirma', async () => {
    const { service, attempts, lives } = setup();
    attempts.lockOwnAttempt.mockResolvedValue({
      ...active,
      ultimaComunicacionEn: new Date(now.getTime() - 60_000),
    });
    lives.lock.mockResolvedValueOnce({ ...state, vidasTotales: 0 });
    await expect(
      service.execute(player, 'attempt', 'request'),
    ).rejects.toThrow();
    attempts.finishAttempt.mockResolvedValueOnce(false);
    await expect(
      service.execute(player, 'attempt', 'request'),
    ).rejects.toThrow();
    expect(lives.update).not.toHaveBeenCalled();
  });
});
