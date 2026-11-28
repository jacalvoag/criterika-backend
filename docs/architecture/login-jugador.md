# Inicio de sesión del jugador

Operación `POST /api/v1/auth/sessions` (contrato 1.0.2, `createPlayerSession`). Es el segundo paso del orden de autenticación de [la decisión 0003](../decisions/0003_retencion_idempotencia_y_orden.md); la verificación de tokens, el guard y la política de acceso de cuenta de la PR #55 se reutilizan sin cambios.

## Flujo

1. El controlador limita por IP (operación `login`, 10 por minuto, más el límite global del limitador de registro) y delega en `PlayerLoginApplication`.
2. Se valida `Idempotency-Key` (UUID) y el cuerpo cerrado `{correo, contrasena}`: correo en la política de buzón compartida, contraseña de 12 a 128 puntos de código sin recortar. Entrada inválida: 400 o 422 sin abrir transacción.
3. `RegistrationUnitOfWork` reclama la intención en `controles_idempotencia` (ruta `/api/v1/auth/sessions`) con una huella HMAC de ruta, correo normalizado y contraseña; no se guarda la contraseña.
4. `PlayerLoginService` busca la cuenta con rol `JUGADOR`, verifica Argon2id y exige correo confirmado. Cuenta inexistente, contraseña incorrecta y correo sin confirmar son el mismo `401 INVALID_CREDENTIALS`; el caso inexistente verifica contra un hash señuelo para no distinguirse por trabajo realizado.
5. Después de Argon2id, se vuelve a leer la cuenta con `FOR UPDATE`. La identidad, el hash verificado y la confirmación de correo deben seguir vigentes antes de emitir la sesión. El bloqueo se conserva hasta confirmar la transacción y la hora de emisión se toma después de adquirirlo. Una contraseña cambiada concurrentemente devuelve el mismo `401 INVALID_CREDENTIALS`, sin crear sesión.
6. Se calcula el estado efectivo (`resolveAccountStatus`), la fecha de fin de suspensión y si hay aceptación pendiente. El contrato permite la sesión restringida con suspensión, bloqueo, restricción de privacidad, cancelación en proceso o aceptación pendiente; esas condiciones no impiden iniciar sesión, solo se informan.
7. Se emite la sesión con `RegistrationPlayerSessionsService`: 30 días absolutos, acceso de 15 minutos, refresh opaco guardado como SHA-256. La respuesta cifrada queda vinculada a cuenta y sesión.

## Idempotencia y repetición

- Misma clave y mismas credenciales dentro de la ventana de cinco minutos: se devuelve la misma sesión (`Idempotency-Replayed: true`) y no se crea otra. Si la sesión fue revocada o venció, `403 OPERATION_FORBIDDEN`.
- Misma clave con otras credenciales: `409 IDEMPOTENCY_KEY_REUSED`.
- Clave vencida: `409 STATE_CONFLICT`; nunca se convierte en un inicio de sesión nuevo (decisión 0003, sección 1).
- Un `401` también se registra y se repite con su clave.
- El login no toma el bloqueo de documentos legales que sí usa el registro.

## Límites conocidos

- La verificación Argon2id se hace dentro de la transacción de idempotencia: bajo ataque ocupa una conexión del pool durante el cálculo. El límite por IP la acota; un límite por cuenta y un mecanismo de bloqueo gradual quedan fuera de esta entrega.
- El limitador es de proceso único, igual que el de registro; con varias instancias hay que sustituirlo.
- `EDAD_NO_ADMITIDA` no se produce porque los datos de cuenta no lo identifican (pregunta abierta heredada de `player-account-access`).
- El refresh, su rotación y la detección de reutilización no se implementan aquí (siguiente entrega: sesiones, refresh y revocación).
- No se ha probado contra RDS, con TLS `verify-full` ni con SMTP real.

## Pruebas

- `src/modules/auth/player-login.spec.ts` y `player-login-application.spec.ts`: validación, 401 uniforme, señuelo, estados, aceptación pendiente, traducción de resultados de idempotencia.
- `database/tests/login-jugador.integration.ts` (PostgreSQL local): sesión persistida a 30 días con hash de refresh, JWT verificable con la clave pública, repetición, reutilización de clave, clave vencida, sesión revocada, concurrencia con la misma clave y con claves distintas.

La regresión de concurrencia comprueba una actualización real de contraseña entre Argon2id y la emisión: se conserva el nuevo hash y no se crea ninguna sesión con la credencial anterior.
