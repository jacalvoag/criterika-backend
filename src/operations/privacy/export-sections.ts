import { HEARTBEAT_TIMEOUT_MS } from '../../modules/gameplay/attempt-heartbeat.js';
import type { PoolClient } from 'pg';
import { GameplayRepository } from '../../modules/gameplay/repositories/gameplay.repository.js';
import { PrivacyOperationError } from './admin-authorization.js';
const iso = (d: Date | null) => d?.toISOString() ?? null;
/** Explicit projections. Never SELECT * from credential, challenge or third-party records. */
export async function exportOwnHistory(tx: PoolClient, id: string) {
  const queries = {
    respuestas: `SELECT r.ejecucion_id AS "ejecucionId",(SELECT ar.tipo FROM criterika.actividades_intento ai JOIN criterika.actividades_revision ar ON ar.actividad_id=ai.actividad_id AND ar.revision_id=ai.revision_id WHERE ai.id=e.actividad_intento_id) AS tipo,r.registrada_en AS "registradaEn",r.respuesta,COALESCE((r.evaluacion#>>'{retroalimentacion,correcta}')::boolean,(r.evaluacion->>'correcta')::boolean) AS correcta FROM criterika.interacciones_evaluadas r JOIN criterika.ejecuciones_actividad e ON e.id=r.ejecucion_id JOIN criterika.intentos_nivel i ON i.id=e.intento_id WHERE i.jugador_id=$1 ORDER BY r.registrada_en,r.id`,
    sanciones: `SELECT id,tipo,motivo AS "motivoComunicado",inicio,vence_en AS "venceEn",levantada_en AS "levantadaEn" FROM criterika.sanciones WHERE jugador_id=$1 ORDER BY inicio,id`,
    sesiones: `SELECT id,'JUGADOR' AS rol,creada_en AS "creadaEn",expira_en AS "expiraEn",false AS "esActual" FROM criterika.sesiones WHERE cuenta_id=$1 ORDER BY creada_en,id`,
    accionesAdministrativasRelacionadas: `SELECT e.accion,e.ocurrido_en AS "ocurridaEn",NULL AS "motivoComunicado",ARRAY(SELECT item->>'campo' FROM jsonb_array_elements(e.cambios_permitidos) item WHERE (item->>'campo') !~ '(hash|cifrad|token|clave)') AS "camposAfectados" FROM criterika.eventos_auditoria e JOIN criterika.auditoria_sujetos s ON s.evento_id=e.id WHERE s.cuenta_id=$1 ORDER BY e.ocurrido_en,e.id`,
    terminos: `SELECT t.id,t.nombre_publicado AS nombre,t.categoria_publicada AS categoria,t.definicion_publicada AS definicion,t.ejemplo_publicado AS ejemplo,t.fuente_publicada AS "fuenteUrl" FROM criterika.terminos t JOIN criterika.terminos_desbloqueados d ON d.termino_id=t.id WHERE d.jugador_id=$1 ORDER BY t.id`,
  };
  const result: Record<string, unknown> = {};
  for (const [name, query] of Object.entries(queries))
    result[name] = (await tx.query(query, [id])).rows;
  if (
    (result.respuestas as { correcta: unknown }[]).some(
      (row) => typeof row.correcta !== 'boolean',
    )
  )
    throw new PrivacyOperationError('EXPORT_INCONSISTENT');
  const game = new GameplayRepository();
  const attempts = (
    await tx.query<{ id: string }>(
      'SELECT id FROM criterika.intentos_nivel WHERE jugador_id=$1 ORDER BY iniciado_en,id',
      [id],
    )
  ).rows;
  const views = [];
  for (const row of attempts) {
    const owned = await game.findOwnAttempt(tx, id, row.id);
    if (!owned) throw new PrivacyOperationError('EXPORT_INCONSISTENT');
    const activities = await game.findAttemptActivities(tx, row.id),
      execution = await game.findCurrentExecution(tx, row.id);
    const reward = (
      await tx.query(
        `SELECT p.gemas_otorgadas,p.xp_otorgada,c.carta_id,ARRAY(SELECT termino_id FROM criterika.terminos_desbloqueados WHERE aprobacion_origen_id=p.id) AS terminos FROM criterika.aprobaciones_nivel p LEFT JOIN criterika.cartas_obtenidas c ON c.aprobacion_origen_id=p.id WHERE p.intento_origen_id=$1`,
        [row.id],
      )
    ).rows[0];
    views.push({
      id: owned.id,
      nivelId: owned.nivelId,
      unidadId: owned.unidadId,
      estado: owned.estado,
      motivoFinalizacion: owned.motivoFinalizacion,
      iniciadoEn: iso(owned.iniciadoEn),
      finalizadoEn: iso(owned.finalizadoEn),
      limiteComunicacionEn: new Date(
        +owned.ultimaComunicacionEn + HEARTBEAT_TIMEOUT_MS,
      ).toISOString(),
      actividades: activities.map((a) => ({
        actividadId: a.actividadId,
        tipo: a.tipo,
        estado: a.estado,
        posicionInicial: a.posicionInicial,
        ejecucionesIniciadas: a.historial.length,
        criterio: a.criterio,
      })),
      pendientesIds: activities
        .filter((a) => a.ordenPendiente !== null)
        .sort((a, b) => a.ordenPendiente! - b.ordenPendiente!)
        .map((a) => a.actividadId),
      actividadesSuperadas: activities.filter((a) => a.estado === 'SUPERADA')
        .length,
      totalActividades: activities.length,
      ejecucionActualId: execution?.ejecucion.id ?? null,
      recompensaPrevista: {
        gemas: owned.gemasPrevistas,
        xp: owned.xpPrevista,
        cartaId: owned.cartaPrevistaId,
        primeraAprobacionPendiente: !(
          await tx.query(
            'SELECT 1 FROM criterika.aprobaciones_nivel WHERE jugador_id=$1 AND nivel_id=$2',
            [id, owned.nivelId],
          )
        ).rowCount,
      },
      recompensaOtorgada: reward
        ? {
            gemas: Number(reward.gemas_otorgadas),
            xp: Number(reward.xp_otorgada),
            cartaId: reward.carta_id ?? null,
            terminosIds: reward.terminos,
          }
        : null,
      vidaReservada: owned.estado === 'EN_CURSO',
    });
  }
  result.intentos = views;
  result.solicitudesPrivacidad = (
    await tx.query(
      `SELECT s.id,s.folio,s.tipo,s.estado,s.alcance,s.descripcion,s.recibida_en AS "creadaEn",s.limite_respuesta_en AS "limiteRespuestaEn",s.limite_ejecucion_en AS "limiteEjecucionEn",s.identidad_verificada_en IS NOT NULL AS "identidadVerificada",s.version::integer AS version,s.rectificaciones_solicitadas AS "rectificacionesSolicitadas",
 COALESCE((SELECT jsonb_agg(finalidad_codigo ORDER BY finalidad_codigo) FROM criterika.solicitud_finalidades WHERE solicitud_id=s.id),'[]'::jsonb) AS "finalidadesSolicitadasIds",
 COALESCE((SELECT jsonb_agg(jsonb_build_object('id',c.id,'mensaje',c.mensaje_privado,'creadoEn',to_char(c.creada_en AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) ORDER BY c.creada_en,c.id) FROM criterika.comunicaciones_privacidad c WHERE c.solicitud_id=s.id),'[]'::jsonb) AS mensajes,
 (SELECT max(completada_en) FROM criterika.ejecuciones_privacidad WHERE solicitud_id=s.id) AS "completadaEn",
 (SELECT jsonb_build_object('resultado',r.resultado,'motivo',r.motivo_privado,'fundamento',r.fundamento,'datosConservados',r.datos_conservados,'bloqueoHasta',to_char(r.bloqueo_hasta AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'rectificacionesAprobadas',r.rectificaciones_aprobadas,'finalidadesAfectadasIds',COALESCE((SELECT jsonb_agg(finalidad_codigo) FROM criterika.resolucion_finalidades WHERE resolucion_id=r.id),'[]'::jsonb)) FROM criterika.resoluciones_privacidad r WHERE r.solicitud_id=s.id) AS resolucion
 FROM criterika.solicitudes_privacidad s WHERE titular_cuenta_id=$1 ORDER BY recibida_en,id`,
      [id],
    )
  ).rows;
  return result;
}
