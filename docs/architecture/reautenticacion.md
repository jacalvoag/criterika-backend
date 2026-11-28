# Reautenticación (confirmación de identidad)

Ruta: `POST /api/v1/auth/reauthentications`. Requiere `Authorization: Bearer` e `Idempotency-Key` (UUID). Cuerpo `{ "contrasena": "..." }`, objeto cerrado, entre 12 y 128 puntos de código, sin truncar.

## Comportamiento

- Verifica la contraseña actual con Argon2id fuera de bloqueos SQL y marca `sesiones.identidad_confirmada_en` de la sesión del token. No otorga permisos ni quita restricciones del rol.
- La confirmación dura cinco minutos (`IDENTITY_CONFIRMATION_WINDOW_MS`). Respuesta `200`: `confirmadaEn` y `validaHasta`.
- Bajo el bloqueo de cuenta se vuelve a comparar el hash verificado con el almacenado: si la contraseña cambió durante la verificación no se confirma. La sesión debe seguir activa.
- Cerrar sesión, revocar o cambiar la contraseña borran la confirmación (ya lo hacían los repositorios existentes).
- Errores: `401 INVALID_CREDENTIALS` (contraseña incorrecta), `401 AUTHENTICATION_REQUIRED` (cuenta o sesión ya no válidas), `422` cuerpo inválido, `400` clave ausente o inválida, `429` límite.

## Protección contra adivinación

- Límite por IP de 10 por minuto (`reauthentication`).
- Límite por cuenta: cinco fallos en cinco minutos bloquean nuevas comprobaciones (`CredentialAttemptLimiter`). Un acierto limpia el contador. Es en memoria y de un solo proceso.

## Uso en operaciones sensibles

`RecentIdentityGuard` se aplica después de `PlayerAuthGuard` y responde `403 REAUTHENTICATION_REQUIRED` si no hay confirmación en los últimos cinco minutos. No sustituye la comprobación de permiso de la operación. `VerifiedPlayer.identityConfirmedAt` se lee de la sesión activa.

## Decisiones

- Sin respuesta de idempotencia guardada: cada llamada verifica la contraseña de nuevo; repetirla solo renueva la ventana.
- La comprobación es genérica por sesión (`SessionPrincipal`) para reutilizarla con administradores.

## Pruebas

`session-reauthentication.spec.ts`, `credential-attempt-limiter.spec.ts`, `recent-identity.guard.spec.ts`, `test/player-reauthentication.e2e-spec.ts` y `database/tests/reautenticacion.integration.ts` (PostgreSQL local; incluye cambio de contraseña concurrente y ventana de cinco minutos).

## Límites

Sin pruebas contra RDS. Aún no hay rutas sensibles que apliquen `RecentIdentityGuard`; se aplicará en cada bloque que lo exija. La reautenticación del administrador se habilita con su guard.
