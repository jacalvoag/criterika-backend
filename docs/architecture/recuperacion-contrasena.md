# Recuperación de contraseña

Integra la persistencia de `docs/architecture/contrasenas-persistencia.md` con rutas públicas y envío de correo.

## Rutas

| Ruta | Respuesta |
| --- | --- |
| `POST /api/v1/auth/password-reset-requests` `{correo}` | `202` con el acuse genérico, exista o no la cuenta |
| `POST /api/v1/auth/password-resets` `{token, nuevaContrasena}` | `204`; `401 CODE_INVALID` para cualquier enlace no válido |

Ambas exigen `Idempotency-Key` (UUID), usan la idempotencia pública con recuperación de respuesta, tienen límite por IP (5 y 10 por minuto) y responden `no-store`.

## Solicitud

- Busca la cuenta por correo normalizado entre jugadores y, si no hay, entre administradores (el contrato no excluye a los administradores predefinidos).
- Solo emite enlace si la cuenta está habilitada y con correo confirmado. En cualquier otro caso no hace nada y responde igual.
- Una cuenta recibe como máximo un enlace por minuto; la comprobación se hace bajo el bloqueo de cuenta, de modo que solicitudes simultáneas no emiten dos.
- El token público es un valor opaco de 65 caracteres: 22 del identificador del desafío (clave primaria, sin escaneo) y 43 del secreto aleatorio de 32 bytes. Solo se guarda el verificador HMAC-SHA256 con dominio propio (`SecurityMailProtection`); el secreto viaja únicamente en el mensaje cifrado AES-GCM ligado al desafío.
- El mensaje queda `PENDIENTE` y se envía después del commit.

## Restablecimiento

La contraseña se deriva con Argon2id antes de cualquier bloqueo. Dentro de la transacción `PostgresPasswordRepository.reset` valida clase, finalidad, verificador, uso previo y los diez minutos de vigencia; cambia el hash, aumenta la versión, revoca todas las sesiones de la cuenta, borra la confirmación de identidad, invalida los demás enlaces de recuperación y, para un administrador, los códigos de acceso pendientes. Un token malformado, desconocido, usado, vencido o con secreto incorrecto produce la misma respuesta.

## Envío de correo

`SecurityMailWorker` (mismo ciclo que el trabajador de registro, `RegistrationOperationsService`) procesa los desafíos `RECUPERACION` y `LOGIN_ADMIN` pendientes o con error: bloqueo asesor por cuenta, sin transacción abierta durante SMTP, borra el mensaje de lo ya usado o vencido y marca `ENVIADO`/`ERROR`. Un mensaje no recuperable se marca con error sin detener los demás. Si un canal de envío falla, el otro se procesa igual y el error se propaga al final.

## Configuración

`PASSWORD_RECOVERY_URL` es opcional: `https` (o `http` en localhost), sin parámetros, fragmento ni credenciales. Si está definida, el correo lleva `URL#token=...` (el fragmento no llega a los registros del servidor); si no, el correo lleva solo el código. Las claves existentes se reutilizan con separación de dominio.

## Pruebas

Unitarias de protección, trabajador, servicio y aplicación; `test/password-recovery.e2e-spec.ts`; `database/tests/recuperacion-contrasena.integration.ts` (17 casos en PostgreSQL local: acuse idéntico, un enlace por minuto bajo concurrencia, uso único, vencimiento, invalidación de enlaces y sesiones, administrador, envío, reintento y descarte de mensajes vencidos).

## Límites

- Sin prueba contra SMTP real ni RDS; el envío usa el `Mailer` configurado.
- La solicitud de una cuenta existente hace más trabajo de base de datos que la de una inexistente; no se iguala el tiempo de respuesta.
- Las respuestas de idempotencia de las rutas de sesión no tienen todavía depuración propia (queda en el bloque de idempotencia).
- Limitador por IP en memoria y de un solo proceso.
