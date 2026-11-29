# Colección de cartas del jugador (HTTP)

- `GET /api/v1/collection/cards`
- `GET /api/v1/collection/cards/{cardId}`

Solo lectura. Muestra el catálogo visible para el jugador y su estado personal de adquisición y evolución. No compra cartas ni evoluciones, no concede cartas y no genera URLs de imágenes: devuelve identificadores de medios (`imagenBaseMediaId`, `imagenMediaId`), sin leer almacenamiento.

## Catálogo frente a adquisición

A diferencia del diccionario, la colección incluye cartas publicadas que el jugador todavía no obtuvo. Visibilidad (SQL existente de `collection-card.reader.ts`, sin cambios): la carta es `PUBLICADO`, o la cuenta ya la adquirió.

| Carta | ¿Visible? |
| --- | --- |
| Publicada, no adquirida | Sí, con `obtenida=false` e imágenes en null |
| Adquirida (aunque se deshabilite después) | Sí |
| Deshabilitada y no adquirida por esta cuenta (aunque otra cuenta sí la tenga) | No: mismo 404 que una inexistente |
| Borrador sin adquisición | No |

Se usan nombre, descripción e imágenes publicados; nunca campos de borrador. Una corrección publicada se refleja en las consultas posteriores. Adquisición, etapa actual e imágenes desbloqueadas se calculan solo para la cuenta autenticada.

## Imágenes y etapas

`CardView`: `id`, `unidadId`, `nombre`, `descripcion`, `obtenida`, `imagenBaseMediaId`, `etapaActual`, `evoluciones`.

- `imagenBaseMediaId` solo en cartas adquiridas.
- Tres etapas ordenadas de 1 a 3, cada una con `etapa`, `costoGemas`, `obtenida`, `disponible`, `imagenMediaId`. Los costos salen de `EVOLUTION_COSTS` mediante la proyección existente.
- `imagenMediaId` solo en etapas adquiridas; las futuras van en null. Una etapa adquirida conserva su imagen aunque deje de estar habilitada.
- Inconsistencias de publicación o de las tres etapas: error interno sanitizado (500), no datos ficticios ni 404.

## Disponibilidad estructural

`disponible` conserva la semántica de la proyección: carta publicada, adquirida, etapa habilitada, aún no adquirida y siguiente a la etapa actual. Es disponibilidad estructural: no consulta saldo, aceptaciones ni la autorización de compra, así que no garantiza que una compra futura sea autorizada. La escritura deberá revalidar sus propias condiciones.

## Permiso e instantánea

- `Authorization: Bearer` de jugador, `PlayerAuthGuard`; la cuenta sale de `VerifiedPlayer`. Token administrativo, cookie, credencial ausente, inválida o vencida, sesión revocada o cuenta en cancelación: 401 con `WWW-Authenticate: Bearer`.
- Política `AUTHENTICATED_OWNER`: sanciones, bloqueo, restricciones o aceptación pendiente no impiden la consulta propia. No se aplica `PLAY` ni `PURCHASE`, ni se pide paquete legal ni confirmación reciente.
- Una sola `TransactionRunner.read` (`REPEATABLE READ READ ONLY`) por solicitud. Dentro de ella, con el reloj del servidor, se revalida la sesión (`isOwnedActive`) antes de consultar la colección; la comprobación, el ancla y la página comparten conexión e instantánea. No hay bloqueos de escritura ni revalidación administrativa.
- La instantánea cubre una solicitud. No se promete serializar revocaciones posteriores ni una instantánea global entre páginas: adquisiciones o cambios del catálogo entre solicitudes pueden reordenar o invalidar el ancla.

## Listado y cursor

Solo `cursor` y `limit`, una vez cada uno y como cadenas simples, sin cuerpo; lo demás es 400 `INVALID_REQUEST`. `limit` de 1 a 100 (defecto 20); fuera de regla, 422 `VALIDATION_FAILED`. Orden por `c.id` ascendente, sin OFFSET. Respuesta `{ items, nextCursor }`.

Cursor `<carga>.<firma>` en base64url, máximo 512 caracteres. La carga es solo `{ v: 1, t: cardId }`. La firma es HMAC-SHA256 con dominio `criterika:collection-cursor:v1` y el secreto `idempotencyHmac` ya configurado, sobre la carga y la cuenta (que no viaja en el cursor); `limit` no está ligado. Firma alterada (comparación en tiempo constante), otra cuenta, estructura, versión o UUID inválidos: 400 `INVALID_CURSOR`. El ancla se resuelve además entre las cartas visibles de la cuenta: un ancla que deja de ser visible lanza `CollectionPositionError` (nuevo, en el repositorio) y se traduce a `INVALID_CURSOR`. El resto de invariantes sigue siendo error interno.

## Detalle

`cardId` UUID, normalizado a minúsculas; si no, o con parámetros o cuerpo, 400 `INVALID_REQUEST`. Carta inexistente o no visible: el mismo 404 `RESOURCE_NOT_FOUND`. Una carta publicada no adquirida responde 200 con imágenes ocultas.

## HTTP

- `Cache-Control: no-store` y `X-Request-Id` siempre; errores en `application/problem+json`. El cuerpo se escribe con `end()`: sin ETag ni 304 ante `If-None-Match`.
- Sin `Idempotency-Key`.
- Límite de 60 solicitudes por minuto por dirección y operación (`collection_list`, `collection_detail`), antes de autenticar; al rechazar no se consulta sesión ni colección (429 `RATE_LIMITED` con `Retry-After`). El contador es local al proceso: vale para una sola instancia.

## Archivos compartidos tocados

`collection-read.repository.ts` (`CollectionPositionError`) y `lote-consulta-coleccion.integration.ts` (su prueba), `registration-http.controller.ts`, `registration-rate-limiter.ts`, `registration-http.module.ts` y `test/app.e2e-spec.ts`.

## Validación local

```bash
npm run build && npx tsc --noEmit && npm run lint
npx vitest run src/modules/collection
npx vitest run --config vitest.config.e2e.ts test/player-collection.e2e-spec.ts test/app.e2e-spec.ts
# PostgreSQL local desechable (criterika_prueba_*), roles de aplicación y operador separados:
npx vitest run --config ./vitest.config.persistence.ts database/tests/coleccion-jugador-http database/tests/lote-consulta-coleccion
PLAYER_COLLECTION_HTTP_TEST=1 npx vitest run --config vitest.config.e2e.ts test/player-collection-postgres.e2e-spec.ts
```

Las adquisiciones de las pruebas se siembran con las relaciones de origen omitidas (`session_replication_role=replica`) porque esta consulta no las lee; los desbloqueos reales los cubren las pruebas de compras y de juego.
