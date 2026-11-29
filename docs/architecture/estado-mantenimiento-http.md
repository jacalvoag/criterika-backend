# Estado de mantenimiento (HTTP)

`GET /api/v1/admin/maintenance/status`: consulta administrativa de solo lectura de las cinco tareas de mantenimiento.

Exponer esta consulta no acredita que las tareas estén implementadas, programadas ni operando. La ruta muestra fielmente lo que está persistido en `estados_tareas`; no ejecuta, corrige, programa ni infiere nada, y no ofrece ningún endpoint que ejecute tareas, SQL o restauraciones.

## Permiso y autenticación

- `Authorization: Bearer` con token administrativo, mediante `AdminAuthGuard`, `AdminPermissionGuard` y `@RequireAdminPermission('ADMIN_AUDIT_READ')`. Un token de jugador o una cookie no sirven.
- Sin credencial, token inválido o vencido, sesión revocada o cuenta inhabilitada: 401 con `WWW-Authenticate: Bearer`.
- Administrador sin permiso: 403 `OPERATION_FORBIDDEN`, sin desafío Bearer.
- No se exige confirmación reciente de identidad.

## Revalidación

La identidad sale del guard. El servicio abre `TransactionRunner.run` con contexto `ADMINISTRADOR`, la cuenta autenticada y el `requestId` del servidor, y ejecuta `administratorStillAuthorized` (`src/modules/security/admin-revalidation.ts`, compartida con la consulta de auditoría):

1. `requireAdministrativeRead` bloquea y valida la cuenta `FOR SHARE` (puede esperar a un cambio concurrente).
2. Con un instante de reloj tomado después de obtener el bloqueo, `findActive` revalida la sesión.
3. Solo entonces se lee `PostgresMaintenanceReadRepository`, en una única consulta para las cinco filas.

No se usa `TransactionRunner.read`. Leer no modifica estados ni registra auditoría.

## Respuesta

200 con `{ tareas }`: cinco entradas en el orden `INTENTOS`, `DEPURACION`, `INCONSISTENCIAS`, `INACTIVIDAD`, `ELIMINACIONES`, cada una con `nombre`, `ultimaEjecucionEn`, `ultimoExitoEn`, `estado` (`OK`, `PENDIENTE` o `ERROR`), `pendientes` y `codigoError`.

- Las fechas son UTC; `null` se conserva (no se sustituye por la fecha actual ni se deduce éxito de que `pendientes` sea cero).
- `PENDIENTE` y `ERROR` son contenido válido y responden 200: no es un readiness de la API.
- `codigoError` solo puede ser un código de la lista permitida del repositorio; cualquier otro valor se devuelve como `TASK_FAILED`.
- Si falta alguna fila del catálogo, el repositorio falla y la ruta responde 500 sanitizado: no se crean filas ni se marcan tareas como OK.

## HTTP

- Sin parámetros de consulta ni cuerpo: lo desconocido, repetido, anidado o un cuerpo produce 400 `INVALID_REQUEST`.
- `Cache-Control: no-store` y `X-Request-Id` siempre; errores en `application/problem+json`. La respuesta se escribe con `end()`, así que `If-None-Match` no produce 304.
- Límite: 60 solicitudes por minuto por dirección (operación `maintenance_status`), antes de la autenticación; al rechazar no hay consultas de sesión ni de estados. 429 `RATE_LIMITED` con `Retry-After`. El contador es local al proceso: vale para una sola instancia del backend.

## Archivos compartidos tocados

`registration-http.controller.ts` (operación del límite), `registration-rate-limiter.ts` (60/min), `registration-http.module.ts` (registro), `audit-query.service.ts` (usa la función compartida de revalidación, sin cambio de comportamiento) y `test/app.e2e-spec.ts`.

## Validación local

```bash
npm run build && npx tsc --noEmit && npm run lint
npx vitest run src/modules/system src/modules/audit
npx vitest run --config vitest.config.e2e.ts test/admin-maintenance-status.e2e-spec.ts test/app.e2e-spec.ts
# PostgreSQL local desechable (criterika_prueba_*):
npx vitest run --config ./vitest.config.persistence.ts database/tests/estado-mantenimiento-http
ADMIN_MAINTENANCE_HTTP_TEST=1 npx vitest run --config vitest.config.e2e.ts test/admin-maintenance-postgres.e2e-spec.ts
```
