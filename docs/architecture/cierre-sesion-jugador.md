# Cierre de sesión del jugador

Ruta: `POST /api/v1/auth/logout`. Requiere `Authorization: Bearer <access>` e `Idempotency-Key` (UUID).

## Comportamiento

- Revoca únicamente la sesión a la que pertenece el token de acceso presentado. Otras sesiones de la misma cuenta y de otras cuentas no se modifican.
- La revocación usa `PostgresSessionAccessRepository.revokeOwned`: es idempotente, conserva la primera fecha de revocación y solo actúa si la sesión pertenece a la cuenta del token.
- Respuesta correcta: `204` sin cuerpo, `Cache-Control: no-store`, `X-Request-Id` e `Idempotency-Replayed: false`.
- Sin autenticación válida: `401` `application/problem+json` con `AUTHENTICATION_REQUIRED` y `WWW-Authenticate: Bearer`.
- Clave de idempotencia ausente o inválida: `400`. Cualquier otro fallo: `500 INTERNAL_ERROR` sin detalles.

## Decisiones

- No se conserva respuesta de idempotencia: una vez revocada la sesión, el token ya no autentica, de modo que un reintento recibe `401`. La operación es idempotente por naturaleza y el cliente debe tratar `401` tras un cierre enviado como sesión cerrada.
- El token de acceso deja de ser válido de inmediato, aunque no haya vencido, porque el guard comprueba la sesión en base de datos.
- El refresh de la sesión cerrada responde `401 AUTHENTICATION_REQUIRED`.

## Pruebas

- Unitarias: `src/modules/auth/player-logout.spec.ts`.
- HTTP: `test/player-logout.e2e-spec.ts`.
- Persistencia: `database/tests/cierre-sesion.integration.ts` (6 casos).

## Límites

- No hay cierre de todas las sesiones; se tratará con la revocación global en recuperación y cambio de contraseña.
- Probado solo contra PostgreSQL local; sin RDS.
