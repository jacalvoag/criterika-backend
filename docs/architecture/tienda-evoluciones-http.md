# Compra de evoluciones por HTTP

Bloque R2 (backend) de Rafael, rama `feat/rafael-evoluciones-http`. Completa la capa HTTP sobre la persistencia de José (`persistencia-compras-evoluciones.md`). Sin migraciones.

## Rutas

| Método | Ruta | Respuesta |
| --- | --- | --- |
| POST | `/api/v1/collection/cards/{cardId}/evolutions` | 201 `EvolutionPurchase`, `Idempotency-Replayed` |
| GET | `/api/v1/me/evolution-purchases/{purchaseId}` | 200 `EvolutionPurchase` del propietario |

Ambas llevan `X-Request-Id` y `Cache-Control: no-store`, sin ETag. Los errores son `application/problem+json` con los textos de `components.responses`; todo 401 lleva `WWW-Authenticate: Bearer`.

## Piezas

- `src/modules/economy/evolution-shop.service.ts`: servicio de aplicación.
- `src/modules/economy/evolution-shop.controller.ts`: validación de entrada y respuestas.
- `src/modules/economy/player-shop.module.ts`: composición junto a la tienda de vidas. Reutiliza `IdempotencyStore`, `PlayerAcceptanceAccessService`, `PlayerAccountAccessService`, la política de sesiones y el limitador.

Precios, elegibilidad, cargo, movimiento y snapshot vienen de `PostgresEvolutionPurchaseRepository` y `validateEvolutionPurchase`. El servicio y el controlador no repiten precios ni reglas, y no hay un segundo saldo ni otro libro.

## Flujo de la compra

Todo ocurre en una sola transacción del jugador:

1. `lockOwned` bloquea la sesión. Una revocación espera a que la compra termine.
2. Se reclama la clave. El cuerpo con hash es `{ cartaId, etapa }` y la ruta es la plantilla, así que la misma clave con otra carta u otra etapa da `IDEMPOTENCY_KEY_REUSED`.
3. Se comprueba la sesión. Un replay solo necesita la sesión activa y devuelve el recibo original.
4. Se autoriza la cuenta para `PURCHASE`, luego la aceptación legal con bloqueo de documentos vigentes y, con un instante nuevo, otra vez la sesión y la cuenta.
5. `purchaseOwned` mantiene su orden de bloqueos (cuenta, estado, carta y etapas, posesión) y escribe cargo, adquisición, movimiento y recibo.
6. Con otro instante nuevo se autorizan otra vez la sesión y la cuenta, y luego se confirma la clave con el recibo.

Cualquier rechazo lanza una excepción dentro de la transacción: no quedan cargo, adquisición, movimiento ni clave. El ID del recibo lo genera el servidor, así que `existing` o `receipt_conflict` del repositorio se tratan como una invariante rota (500).

## Errores

| Situación | Código |
| --- | --- |
| Etapa ya adquirida | 409 `EVOLUTION_ALREADY_OWNED` |
| Etapa no consecutiva | 409 `EVOLUTION_ORDER_REQUIRED` |
| Saldo insuficiente | 409 `INSUFFICIENT_GEMS` |
| Etapa deshabilitada o carta no publicada | 409 `STATE_CONFLICT` |
| Carta visible pero no obtenida | 409 `STATE_CONFLICT` |
| Carta inexistente o no visible para el jugador | 404 `RESOURCE_NOT_FOUND` |
| Clave reutilizada con otro cuerpo, en curso o vencida | 409 `IDEMPOTENCY_KEY_REUSED`, `REQUEST_IN_PROGRESS` (con `Retry-After: 1`) o `STATE_CONFLICT` |
| Sanción o restricción, aceptación pendiente | 403 `ACCOUNT_RESTRICTED`, `ACCEPTANCE_REQUIRED` |
| Sesión vencida o revocada | 401 `AUTHENTICATION_REQUIRED` |
| Sin `Idempotency-Key`, cuerpo o parámetro mal formado | 400 `IDEMPOTENCY_KEY_REQUIRED` o `INVALID_REQUEST` |
| `etapa` entera fuera de 1..3 | 422 `VALIDATION_FAILED` |
| Configuración legal ausente | 503 `LEGAL_CONFIGURATION_MISSING` |

El contrato no da código propio a "carta no obtenida" ni a "etapa deshabilitada". Ambos usan el 409 genérico. Solo una carta que el jugador no puede ver responde 404, igual que `GET /collection/cards/{cardId}`.

## Límites

Mismo limitador por dirección que la tienda de vidas, evaluado antes de autenticar. La compra gasta gemas y comparte el límite menor (`LIFE_PURCHASE_LIMIT_PER_IP`, 20 por minuto). El recibo usa el general (60 por minuto).

## Pruebas

- `evolution-shop.service.spec.ts` y `evolution-shop.controller.spec.ts`: orden de pasos, replay, reclamaciones, revalidación tras las esperas, mapeo de rechazos, entradas, cabeceras y 429.
- `database/tests/tienda-evoluciones-http.integration.ts`: con PostgreSQL real, cubre la compra y el comprobante propio, la lectura ajena, el reintento, la clave con otro cuerpo, las solicitudes simultáneas con la misma clave y con claves distintas, el saldo insuficiente y la etapa no elegible sin escrituras, y la sesión vencida o la sanción durante una espera real del bloqueo de estado, con rollback completo.
- `test/evolution-shop-postgres.e2e-spec.ts`: HTTP real con `AppModule`, activada con `EVOLUTION_SHOP_HTTP_TEST=1` y el entorno de `.env.test.local`.
