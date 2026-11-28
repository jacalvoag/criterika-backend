# Reglas puras de minijuegos

Entrega de Rafael sobre develop. Rama `docs/rafael-reglas-puras`. Describe las funciones de `src/modules/minigames` que evalúan una acción del jugador y deciden el resultado de una ejecución. Este bloque no habilita rutas ni toca persistencia.

Todas las funciones son puras: reciben el estado autorizado como parámetro, no leen el reloj ni la base y no modifican lo que reciben. Las evaluaciones devuelven `EvaluationResult<Feedback, Reason>` (`evaluation-result.ts`): `{ ok: true, feedback }` o `{ ok: false, reason }`. Las decisiones de ejecución devuelven `{ ok: true, resultadoEjecucion }` o `{ ok: false, reason }`, con `resultadoEjecucion` tomado de `GameActionResult` (`EN_CURSO`, `SUPERADA`, `FALLIDA`).

Un `reason` de evaluación es una acción imposible que `submitGameAnswer` rechaza sin contar error; el borde HTTP lo traduce a su error de validación. Una evaluación aceptada con `correcta: false` sí es un error y el servicio lo suma a `errores`. Los `reason` de las decisiones de ejecución indican datos imposibles en el estado recibido; no son errores del jugador.

## Preguntas

- Evaluación: `evaluateQuestion(definition, answer)` en `question-evaluation.ts`.
- Entrada: `QuestionDefinition` (`id`, `enunciado`, `opciones`, `opcionCorrectaId`, `explicacion`, `pista`), reflejo de `AdminQuestion`, y `QuestionAnswer` del jugador.
- Salida: `QuestionFeedback` con `correcta`, `preguntaId`, `opcionCorrectaId` y `explicacion`. La corrección sale solo de la definición.
- Rechazos (`QuestionRejectionReason`): `EMPTY_ANSWER` si `preguntaId` u `opcionId` están vacíos, `QUESTION_MISMATCH` si la pregunta no es la de la definición y `OPTION_NOT_FOUND` si la opción no pertenece a ella. Ninguno cuenta como error.

Resultado: `decideQuestionExecution({ aciertos, totalPreguntas }, porcentajeMinimo)` en `question-execution-outcome.ts`, con `DEFAULT_QUESTION_PASS_PERCENTAGE = 80`. Se llama cuando ya se respondieron todas las preguntas, porque el contrato no permite saltarlas. Devuelve `SUPERADA` si `aciertos * 100 >= porcentajeMinimo * totalPreguntas`; si no, `FALLIDA`. La comparación en enteros evita redondear a favor del jugador. Rechaza `INVALID_QUESTION_COUNT` (fuera de 1 a 30), `INVALID_CORRECT_COUNT` (negativo o mayor que el total) e `INVALID_PASS_PERCENTAGE` (fuera de 1 a 100).

## Relacionar

- Evaluación: `evaluateMatch(definition, answer, progress)` en `match-evaluation.ts`.
- Entrada: `MatchDefinition` con `parejas` (`izquierdaId`, `derechaId`), `MatchAnswer` y `MatchProgress.asociacionesResueltas`. El mapa de parejas nunca llega al cliente.
- Salida: `MatchFeedback` con `correcta`, `izquierdaId` y `derechaId`.
- Rechazos (`MatchRejectionReason`): `ITEM_NOT_FOUND` si algún id no existe en su columna e `ITEM_ALREADY_RESOLVED` si cualquiera de los dos ya forma parte de una asociación resuelta. Ninguno cuenta como error.

Resultado: `decideMatchExecution({ errores, asociacionesResueltas, totalParejas }, erroresPermitidos)` en `match-execution-outcome.ts`, con `DEFAULT_MATCH_ALLOWED_ERRORS = 3`. `FALLIDA` cuando `errores > erroresPermitidos`; `SUPERADA` cuando todas las parejas están resueltas; si no, `EN_CURSO`. Llegar al límite todavía se permite. Rechaza `INVALID_PAIR_COUNT` (fuera de 2 a 12), `INVALID_RESOLVED_COUNT`, `INVALID_ERROR_COUNT` e `INVALID_ALLOWED_ERRORS` (fuera de 1 a 20).

## Memorama

- Evaluación: `evaluateMemory(definition, answer, progress)` en `memory-evaluation.ts`.
- Entrada: `MemoryDefinition` con `tarjetas` (`id`, `parejaId`), `MemoryAnswer.tarjetasIds` y `MemoryProgress.parejasResueltas`.
- Salida: `MemoryFeedback` con `correcta` (las dos tarjetas comparten `parejaId`) y `tarjetasIds`.
- Rechazos (`MemoryRejectionReason`): `INVALID_SELECTION` si no son exactamente dos ids distintos, `CARD_NOT_FOUND` si alguno no está en el tablero y `CARD_ALREADY_RESOLVED` si alguno ya está en una pareja resuelta. Ninguno cuenta como error.

Resultado: `decideMemoryExecution({ errores, parejasResueltas, totalParejas }, erroresPorPareja)` en `memory-execution-outcome.ts`, con `DEFAULT_MEMORY_ERRORS_PER_PAIR = 2`. El límite es `erroresPorPareja * totalParejas`, que coincide con `MemoryExecution.erroresPermitidos` (máximo 60). `FALLIDA` al rebasarlo; `SUPERADA` con todas las parejas resueltas; si no, `EN_CURSO`. Rechaza `INVALID_PAIR_COUNT` (fuera de 2 a 12), `INVALID_RESOLVED_COUNT`, `INVALID_ERROR_COUNT` e `INVALID_ERRORS_PER_PAIR` (fuera de 1 a 5).

## Sopa de letras

- Evaluación: `evaluateWordSearch(definition, answer, progress)` en `word-search-evaluation.ts`.
- Entrada: `WordSearchDefinition` con la `cuadricula` aprobada y las `palabras` (`id`, `texto`), `WordSearchAnswer` (`inicio`, `fin`) y `WordSearchProgress.encontradasIds`.
- Salida: `WordSearchFeedback` con `correcta` y `palabraId` (`null` si la selección no forma una palabra nueva). Las letras se leen en ambos sentidos y se comparan con `normalizeWordText(word.texto)`.
- Rechazos (`WordSearchRejectionReason`): `INVALID_SELECTION` para coordenadas fuera del tablero, una sola casilla o una diagonal, y `WORD_ALREADY_FOUND` si la selección solo coincide con palabras ya encontradas. Ninguno cuenta como error; una selección válida que no forma palabra regresa `correcta: false`.

Resultado: `decideWordSearchExecution({ encontradas, totalPalabras })` en `word-search-execution-outcome.ts`. `WordSearchCriteria` no tiene límite de errores, así que solo devuelve `SUPERADA` al encontrar todas las palabras o `EN_CURSO`; nunca `FALLIDA`. Termina de otra forma solo por abandono o vencimiento, que resuelve gameplay. Rechaza `INVALID_WORD_COUNT` (fuera de 1 a 20) e `INVALID_FOUND_COUNT`.

## Crucigrama

- Evaluación: `evaluateCrossword(definition, answer)` en `crossword-evaluation.ts`.
- Entrada: `CrosswordDefinition` con `palabras` (`id`, `texto`) y `CrosswordAnswer.respuestas`, una entrada por pista.
- Salida: `CrosswordFeedback` con `correcta` y `palabrasIncorrectasIds`, sin revelar soluciones. Una entrada vacía después de normalizar cuenta como incorrecta.
- Rechazos (`CrosswordRejectionReason`): `DUPLICATE_ENTRY` si una pista se repite, `WORD_NOT_FOUND` si una entrada no corresponde a ninguna pista y `MISSING_ENTRY` si falta alguna. Ninguno cuenta como error.

Resultado: `decideCrosswordExecution({ comprobacionesIncorrectas, ultimaComprobacionCorrecta }, comprobacionesIncorrectasPermitidas)` en `crossword-execution-outcome.ts`, con `DEFAULT_CROSSWORD_INCORRECT_CHECKS = 3`. Una comprobación suma como máximo un error, así que el servicio cuenta comprobaciones, no palabras. `FALLIDA` al rebasar el límite; `SUPERADA` si la última comprobación fue correcta sin haberlo rebasado; si no, `EN_CURSO`. Rechaza `INVALID_ALLOWED_CHECKS` (fuera de 1 a 10) e `INVALID_INCORRECT_CHECK_COUNT` (negativo o mayor que el límite más uno).

## Normalización de texto

`normalizeWordText(text)` en `word-normalization.ts` prepara las respuestas del crucigrama, las palabras de la sopa y `BoardPlacement.textoNormalizado`. En orden: quita caracteres invisibles de formato (`\p{Cf}`), pasa a mayúsculas, descompone en NFD, recompone la Ñ, quita las marcas combinantes (tildes y diéresis) y elimina espacios y puntuación.

Los invisibles se quitan primero para que uno colocado entre la N y su tilde no convierta la Ñ en N. Dígitos y símbolos se conservan a propósito: quitarlos haría iguales palabras distintas, y el patrón de `textoNormalizado` los rechaza al generar el tablero.

## Generación de tableros

`generateWordSearchBoard(words, tablero, random)` en `word-search-generation.ts` y `generateCrosswordBoard(words, tablero, random)` en `crossword-generation.ts` devuelven `BoardGenerationResult`: `{ ok: true, board: GeneratedBoard }` o `{ ok: false, reason }`. `GeneratedBoard` es la parte pura de `BoardGeneration`; `id`, `actividadId`, `aprobada` y `generadaEn` los pone el servicio.

La aleatoriedad llega como `RandomSource` (`() => number` en [0, 1)), definido en `board-generation.types.ts`. Las funciones no usan `Math.random`; las pruebas usan un generador con semilla (mulberry32) para que cada tablero sea reproducible.

Límites compartidos en `board-words.ts`:

- `isValidBoardSize`: `filas` y `columnas` enteros de 2 a 20; si no, `INVALID_BOARD_SIZE`.
- `prepareBoardWords`: de 1 (sopa) o 2 (crucigrama) a 20 palabras, normalizadas con `normalizeWordText` y con el patrón `^[A-ZÑ]{2,20}$`.

`BOARD_NOT_GENERATABLE` corresponde al 422 de `generateActivityBoard`. Se devuelve cuando la lista o una palabra no cumplen los límites, o cuando la búsqueda con retroceso no encuentra disposición dentro de su presupuesto. En la sopa también se devuelve si una palabra es igual a otra, está contenida en otra o en su reverso, o si el relleno no logra que cada palabra aparezca una sola vez tras `MAX_LAYOUTS` intentos. En el crucigrama, cada palabra después de la primera debe cruzar otra en perpendicular con la misma letra, sin tocar otras letras y con las casillas anterior y posterior vacías (`#`).

## Integración

El servicio de José reconstruye el estado autorizado desde la base (definición fijada en el intento, progreso y contadores de la ejecución actual), llama a la evaluación y después a la decisión de ejecución, y persiste el resultado junto con el avance del intento. Las funciones no consultan ni escriben: no conocen intentos, vidas, idempotencia ni sanciones, que el servicio valida antes de llamarlas.
