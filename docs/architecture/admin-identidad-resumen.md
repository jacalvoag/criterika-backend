# Identidad y panel administrativos (A1)

Rutas bajo `/api/v1`: `GET /admin/me` (permiso `AUTH_ADMIN`) y `GET /admin/dashboard` (permiso `ADMIN_MANAGE`). Ninguna crea ni modifica nada ni genera eventos de auditoría.

## Archivos

| Pieza | Archivo |
| --- | --- |
| Controlador | `src/modules/admin/admin-overview-http.controller.ts` |
| Servicio y proyecciones | `src/modules/admin/admin-overview.service.ts` |
| SQL | `src/modules/admin/repositories/admin-overview.repository.ts` |
| Lectura administrativa consistente (reutilizable por los bloques siguientes) | `src/modules/security/admin-snapshot-reader.ts` |
| Composición | `src/modules/auth/registration-http.module.ts` |
| Límites por dirección | `admin_me` y `admin_dashboard` en `registration-rate-limiter.ts` (60 por minuto) |

## Identidad (`/admin/me`)

La cuenta es siempre la de la sesión verificada por el guard. La ruta no acepta parámetros, cuerpo ni identificador de administrador: cualquier entrada no declarada responde `400 INVALID_REQUEST` sin consultar. Se lee `id` y `nombre` de la fila `cuentas` con `rol='ADMINISTRADOR'` y `situacion_operativa='HABILITADA'`; si la cuenta dejó de cumplirlo, `401`. `rol` es la constante del contrato.

## Panel (`/admin/dashboard`)

Cada campo sale de una consulta real, evaluada en el instante de lectura:

| Campo | Definición |
| --- | --- |
| `jugadores` | `count(*)` de cuentas con rol `JUGADOR`. |
| `unidadesPublicadas`, `nivelesPublicados` | `count(*)` con estado `PUBLICADO` (los deshabilitados y borradores no cuentan). |
| `sancionesVigentes` | Sanciones iniciadas, no levantadas y, si son temporales, no vencidas; la misma regla que el clasificador de estado de cuenta. |
| `suspensionesPorVencer` | Sanciones `TEMPORAL` vigentes que vencen dentro de 24 h, ordenadas por vencimiento e id, máximo 100. `vigente` es `true` por construcción. |
| `casosPendientes` | Casos de revisión en estado `PENDIENTE`. |
| `solicitudesPrivacidadPendientes` | Solicitudes de privacidad sin cierre completo: `RECIBIDA`, `VERIFICANDO_IDENTIDAD`, `EN_REVISION`, `RESUELTA` y `EN_EJECUCION`. Excluye únicamente `COMPLETADA`. No equivale a tareas que requieran intervención manual inmediata: una solicitud resuelta aún puede requerir notificación o ejecución. Definición confirmada por José y fijada con una prueba por estado. |
| `generadoEn` | El instante del servidor con el que se evaluó todo. |

Solo se leen contadores y filas de sanción: nunca se cargan cuentas de jugadores, y no se devuelven correos, fechas de nacimiento ni nombres. Los contadores usan `bigint` convertido con comprobación de entero seguro.

## Lectura consistente y revalidación

`AdminSnapshotReader` abre una transacción `REPEATABLE READ` con contexto administrativo:

1. Bloquea la cuenta con `FOR SHARE` (puede esperar a un cambio concurrente) y comprueba la sesión con un instante nuevo.
2. Bloquea la fila de la sesión con `FOR SHARE`, porque esa espera también puede ser larga, y vuelve a comprobarla con otro instante nuevo.
3. Solo entonces ejecuta la lectura, con un instante tomado después de ambas esperas.
4. Una falla de serialización (`40001`: la instantánea es anterior a un cambio confirmado de la cuenta o de la sesión) se reintenta una sola vez en una transacción nueva, que ve el cambio; un segundo `40001` se propaga.

Así, una sesión revocada o una cuenta deshabilitada mientras la lectura esperaba produce `401`, no una respuesta calculada sobre datos viejos.

## Cabeceras y errores

`Cache-Control: no-store` y `X-Request-Id` en toda respuesta; `401` con `WWW-Authenticate: Bearer`; `403 OPERATION_FORBIDDEN` sin el permiso; `429` por dirección antes de verificar la sesión. El éxito se escribe con `end()` para que `If-None-Match` nunca produzca `304`.

## Pruebas

- `admin-snapshot-reader.spec.ts`: orden de bloqueos, relojes nuevos, reintento acotado.
- `admin-overview.service.spec.ts`: proyección exacta y rechazos.
- `test/admin-overview.e2e-spec.ts`: guardas reales con servicio simulado (permisos, 401/403/429, entradas no admitidas, cabeceras, `If-None-Match`).
- `test/admin-overview-postgres.e2e-spec.ts` (bandera `ADMIN_OVERVIEW_HTTP_TEST=1`): aplicación real y PostgreSQL desechable; contadores, vigencia, ventana de 24 h, privacidad de datos, sin auditoría, y revocación de sesión o deshabilitación de cuenta durante una espera real de bloqueo (observada con `pg_blocking_pids`).
- Mutación comprobada: quitar el bloqueo de sesión de `AdminSnapshotReader` hace fallar las dos pruebas de revocación durante la espera.

## Límites

- Sin prueba contra RDS ni contra el servidor compartido.
- El límite por dirección es el limitador en memoria de un solo proceso ya existente.
