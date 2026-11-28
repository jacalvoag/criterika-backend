# Cambio de contraseña del jugador

Ruta: `PUT /api/v1/me/password`. Requiere `Authorization: Bearer` e `Idempotency-Key` (UUID). Cuerpo cerrado `{ contrasenaActual, nuevaContrasena }`, 12 a 128 puntos de código cada una, sin truncar.

## Flujo

1. Límite por IP (10 por minuto) y límite por cuenta de comprobaciones fallidas (`CredentialAttemptLimiter`, compartido con la reautenticación).
2. Lectura de la credencial propia y verificación de la contraseña actual con Argon2id, fuera de bloqueos SQL. Falla: `401 INVALID_CREDENTIALS`.
3. Si la nueva es igual a la actual en texto: `422 VALIDATION_FAILED` (dos hashes de una misma contraseña difieren por la sal, por eso se compara el texto).
4. Derivación del hash nuevo, también fuera de bloqueos.
5. Una transacción: se comprueba que la sesión siga activa y `PostgresPasswordRepository.changeOwned` compara bajo bloqueo el hash verificado. Si cambió: `409 STATE_CONFLICT`. Si procede, actualiza hash y versión, revoca todas las sesiones (la actual incluida), borra la confirmación de identidad e invalida los enlaces de recuperación.

Respuesta correcta: `204`, `Cache-Control: no-store`, `Idempotency-Replayed: false`.

## Decisiones

- No se guarda respuesta de idempotencia: la operación revoca su propia sesión y una sesión revocada no puede reproducir respuestas. Tras perder la respuesta, el cliente inicia sesión de nuevo o recupera la contraseña por correo, como exige el contrato.
- Las demás sesiones de otras cuentas no se tocan.
- No exige confirmación reciente de identidad: el contrato pide la contraseña actual en el propio cuerpo.

## Pruebas

`player-password-change.spec.ts`, `test/player-password.e2e-spec.ts` y `database/tests/cambio-contrasena.integration.ts` (PostgreSQL local: revocación total, refresh anterior inservible, cambio concurrente, hash cambiado durante la verificación, sesión revocada durante la verificación).

## Límites

Limitador por cuenta en memoria y de un solo proceso. Sin pruebas contra RDS.
