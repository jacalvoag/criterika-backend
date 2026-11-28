# Gestión HTTP de sesiones propias del jugador

Rutas del contrato (`x-roles: JUGADOR`, permiso `AUTHENTICATED_OWNER`): `GET /api/v1/me/sessions` y `DELETE /api/v1/me/sessions/{sessionId}`. Ambas usan `PlayerAuthGuard`: el propietario y la sesión actual salen siempre del token verificado, nunca del cuerpo ni de la consulta.

## Consulta

- Parámetros `cursor` y `limit` (1 a 100, 20 por defecto). Un campo desconocido, repetido, un cuerpo o un límite no decimal es `400 INVALID_REQUEST`; un límite fuera de rango, `422 VALIDATION_FAILED`.
- Devuelve `Sessions` con solo `id`, `rol`, `creadaEn`, `expiraEn` y `esActual`, de las sesiones activas de la cuenta, de la más reciente a la más antigua (`creada_en, id`). Sin tokens, hashes ni IP.
- El cursor es opaco (`{v:1, s:<id>}` en base64url) y apunta a una sesión. La posición se resuelve filtrando por la cuenta autenticada: el cursor de otra cuenta, uno inexistente o manipulado es `400 INVALID_CURSOR` y no revela nada. Una sesión revocada después de entregarse sigue sirviendo de ancla, así que la paginación no repite ni omite.

## Revocación

Requiere `Idempotency-Key` y confirmación de identidad de la sesión que solicita dentro de los últimos cinco minutos (la que deja `POST /auth/reauthentications`; no se añadió otro mecanismo). Todo se vuelve a comprobar dentro de la transacción:

1. Se bloquea la cuenta y luego sus sesiones en orden de identificador, el mismo orden que usan los demás escritores. Se bloquea antes de reclamar la clave, porque la fila de idempotencia referencia la sesión solicitante y reclamar primero producía un interbloqueo entre dos solicitudes concurrentes (visto en pruebas).
2. Solo después de las esperas se lee la hora. Una confirmación que venció mientras la solicitud esperaba el bloqueo no se acepta.
3. Sesión solicitante inactiva o cuenta no habilitada: `401`. Sin confirmación reciente (ausente, vencida o exactamente a los 300 s): `403 REAUTHENTICATION_REQUIRED`. Esto se decide antes de mirar el objetivo.
4. Objetivo inexistente, ajeno, ya revocado o vencido: `404 RESOURCE_NOT_FOUND`, con la misma respuesta en todos los casos y sin modificar nada.
5. Se revoca con `revokeOwned` (marca `revocada_en` y borra la confirmación; la fila no se elimina). El token de acceso deja de autenticar y el refresh deja de renovar.

Respuesta: `204` sin cuerpo, `Cache-Control: no-store`, `X-Request-Id` e `Idempotency-Replayed`.

## Reintentos

- **Otra sesión:** la clave se reclama con `IdempotencyStore` (ruta plantilla `/api/v1/me/sessions/{sessionId}`; el identificador va en la huella). Misma clave y misma solicitud: se devuelve el `204` guardado con `Idempotency-Replayed: true` sin repetir el efecto, aunque la confirmación ya haya vencido. La misma clave para otra sesión: `409 IDEMPOTENCY_KEY_REUSED`. Dos solicitudes simultáneas con la misma clave dan un efecto y una repetición. La confirmación del resultado va en la misma transacción que la revocación. Una solicitud rechazada se revierte completa y no deja la clave reclamada.
- **Sesión actual:** no se guarda respuesta, igual que `/auth/logout`. Esa sesión ya no autentica, así que un reintento termina en `401` en la guarda. No se revive la sesión ni se debilita la autenticación para devolver otro `204`. Si la respuesta se pierde, el cliente lo comprueba iniciando sesión de nuevo. El contrato ya enumera `401` y no hay contradicción.

## Límites y pruebas

Limitador por IP en memoria (consulta 60 y revocación 20 por minuto), de un solo proceso. `IdempotencyStore` ya admitía `DELETE` en la base; solo se amplió su tipo. Se usan las claves de idempotencia existentes, sin variables nuevas.

Pruebas: `player-session-management.spec.ts` (decisiones y orden de bloqueo), `test/player-sessions.e2e-spec.ts` (contrato HTTP) y `database/tests/gestion-sesiones.integration.ts` (PostgreSQL local: paginación, cursores, ventana exacta de cinco minutos, vencimiento durante la espera de un bloqueo, sesión actual, idempotencia y concurrencia). Sin pruebas contra RDS.
