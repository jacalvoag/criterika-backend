import { Injectable } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { PersistenceInvariantError } from '../../../database/persistence-values.js';
import {
  GameEconomyRepository,
  type PlayerStateRow,
} from '../../economy/repositories/game-economy.repository.js';

export interface LockedPlayer {
  state: PlayerStateRow;
  /** 1 while an attempt in progress holds the reserved life. */
  reservada: 0 | 1;
}

export type CorrectionKind = 'GEMAS' | 'XP' | 'VIDAS' | 'RESTAURACION_PROGRESO';

export interface ApprovedAttempt {
  id: string;
  nivelId: string;
  estado: string;
  gemasPrevistas: number;
  xpPrevista: number;
  cartaPrevistaId: string | null;
}

/**
 * Administrative writes over one player. Every method runs in the caller's
 * transaction (administrator context) after `lock`, so the player's economic
 * state is serialized with the game writers and the other corrections. The
 * ledger rows and the correction row are written together; the deferred
 * integrity trigger checks the exact movement at commit.
 */
@Injectable()
export class PostgresAdminPlayerWriteRepository {
  private readonly economy = new GameEconomyRepository();

  /** The player's state row FOR UPDATE, or null when the account is not a player. */
  async lock(tx: PoolClient, playerId: string): Promise<LockedPlayer | null> {
    const account = await tx.query(
      `SELECT 1 FROM criterika.cuentas WHERE id=$1 AND rol='JUGADOR'`,
      [playerId],
    );
    if (!account.rowCount) return null;
    const state = await this.economy.lockPlayerState(tx, playerId);
    if (!state) return null;
    const { rows } = await tx.query<{ reservada: boolean }>(
      `SELECT EXISTS(SELECT 1 FROM criterika.intentos_nivel WHERE jugador_id=$1 AND estado='EN_CURSO') AS reservada`,
      [playerId],
    );
    return { state, reservada: rows[0].reservada ? 1 : 0 };
  }

  /** Last confirmation of identity of the session, read under the transaction. */
  async identityConfirmedAt(
    tx: PoolClient,
    sessionId: string,
  ): Promise<Date | null> {
    const { rows } = await tx.query<{ at: Date | null }>(
      `SELECT identidad_confirmada_en AS at FROM criterika.sesiones WHERE id=$1`,
      [sessionId],
    );
    return rows[0]?.at ?? null;
  }

  async requestBelongsTo(
    tx: PoolClient,
    requestId: string,
    playerId: string,
  ): Promise<boolean> {
    const { rowCount } = await tx.query(
      `SELECT 1 FROM criterika.solicitudes_privacidad WHERE id=$1 AND titular_cuenta_id=$2`,
      [requestId, playerId],
    );
    return (rowCount ?? 0) > 0;
  }

  async caseBelongsTo(
    tx: PoolClient,
    caseId: string,
    playerId: string,
  ): Promise<boolean> {
    const { rowCount } = await tx.query(
      `SELECT 1 FROM criterika.casos_revision WHERE id=$1 AND jugador_id=$2`,
      [caseId, playerId],
    );
    return (rowCount ?? 0) > 0;
  }

  /** The audit event of a consultation of personal data; the reason comes from the context. */
  async recordPersonalAccess(
    tx: PoolClient,
    playerId: string,
    requestId: string | null,
  ): Promise<void> {
    await tx.query(
      `SELECT criterika.registrar_acceso_datos_personales($1::uuid,$2::uuid)`,
      [playerId, requestId],
    );
  }

  async recordCorrection(
    tx: PoolClient,
    input: {
      playerId: string;
      tipo: CorrectionKind;
      cantidad: number | null;
      intentoAprobadoId?: string;
      casoRevisionId?: string | null;
      motivo: string;
    },
  ): Promise<{ id: string; creadaEn: Date }> {
    const { rows } = await tx.query<{ id: string; creadaEn: Date }>(
      `INSERT INTO criterika.correcciones_administrativas
        (jugador_id,tipo,cantidad,intento_aprobado_id,caso_revision_id,motivo)
       VALUES($1,$2,$3,$4,$5,$6) RETURNING id,creada_en AS "creadaEn"`,
      [
        input.playerId,
        input.tipo,
        input.cantidad,
        input.intentoAprobadoId ?? null,
        input.casoRevisionId ?? null,
        input.motivo,
      ],
    );
    return rows[0];
  }

  /** New gem balance with its ledger movement; the caller already checked the limits. */
  async applyGems(
    tx: PoolClient,
    playerId: string,
    cantidad: number,
    saldo: number,
    correctionId: string,
  ): Promise<void> {
    const updated = await tx.query(
      `UPDATE criterika.estados_jugador SET gemas_saldo=$2 WHERE cuenta_id=$1`,
      [playerId, saldo],
    );
    if (updated.rowCount !== 1)
      throw new PersistenceInvariantError('Estado de jugador inexistente.');
    await tx.query(
      `INSERT INTO criterika.movimientos_gemas(jugador_id,tipo,cantidad,saldo_posterior,correccion_id)
       VALUES($1,'AJUSTE_ADMIN',$2,$3,$4)`,
      [playerId, cantidad, saldo, correctionId],
    );
  }

  async applyXp(tx: PoolClient, playerId: string, xp: number): Promise<void> {
    const updated = await tx.query(
      `UPDATE criterika.estados_jugador SET xp_total=$2 WHERE cuenta_id=$1`,
      [playerId, xp],
    );
    if (updated.rowCount !== 1)
      throw new PersistenceInvariantError('Estado de jugador inexistente.');
  }

  applyLives(
    tx: PoolClient,
    playerId: string,
    vidas: { vidasTotales: number; proximaRegeneracionEn: Date | null },
  ) {
    return this.economy.updateLives(tx, playerId, vidas);
  }

  async attempt(
    tx: PoolClient,
    attemptId: string,
    playerId: string,
  ): Promise<ApprovedAttempt | null> {
    const { rows } = await tx.query<ApprovedAttempt>(
      `SELECT id,nivel_id AS "nivelId",estado,gemas_previstas AS "gemasPrevistas",
        xp_prevista AS "xpPrevista",carta_prevista_id AS "cartaPrevistaId"
       FROM criterika.intentos_nivel WHERE id=$1 AND jugador_id=$2 FOR SHARE`,
      [attemptId, playerId],
    );
    return rows[0] ?? null;
  }

  async approvalOf(
    tx: PoolClient,
    playerId: string,
    levelId: string,
  ): Promise<{ id: string; intentoOrigenId: string } | null> {
    const { rows } = await tx.query<{ id: string; intentoOrigenId: string }>(
      `SELECT id,intento_origen_id AS "intentoOrigenId" FROM criterika.aprobaciones_nivel
       WHERE jugador_id=$1 AND nivel_id=$2`,
      [playerId, levelId],
    );
    return rows[0] ?? null;
  }

  async hasRewardMovement(
    tx: PoolClient,
    approvalId: string,
  ): Promise<boolean> {
    const { rowCount } = await tx.query(
      `SELECT 1 FROM criterika.movimientos_gemas WHERE aprobacion_id=$1`,
      [approvalId],
    );
    return (rowCount ?? 0) > 0;
  }

  async ownsCard(
    tx: PoolClient,
    playerId: string,
    cardId: string,
  ): Promise<boolean> {
    const { rowCount } = await tx.query(
      `SELECT 1 FROM criterika.cartas_obtenidas WHERE jugador_id=$1 AND carta_id=$2`,
      [playerId, cardId],
    );
    return (rowCount ?? 0) > 0;
  }
}
