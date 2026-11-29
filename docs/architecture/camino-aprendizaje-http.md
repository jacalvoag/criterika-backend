# Camino de aprendizaje del jugador (HTTP)

- `GET /api/v1/learning/path`

Solo lectura. Devuelve las unidades visibles con sus niveles, el progreso de la cuenta autenticada y la disponibilidad estructural de cada nivel. No inicia ni cierra intentos, no reserva vidas, no entrega recompensas y no sustituye la vista previa `GET /levels/{levelId}`.

## Permiso

- `Authorization: Bearer` de jugador, `PlayerAuthGuard`; la cuenta sale de `VerifiedPlayer`, nunca del cliente. Token administrativo, cookie, credencial ausente, inválida o vencida, sesión revocada o cuenta en cancelación: 401 con `WWW-Authenticate: Bearer`.
- Política `AUTHENTICATED_OWNER`: una sanción, restricción o aceptación pendiente no impide consultar el camino propio. No se exige paquete legal vigente, capacidad `PLAY` o `PURCHASE`, ni confirmación reciente. No se usa contexto administrativo ni bloqueos de escritura.

## Cálculo completo antes de paginar

1. `PlayerLearningPathReader.findForPlayer(tx, cuenta)` lee todo el recorrido ordenado y el progreso de la cuenta (capacidad pública de contenido; no hay otra copia de su SQL).
2. `buildLearningPath` se aplica al conjunto completo.
3. El ancla del cursor se resuelve en el resultado visible completo.
4. Se corta una página de unidades completas y se produce el cursor siguiente.

No se pagina en SQL ni se vuelve a ejecutar la regla por página: el primer nivel de una página depende del último de la anterior, y una regla aplicada por página reiniciaría los prerrequisitos. `limit` cuenta unidades, nunca niveles; no se cortan niveles de una unidad.

## Semántica de disponibilidad

Es la regla existente de `learning-path.ts`, sin cambios:

- Unidades y niveles en borrador no aparecen; una unidad sin niveles visibles tampoco.
- Los deshabilitados se conservan y no se saltan: un nivel deshabilitado no completado bloquea al siguiente. El progreso completado se conserva aunque se deshabilite el contenido.
- Una unidad deshabilitada no se ofrece para iniciar.
- Un nivel final necesita carta publicada.
- Motivo único, en este orden: `UNIDAD_DESHABILITADA`, `DESHABILITADO`, `PRERREQUISITO`, `CARTA_NO_DISPONIBLE`.

`disponible` es disponibilidad estructural. No considera saldo, vidas, sanciones, intentos activos ni aceptaciones; esa elegibilidad completa se resuelve en la vista previa y el inicio de intento, que son otro bloque. Por eso `motivoNoDisponible` solo declara las cuatro razones anteriores.

## Instantánea

Una sola `TransactionRunner.read` (`REPEATABLE READ READ ONLY`) por solicitud. Dentro de su callback se lee el reloj del servidor, se revalida sesión y cuenta (`isOwnedActive`) y solo entonces se lee el camino; ambas lecturas comparten conexión e instantánea. Cero escrituras: no se actualiza actividad de sesión, intentos, reservas, economía, aprobaciones, aceptaciones ni auditoría.

La garantía es la de una solicitud. No se serializan revocaciones posteriores ni se congela la navegación entre páginas: si el catálogo cambia entre solicitudes se usa el orden y la visibilidad vigentes de la nueva instantánea, y no hay almacenamiento de instantáneas.

## Entrada, respuesta y cursor

Solo `cursor` y `limit`, una vez cada uno y como cadenas simples, sin cuerpo; lo demás es 400 `INVALID_REQUEST`. `limit` de 1 a 100 (defecto 20); fuera de regla, 422 `VALIDATION_FAILED`. Respuesta exacta `{ items, nextCursor }` con `UnitSummary` y `LevelSummary` del contrato; la proyección copia campo por campo y no expone propiedades internas, revisiones, instrucciones, actividades ni datos de otros jugadores. Sin más resultados `nextCursor` es `null`; sin catálogo visible `items` es `[]`.

Cursor `<carga>.<firma>` en base64url, máximo 512 caracteres. La carga es solo `{ v: 1, t: unidadId }` (la última unidad entregada). La firma es HMAC-SHA256 con dominio exclusivo `criterika:learning-path-cursor:v1` y el secreto `idempotencyHmac` ya configurado, sobre la carga y la cuenta (que no viaja en el cursor); `limit` no forma parte de la firma. Firma alterada (comparación en tiempo constante), otra cuenta, estructura con campos distintos de `t` y `v`, versión o UUID inválidos: 400 `INVALID_CURSOR`. Un ancla que ya no está en el resultado visible (unidad vuelta a borrador o sin niveles visibles) es también `INVALID_CURSOR`.

## Invariantes

Órdenes de unidad o de nivel duplicados (resultado inconsistente de la regla), niveles o unidades que no pueden representarse en el contrato (nombre o descripción vacíos o por encima del límite, un nivel publicado sin nombre publicado, más de 100 niveles) son `PersistenceInvariantError`: 500 sanitizado, nunca `INVALID_CURSOR`. No se reparan, reordenan ni truncan. Los límites de texto del contrato (120 y 2000) se miden en puntos de código, no en unidades UTF-16: un nombre válido de 120 caracteres suplementarios se conserva completo. No se usan bytes, normalización ni grafemas.

## HTTP

- `Cache-Control: no-store` y `X-Request-Id` siempre; errores en `application/problem+json`. El cuerpo se escribe con `end()`: sin ETag ni 304 ante `If-None-Match`.
- Sin `Idempotency-Key`.
- Límite de 60 solicitudes por minuto por dirección para la operación `learning_path`, antes de autenticar; al rechazar no se consulta sesión ni contenido (429 `RATE_LIMITED` con `Retry-After`). El contador es local al proceso: vale para una sola instancia; no se implementó un almacén distribuido.

## Archivos compartidos tocados

`registration-http.controller.ts` (operación `learning_path`), `registration-rate-limiter.ts` (60 por minuto), `registration-http.module.ts` (controlador, cursor, servicio y `PlayerLearningPathModule`, junto a lo de colección ya integrado) y `test/app.e2e-spec.ts` (prueba de composición del camino junto a la de colección). No se tocaron economía, el servicio de progreso, la PR #81 ni `game-content.repository.ts`.

## Validación local

```bash
npm run build && npx tsc --noEmit && npm run lint
npx vitest run src/modules/content
npx vitest run --config vitest.config.e2e.ts test/player-learning-path.e2e-spec.ts test/app.e2e-spec.ts
# PostgreSQL local desechable (criterika_prueba_*), roles de aplicación y operador separados:
npx vitest run --config ./vitest.config.persistence.ts database/tests/camino-aprendizaje-http
PLAYER_LEARNING_PATH_HTTP_TEST=1 npx vitest run --config vitest.config.e2e.ts test/player-learning-path-postgres.e2e-spec.ts
```

Los datos de persistencia que no existen en el fixture (unidad sin niveles visibles, unidad final, aprobaciones del segundo jugador) se siembran con las relaciones de origen omitidas (`session_replication_role=replica`), porque la consulta solo lee unidades, niveles, revisiones y aprobaciones.
