import { describe, expect, it, vi } from 'vitest';
import type { PoolClient } from 'pg';
import type { VerifiedPlayer } from '../security/player-session-verifier.js';
import { LevelPreviewService } from './level-preview.service.js';
import type { PlayerStateRow } from '../economy/repositories/game-economy.repository.js';
import type { AttemptRow } from '../gameplay/repositories/gameplay.rows.js';
import type { LevelPreviewRow } from './repositories/game-content.repository.js';
import type { LevelSummary } from './learning-path.types.js';
import {
  effectivePreviewLives,
  projectLevelPreview,
  publicCriteria,
} from './level-preview.js';

const now = new Date('2026-11-29T12:00:00Z');
const state: PlayerStateRow = {
  cuentaId: 'player',
  gemasSaldo: 0,
  xpTotal: 0,
  vidasTotales: 1,
  proximaRegeneracionEn: null,
  rachaUltimoDia: null,
  rachaContadorHito: 0,
  rachaZona: 'UTC',
};
const attempt = {
  estado: 'EN_CURSO',
  ultimaComunicacionEn: new Date(now.getTime() - 60_000),
} as AttemptRow;
const level: LevelSummary = {
  id: 'level',
  nombre: 'Nivel',
  orden: 1,
  tipo: 'NORMAL',
  completado: false,
  disponible: true,
  motivoNoDisponible: null,
};
const row = {
  nivelId: 'level',
  unidadId: 'unit',
  revisionId: 'revision',
  nombrePublicado: 'Nivel',
  orden: 1,
  estado: 'PUBLICADO',
  estadoUnidad: 'PUBLICADO',
  tipo: 'NORMAL',
  carta: null,
  terminosIds: [],
  actividades: [
    {
      actividadId: 'a',
      posicion: 1,
      tipo: 'MEMORAMA',
      instrucciones: 'Juega',
      criterio: { tipo: 'MEMORAMA', erroresPorPareja: 2 },
    },
    {
      actividadId: 'b',
      posicion: 2,
      tipo: 'SOPA_LETRAS',
      instrucciones: 'Busca',
      criterio: { tipo: 'SOPA_LETRAS' },
    },
    {
      actividadId: 'c',
      posicion: 3,
      tipo: 'CRUCIGRAMA',
      instrucciones: 'Escribe',
      criterio: { tipo: 'CRUCIGRAMA', comprobacionesIncorrectasPermitidas: 3 },
    },
  ],
} as LevelPreviewRow;

describe('proyección pública de vista previa', () => {
  it.each([
    ['😀'.repeat(2000), true],
    ['😀'.repeat(2001), false],
    ['a'.repeat(2000), true],
    ['a'.repeat(2001), false],
    ['', false],
    ['  ', false],
  ])(
    'valida las instrucciones por puntos de código y conserva el texto',
    (text, valid) => {
      const modified = {
        ...row,
        actividades: row.actividades.map((activity, index) =>
          index === 0 ? { ...activity, instrucciones: text } : activity,
        ),
      };
      const project = () =>
        projectLevelPreview({
          row: modified,
          level,
          state,
          active: null,
          status: { estado: 'ACTIVA', restricciones: [] },
          acceptancePending: false,
          now,
        });
      if (valid) expect(project().actividades[0].instrucciones).toBe(text);
      else expect(project).toThrow('Actividad publicada inválida.');
    },
  );

  it('expone solo el criterio público y rechaza criterios incorrectos', () => {
    expect(
      publicCriteria('MEMORAMA', {
        tipo: 'MEMORAMA',
        erroresPorPareja: 2,
        secreto: 'no publicar',
      }),
    ).toEqual({ tipo: 'MEMORAMA', erroresPorPareja: 2 });
    expect(() =>
      publicCriteria('MEMORAMA', { tipo: 'PREGUNTAS', erroresPorPareja: 2 }),
    ).toThrow();
    expect(() =>
      publicCriteria('MEMORAMA', { tipo: 'MEMORAMA', erroresPorPareja: 6 }),
    ).toThrow();
  });

  it('consume la reserva al vencer y permite regenerar desde ese instante sin escribir', () => {
    const result = effectivePreviewLives(state, attempt, now);
    expect(result.active).toBe(false);
    expect(result.lives).toMatchObject({
      totales: 0,
      disponibles: 0,
      reservadas: 0,
      proximaRegeneracionEn: new Date(now.getTime() + 3_600_000),
    });
    expect(state.vidasTotales).toBe(1);
    expect(
      effectivePreviewLives(state, attempt, new Date(now.getTime() + 3_600_000))
        .lives.disponibles,
    ).toBe(1);
  });

  it('combina bloqueos sin exponer la definición privada y conserva la política de recompensa', () => {
    const result = projectLevelPreview({
      row,
      level: {
        ...level,
        disponible: false,
        motivoNoDisponible: 'PRERREQUISITO',
      },
      state,
      active: { ...attempt, ultimaComunicacionEn: now },
      status: { estado: 'SUSPENDIDA', restricciones: ['PRIVACIDAD'] },
      acceptancePending: true,
      now,
    });
    expect(result.motivosBloqueo).toEqual([
      'SIN_VIDAS',
      'INTENTO_ACTIVO',
      'SANCION',
      'PRERREQUISITO',
      'ACEPTACION_REQUERIDA',
      'PRIVACIDAD',
    ]);
    expect(result.puedeIniciar).toBe(false);
    expect(result.recompensa).toEqual({
      gemas: 150,
      xp: 100,
      cartaId: null,
      primeraAprobacionPendiente: true,
    });
    expect(result.actividades[0]).not.toHaveProperty('contenido');
  });

  it('reporta falta de carta final como contenido no disponible', () => {
    const result = projectLevelPreview({
      row: { ...row, tipo: 'FINAL_UNIDAD' },
      level: {
        ...level,
        tipo: 'FINAL_UNIDAD',
        disponible: false,
        motivoNoDisponible: 'CARTA_NO_DISPONIBLE',
      },
      state,
      active: null,
      status: { estado: 'ACTIVA', restricciones: [] },
      acceptancePending: false,
      now,
    });
    expect(result.motivosBloqueo).toEqual(['CONTENIDO_NO_DISPONIBLE']);
    expect(result.recompensa).toEqual({
      gemas: 300,
      xp: 250,
      cartaId: null,
      primeraAprobacionPendiente: true,
    });
  });
});

describe('lectura de vista previa', () => {
  const player = {
    accountId: 'player',
    sessionId: 'session',
    actor: { tipo: 'JUGADOR', actorId: 'player' },
    identityConfirmedAt: null,
  } as VerifiedPlayer;
  const tx = {} as PoolClient;
  const path = [
    {
      id: 'unit',
      nombre: 'Unidad',
      descripcion: 'Descripción',
      orden: 1,
      estado: 'PUBLICADO' as const,
      estadoCarta: null,
      niveles: [
        {
          id: 'level',
          nombre: 'Nivel',
          orden: 1,
          tipo: 'NORMAL' as const,
          estado: 'PUBLICADO' as const,
          completado: false,
        },
      ],
    },
  ];
  function setup() {
    const sessions = { isOwnedActive: vi.fn().mockResolvedValue(true) };
    const levels = { find: vi.fn().mockResolvedValue(row) };
    const paths = { findForPlayer: vi.fn().mockResolvedValue(path) };
    const legal = {
      pending: vi.fn().mockResolvedValue({ ok: true, pending: false }),
    };
    const service = new LevelPreviewService({
      runner: { read: async (work) => work(tx) },
      sessions,
      levels,
      path: paths,
      lives: { find: vi.fn().mockResolvedValue(state) },
      attempts: { find: vi.fn().mockResolvedValue(null) },
      accounts: {
        status: vi
          .fn()
          .mockResolvedValue({ estado: 'ACTIVA', restricciones: [] }),
      },
      legal,
      clock: () => now,
    });
    return { service, sessions, levels, paths, legal };
  }
  it('revalida al titular y calcula toda la respuesta dentro de la misma instantánea', async () => {
    const { service, sessions, levels, paths } = setup();
    const result = await service.get(player, 'level');
    expect(result).toMatchObject({
      kind: 'preview',
      preview: { puedeIniciar: true, motivosBloqueo: [] },
    });
    expect(sessions.isOwnedActive).toHaveBeenCalledWith(
      tx,
      'player',
      'session',
      now,
    );
    expect(levels.find).toHaveBeenCalledWith(tx, 'level');
    expect(paths.findForPlayer).toHaveBeenCalledWith(tx, 'player');
  });
  it('una sesión revocada no consulta contenido', async () => {
    const { service, sessions, levels } = setup();
    sessions.isOwnedActive.mockResolvedValue(false);
    await expect(service.get(player, 'level')).resolves.toEqual({
      kind: 'rejected',
      code: 'AUTHENTICATION_REQUIRED',
    });
    expect(levels.find).not.toHaveBeenCalled();
  });
  it('devuelve 404 cuando no existe el nivel publicado', async () => {
    const { service, levels, paths } = setup();
    levels.find.mockResolvedValue(null);
    await expect(service.get(player, 'level')).resolves.toEqual({
      kind: 'rejected',
      code: 'RESOURCE_NOT_FOUND',
    });
    expect(paths.findForPlayer).not.toHaveBeenCalled();
  });
  it('distingue la configuración legal ausente de una aceptación pendiente', async () => {
    const { service, legal } = setup();
    legal.pending.mockResolvedValueOnce({
      ok: false,
      reason: 'LEGAL_CONFIGURATION_MISSING',
    });
    await expect(service.get(player, 'level')).resolves.toEqual({
      kind: 'rejected',
      code: 'LEGAL_CONFIGURATION_MISSING',
    });
    legal.pending.mockResolvedValueOnce({ ok: true, pending: true });
    await expect(service.get(player, 'level')).resolves.toMatchObject({
      kind: 'preview',
      preview: {
        puedeIniciar: false,
        motivosBloqueo: ['ACEPTACION_REQUERIDA'],
      },
    });
  });
});
