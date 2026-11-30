# Administración de unidades (bloque A3)

Nueve operaciones bajo `/api/v1/admin/units`. Reutilizan los guards administrativos existentes, un permiso explícito por operación (se rechaza si falta) y el límite de tasa por dirección antes de la autenticación (60/min lecturas, 20/min escrituras).

| Operación | Efecto |
| --- | --- |
| `GET /admin/units` | Lista ordenada por posición con `versionCatalogo`, que también sale como ETag. Paginación con cursor firmado (`limit`, `cursor`). |
| `POST /admin/units` | Crea una unidad en borrador al final del catálogo. Máximo 100 unidades (la 101 es 409). |
| `POST /admin/units/order` | Reordena el catálogo completo. Exige `If-Match` con la versión del catálogo. |
| `GET /admin/units/{unitId}` | Detalle con niveles en orden, carta y advertencias de lo que falta para publicar. |
| `PATCH /admin/units/{unitId}` | Corrige nombre y descripción. Exige `If-Match` de la unidad. No cambia la versión del catálogo. |
| `DELETE /admin/units/{unitId}` | Borra un borrador sin uso con sus hijos (antes retira las referencias a tableros aprobados y borra sus generaciones; el orden es referencias, generaciones, actividades, términos de borrador, niveles, etapas, cartas y unidad, todo en la misma transacción); programa los medios huérfanos con 24 h de gracia. |
| `POST /admin/units/{unitId}/publish` | Publica si cumple las reglas de publicación. Motivo obligatorio. |
| `POST /admin/units/{unitId}/disable` | Deshabilita una unidad publicada; advierte que la progresión posterior queda bloqueada. |
| `POST /admin/units/{unitId}/enable` | Vuelve a publicar una unidad deshabilitada, revalidando las reglas. |

## Escrituras

Todas pasan por `AdminWriteExecutor`: bloqueo de cuenta y sesión, reclamo de la clave de idempotencia, efecto, revalidación de sesión con un instante nuevo después de cada espera y antes de confirmar, y confirmación única. Cualquier rechazo revierte efecto, clave y auditoría. La auditoría la escriben los disparadores de la base con el contexto del administrador; el motivo viaja en el contexto `motivo`.

- `Idempotency-Key` debe ser un UUID. La repetición devuelve el resultado confirmado originalmente (`Idempotency-Replayed: true`); la misma clave con otro cuerpo es 409 `IDEMPOTENCY_KEY_REUSED`.
- `If-Match` fuerte `"v<n>"`: 428 si falta, 400 si está mal formado, 412 si no coincide. Las versiones se manejan como `bigint`; una por encima de `MAX_SAFE_INTEGER` nunca coincide.
- Errores en Problem Details con `no-store`, `X-Request-Id` y `WWW-Authenticate: Bearer` en 401, sin SQL ni datos personales.

## Versión del catálogo

Se deriva en SQL con un hash de `(id, orden, estructura_fijada)` ordenado, sin migración. Cambia al crear, borrar o reordenar y no al renombrar. La creación y el reorden toman `pg_advisory_xact_lock(hashtext('criterika:catalogo-unidades'))`. El borrado no toma ese bloqueo de catálogo: empieza bloqueando la fila de la unidad con `FOR UPDATE`. Gracias a él, dos reordenaciones con el mismo catálogo producen un 200 y un 412, y las creaciones concurrentes reciben posiciones distintas.

## Reordenación

La lista debe contener exactamente las unidades del catálogo (`MISSING_IDS`, `UNKNOWN_IDS`, `DUPLICATE_IDS` en 422). Las posiciones existentes se reparten sobre los mismos valores, conservando huecos, y solo se actualizan las filas que cambian. Si el cambio toca un tramo con estructura fijada o usado, la respuesta es 409 `STRUCTURE_LOCKED`.

## Publicación

`lockForTransition` bloquea la unidad (`FOR UPDATE`) y comparte sus niveles y su carta (`FOR SHARE`) para que nada de lo que leen las reglas cambie hasta confirmar. Reglas: al menos un nivel, todos publicados, exactamente un nivel final de unidad, carta publicada y orden coherente con las unidades ya publicadas. Un fallo es 422 con un error por requisito (`NO_LEVELS`, `FINAL_LEVEL_COUNT`, `LEVEL_NOT_PUBLISHED`, `MISSING_CARD`, `CARD_NOT_PUBLISHED`).

## Pruebas

- Unitarias: vista, solicitud, servicio y servicio de escritura.
- HTTP con guards reales y repositorio simulado: `test/admin-units.e2e-spec.ts`.
- PostgreSQL desechable (`ADMIN_UNITS_HTTP_TEST=1`, configuración e2e): `test/admin-units-postgres.e2e-spec.ts`, con esperas observadas mediante `pg_blocking_pids`, revocación de sesión durante una espera y datos ficticios sembrados con contexto de mantenimiento.

No ejecutado: RDS, S3, varias instancias ni dispositivo real. La prueba de espera por un cambio de la carta no distingue el bloqueo compartido de la carta (`FOR SHARE` en `lockForTransition`) de otras protecciones de la base: el disparador `proteger_estructura` adquiere el bloqueo de la unidad al modificar contenido hijo, y esa espera puede quedar cubierta por él. Quitar el `FOR SHARE` de la carta no hace fallar la prueba; eso limita lo que demuestra, no indica que la publicación esté desprotegida, y la defensa se conserva. El bloqueo compartido de niveles sí está cubierto por mutación.
