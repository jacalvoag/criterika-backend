import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { TransactionRunner } from '../../database/transaction-runner.js';
import type { VerifiedAdmin } from '../../modules/security/admin-session-verifier.js';
import { PostgresPlayerProfileRepository } from '../../modules/accounts/repositories/player-profile.repository.js';
import { PostgresPlayerAccountStateRepository } from '../../modules/accounts/repositories/player-account-state.repository.js';
import { projectUserProfile } from '../../modules/accounts/player-profile-view.js';
import { PostgresEconomyReadRepository } from '../../modules/economy/repositories/economy-read.repository.js';
import { projectEconomy } from '../../modules/economy/economy-projection.js';
import { summarizeProgress } from '../../modules/economy/player-progress.js';
import { GameContentRepository } from '../../modules/content/repositories/game-content.repository.js';
import { PostgresCollectionReadRepository } from '../../modules/collection/repositories/collection-read.repository.js';
import { describeGemMovement } from '../../modules/economy/gem-movements.js';
import {
  authorizePrivacyAdministrator,
  PrivacyOperationError,
} from './admin-authorization.js';
import { exportOwnHistory } from './export-sections.js';
import { requireUuid } from './conservation-holds.js';
export interface PrivateObjectReader {
  read(key: string): Promise<Buffer>;
}
async function all<T, P>(
  next: (after?: P) => Promise<{ items: T[]; nextPosition: P | null }>,
) {
  const items: T[] = [];
  let after: P | undefined;
  do {
    const page = await next(after);
    items.push(...page.items);
    after = page.nextPosition ?? undefined;
  } while (after);
  return items;
}
/** Contract PersonalDataExport 1.0, delivered directly: no persistent export or public URL. */
export class PersonalExport {
  constructor(
    private readonly runner: TransactionRunner,
    private readonly objects: PrivateObjectReader,
  ) {}
  /** The account's data as of `at`, plus the private objects that must be inlined. Authorization is the caller's. */
  private async collect(tx: PoolClient, id: string, at: Date) {
    const profile = await new PostgresPlayerProfileRepository().getOwned(
        tx,
        id,
      ),
      state = await new PostgresPlayerAccountStateRepository().getOwned(
        tx,
        id,
        at,
      ),
      facts = await new PostgresEconomyReadRepository().getOwned(tx, id);
    if (!profile || !state || !facts)
      throw new PrivacyOperationError('EXPORT_INCONSISTENT');
    const economy = projectEconomy({
        state: facts.estadoJugador,
        reserved: facts.reservadas ? 1 : 0,
        at,
      }),
      progress = summarizeProgress({
        ...facts,
        path: await new GameContentRepository().findLearningPath(tx, id),
      });
    if (!economy.ok || !progress.ok)
      throw new PrivacyOperationError('EXPORT_INCONSISTENT');
    const data: Record<string, unknown> = {
      versionFormato: '1.0',
      generadoEn: at.toISOString(),
      usuario: projectUserProfile(profile, state),
      economia: economy.economy,
      progreso: progress.progress,
      ...(await exportOwnHistory(tx, id)),
      cartas: await all((after: { cardId: string } | undefined) =>
        new PostgresCollectionReadRepository().listOwned(tx, id, 100, after),
      ),
      movimientosGemas: (
        await all((after: { movementId: string } | undefined) =>
          new PostgresEconomyReadRepository().movementsOwned(
            tx,
            id,
            100,
            after,
          ),
        )
      ).map((row) => {
        const v = describeGemMovement(row);
        if (!v.ok) throw new PrivacyOperationError('EXPORT_INCONSISTENT');
        return v.movement;
      }),
      aceptaciones: (
        await tx.query(
          `SELECT a.id,a.cuenta_id AS "usuarioId",a.aceptada_en AS "aceptadaEn",a.ip::text AS ip,a.terminos_version_id AS "terminosVersionId",a.aviso_version_id AS "avisoVersionId",a.acepta_terminos AS "aceptaTerminos",a.reconoce_aviso_presentado AS "reconoceAvisoPresentado",ARRAY(SELECT finalidad_codigo FROM criterika.aceptacion_finalidades WHERE aceptacion_id=a.id ORDER BY finalidad_codigo) AS "consienteFinalidadesIds" FROM criterika.aceptaciones_legales a WHERE a.cuenta_id=$1 ORDER BY aceptada_en,id`,
          [id],
        )
      ).rows,
      avatar: null,
      adjuntosPrivacidadPropios: [],
    };
    const binaries = (
      await tx.query<{
        id: string;
        solicitudId: string | null;
        creadoEn: Date;
        tipoContenido: string;
        key: string;
      }>(
        `SELECT a.id,s.id AS "solicitudId",ap.aportado_en AS "creadoEn",a.tipo_contenido AS "tipoContenido",a.clave_objeto AS key FROM criterika.archivos a JOIN criterika.adjuntos_privacidad ap ON ap.archivo_id=a.id JOIN criterika.solicitudes_privacidad s ON s.id=ap.solicitud_id WHERE s.titular_cuenta_id=$1 AND a.propietario_cuenta_id=$1 AND a.estado='ACTIVO'
  UNION ALL SELECT a.id,NULL,a.creado_en,a.tipo_contenido,a.clave_objeto FROM criterika.archivos a JOIN criterika.cuentas c ON c.avatar_archivo_id=a.id WHERE c.id=$1 AND a.propietario_cuenta_id=$1 AND a.estado='ACTIVO'`,
        [id],
      )
    ).rows;
    return { data, binaries };
  }
  private async inline(snapshot: {
    data: Record<string, unknown>;
    binaries: {
      id: string;
      solicitudId: string | null;
      creadoEn: Date;
      tipoContenido: string;
      key: string;
    }[];
  }) {
    const attachments = [];
    for (const object of snapshot.binaries) {
      const contenidoBase64 = (await this.objects.read(object.key)).toString(
        'base64',
      );
      if (object.solicitudId)
        attachments.push({
          id: object.id,
          solicitudId: object.solicitudId,
          creadoEn: object.creadoEn.toISOString(),
          tipoContenido: object.tipoContenido,
          contenidoBase64,
        });
      else
        snapshot.data.avatar = {
          tipoContenido: object.tipoContenido,
          contenidoBase64,
        };
    }
    snapshot.data.adjuntosPrivacidadPropios = attachments;
  }
  /**
   * The export of the authenticated owner. `check` decides, inside the
   * snapshot and again after the private objects were read, whether the
   * session is still valid and recently confirmed.
   */
  async ofOwner(
    accountId: string,
    requestId: string,
    check: (
      tx: PoolClient,
      at: Date,
    ) => Promise<
      'OK' | 'AUTHENTICATION_REQUIRED' | 'REAUTHENTICATION_REQUIRED'
    >,
    clock = () => new Date(),
  ) {
    requireUuid(accountId);
    const context = {
      tipo: 'JUGADOR' as const,
      actorId: accountId,
      requestId,
    };
    const snapshot = await this.runner.runSnapshot(context, async (tx) => {
      await tx.query("SET LOCAL TIME ZONE 'UTC'");
      const at = clock();
      const verdict = await check(tx, at);
      if (verdict !== 'OK') return verdict;
      return { at, ...(await this.collect(tx, accountId, at)) };
    });
    if (typeof snapshot === 'string')
      return { kind: 'rejected' as const, code: snapshot };
    await this.inline(snapshot);
    const after = await this.runner.read((tx) => check(tx, clock()));
    if (after !== 'OK') return { kind: 'rejected' as const, code: after };
    return { kind: 'exported' as const, at: snapshot.at, data: snapshot.data };
  }
  async ofCase(admin: VerifiedAdmin, caseId: string, clock = () => new Date()) {
    requireUuid(caseId);
    const context = {
      ...admin.actor,
      requestId: randomUUID(),
      motivo: 'Exportación acreditada y privada del titular.',
    };
    const snapshot = await this.runner.runSnapshot(context, async (tx) => {
      await tx.query("SET LOCAL TIME ZONE 'UTC'");
      await authorizePrivacyAdministrator(tx, admin, clock);
      const request = (
        await tx.query(
          `SELECT titular_cuenta_id FROM criterika.solicitudes_privacidad s WHERE s.id=$1 AND s.tipo='ACCESO' AND s.identidad_verificada_en IS NOT NULL AND EXISTS(SELECT 1 FROM criterika.resoluciones_privacidad r WHERE r.solicitud_id=s.id AND r.resultado IN ('PROCEDENTE','PARCIAL'))`,
          [caseId],
        )
      ).rows[0];
      if (!request)
        throw new PrivacyOperationError('IDENTITY_VERIFICATION_REQUIRED');
      const id = request.titular_cuenta_id as string;
      await tx.query('SELECT id FROM criterika.cuentas WHERE id=$1 FOR SHARE', [
        id,
      ]);
      const at = await authorizePrivacyAdministrator(tx, admin, clock);
      const collected = await this.collect(tx, id, at);
      await authorizePrivacyAdministrator(tx, admin, clock);
      return { id, ...collected };
    });
    await this.inline(snapshot);
    // Revalidate after external storage without keeping a SQL transaction open there.
    await this.runner.run(context, async (tx: PoolClient) => {
      await authorizePrivacyAdministrator(tx, admin, clock);
      if (
        !(
          await tx.query(
            'SELECT 1 FROM criterika.solicitudes_privacidad WHERE id=$1 AND titular_cuenta_id=$2 AND identidad_verificada_en IS NOT NULL',
            [caseId, snapshot.id],
          )
        ).rowCount
      )
        throw new PrivacyOperationError('CASE_STATE_CONFLICT');
    });
    return snapshot.data;
  }
}
