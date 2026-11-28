import type { Pool } from 'pg';

/** Restores the five fixed rows that migration 0001 seeds and fixtures truncate. */
export async function seedTaskStates(operator: Pick<Pool, 'query'>) {
  await operator.query(
    `INSERT INTO criterika.estados_tareas(nombre,estado,pendientes)
     VALUES ('INTENTOS','PENDIENTE',0),('DEPURACION','PENDIENTE',0),
            ('INCONSISTENCIAS','PENDIENTE',0),('INACTIVIDAD','PENDIENTE',0),
            ('ELIMINACIONES','PENDIENTE',0)
     ON CONFLICT (nombre) DO NOTHING`,
  );
}
