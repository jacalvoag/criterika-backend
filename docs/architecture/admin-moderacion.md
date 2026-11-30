# Moderación administrativa: sanciones y casos de revisión

Bloque A8. Siete operaciones bajo `/api/v1/admin`, todas con sesión administrativa (una sesión de jugador recibe 401 con `WWW-Authenticate: Bearer`).

| Operación | Permiso | Identidad reciente | Concurrencia |
| --- | --- | --- | --- |
| `GET /players/{playerId}/sanctions` | lectura | no | cursor firmado atado al jugador |
| `POST /players/{playerId}/sanctions` | sensible | sí | `Idempotency-Key` |
| `GET /sanctions/{sanctionId}` | lectura | no | `ETag "vN"` |
| `POST /sanctions/{sanctionId}/revocations` | sensible | sí | `Idempotency-Key` + `If-Match` |
| `GET /review-cases` | lectura | no | cursor atado al filtro `estado` |
| `GET /review-cases/{caseId}` | lectura | no | `ETag "vN"` |
| `POST /review-cases/{caseId}/resolutions` | escritura | no | `Idempotency-Key` + `If-Match` |

## Sanciones

- `TEMPORAL` admite `duracionDias` 1, 3 o 7 (otro valor: 422). `BLOQUEO` no lleva duración y no vence. El inicio es la hora de la transacción y `venceEn = inicio + N * 24 h` (UTC).
- El autor siempre es la cuenta administrativa de la sesión; un `administradorId` en el cuerpo da 400.
- Jugador inexistente o cuenta administrativa: 404 idéntico.
- Una sanción está vigente si ya inició, no venció y no fue levantada.
- Crear sanciona sin importar las demás: coexisten varias vigentes. Levantar una no elimina las otras restricciones.

### Partida en curso

Al crear una sanción se bloquea `estados_jugador` y después el intento `EN_CURSO`, el mismo orden que usa el juego. Si existe, se cierra en la misma transacción como `CANCELADO` con motivo `SANCION` mediante `finishReservedAttempt`: se libera la reserva sin consumir vida, sin aprobación ni recompensa. Si el intento terminó antes (la sanción esperó el bloqueo), no se retira su resultado. Si la sanción confirma primero, el cierre guardado del juego ya no encuentra el intento `EN_CURSO`.

### Levantar

Orden de comprobación: sesión, permiso, identidad, clave idempotente, bloqueo de la sanción, identidad reciente otra vez, estado, versión.

- Ya levantada o vencida: 409 `STATE_CONFLICT` antes de comparar la versión, sin modificar nada ni crear evidencia. Con la clave original se devuelve el replay; con clave nueva, 409.
- Versión antigua en una sanción viva: 412. Sin `If-Match`: 428.
- Levantar no reanuda partidas canceladas.

## Casos de revisión

- Listado del más reciente al más antiguo; `estado` filtra y queda atado al cursor.
- `DESCARTADO` no admite `correccionesIds` y no cambia saldos. `CORREGIDO` exige entre 1 y 20 correcciones únicas que pertenezcan al mismo caso y al mismo jugador; de lo contrario 422 (`CORRECTION_NOT_OF_CASE` cuando existen pero son de otro caso). Un caso sin jugador solo puede descartarse.
- Caso ya resuelto: 409 antes de comparar versión.
- Resolver no exige identidad reciente: el contrato no lo pide y no mueve saldos ni restricciones.

## Pruebas

`admin-moderation-request.spec` (formas y reglas), `test/admin-moderation-postgres.e2e-spec.ts` con la aplicación real y PostgreSQL desechable (`ADMIN_MODERATION_HTTP_TEST=1`): 401 de jugador, paginación, vigencia, duraciones exactas, cancelación de partida sin consumos, carrera con cierre del intento, rollback ante fallo de auditoría, idempotencia, identidad vencida durante la espera y concurrencia en levantar y resolver.
