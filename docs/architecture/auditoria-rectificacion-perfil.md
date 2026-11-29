# Auditoría de la rectificación propia del perfil

Migración incremental `database/migrations/0002_auditoria_rectificacion_perfil/` (no modifica `0001` ni su manifiesto).

## Qué registra

Un evento en `eventos_auditoria` y su vínculo en `auditoria_sujetos` cuando el titular cambia de forma efectiva `nombre` o `apellidos` de su cuenta.

- `actor_tipo` `JUGADOR`, `administrador_id` nulo, `accion` `UPDATE`, `recurso_tipo` `cuentas`, `recurso_id` la cuenta del titular.
- `request_id` tomado del contexto transaccional; caducidad de 179 días como el resto de eventos.
- `cambios_permitidos` pasa por `cambios_auditables`: solo nombres de campo y los valores permitidos (`version`). No se copian nombres anteriores ni nuevos, correo, fecha de nacimiento, IP, cuerpo ni credenciales.

## Cómo

- `ck_eventos_auditoria_actor_tipo` admite `JUGADOR`; `ck_eventos_auditoria_jugador` limita esos eventos a `UPDATE` sobre `cuentas` con recurso.
- Función `criterika.auditar_rectificacion_perfil()` (`SECURITY DEFINER`, `search_path` fijo, revocada a `PUBLIC`) y trigger `z_auditoria_rectificacion`, `AFTER UPDATE OF nombre, apellidos`, con `WHEN` que exige un valor distinto. Solo actúa con contexto `JUGADOR` y verifica que el actor sea el dueño del recurso; en otro caso falla con 42501.
- El trigger genérico `z_auditoria` no cambia; las ediciones administrativas y de mantenimiento no se duplican.
- El login de aplicación sigue sin permisos de escritura directa sobre eventos y sujetos.

## Casos

| Caso | Evento |
| --- | --- |
| Cambia nombre y/o apellidos | uno |
| Mismos valores (solo sube la versión) | ninguno |
| Replay con la misma clave | el original, sin otro |
| 412, 409, sesión inactiva, rollback | ninguno confirmado |
| Dos ediciones concurrentes con el mismo ETag | solo el de la ganadora |

## Propietario de la función

`0002` creó la función sin fijar propietario, que quedó como el login de la migración. `0003_propietario_auditoria_perfil` ejecuta `ALTER FUNCTION criterika.auditar_rectificacion_perfil() OWNER TO criterika_owner`, igual que `auditar_cambio`; conserva `SECURITY DEFINER`, el `search_path` fijo y la revocación a `PUBLIC`, y no concede permisos nuevos. Verificado con un operador distinto del propietario: instalación nueva, actualización desde una base en `0002` sin pérdida de eventos, reaplicación y rechazo de huellas alteradas.

## Aplicación

El instalador (`aplicar.py` y `aplicar.sql`) verifica manifiesto y huellas de las versiones, ejecuta `0002` y `0003` en una transacción bajo el mismo bloqueo asesor y la registra con su huella. No se ha aplicado a la RDS compartida.
