# Acceso administrativo

Inicio de sesion de los tres administradores predefinidos con contrasena y codigo enviado por correo.

## Flujo

1. `POST /api/v1/admin/auth/challenges` (Idempotency-Key): verifica correo y contrasena fuera de transaccion (con hash senuelo si la cuenta no existe) y crea un desafio `LOGIN_ADMIN` de 600 s y 5 intentos. Responde 202. Cualquier fallo es 401 `INVALID_CREDENTIALS`.
2. El codigo se sella en `mensaje_envio_cifrado` y lo envia `SecurityMailWorker` despues de confirmar la transaccion.
3. `POST /challenges/{id}/resend`: 404 si no existe, 409 antes de 60 s o si el desafio esta usado; invalida el codigo anterior.
4. `POST /challenges/{id}/verify`: consume el codigo una sola vez y abre la sesion. Cualquier fallo es 401 `CODE_INVALID`.

## Sesion

- Absoluta de 8 horas; el refresh no la extiende.
- Access token RS256 de 900 s, limitado por la sesion, con audiencia propia (`JWT_ADMIN_AUDIENCE`, por defecto `criterika-admin`, distinta de `JWT_AUDIENCE`) y `rol=ADMINISTRADOR`. Un token de jugador no sirve como de administrador ni a la inversa.
- El refresh viaja solo en la cookie `criterika_admin_refresh` (HttpOnly, Secure, SameSite=Strict, Path=/api/v1/admin/auth, Max-Age = tiempo restante). Nunca aparece en el JSON; la respuesta idempotente lo guarda cifrado y el controlador lo mueve a la cookie, recalculando Max-Age en una repeticion.
- Una repeticion con la misma clave devuelve la misma sesion mientras siga activa; revocada, responde 403.

## Limites

Limitadores en memoria por proceso: admin_challenge 5, admin_resend 5, admin_verify 10, admin_refresh 30, admin_logout 30 por minuto.
Reenviar reinicia los intentos fallidos (comportamiento del repositorio existente). Vencido e incorrecto no se distinguen en la respuesta.
Pendiente en la rama siguiente: refresh, cierre de sesion, guard de administrador y permisos.
