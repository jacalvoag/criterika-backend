import { Injectable } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { requireAdministrativeRead } from '../../../database/administrative-read.js';
import {
  boundedLimit,
  serverInstant,
} from '../../../database/persistence-checks.js';
import { PersistenceInvariantError } from '../../../database/persistence-values.js';

export interface SanctionRow {
  id: string;
  jugadorId: string;
  tipo: 'TEMPORAL' | 'BLOQUEO';
  motivo: string;
  administradorId: string;
  inicio: Date;
  venceEn: Date | null;
  levantadaEn: Date | null;
  version: string;
}

export interface CaseRow {
  id: string;
  tipo:
    | 'RECOMPENSA_DUPLICADA'
    | 'SALDO_INCONSISTENTE'
    | 'PROGRESO_INCONSISTENTE'
    | 'OTRO';
  jugadorId: string | null;
  estado: 'PENDIENTE' | 'RESUELTO';
  detectadoEn: Date;
  descripcion: string;
  resueltoEn: Date | null;
  version: string;
}

const SANCTION = `SELECT s.id,s.jugador_id AS "jugadorId",s.tipo,s.motivo,s.administrador_id AS "administradorId",
  s.inicio,s.vence_en AS "venceEn",s.levantada_en AS "levantadaEn",s.version::text AS version
  FROM criterika.sanciones s`;
const CASE = `SELECT c.id,c.tipo,c.jugador_id AS "jugadorId",c.estado,c.detectado_en AS "detectadoEn",
  c.descripcion,c.resuelto_en AS "resueltoEn",c.version::text AS version
  FROM criterika.casos_revision c`;

/**
 * Moderation of players: sanctions and inconsistency cases. The reads are
 * administrative reads of one snapshot; the writes run in the caller's
 * transaction with the administrator context, so the audit trail of the
 * triggers belongs to the same commit.
 */
@Injectable()
export class PostgresAdminModerationRepository {
  /** The account is a player (administrative accounts are not addressable here). */
  async isPlayer(tx: PoolClient, playerId: string): Promise<boolean> {
    const { rowCount } = await tx.query(
      `SELECT 1 FROM criterika.cuentas WHERE id=$1 AND rol='JUGADOR'`,
      [playerId],
    );
    return rowCount === 1;
  }

  /** Newest first. Null when the account is not a player. */
  async listSanctions(
    tx: PoolClient,
    at: Date,
    playerId: string,
    limit: number,
    after?: { sanctionId: string },
  ) {
    await requireAdministrativeRead(tx);
    boundedLimit(limit);
    serverInstant(() => at);
    if (!(await this.isPlayer(tx, playerId))) return null;
    if (after) {
      const anchor = await tx.query(
        'SELECT 1 FROM criterika.sanciones WHERE id=$1 AND jugador_id=$2',
        [after.sanctionId, playerId],
      );
      if (!anchor.rowCount)
        throw new PersistenceInvariantError('Posición de sanciones inválida.');
    }
    const { rows } = await tx.query<SanctionRow>(
      `${SANCTION} WHERE s.jugador_id=$1
         AND ($2::uuid IS NULL OR (s.inicio,s.id) < (SELECT a.inicio,a.id FROM criterika.sanciones a WHERE a.id=$2))
       ORDER BY s.inicio DESC,s.id DESC LIMIT $3`,
      [playerId, after?.sanctionId ?? null, limit + 1],
    );
    return {
      items: rows.slice(0, limit),
      nextPosition:
        rows.length > limit ? { sanctionId: rows[limit - 1].id } : null,
    };
  }

  async getSanction(tx: PoolClient, id: string): Promise<SanctionRow | null> {
    await requireAdministrativeRead(tx);
    const { rows } = await tx.query<SanctionRow>(`${SANCTION} WHERE s.id=$1`, [
      id,
    ]);
    return rows[0] ?? null;
  }

  async lockSanction(tx: PoolClient, id: string): Promise<SanctionRow | null> {
    const { rows } = await tx.query<SanctionRow>(
      `${SANCTION} WHERE s.id=$1 FOR UPDATE OF s`,
      [id],
    );
    return rows[0] ?? null;
  }

  async insertSanction(
    tx: PoolClient,
    input: {
      playerId: string;
      tipo: 'TEMPORAL' | 'BLOQUEO';
      motivo: string;
      administradorId: string;
      inicio: Date;
      venceEn: Date | null;
    },
  ): Promise<SanctionRow> {
    const { rows } = await tx.query<{ id: string }>(
      `INSERT INTO criterika.sanciones(jugador_id,tipo,motivo,administrador_id,inicio,vence_en)
       VALUES($1,$2,$3,$4,$5,$6) RETURNING id`,
      [
        input.playerId,
        input.tipo,
        input.motivo,
        input.administradorId,
        input.inicio,
        input.venceEn,
      ],
    );
    const created = await tx.query<SanctionRow>(`${SANCTION} WHERE s.id=$1`, [
      rows[0].id,
    ]);
    return created.rows[0];
  }

  async revokeSanction(
    tx: PoolClient,
    id: string,
    at: Date,
  ): Promise<SanctionRow> {
    const { rows } = await tx.query<SanctionRow>(
      `WITH changed AS (
         UPDATE criterika.sanciones SET levantada_en=$2,version=version+1
         WHERE id=$1 AND levantada_en IS NULL RETURNING id)
       ${SANCTION} WHERE s.id IN (SELECT id FROM changed)`,
      [id, at],
    );
    if (rows.length !== 1)
      throw new PersistenceInvariantError(
        'Sanción modificada durante el bloqueo.',
      );
    return rows[0];
  }

  async listCases(
    tx: PoolClient,
    estado: 'PENDIENTE' | 'RESUELTO' | undefined,
    limit: number,
    after?: { caseId: string },
  ) {
    await requireAdministrativeRead(tx);
    boundedLimit(limit);
    if (after) {
      const anchor = await tx.query(
        'SELECT 1 FROM criterika.casos_revision WHERE id=$1',
        [after.caseId],
      );
      if (!anchor.rowCount)
        throw new PersistenceInvariantError('Posición de casos inválida.');
    }
    const { rows } = await tx.query<CaseRow>(
      `${CASE} WHERE ($1::text IS NULL OR c.estado=$1)
         AND ($2::uuid IS NULL OR (c.detectado_en,c.id) < (SELECT a.detectado_en,a.id FROM criterika.casos_revision a WHERE a.id=$2))
       ORDER BY c.detectado_en DESC,c.id DESC LIMIT $3`,
      [estado ?? null, after?.caseId ?? null, limit + 1],
    );
    return {
      items: rows.slice(0, limit),
      nextPosition: rows.length > limit ? { caseId: rows[limit - 1].id } : null,
    };
  }

  async getCase(tx: PoolClient, id: string): Promise<CaseRow | null> {
    await requireAdministrativeRead(tx);
    const { rows } = await tx.query<CaseRow>(`${CASE} WHERE c.id=$1`, [id]);
    return rows[0] ?? null;
  }

  async lockCase(tx: PoolClient, id: string): Promise<CaseRow | null> {
    const { rows } = await tx.query<CaseRow>(
      `${CASE} WHERE c.id=$1 FOR UPDATE OF c`,
      [id],
    );
    return rows[0] ?? null;
  }

  /** How many of the corrections are confirmed ones of this case and player. */
  async countCaseCorrections(
    tx: PoolClient,
    caseId: string,
    playerId: string,
    ids: readonly string[],
  ): Promise<number> {
    const { rows } = await tx.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM criterika.correcciones_administrativas
       WHERE id=ANY($1::uuid[]) AND caso_revision_id=$2 AND jugador_id=$3`,
      [ids, caseId, playerId],
    );
    return rows[0].n;
  }

  async resolveCase(
    tx: PoolClient,
    input: {
      id: string;
      resultado: 'DESCARTADO' | 'CORREGIDO';
      motivo: string;
      at: Date;
    },
  ): Promise<CaseRow> {
    const { rows } = await tx.query<CaseRow>(
      `WITH changed AS (
         UPDATE criterika.casos_revision
         SET estado='RESUELTO',resultado=$2,motivo_resolucion=$3,resuelto_en=$4,version=version+1
         WHERE id=$1 AND estado='PENDIENTE' RETURNING id)
       ${CASE} WHERE c.id IN (SELECT id FROM changed)`,
      [input.id, input.resultado, input.motivo, input.at],
    );
    if (rows.length !== 1)
      throw new PersistenceInvariantError(
        'Caso modificado durante el bloqueo.',
      );
    return rows[0];
  }
}
