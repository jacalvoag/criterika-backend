# Administración de niveles, actividades y tableros (bloque A4)

Diecisiete operaciones bajo `/api/v1/admin`. Reutilizan los guards administrativos, el permiso explícito `ADMIN_MANAGE` por operación (se rechaza si falta) y el límite de tasa por dirección antes de la autenticación (60/min lecturas, 20/min escrituras).

| Operación | Efecto |
| --- | --- |
| `GET /admin/units/{unitId}/levels` | Niveles de la unidad en orden. ETag: versión de la unidad. |
| `POST /admin/units/{unitId}/levels` | Crea un nivel en borrador al final (máximo 100). Exige `If-Match` de la unidad y sube su versión. |
| `POST /admin/units/{unitId}/levels/order` | Reordena todos los niveles; conserva las posiciones existentes. |
| `GET /admin/levels/{levelId}` | Nivel con actividades de borrador, soluciones, estado de tablero y `tieneCambiosSinPublicar`. |
| `PATCH /admin/levels/{levelId}` | Nombre, tipo y términos (solo términos publicados, `TERM_NOT_PUBLISHED`). |
| `DELETE /admin/levels/{levelId}` | Borra un borrador nunca publicado con actividades y generaciones; 204 también en la repetición. |
| `POST /admin/levels/{levelId}/publish` | Crea la revisión siguiente con las actividades y la distribución de los tableros aprobados. Motivo obligatorio. |
| `POST /admin/levels/{levelId}/disable` · `enable` | Deshabilita un nivel publicado; habilita uno deshabilitado que tiene revisión. Motivo obligatorio. |
| `GET /admin/levels/{levelId}/activities` | Actividades en posición. ETag: versión del nivel. |
| `POST /admin/levels/{levelId}/activities` | Crea una actividad de uno de los cinco tipos (máximo 100). |
| `POST /admin/levels/{levelId}/activities/order` | Reordena las actividades del borrador. |
| `GET` · `PATCH` · `DELETE /admin/activities/{activityId}` | Detalle con soluciones, edición y retiro (cierra el hueco de posiciones). |
| `POST /admin/activities/{activityId}/board-generations` | Genera un tablero de sopa de letras o crucigrama. ETag: nueva versión de la actividad. |
| `POST /admin/activities/{activityId}/board-approval` | Aprueba una generación vigente (`{generacionId}`). |

Las respuestas de administración incluyen soluciones; nada de esto se expone a jugadores.

## Validación

Forma incorrecta (campos desconocidos, tipos JSON, identificadores mal formados) es 400. Reglas de contenido (nombre en blanco, palabras repetidas, `criterio.tipo` distinto del contenido, tablero imposible) es 422 con una lista `errors` de `{path, code, message}`. El tipo de una actividad solo cambia al editar si se envían `contenido` y `criterio` juntos y del mismo tipo; enviar solo uno de otro tipo, o ambos de tipos distintos, es 422 `TYPE_MISMATCH`.

## Bloqueos y versiones

Todo escritor toma primero la unidad, luego el nivel y luego la actividad (`admin-level-lock`), el mismo orden que las transiciones de unidad, así que no hay interbloqueos. El disparador `proteger_estructura` informa `STRUCTURE_LOCKED` cuando una unidad usada no admite cambios de estructura. Editar una actividad sube también la versión del nivel, porque el nivel muestra sus actividades.

## Tableros

La generación guarda una huella SHA-256 de tipo, identidad y texto normalizado de cada palabra y dimensiones. Cambiar una pista o las instrucciones conserva la aprobación; cambiar palabras o el tamaño la retira. Una generación nueva retira la aprobación anterior. Un tablero solo cuenta como aprobado mientras su huella coincida con el contenido actual. Sin distribución posible, 422 y no se guarda nada.

## Publicación

Reglas: de 3 a 6 actividades, como máximo dos por tipo, tableros aprobados vigentes y términos publicados. Un error por regla, todos en un 422. Publicar un nivel ya publicado sin cambios es 409; con cambios crea la revisión `numero + 1` (las anteriores son inmutables). Publicar y editar a la vez se serializan por el bloqueo de la unidad. El motivo queda en la auditoría.

## Pruebas

- Unitarias: `admin-level-request.spec`, `admin-level-view.spec`, `admin-level.service.spec`, `admin-activity.service.spec`, `admin-activity-content.spec`.
- HTTP con guards reales y servicios simulados: `test/admin-levels-activities.e2e-spec.ts`.
- PostgreSQL desechable (`ADMIN_LEVELS_HTTP_TEST=1`, configuración e2e): `test/admin-levels-activities-postgres.e2e-spec.ts`, con esperas observadas mediante `pg_blocking_pids`, revocación de sesión durante una espera y datos ficticios.
- Mutaciones comprobadas (restauradas): no invalidar la aprobación al cambiar palabras, `tieneCambios` siempre falso, publicar sin reglas, aprobar sin vigencia, retirar sin renumerar, generar sin retirar la aprobación, reordenar sin comparar la versión.

No ejecutado: RDS, S3, varias instancias ni dispositivo real. Quitar el `FOR UPDATE` explícito de la unidad en `lockLevel` no hace fallar ninguna prueba, porque el disparador `proteger_estructura` ya toma esa fila; la defensa explícita se conserva y esa limitación queda aquí declarada.
