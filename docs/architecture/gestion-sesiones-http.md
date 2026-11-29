# Gestión HTTP de sesiones propias del jugador

Rutas del contrato (`x-roles: JUGADOR`, permiso `AUTHENTICATED_OWNER`): `GET /api/v1/me/sessions` y `DELETE /api/v1/me/sessions/{sessionId}`. Ambas usan `PlayerAuthGuard`: el propietario y la sesión actual salen siempre del token verificado, nunca del cuerpo ni de la consulta.

## Consulta

- Parámetros `cursor` y `limit` (1 a 100, 20 por defecto). Códigos de rechazo:
  - `400 INVALID_REQUEST`: campo desconocido, parámetro repetido o cuerpo no permitido.
  - `422 VALIDATION_FAILED`: `limit` que no es un entero decimal de 1 a 100 (`abc`, `1.5`, `0`, `101`), sin consultar la base.
  - `400 INVALID_CURSOR`: cursor mal formado, manipulado o que no corresponde a una sesión de la cuenta.
- Devuelve `Sessions` con solo `id`, `rol`, `creadaEn`, `expiraEn` y `esActual`, de las sesiones activas de la cuenta, de la más reciente a la más antigua (`creada_en, id`). Sin tokens, hashes ni IP.
- El cursor es opaco (`{v:1, s:<id>}` en base64url) y apunta a una sesión. La posición se resuelve filtrando por la cuenta autenticada: el cursor de otra cuenta, uno inexistente o manipulado es `400 INVALID_CURSOR` y no revela nada. Una sesión revocada después de entregarse sigue sirviendo de ancla, así que la paginación no repite ni omite.

## Revocación

Requiere `Idempotency-Key` y confirmación de identidad de la sesión que solicita dentro de los últimos cinco minutos (la que deja `POST /auth/reauthentications`; no se añadió otro mecanismo). Todo se vuelve a comprobar dentro de la transacción:

1. Se bloquea la cuenta y luego sus sesiones en orden de identificador, el mismo orden que usan los demás escritores. Se bloquea antes de reclamar la clave, porque la fila de idempotencia referencia la sesión solicitante y reclamar primero producía un interbloqueo entre dos solicitudes concurrentes (visto en pruebas).
2. Solo después de las esperas se lee la hora. Una confirmación que venció mientras la solicitud esperaba el bloqueo no se acepta.
3. Sesión solicitante inactiva o cuenta no habilitada: `401` con `WWW-Authenticate: Bearer`. Sin confirmación reciente (ausente, vencida o exactamente a los 300 s) y con un efecto nuevo: `403 REAUTHENTICATION_REQUIRED`. Esto se decide antes de mirar el objetivo.
4. Objetivo inexistente, ajeno, ya revocado o vencido: `404 RESOURCE_NOT_FOUND`, con la misma respuesta en todos los casos y sin modificar nada.
5. Se revoca con `revokeOwned` (marca `revocada_en` y borra la confirmación; la fila no se elimina). El token de acceso deja de autenticar y el refresh deja de renovar.

Respuesta: `204` sin cuerpo, `Cache-Control: no-store`, `X-Request-Id` e `Idempotency-Replayed`.

## Reintentos

- **Otra sesión:** la clave se reclama con `IdempotencyStore` (ruta plantilla `/api/v1/me/sessions/{sessionId}`; el identificador va en la huella) después de los bloqueos. El almacén recibe el reloj del servicio y juzga el vencimiento de la marca con la hora posterior a la espera de su propia fila (`expira_en` igual a la hora ya está vencida); una marca vencida es `409 STATE_CONFLICT` sin repetir el efecto.
- **Revalidación antes de devolver nada:** tras las esperas (bloqueos y almacén) se comprueba otra vez que la sesión solicitante siga activa y la cuenta habilitada, incluso para una repetición, un conflicto de clave o una marca vencida; si no, `401`. Una reclamación nueva que falla se revierte.
- **Repetición:** misma clave y misma solicitud devuelven el `204` guardado con `Idempotency-Replayed: true` sin repetir el efecto, aunque la confirmación de cinco minutos haya vencido (solo se exige para un efecto nuevo) y sin exigir que el objetivo siga activo. La misma clave para otra sesión: `409 IDEMPOTENCY_KEY_REUSED`. Dos solicitudes simultáneas con la misma clave dan un efecto y una repetición. La revocación y la confirmación del resultado van en la misma transacción; una solicitud rechazada no deja la clave reclamada.
- **Sesión actual:** no se guarda respuesta, igual que `/auth/logout`. Esa sesión ya no autentica, así que un reintento termina en `401` en la guarda. No se revive la sesión ni se debilita la autenticación para devolver otro `204`. Si la respuesta se pierde, el cliente lo comprueba iniciando sesión de nuevo. El contrato ya enumera `401` y no hay contradicción.

## Límites y pruebas

Limitador por IP en memoria (consulta 60 y revocación 20 por minuto), de un solo proceso. `IdempotencyStore` ya admitía `DELETE` en la base; solo se amplió su tipo. Se usan las claves de idempotencia existentes, sin variables nuevas.

Pruebas: `player-session-management.spec.ts` (decisiones, orden de bloqueo y revalidación), `idempotency-store.spec.ts` (reloj posterior a la espera), `test/player-sessions.e2e-spec.ts` (contrato HTTP, incluida la validación con el servicio real y el `WWW-Authenticate` de todo `401`) y `database/tests/gestion-sesiones.integration.ts` (PostgreSQL local: paginación, cursores, ventana exacta de cinco minutos, vencimiento de la confirmación y de la marca durante la espera de un bloqueo, repetición con la sesión solicitante revocada, vencida o de cuenta no habilitada, sesión actual, idempotencia y concurrencia). Sin pruebas contra RDS.
