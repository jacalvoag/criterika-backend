# Aceptaciones propias del jugador por HTTP

Implementa `GET /api/v1/me/acceptances` y `POST /api/v1/me/acceptances` (`AUTHENTICATED_OWNER`) sobre la persistencia legal existente. No publica, aprueba ni modifica documentos legales; las pruebas usan solo documentos ficticios de las fixtures locales.

## Piezas

| Pieza | Responsabilidad |
| --- | --- |
| `legal/player-acceptances-http.controller.ts` | Entrada HTTP delgada: encabezados, consulta, cuerpo, IP de conexión y traducción de resultados a problem+json. |
| `legal/player-acceptances.ts` | Servicio de aplicación: transacciones, revalidación de sesión, idempotencia, cursor, proyección `Acceptance`. |
| `legal/repositories/legal-acceptance.repository.ts` | Existente: `listOwned` y `createOwned` (selección vigente, bloqueo legal compartido, evidencia y finalidades). |
| `auth/registration-rate-limit.guard.ts` | Límite por dirección y operación, antes de `PlayerAuthGuard`. |

El controlador no ejecuta SQL ni copia las reglas de selección legal. No usa guardas de `PLAY` ni `SPEND_GEMS`: una aceptación pendiente puede restringir jugar o comprar, pero no bloquea la ruta que la resuelve. Sanciones y restricciones de privacidad tampoco impiden consultar o aceptar; la sesión debe ser válida y la cuenta, `HABILITADA`.

## GET: historial propio

- La cuenta y la sesión salen del guard, nunca de la consulta. No se admite cuerpo ni campos de consulta desconocidos o repetidos (`400 INVALID_REQUEST`).
- `limit` de 1 a 100 (20 por defecto; otro valor, `422 VALIDATION_FAILED`) y `cursor` opaco y versionado.
- Dentro de una sola instantánea de lectura se revalida que la sesión solicitante siga vigente y la cuenta habilitada, y se pagina por fecha e identificador descendentes.
- El ancla del cursor se resuelve solo dentro de la cuenta autenticada: un cursor inexistente, mal formado o de otra cuenta es `400 INVALID_CURSOR` y no revela al otro titular. El cursor solo contiene el identificador de la aceptación; no contiene IP.
- Proyección exacta de `Acceptance`. La IP forma parte del contrato del historial propio y solo se devuelve al titular; no se escribe en registros ni en cursores. No depende de que haya una pareja vigente de documentos.

## POST: aceptación explícita

- Requiere autenticación e `Idempotency-Key`. No pide `If-Match` ni reautenticación reciente.
- Cuerpo `AcceptanceInput` exacto. Un cuerpo que no es objeto es `400`. Propiedades adicionales (cuenta, IP, fecha, estado), booleanos distintos de `true`, UUID inválido y finalidades duplicadas, desconocidas o incompletas son `422 VALIDATION_FAILED`.
- La IP es `request.ip` (conexión o proxy configurado como confiable en la aplicación); `X-Forwarded-For`, `Forwarded` y `X-Real-IP` no se leen. La fecha es el reloj del servidor, tomado después de los bloqueos, como en `createOwned`.
- Documentos que ya no son los vigentes: `409 LEGAL_VERSION_OUTDATED`. Configuración legal incompleta: `503 LEGAL_CONFIGURATION_MISSING`. Ambos sin evidencia ni reclamación residual.
- Respuesta `201` con `Acceptance` e `Idempotency-Replayed`. Cada aceptación es una fila nueva; no se actualiza evidencia anterior.
- El servidor registra la confirmación explícita de las versiones indicadas; no demuestra la lectura humana del texto ni sustituye versiones ni marca casillas.
- Tras aceptar, el cálculo existente de pendiente (`PlayerAcceptanceAccessService`) la reconoce; no hay bandera duplicada. Una revisión editorial posterior no elimina un cambio contractual pendiente de una versión intermedia (#68). No cambia sanciones, restricciones, saldos, XP ni progreso, y no hay auditoría genérica adicional.

## Transacción e idempotencia

Orden: cuenta, sesión, reclamación de la clave, selección legal bajo bloqueo compartido de publicación, inserción de evidencia y finalidades y confirmación de la respuesta, todo en la misma transacción.

- La sesión y la cuenta se revalidan con un instante nuevo después de reclamar y otra vez después de la selección legal, que puede esperar una publicación. Si en esa espera la sesión vence, se lanza el rechazo y la transacción completa se revierte (evidencia, finalidades y reclamación).
- Toda decisión de rechazo lanza dentro de la transacción: nada parcial se confirma.
- Huella de la solicitud: versiones en minúsculas y finalidades ordenadas (solo representaciones equivalentes). Misma clave con otra selección: `409 IDEMPOTENCY_KEY_REUSED`. En curso: `409 REQUEST_IN_PROGRESS`; marca vencida: `409 STATE_CONFLICT`, sin segundo efecto ni recreación de la marca.
- Replay: devuelve la evidencia original (mismo identificador, IP y fecha), exige sesión y cuenta autorizadas ahora y no vuelve a exigir que las versiones sigan vigentes. Una clave nueva siempre se valida contra la selección vigente.

## Límite y encabezados

`acceptance_list` 60 y `acceptance_create` 20 por minuto, por dirección, con el limitador existente de registro. Se evalúa antes de la autenticación (`RegistrationRateLimitGuard`, antes de `PlayerAuthGuard`): al superarlo, `429 RATE_LIMITED` con `Retry-After` válido sin consultar la sesión ni escribir. El limitador es local al proceso y supone una sola instancia del backend; con varias instancias hay que sustituirlo por un almacén compartido.

Todas las respuestas llevan `Cache-Control: no-store` y `X-Request-Id`; los errores son `application/problem+json` sanitizados, y todo `401` incluye `WWW-Authenticate: Bearer`. El JSON inválido lo resuelve el filtro global (`400 INVALID_REQUEST`) antes del guard.

## Validación local

PostgreSQL 18 local desechable, con login de aplicación y operador separados:

- `npx vitest run src/modules/legal/player-acceptances.spec.ts src/modules/auth/registration-rate-limit.guard.spec.ts` (unitarias: servicio, cursor, proyección, guard).
- `npm run test:e2e` (HTTP con servicios simulados y la composición real de `AppModule`); `PLAYER_ACCEPTANCES_HTTP_TEST=1 npx vitest run --config vitest.config.e2e.ts test/player-acceptances-postgres.e2e-spec.ts` (aplicación real y PostgreSQL local).
- `npx vitest run --config ./vitest.config.persistence.ts database/tests/aceptaciones-jugador.integration.ts` (persistencia y concurrencia SQL real: historial y cursores, alta, IP y fecha, versiones, replay, clave simultánea, publicación concurrente, vencimiento durante la espera legal, pendiente y regla editorial).

Los mocks de las pruebas HTTP y unitarias no validan concurrencia SQL; esa garantía se comprueba solo en las pruebas de persistencia.
