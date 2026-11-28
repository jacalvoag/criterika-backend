# Renovación de la sesión del jugador

Operación `POST /api/v1/auth/refresh` (contrato 1.0.2, `refreshPlayerSession`), tercer paso del orden de autenticación de [la decisión 0003](../decisions/0003_retencion_idempotencia_y_orden.md). Reutiliza la proyección de sesión del [login](login-jugador.md) (`PlayerSessionView`) y el repositorio `PostgresSessionAccessRepository`.

## Flujo

1. Límite por IP (operación `refresh`, 30 por minuto), `Idempotency-Key` UUID y cuerpo cerrado `{refreshToken}` de 32 a 4096 caracteres URL-safe. Entrada inválida: 400 o 422 sin abrir transacción.
2. La unidad de trabajo reclama la intención `/api/v1/auth/refresh`. La huella es un HMAC de ruta y token; el token nunca se guarda en claro.
3. Con una intención nueva, `PlayerRefreshService` calcula el SHA-256 del token y busca el candidato:
   - Sin coincidencia, sesión revocada, vencida, de administrador o cuenta en cancelación: `401 AUTHENTICATION_REQUIRED`, indistinguible entre sí y sin efectos.
   - Coincide con el verificador **anterior** de una sesión activa: es reutilización. Se revoca la sesión, se escribe esa revocación y se devuelve `401 REFRESH_REUSED`; la respuesta y la revocación se confirman juntas.
   - Coincide con el **actual**: se rota con comparación y cambio condicional bajo bloqueo de cuenta y sesión. Si la rotación se pierde por una carrera, se relee el estado ya bloqueado y se clasifica (anterior: reutilización; otro: rechazo).
4. El vencimiento absoluto de 30 días no cambia. El acceso dura 15 minutos o el tiempo restante de la sesión si es menor; con menos de un segundo no se emite ni se rota.
5. La respuesta (`PlayerSession`) incluye el perfil actual, el estado efectivo y `requiereNuevaAceptacion`, y queda cifrada y vinculada a cuenta y sesión.

## Recuperación de una respuesta perdida

Misma clave y mismo token dentro de cinco minutos devuelven la misma respuesta (`Idempotency-Replayed: true`) sin rotar de nuevo y mientras la sesión siga activa; si se revocó, `403 OPERATION_FORBIDDEN`. Misma clave con otro token: `409`. Clave vencida: `409 STATE_CONFLICT`, nunca otra rotación. El mismo token anterior con **otra** clave no es recuperación: revoca.

Dos renovaciones simultáneas con el mismo token y claves distintas terminan en una rotación correcta y una reutilización que revoca la sesión (comportamiento exigido por el contrato; un cliente no debe renovar en paralelo con claves distintas).

## Cambios técnicos

- El firmante JWT acepta una vigencia de 1 a 900 segundos (antes exactamente 900) para acotar el acceso a la sesión.
- `RegistrationPlayerSessionsService.issueAccess` emite un acceso para una sesión existente.
- El almacén de idempotencia pública admite la ruta de refresh; esta no toma el bloqueo de documentos legales.
- `idempotent-auth-response.ts` concentra la traducción de resultados de idempotencia compartida con el login.

## Límites conocidos

- El contrato no distingue `SESSION_EXPIRED` y `SESSION_REVOKED` para el refresh; todo rechazo sin reutilización es `AUTHENTICATION_REQUIRED`, como en el verificador de acceso.
- El rechazo por reutilización revoca solo la sesión afectada, no las demás de la cuenta.
- No hay límite por token o por cuenta, solo por IP; el limitador es de proceso único.
- La búsqueda por hash de refresh no tiene índice dedicado (heredado de la entrega de persistencia de sesiones): evaluar plan y volumen antes de producción.
- Logout, cambio de contraseña con revocación y sesiones de administrador no están en esta entrega. No probado contra RDS, TLS `verify-full` ni SMTP.

## Pruebas

- Unitarias: `player-refresh.spec.ts`, `player-refresh-application.spec.ts`, `issueAccess` y la ruta HTTP en `test/player-login.e2e-spec.ts`.
- `database/tests/refresh-jugador.integration.ts` (PostgreSQL local): rotación y vencimiento absoluto, recuperación, reutilización (con otra clave y repetida), token desconocido o malformado, sesión revocada/vencida/cancelación, administrador, acotado del acceso, carrera con claves distintas, misma clave en paralelo, cadena de renovaciones, clave vencida, sesión revocada tras la respuesta y ausencia de tokens en claro.
