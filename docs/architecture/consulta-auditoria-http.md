# Consulta administrativa de auditoría (HTTP)

Rutas de solo lectura, definidas en OpenAPI:

- `GET /api/v1/admin/audit-events`
- `GET /api/v1/admin/audit-events/{auditEventId}`

No crean, modifican ni borran eventos, y leer no genera eventos de auditoría. No hay migración.

## Autenticación y permiso

- Credencial: `Authorization: Bearer <access token de administrador>`. Un token de jugador, una cookie o la ausencia de credencial producen 401. La cookie de refresco no es una credencial alternativa.
- Guardas existentes: `AdminAuthGuard` (identidad y rol) y `AdminPermissionGuard` con `@RequireAdminPermission('ADMIN_AUDIT_READ')`. Una ruta que no declare permiso queda cerrada. 403 `OPERATION_FORBIDDEN` es distinto de 401 y no lleva `WWW-Authenticate`.
- Todo 401 incluye `WWW-Authenticate: Bearer`.
- La identidad sale de `VerifiedAdmin`; el cliente no envía cuenta alguna. No se pide confirmación reciente de identidad.

## Contexto SQL y revalidación

El servicio abre `TransactionRunner.run({ tipo: 'ADMINISTRADOR', actorId, requestId })` (no `read`, porque `requireAdministrativeRead` necesita el contexto y la transacción de lectura es `READ ONLY` sin contexto). Dentro de la transacción:

1. `requireAdministrativeRead` bloquea la cuenta `FOR SHARE` y exige administrador habilitado. Si hay una escritura concurrente sobre la cuenta, espera aquí.
2. Después de esa espera se revalida la sesión (`findActive`) con un instante nuevo del reloj. Sesión revocada o vencida, o cuenta deshabilitada, producen 401.
3. Solo entonces se consulta `PostgresAuditReadRepository`. Orden de bloqueo: cuenta y luego sesiones.

El repositorio conserva el filtro `expira_en > transaction_timestamp()`.

## Listado

Respuesta 200 `AuditEvents`: `{ items, nextCursor }`, orden descendente por fecha y `id`.

Parámetros admitidos (cualquier otro, repetido, anidado o con cuerpo: 400 `INVALID_REQUEST`):

| Parámetro | Regla |
| --- | --- |
| `limit` | 1 a 100, por defecto 20 |
| `cursor` | opaco, ver abajo |
| `administradorId` | UUID; limita a eventos de ese administrador |
| `accion` | 1 a 80 caracteres |
| `recursoTipo` | 1 a 120 caracteres |
| `desde`, `hasta` | RFC 3339 UTC con sufijo `Z`, hasta 6 decimales; `desde <= hasta` |

Un valor que incumple su regla es 422 `VALIDATION_FAILED`. Los filtros son parámetros SQL; no hay búsqueda libre ni SQL dinámico. Sin `administradorId` pueden aparecer los cuatro tipos de actor.

Los límites de intervalo conservan los microsegundos (se envían como texto a `timestamptz`); las fechas devueltas en cada `AuditEvent` se serializan con milisegundos.

## Cursor

`<carga>.<firma>`, ambos en base64url. La carga es solo `{ v: 1, t, i }` con la posición de teclado (instante con microsegundos y `id`). La firma es HMAC-SHA256 con separación de dominio (`criterika:audit-cursor:v1`) sobre la carga, la cuenta autenticada y una huella de los filtros normalizados; ni la cuenta ni los filtros viajan en el cursor. La clave es el secreto `idempotencyHmac` ya configurado (sin claves en código). Comparación en tiempo constante.

Firma, estructura, versión, cuenta o filtros que no coincidan: 400 `INVALID_CURSOR`, sin detalle. Como la posición es un par (fecha, id), insertar eventos nuevos entre páginas no desplaza las páginas siguientes.

## Detalle

`auditEventId` debe ser UUID (si no, 400). Evento inexistente o vencido: el mismo 404 `RESOURCE_NOT_FOUND`. Un evento de actor `JUGADOR` se devuelve con `administradorId: null`. `cambios` se devuelve tal como está saneado en base; se consulta el nombre y apellidos actuales de la cuenta administradora autora para `administradorNombre` (null para otros actores o si la cuenta no está disponible). No es una captura del nombre al ocurrir el evento; la evidencia original y su `administradorId` se conservan. La proyección contiene exactamente los campos de `AuditEvent`; no se exponen IP, correos, credenciales ni cargas.

## HTTP

- `Cache-Control: no-store` y `X-Request-Id` en todas las respuestas, errores en `application/problem+json`.
- Las respuestas se escriben con `end()`: no hay ETag ni 304 aunque llegue `If-None-Match`.
- Sin `Idempotency-Key`.
- Límite: 60 solicitudes por minuto, por dirección y por ruta (`audit_list`, `audit_detail`), con el limitador de registro existente. Se ejecuta antes de verificar la sesión: bloqueado, no hay consultas de sesión ni de auditoría. 429 `RATE_LIMITED` con `Retry-After`. La dirección se guarda como HMAC. El contador es local al proceso: vale para una sola instancia del backend; con varias instancias el límite efectivo se multiplica.

## Organización

- `src/modules/audit/audit-http.controller.ts`: controlador delgado.
- `audit-query.ts`: validación de parámetros.
- `audit-cursor.ts`: cursor firmado.
- `audit-query.service.ts`: transacción, revalidación y proyección.
- Registrado en `RegistrationHttpModule` (que ya aporta guardas de administrador, límite y ejecutor de transacciones) y por tanto en `AppModule`.

## Validación local

```bash
npm run build && npx tsc --noEmit && npm run lint
npx vitest run src/modules/audit
npx vitest run --config vitest.config.e2e.ts test/admin-audit-events.e2e-spec.ts test/app.e2e-spec.ts
# Con PostgreSQL local desechable (criterika_prueba_*), migraciones 0001 a 0003 aplicadas:
npx vitest run --config ./vitest.config.persistence.ts database/tests/consulta-auditoria-http
ADMIN_AUDIT_HTTP_TEST=1 npx vitest run --config vitest.config.e2e.ts test/admin-audit-events-postgres.e2e-spec.ts
```
