# Perfil propio del jugador (HTTP)

Rutas del contrato (`x-roles: JUGADOR`, permiso `AUTHENTICATED_OWNER`): `GET /api/v1/me` y `PATCH /api/v1/me`. Ambas usan `PlayerAuthGuard`: la cuenta y la sesión salen siempre del token verificado, nunca del cuerpo, de la ruta ni de la consulta. El perfil se consulta y se edita sin depender de documentos legales publicados ni de permisos de juego.

Organización: `player-profile-http.controller.ts` (HTTP delgado), `player-profile-request.ts` (validación de `If-Match` y cuerpo), `player-profile.service.ts` (coordinación y transacción), `player-profile-view.ts` (proyección pública y ETag) y los repositorios existentes `PostgresPlayerProfileRepository` y `PostgresPlayerAccountStateRepository` (todo el SQL). Se registran en `RegistrationHttpModule`, junto al limitador y al `IdempotencyStore` que ya usan las rutas de sesiones.

## GET /me

- No acepta cuerpo ni parámetros de consulta (`400 INVALID_REQUEST`).
- En una sola lectura (`TransactionRunner.read`) comprueba que la sesión solicitante siga activa y la cuenta habilitada, y lee perfil y estado. Una sesión revocada o vencida, o una cuenta en `CANCELACION_EN_PROCESO`, es `401` con `WWW-Authenticate: Bearer`, aunque el guard la haya verificado un instante antes.
- Devuelve `UserProfile` con exactamente `id`, `nombre`, `apellidos`, `fechaNacimiento`, `correo`, `avatarMediaId`, `estado`, `suspensionHasta`, `creadaEn` y `version`. No expone contraseñas, hashes, tokens, IP, motivos de moderación ni claves de archivos.
- `estado` sale de `resolveAccountStatus` con los hechos persistidos (situación operativa, sanciones vigentes e instante del servidor, restricciones de tratamiento). Sanción temporal vigente: `SUSPENDIDA` con `suspensionHasta`; vencida o levantada: `ACTIVA`; bloqueo: `BLOQUEADA`; restricción de privacidad: `RESTRINGIDA`; cancelación: `CANCELACION_EN_PROCESO`. No se produce `EDAD_NO_ADMITIDA`: los hechos disponibles no lo identifican. Una sanción no impide consultar ni rectificar el perfil.
- `200`, `Cache-Control: no-store`, `X-Request-Id` y `ETag: "v<version>"` (fuerte). No hay `304` ni caché condicional: la respuesta se escribe con `end()` porque Express convertiría un `If-None-Match` coincidente en `304`.

## PATCH /me

Requiere `Idempotency-Key` (UUID) e `If-Match`. Orden de validación, todo antes de tocar la base y de consumir el límite:

| Caso | Respuesta |
| --- | --- |
| `Idempotency-Key` ausente | `400 IDEMPOTENCY_KEY_REQUIRED` |
| `Idempotency-Key` inválida | `400 INVALID_REQUEST` |
| `If-Match` ausente | `428 IF_MATCH_REQUIRED` |
| `If-Match` no es una única versión fuerte `"v<entero positivo>"` (comodín, débil, lista, `"v0"`, ceros a la izquierda, espacios) | `400 INVALID_REQUEST` |
| Consulta no declarada; cuerpo que no es un objeto, vacío, con campos desconocidos (`correo`, `fechaNacimiento`, `rol`, `version`, `id`, ...), `null`, arreglos u objetos anidados | `400 INVALID_REQUEST` |
| `nombre`/`apellidos` en blanco, con `\0` o de más de 120 puntos de código | `422 VALIDATION_FAILED` |

Los nombres se recortan y se validan con la regla del registro (1 a 120 puntos de código, contando una vez los pares sustitutos); no se restringe el alfabeto, de modo que acentos, apóstrofos y Unicode son válidos. La versión de `If-Match` se conserva como `bigint`: nunca se redondea a un número.

### Transacción

Una sola transacción de `TransactionRunner.run` con el contexto del jugador (`JUGADOR`, cuenta verificada). Orden de bloqueo de los demás escritores: cuenta, luego la sesión solicitante, luego la marca idempotente.

1. `lockOwned` (cuenta y sesión).
2. `IdempotencyStore.claim` con método `PATCH`, ruta `/api/v1/me`, ámbito de cuenta y sesión, y el reloj del servicio: el vencimiento de la marca se juzga con la hora posterior a la espera de su fila.
3. Revalidación con un reloj posterior a esas esperas: sesión activa, de la cuenta y cuenta habilitada. Falla con `401` también para un replay, un conflicto de clave y una marca vencida.
4. Según la reclamación: `REPLAY` devuelve el resultado guardado; `MISMATCH` es `409 IDEMPOTENCY_KEY_REUSED`; `IN_PROGRESS` es `409 REQUEST_IN_PROGRESS`; `EXPIRED` es `409 STATE_CONFLICT` sin repetir el efecto.
5. Clave nueva: `updateOwned` bloquea la fila, compara la versión y actualiza. Versión distinta: `412 VERSION_CONFLICT`. Se compone el perfil con el estado a esa hora y se confirma el resultado (`200` y el `UserProfile`) en la misma transacción.

Cualquier rechazo lanza dentro de la transacción y la revierte: una edición rechazada no deja reclamaciones parciales ni cambios.

### Garantías de ETag e idempotencia

- La huella contiene los campos enviados (ya recortados) y la versión esperada: cambiar el cuerpo o la precondición con la misma clave es `409 IDEMPOTENCY_KEY_REUSED`, sin segundo efecto.
- Un replay devuelve el cuerpo y el ETag originales, tomados de lo guardado; no incrementa la versión ni reconstruye el ETag desde un estado posterior. La precondición antigua no se compara con la versión actual antes de recuperar un replay, así que un reintento válido no se vuelve `412` aunque haya ediciones posteriores, y el replay no revierte esas ediciones.
- Dos claves nuevas con el mismo ETag inicial: el bloqueo de cuenta las serializa; una actualiza y la otra recibe `412`.
- Dos solicitudes simultáneas con la misma clave: un efecto y un replay.
- `version` viaja como entero JSON y el ETag es `"v<version>"` del mismo valor. Una versión mayor que `2^53 - 1` no es representable exactamente: se responde `500` en lugar de redondearla, y un `If-Match` mayor que eso nunca coincide (`412`, sin consultar ni modificar). Es inalcanzable en la práctica (haría falta del orden de 9e15 ediciones).
- Una edición sin cambio real también incrementa la versión (comportamiento del repositorio de perfil existente).

### Respuesta

`200` con `UserProfile`, `ETag` de la versión resultante, `Cache-Control: no-store`, `X-Request-Id` e `Idempotency-Replayed`. No se exige reautenticación reciente: el contrato no la pide. Los errores son `application/problem+json` sanitizados con correlación; todo `401` lleva `WWW-Authenticate: Bearer`.

## Auditoría

La edición corre con el contexto `JUGADOR` de la cuenta verificada, que el repositorio comprueba antes de escribir. La migración `0002_auditoria_rectificacion_perfil` registra en el sistema de auditoría existente una única rectificación efectiva de `nombre` o `apellidos` por su titular. Ver `auditoria-rectificacion-perfil.md`.

- Una edición que cambia algún valor deja un solo evento (`actorTipo` `JUGADOR`, `administradorId` nulo, `UPDATE` sobre `cuentas`), vinculado al titular y con el `request_id` de la solicitud.
- Reenviar los mismos valores solo sube la versión: no es una rectificación y no deja evento.
- Un replay, un 412, una sesión inactiva o una transacción revertida no dejan evento confirmado.
- El evento no contiene nombres anteriores ni nuevos, correo, fecha de nacimiento, IP, cuerpo ni credenciales.

## Límites de solicitudes

Por IP y ruta, con el limitador existente: 60 consultas (`profile_get`) y 20 ediciones (`profile_update`) por minuto. `429` con `Retry-After` y sin ejecutar la operación. El limitador actual es de memoria y de un solo proceso: con varias instancias haría falta uno compartido. Las ediciones inválidas se rechazan antes del limitador y no lo consumen.

## Pruebas y validación local

- Unitarias: `player-profile-request.spec.ts`, `player-profile-view.spec.ts`, `player-profile.service.spec.ts`.
- HTTP con servicio simulado (contrato, validación, encabezados, 401 posterior a la guarda, 429): `test/player-profile.e2e-spec.ts`.
- HTTP con la aplicación real (`AppModule`) y PostgreSQL local desechable: `test/player-profile-postgres.e2e-spec.ts`, activada con `PLAYER_PROFILE_HTTP_TEST=1` y las variables `DB_*` y `PERSISTENCE_TEST_*` de una base `criterika_prueba_*`. Vacía las 53 tablas y carga `01_flujo_jugable.sql`.
- PostgreSQL con logins de aplicación y operador separados: `database/tests/perfil-jugador-consulta.integration.ts` y `database/tests/perfil-jugador-edicion.integration.ts` (estados, replay, conflicto, concurrencia con bloqueos reales, sesión revocada o vencida y cancelación entre la guarda y la transacción, vencimiento de la marca durante una espera).

Comandos: `npm run build`, `npm run lint`, `npx tsc --noEmit`, `npx vitest run`, `npm run test:e2e`, `npm run test:persistence`, y `PLAYER_PROFILE_HTTP_TEST=1 npm run test:e2e -- test/player-profile-postgres.e2e-spec.ts`. No se probó contra RDS ni se tocó infraestructura, documentos legales, retención, purgas ni el protocolo de idempotencia (solo se amplió el tipo de método para `PATCH`; la restricción SQL ya lo admitía).

## Observaciones

- Un JSON mal formado lo rechaza el analizador de cuerpo de Express antes de los guards y filtros; la respuesta es la de Nest por defecto, no `problem+json`. Es un comportamiento global ya existente que no se modificó aquí.
- `IdempotencyStore.claim` no guarda errores: una clave cuyo primer intento fue rechazado (412, por ejemplo) puede reutilizarse con la versión corregida, porque esa reclamación se revirtió.

## JSON inválido

Un cuerpo JSON malformado en cualquier ruta de la API se rechaza antes de las guardias y del servicio con `400 INVALID_REQUEST` (`application/problem+json`, `Cache-Control: no-store`, `X-Request-Id` igual al `requestId` del cuerpo). La respuesta no incluye fragmentos del cuerpo, valores de campos ni el mensaje del analizador. Lo resuelve `InvalidRequestFilter`, registrado de forma global con `APP_FILTER` en `AppModule`; reutiliza `sendAuthResult`. No cambia el analizador, sus límites ni los demás estados (401, 403, 413, 415, 429, 500).
