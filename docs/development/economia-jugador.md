# Economía y progreso del jugador en local

Cómo arrancar y probar `GET /api/v1/me/economy`, `/me/progress` y `/me/gem-movements` contra una PostgreSQL local y desechable. No se usa RDS.

## Qué queda activo

`PlayerEconomyModule` está registrado en `AppModule`. Las tres rutas exigen un access token de jugador que verifica `PlayerAuthGuard` con la llave del firmante del registro. Una sanción no impide consultarlas; la sesión activa y la titularidad sí son obligatorias.

- Cada respuesta lleva `X-Request-Id` y `Cache-Control: no-store`. Los errores son `application/problem+json` con `requestId`.
- Sin token, con token vencido o con sesión revocada: 401 `AUTHENTICATION_REQUIRED`.
- Cursor mal formado, inexistente o de otro jugador: 400 `INVALID_CURSOR`. `limit` fuera de 1 a 100: 422 `VALIDATION_FAILED`.
- Jugador sin `estados_jugador`: 500 `INTERNAL_ERROR`, sin detalles.
- Más de 60 consultas por minuto, por dirección y por ruta: 429 `RATE_LIMITED` con `Retry-After`. El límite se evalúa antes de `PlayerAuthGuard`, así que también cuentan las solicitudes sin token o con token inválido.

El contrato declara el 429 sin cifras. El límite sigue el criterio documentado del registro (`src/modules/auth/README.md`): `@nestjs/throttler` en memoria, ventana de un minuto y 60 consultas como en documentos. Los contadores son del proceso, así que se admite **una sola instancia HTTP**.

## Preparar el entorno

1. Una base `criterika_prueba_*` en loopback con la migración `0001` aplicada, un login de aplicación miembro solo de `criterika_app` y un operador de pruebas separado. Seguir [la guía del juego](../architecture/flujo-jugable-persistencia.md#pruebas-reproducibles).
2. Un archivo de entorno de pruebas ignorado por Git, por ejemplo `.env.test.local`, con:
   - `NODE_ENV=test` y `DB_*` hacia esa base con el login de aplicación (`DB_TLS_MODE=disable-local`);
   - `PERSISTENCE_TEST_ADMIN_URL` (operador) y `PERSISTENCE_TEST_URL` (aplicación), hacia la misma base;
   - claves y JWT ficticios generados con `npm run registration:setup -- .env.test.local`, más `SMTP_URL`, `MAIL_FROM` y datos de privacidad ficticios.

Las suites no leen ese archivo por sí solas: hay que cargarlo en el proceso. No versionar el archivo ni las llaves.

## Datos de prueba

`test/player-economy-postgres.e2e-spec.ts` vacía las 53 tablas de `criterika`, restaura los estados de tareas y carga `database/fixtures/01_flujo_jugable.sql`:

- `00000000-0000-4000-8000-000000000011`: 450 gemas, 100 XP, un nivel aprobado y dos movimientos (300 y 150).
- `00000000-0000-4000-8000-000000000010`: sin movimientos.
- `00000000-0000-4000-8000-0000000000e1`: cuenta de jugador que la prueba crea sin `estados_jugador`, para el 500.

Las sesiones se emiten con `RegistrationPlayerSessionsService` de la propia app, firmadas con la llave de prueba, y pasan por el guard real. La sesión revocada se obtiene con `POST /api/v1/auth/logout`.

## Comandos

En PowerShell, desde la raíz. Las variables quedan en esa ventana; ciérrala al terminar:

```powershell
Get-Content .env.test.local | Where-Object { $_ -match '^[A-Z][A-Z0-9_]*=' } | ForEach-Object { $k, $v = $_ -split '=', 2; if ($v -match '^"(.*)"$') { $v = $Matches[1] }; Set-Item "env:$k" $v }
$env:PLAYER_ECONOMY_HTTP_TEST = '1'
$env:LIFE_SHOP_HTTP_TEST = '1'
npx vitest run --config ./vitest.config.e2e.ts test/player-economy-postgres.e2e-spec.ts
npx vitest run --config ./vitest.config.e2e.ts test/life-shop-postgres.e2e-spec.ts
npm run test:persistence
```

En Git Bash:

```bash
( set -a; . ./.env.test.local; set +a
  PLAYER_ECONOMY_HTTP_TEST=1 npx vitest run --config ./vitest.config.e2e.ts test/player-economy-postgres.e2e-spec.ts
  LIFE_SHOP_HTTP_TEST=1 npx vitest run --config ./vitest.config.e2e.ts test/life-shop-postgres.e2e-spec.ts
  npm run test:persistence )
```

Sin base real: `npm test` y `npm run test:e2e`. `test/player-economy-composition.e2e-spec.ts` comprueba que el módulo compone con la infraestructura del registro sustituida y sin variables de registro.

Para arrancar la app con esa base, cargar el mismo entorno y ejecutar `npm run start:dev`.

## Tienda de vidas

`PlayerShopModule` activa `GET /api/v1/shop/life-packages`, `POST /api/v1/me/life-purchases` y `GET /api/v1/me/life-purchases/{purchaseId}`.

- Paquetes fijos de v1: `VIDA_1`, `VIDAS_3` y `VIDAS_5` por 100, 150 y 250 gemas. Cada paquete trae `disponible` y `motivosBloqueo` (saldo, límite de vidas, sanción, aceptación pendiente, privacidad), junto con la economía actual.
- La compra exige `Idempotency-Key` (UUID) y el cuerpo `{"paqueteId": "..."}`. En una transacción bloquea la cuenta y la sesión, reclama la clave, revalida la sesión con el reloj del servidor, comprueba la cuenta (`ACCOUNT_RESTRICTED`) y la aceptación vigente (`ACCEPTANCE_REQUIRED`) y compra. El descuento, las vidas, el movimiento, el recibo y la clave se confirman juntos.
- Todo o nada: `INSUFFICIENT_GEMS` o `LIFE_CAP_EXCEEDED` (la vida reservada cuenta para el máximo de cinco) no dejan cobro, vidas, movimiento ni clave.
- La misma clave con el mismo cuerpo devuelve el recibo original con `Idempotency-Replayed: true`. Con otro cuerpo: 409 `IDEMPOTENCY_KEY_REUSED`. Vencida: 409 `STATE_CONFLICT`, como en el perfil.
- El recibo es del titular: uno ajeno o inexistente responde 404 `RESOURCE_NOT_FOUND`. Devuelve la economía capturada al confirmar, no la actual.
- Mismo límite por dirección y ruta que el resto de economía, antes de `PlayerAuthGuard`.

`test/life-shop-postgres.e2e-spec.ts` (`LIFE_SHOP_HTTP_TEST=1`) vacía la base igual que la prueba de economía y carga `01_flujo_jugable.sql`. Además publica términos y aviso ficticios que exigen aceptación, registra la aceptación de los jugadores 10 y 11 y crea `00000000-0000-4000-8000-0000000000e2` con una sanción temporal. El jugador 12 queda sin aceptación. Cada caso fija gemas y vidas antes de comprar y comprueba en la base que el cobro, las vidas, los movimientos y las claves no se dupliquen. El caso de rollback crea un trigger temporal que hace fallar el movimiento y lo borra al terminar.

Para probar a mano con la app levantada:

1. Obtener un access token de jugador real (registro o login) y aceptar los documentos vigentes.
2. `GET /api/v1/shop/life-packages` con `Authorization: Bearer <token>`.
3. `POST /api/v1/me/life-purchases` con `Idempotency-Key: <uuid nuevo>` y `{"paqueteId":"VIDA_1"}`; repetir con la misma clave para ver el replay.
4. `GET /api/v1/me/life-purchases/<id del recibo>`.

## Límites

- La prueba HTTP es destructiva: solo contra una base `criterika_prueba_*` local. Rechaza otro host o un nombre distinto de `DB_NAME`.
- `test/registration-postgres.e2e-spec.ts` necesita los documentos legales que deja `npm run test:persistence`. Correr las pruebas de economía y de la tienda antes de la suite de persistencia, no después, ni en paralelo con la del registro.
- Si `openssl` no encuentra su configuración en Windows (por ejemplo, porque `OPENSSL_CONF` apunta a un archivo inexistente), la prueba SMTP de `test:persistence` falla. Indicar otro `openssl.cnf` solo en el proceso de prueba.
- No se probó RDS, AWS ni un despliegue con más de una instancia.
