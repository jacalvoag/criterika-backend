# Jugadores administrativos (bloque A7)

Nueve operaciones de `/api/v1/admin/players`, todas con `ADMIN_MANAGE` (cierra en falso si falta), límite por dirección antes de autenticar, Problem Details con `no-store` y `X-Request-Id`, desafío `Bearer` en 401 y respuestas escritas con `end()`.

| Operación | Código | Notas |
| --- | --- | --- |
| `GET /admin/players` | 200 | Solo `id`, `nombreVisible`, `estado`, `creadaEn`. Filtros `q` y `estado`; el estado se calcula con la prioridad del contrato y se filtra antes de paginar. Cursor firmado atado al administrador y a los filtros. |
| `GET /admin/players/{id}` | 200 | `jugador`, `economia` y `progreso` desde una sola instantánea. |
| `GET /admin/players/{id}/gem-movements` | 200 | Libro propio del jugador; la descripción es genérica y nunca copia el motivo privado. Cursor atado al administrador y al jugador. |
| `POST .../personal-data-accesses` | 200 | Devuelve el perfil y registra el evento en la misma transacción. |
| `POST .../legal-acceptance-accesses` | 200 | Historial paginado de aceptaciones del titular; versiones publicadas históricas, IP y finalidades presentadas. Motivo y acceso auditado por página. |
| `POST .../gem-adjustments` | 201 | Corrección `GEMAS` + movimiento `AJUSTE_ADMIN`. Saldo negativo: 409 `INSUFFICIENT_GEMS`. |
| `POST .../xp-adjustments` | 201 | Corrección `XP`. XP negativa: 409 `STATE_CONFLICT`. |
| `POST .../life-adjustments` | 201 | Reutiliza `adjustLives`: no retira la vida reservada (409 `STATE_CONFLICT`) y superar cinco es 409 `LIFE_CAP_EXCEEDED`, sin recortar. |
| `POST .../progress-corrections` | 201 | Ver abajo. |

## Reglas comunes de las seis operaciones sensibles

- Requieren confirmación de identidad de la sesión dentro de los últimos cinco minutos: `AdminRecentIdentityGuard` responde 403 `REAUTHENTICATION_REQUIRED` justo después de autenticación y permiso, y el servicio vuelve a comprobarlo dentro de la transacción con un instante nuevo **después** de tomar el bloqueo del jugador, porque esa espera puede agotar la ventana.

Orden efectivo de comprobación de una escritura sensible:

1. Limitador de tasa, antes de autenticar.
2. Autenticación administrativa, permiso explícito y `AdminRecentIdentityGuard` (primera ventana de cinco minutos).
3. Ejecutor: bloqueo de cuenta y de sesión y revalidación de la sesión administrativa; reclamo de la clave de idempotencia y nueva revalidación.
4. Política `recentIdentity` del ejecutor, tras el reclamo y **antes** de devolver una repetición: lee la confirmación y solo después toma el instante, de modo que una repetición no entrega la respuesta guardada con la ventana vencida (403 `REAUTHENTICATION_REQUIRED`, evidencia previa intacta y sin cuerpo sensible).
5. Operación nueva: comprobación dentro del servicio, después del bloqueo del jugador; trabajo persistente (que puede esperar bloqueos, p. ej. el intento con `FOR SHARE`); revalidación de la sesión.
6. Política `recentIdentity` otra vez, antes de confirmar la clave: un rechazo lanza la excepción transaccional y revierte corrección, movimientos, auditoría y reclamo.

La política es opcional en `AdminWriteOperation`; solo estas seis operaciones la declaran y el resto de consumidores administrativos conserva su contrato. Se exigen ambas validaciones: la de sesión no sustituye a la de identidad reciente.
- `Idempotency-Key` obligatorio; la repetición devuelve el resultado original (`Idempotency-Replayed: true`) y la misma clave con otro cuerpo es 409 `IDEMPOTENCY_KEY_REUSED`.
- El autor sale siempre de la sesión verificada; un campo de autor en el cuerpo es 400. El motivo viaja como contexto de auditoría.
- Orden de bloqueos: cuenta, sesión, clave, estado económico del jugador. Es el mismo bloqueo que toman las escrituras del juego, así que dos ajustes simultáneos se serializan y el saldo se revalida al confirmar.
- Corrección, libro, saldo y auditoría se confirman juntos; cualquier rechazo revierte también la clave de idempotencia.
- `casoRevisionId` debe pertenecer al mismo jugador (422 con ruta `/casoRevisionId`).

## Acceso a datos personales

Una lectura no dispara el disparador de auditoría y el rol de la aplicación no puede insertar en `eventos_auditoria`, por eso la **migración 0011** agrega `criterika.registrar_acceso_datos_personales(uuid, uuid)` (`SECURITY DEFINER`, dueño `criterika_owner`, ejecución solo para `criterika_app`). Exige contexto `ADMINISTRADOR` con cuenta de ese rol, motivo del contexto de al menos diez caracteres, titular `JUGADOR` y, si se indica, solicitud del mismo titular. El evento (`ACCESO_DATOS_PERSONALES`) guarda quién, cuándo, motivo y titular como sujeto; no copia ningún dato del perfil. Si la función falla no se entrega el perfil. La respuesta guardada para repetición queda cifrada en `controles_idempotencia`.

La migración se probó solo en la base desechable local; aplicarla en RDS es decisión y acción de José (`database/aplicar.py` ya incluye la versión 0011).

## Corrección de progreso

Solo desde un intento propio `APROBADO`. Con el estado del jugador bloqueado reutiliza, en este orden, los escritores del flujo normal, cada uno idempotente: aprobación (`insertFirstApproval`), recompensa y movimiento (`creditLevelReward`), carta prevista (`grantCard`) y términos del intento (`grantAttemptTerms`). Solo entrega lo que falta:

- intento inexistente o de otro jugador: 404; intento no aprobado: 409;
- nivel ya aprobado por otro intento: 409 (no se duplican recompensas);
- nada que restaurar: 409 y no se crea una corrección vacía.

No recalcula la racha ni edita respuestas históricas.

## Pruebas

- Unitarias: `admin-player-request`, `admin-player-state`, `admin-player.service`, `admin-recent-identity.guard`.
- HTTP con guardas reales: `test/admin-players.e2e-spec.ts`.
- PostgreSQL desechable (`ADMIN_PLAYERS_HTTP_TEST=1`, requiere la migración 0011 aplicada en esa base): `test/admin-players-postgres.e2e-spec.ts`, con espera real observada por `pg_blocking_pids`, vencimiento de la ventana de identidad durante una espera, revocación de sesión durante una espera y dos descuentos simultáneos.
- Mutaciones comprobadas y restauradas: sin la nueva comprobación tras el bloqueo, sin el rechazo de saldo negativo, sin el conflicto por intento distinto.

No ejecutado: RDS, SMTP/Brevo, S3, varias instancias, dispositivo real.

## Conflictos con el estado persistido

Una XP que quedaría negativa y una corrección de progreso sin nada que restaurar responden 409 `STATE_CONFLICT`, sin cambios ni evidencia; 422 queda reservado a entradas inválidas. Ambos casos están descritos en el OpenAPI (`adjustPlayerXp`, `restorePlayerProgress`) y las pruebas conservan la comprobación de ausencia de efectos.

## Historial de aceptaciones legales

`POST /api/v1/admin/players/{playerId}/legal-acceptance-accesses` recibe `motivo` y `solicitudPrivacidadId` (UUID del titular o null), con `limit` opcional (1–100, por defecto 20) y `cursor` opcional. No se envían motivos ni referencias de privacidad en URL. Reutiliza el ejecutor administrativo, la identidad reciente y `registrar_acceso_datos_personales` de la migración 0011; no requiere migración nueva. Límite: 20 consultas por minuto y dirección antes de autenticar.

Devuelve `{ items, nextCursor }`. Cada elemento conserva los campos de `Acceptance`, las versiones exactas de términos/aviso (etiqueta, publicación y SHA-256) y las descripciones de finalidades de ese aviso. No devuelve texto del documento completo: el panel usa el endpoint administrativo legal existente para abrir el documento por ID. El SHA-256 es una huella de integridad, no una firma electrónica. IP null significa evidencia depurada conforme a retención. No se sustituye una aceptación por el documento vigente ni se afirma que el reconocimiento del aviso acredite lectura íntegra.

Orden: fecha de aceptación descendente e ID descendente, conservando microsegundos para la paginación. El cursor lleva solo el ancla firmada, vinculada al administrador y al titular, con dominio separado. Cursor alterado/ajeno o ancla inexistente: 400 INVALID_CURSOR. Repetir intención y clave conserva la respuesta sin duplicar auditoría; cambiar página es otra intención. Se revalidan sesión e identidad reciente también en repeticiones. El evento ACCESO_DATOS_PERSONALES no copia IP, finalidades ni textos. Si falla la auditoría, se revierte el reclamo y no se entrega evidencia.

Pruebas específicas: `database/tests/admin-legal-acceptances.integration.ts` (PostgreSQL local desechable), nuevo caso de `test/admin-players-postgres.e2e-spec.ts` con AppModule real, casos unitarios del servicio/validador y HTTP con guardas reales. La integración local no acredita despliegue en AWS.
