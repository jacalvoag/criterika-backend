# Proyecciones de economía y progreso

Entrega de Rafael sobre develop. Rama `docs/rafael-reglas-puras`. Describe las funciones puras que calculan la economía efectiva, el progreso y los movimientos de gemas a partir de hechos persistidos. Este bloque no habilita rutas ni toca persistencia.

Ninguna función lee el reloj: el instante del servidor llega como parámetro (`now` o `at`). Tampoco escriben; consultar la economía nunca guarda vidas ni racha.

## calculateLives

`calculateLives(state, now)` en `src/modules/economy/lives.ts`.

- Entrada: `LivesState` (`totales`, `reservadas`, `proximaRegeneracionEn`). `totales` y `proximaRegeneracionEn` vienen de `PlayerStateRow` (`vidasTotales`, `proximaRegeneracionEn`) de `GameEconomyRepository`; `reservadas` es 1 si hay un intento `EN_CURSO`, según `PostgresEconomyReadRepository.getOwned` o `lockPurchase` en compras.
- Salida: `EffectiveLives`, el mismo estado más `disponibles = totales - reservadas`.

Regenera una vida cuando `proximaRegeneracionEn <= now`, más una por cada 60 minutos completos (`REGENERATION_INTERVAL_MS`) desde ese instante. Se detiene en `MAX_LIVES = 5`, deja el reloj en `null` y descarta el tiempo sobrante. La vida reservada cuenta dentro de las cinco y reservar no arranca el reloj.

No rechaza nada. El caso de menos de cinco vidas sin reloj lo impide la restricción `ck_estados_jugador_regeneracion` de la base.

## currentStreak

`currentStreak(racha, now)` en `src/modules/economy/streak.ts`.

- Entrada: `StreakState` (`dias`, `ultimaFechaLocalAprobada`, `zonaHoraria`), tomado de `PlayerStateRow` (`rachaContadorHito`, `rachaUltimoDia`, `rachaZona`).
- Salida: `StreakResult`, `{ ok: true, racha }` o `{ ok: false, reason: 'INVALID_TIME_ZONE' }`.

Calcula el "hoy" local en la zona guardada, que es la del último día acreditado. Si ese día es el mismo o el siguiente a `ultimaFechaLocalAprobada`, muestra `dias` tal como está. Si hay un salto mayor, muestra `dias: 0` y conserva la fecha y la zona. Sin aprobaciones previas también muestra 0. Rechaza con `INVALID_TIME_ZONE` una zona que `Intl` no acepta o un desplazamiento UTC (`+01:00`), que no es identificador IANA.

La regla sigue al [modelo conceptual](../database/criterika_modelo_conceptual_v1.md#racha) (sección Racha, línea ~202): la consulta muestra racha efectiva cero en cuanto se omite un día y el hito histórico permanece. El cálculo al aprobar es `calculateStreak` en el mismo archivo.

## projectEconomy

`projectEconomy({ state, reserved, at })` en `src/modules/economy/economy-projection.ts`.

- Entrada: `EconomyFacts`: `state` es el `PlayerStateRow` y `reserved` la reserva, ambos de `getOwned`; `at` es el instante del servidor que aporta `PlayerEconomyService`.
- Salida: `EconomyProjection`, `{ ok: true, economy: EconomyView }` con la forma del esquema `Economy` (gemas, XP, vidas de `calculateLives`, racha de `currentStreak` y `calculadaEn`).

Propaga `INVALID_TIME_ZONE` de `currentStreak`. `PlayerEconomyService.economyOf` lo convierte en `EconomyProjectionError`, que termina en 500.

## projectReceiptEconomy

`projectReceiptEconomy(facts)` en `src/modules/economy/economy-projection.ts` es el `ReceiptEconomyProjector` real que exige `src/modules/economy/repositories/purchase-state.ts`.

- Entrada: `PurchaseFacts`, que entrega `lockPurchase`. Los repositorios de compras de vidas y de evoluciones le pasan el estado ya actualizado con la compra.
- Salida: el `EconomyView` de `projectEconomy`, que se guarda como `economia` del recibo (`LifePurchase` y `EvolutionPurchase`).

Con una zona inválida lanza `Error('Zona de racha almacenada inválida.')` y la transacción de compra se revierte. Después, `receiptEconomy` compara el resultado con el estado confirmado y lanza `PersistenceInvariantError` si alguna llave o valor no coincide.

## summarizeProgress

`summarizeProgress(facts)` en `src/modules/economy/player-progress.ts`.

- Entrada: `ProgressFacts`. `path` es el camino completo que entrega `PlayerLearningPathReader.findForPlayer`, apoyado en `GameContentRepository.findLearningPath`. `aprobaciones`, `cartasObtenidas`, `evolucionesObtenidas` y `terminosDesbloqueados` vienen de `getOwned`.
- Salida: `ProgressResult`, `{ ok: true, progress: ProgressSummaryView }` con la forma de `ProgressSummary`.

`unidadesCompletadas` y `siguienteNivelId` salen de `buildLearningPath`, así que siguen sus mismas reglas de disponibilidad. `nivelesCompletados` cuenta cada nivel aprobado una vez, aunque hoy esté deshabilitado. Los conteos de colección se pasan tal como llegan. Rechaza `INCONSISTENT_PATH` cuando `buildLearningPath` falla.

## buildLearningPath

`buildLearningPath(units)` en `src/modules/content/learning-path.ts`.

- Entrada: `PathUnitInput[]` con sus `PathLevelInput`, incluido `completado` por jugador y `estadoCarta` de la unidad.
- Salida: `LearningPathResult`, `{ ok: true, items: UnitSummary[] }`.

Excluye unidades y niveles en `BORRADOR` y los ordena por `orden`. Un nivel no disponible lleva un solo `motivoNoDisponible`, en este orden: `UNIDAD_DESHABILITADA`, `DESHABILITADO`, `PRERREQUISITO`, `CARTA_NO_DISPONIBLE`. El prerrequisito es el nivel anterior en todo el camino, aunque esté en la unidad previa. Rechaza `DUPLICATE_UNIT_ORDER` y `DUPLICATE_LEVEL_ORDER` cuando dos elementos comparten posición; el borde HTTP los reporta como 500.

## describeGemMovement

`describeGemMovement(row)` en `src/modules/economy/gem-movements.ts`.

- Entrada: `StoredGemMovement`, una fila de `PostgresEconomyReadRepository.movementsOwned`.
- Salida: `GemMovementResult`, `{ ok: true, movement: GemMovementView }` con la forma de `GemMovement` y una `descripcion` pública fija por tipo.

Rechaza `UNKNOWN_TYPE` si `tipo` no es `RECOMPENSA_NIVEL`, `COMPRA_VIDAS`, `EVOLUCION` ni `AJUSTE_ADMIN`. La descripción nunca copia el motivo privado de una corrección administrativa. En el mismo archivo, `decodeMovementCursor` rechaza `INVALID_CURSOR` y `parsePageLimit` rechaza `INVALID_LIMIT` (por defecto 20, máximo 100).

## Decisiones fijadas por el equipo

- Racha vencida: `currentStreak` muestra `dias: 0` cuando se pierde la continuidad y conserva `ultimaFechaLocalAprobada`. Consultar no escribe.
- Siguiente nivel: el primero con `disponible && !completado` en el orden del camino, o `null` si no hay uno elegible. Nunca uno bloqueado.
- Contenido deshabilitado: un nivel deshabilitado y pendiente no se salta, así que bloquea a los siguientes con `PRERREQUISITO`. Uno deshabilitado pero ya completado conserva su progreso y no bloquea.
- Estado de jugador ausente: `getOwned` devuelve `null`, el servicio lo propaga y `PlayerEconomyController` lo trata como inconsistencia (500 `INTERNAL_ERROR`). No se fabrica un estado inicial.
- Precios y recompensas fijos del contrato v1: `NORMAL_LEVEL_REWARD` (150 gemas y 100 XP) y `FINAL_LEVEL_REWARD` (300 gemas y 250 XP) en `level-reward.ts`; `LIFE_PACKAGES` (1, 3 y 5 vidas por 100, 150 y 250 gemas) y `EVOLUTION_COSTS` (150, 350 y 500 gemas) en `purchases.ts`.
- Movimientos de gemas: los textos públicos por tipo de #56 son válidos.

## Integración

Los servicios de José leen los hechos en un solo snapshot `TransactionRunner.read` (o dentro de la transacción de compra), pasan el instante del servidor y entregan el resultado tal cual. Las funciones no consultan ni escriben.
