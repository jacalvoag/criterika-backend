# Diccionario propio del jugador (HTTP)

- `GET /api/v1/dictionary/terms`
- `GET /api/v1/dictionary/terms/{termId}`

Solo lectura. El jugador consulta únicamente los términos que ya desbloqueó. No hay administración del diccionario, concesión de desbloqueos ni cambios de esquema.

## Permiso y autenticación

- `Authorization: Bearer` de jugador, con `PlayerAuthGuard`. La cuenta sale de `VerifiedPlayer`; el cliente no envía `playerId` ni `accountId` (si lo hace, es un parámetro desconocido: 400).
- Sin credencial, token administrativo, cookie, token inválido o vencido, sesión revocada o cuenta en cancelación: 401 con `WWW-Authenticate: Bearer`.
- Política `AUTHENTICATED_OWNER`: no se pide permiso de juego (`PLAY`, `PURCHASE`), documentos legales vigentes ni reautenticación reciente. Una sanción, un bloqueo, una restricción o una aceptación pendiente no ocultan lo ya adquirido mientras la cuenta esté habilitada y la sesión sea válida.

## Lectura e instantánea

Una sola `TransactionRunner.read` por solicitud (`REPEATABLE READ READ ONLY`). Dentro de ella, con el reloj del servidor, se revalida la sesión propia (`isOwnedActive`) antes de consultar términos; la comprobación, la búsqueda del ancla y la página comparten conexión e instantánea. No hay contexto administrativo ni bloqueos de escritura.

La garantía es la instantánea consistente de esa lectura, como en el perfil. No se afirma que se serialicen revocaciones posteriores a la instantánea. La instantánea abarca una solicitud, no una navegación paginada: una publicación que cambie nombres o categorías entre solicitudes puede reordenar resultados o invalidar el ancla (400 `INVALID_CURSOR`). No hay catálogo congelado ni almacén de instantáneas.

No se escribe última actividad, desbloqueos, auditoría, economía, aceptaciones ni estados de mantenimiento.

## Listado

Parámetros admitidos, una vez cada uno y como cadenas simples: `q`, `categoria`, `limit`, `cursor`. Parámetros desconocidos, repetidos o anidados, o un cuerpo: 400 `INVALID_REQUEST`.

| Parámetro | Regla | Fuera de regla |
| --- | --- | --- |
| `limit` | entero 1 a 100, por defecto 20 | 422 `VALIDATION_FAILED` |
| `q` | 1 a 120 puntos de código, sin NUL; búsqueda literal sin distinguir mayúsculas sobre el nombre publicado (`strpos(lower(...), lower(...))`); `%` y `_` no son comodines | 422 |
| `categoria` | 1 a 120 puntos de código, sin NUL; coincidencia exacta con la categoría publicada, sin normalizar acentos | 422 |

Orden: `lower(nombre_publicado) COLLATE "C"` y luego `id`, sin OFFSET. Respuesta `{ items, nextCursor }` con `id`, `nombre`, `categoria`, `definicion`, `ejemplo`, `fuenteUrl` (null se conserva). No se registran búsquedas ni la URL completa.

## Cursor

`<carga>.<firma>` en base64url, máximo 512 caracteres. La carga es solo `{ v: 1, t: termId }`. La firma es HMAC-SHA256 con el dominio `criterika:dictionary-cursor:v1` y el secreto `idempotencyHmac` ya configurado (sin variable nueva ni clave en código), sobre la carga, la cuenta autenticada y los filtros efectivos (`q`, `categoria`). No viajan en el cursor ni la cuenta, ni `q`, ni la categoría. `limit` no está vinculado, así que el tamaño de página puede cambiar entre solicitudes.

Firma alterada (comparación en tiempo constante), otra cuenta u otros filtros, estructura, versión o UUID inválidos, o un ancla que ya no está entre los desbloqueos y filtros de la cuenta (`DictionaryPositionError`): 400 `INVALID_CURSOR` sin detalles. Cualquier otro error del repositorio es un 500 sanitizado.

## Detalle

`termId` no UUID, o cualquier parámetro o cuerpo: 400 `INVALID_REQUEST`; el UUID se normaliza a minúsculas. Término inexistente, no desbloqueado por la cuenta o adquirido solo por otra persona: el mismo 404 `RESOURCE_NOT_FOUND`.

## Publicación y deshabilitación

- Un término adquirido sigue disponible aunque se deshabilite (no se filtra por `estado='PUBLICADO'`).
- Se devuelve la publicación actual: una corrección publicada se refleja para quienes ya lo adquirieron; un borrador nuevo no se filtra.
- Una adquisición con publicación incompleta produce un error interno sanitizado, no un término inventado ni un 404.

## HTTP

- `Cache-Control: no-store` y `X-Request-Id` en todas las respuestas; errores en `application/problem+json`. El cuerpo se escribe con `end()`: no hay ETag ni 304 con `If-None-Match`.
- Sin `Idempotency-Key`.
- Límite de 60 solicitudes por minuto por dirección y operación (`dictionary_list`, `dictionary_detail`), antes de autenticar; un rechazo no consulta sesión ni términos (429 `RATE_LIMITED` con `Retry-After`). El contador es local al proceso: vale para una sola instancia del backend.

## Archivos compartidos tocados

`registration-http.controller.ts` (operaciones del límite), `registration-rate-limiter.ts` (60/min), `registration-http.module.ts` (registro) y `test/app.e2e-spec.ts`.

## Validación local

```bash
npm run build && npx tsc --noEmit && npm run lint
npx vitest run src/modules/dictionary
npx vitest run --config vitest.config.e2e.ts test/player-dictionary.e2e-spec.ts test/app.e2e-spec.ts
# PostgreSQL local desechable (criterika_prueba_*), roles de aplicación y operador separados:
npx vitest run --config ./vitest.config.persistence.ts database/tests/diccionario
PLAYER_DICTIONARY_HTTP_TEST=1 npx vitest run --config vitest.config.e2e.ts test/player-dictionary-postgres.e2e-spec.ts
```
