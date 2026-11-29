# Consulta del intento actual

`GET /api/v1/me/attempts/current` consulta en una instantánea de solo lectura la sesión y el intento activo del jugador autenticado. Devuelve `intento: null` si no existe un intento vigente o si ya alcanzó el límite de comunicación; no renueva el heartbeat ni liquida el vencimiento. Para liquidarlo se requiere el comando correspondiente o un monitor independiente.

La respuesta incluye el orden de actividades pendientes, la ejecución actual y la recompensa prevista, sin exponer contenido privado ni soluciones. Una sesión inválida recibe 401. Un estado de persistencia inconsistente se trata como error interno y no se repara durante la lectura.

El orden de `pendientesIds` incluye la actividad en curso, como en el ejemplo OpenAPI de inicio. Su ejecución se identifica por separado en `ejecucionActualId`.

Inicio y abandono usan la clave de idempotencia y confirman la respuesta en la misma transacción que sus efectos. Las respuestas de juego conservan su resultado en el registro de interacciones. El servidor proyecta el tablero sin soluciones, evalúa la respuesta, avanza la cola y registra el cierre. La primera aprobación acredita la recompensa una vez. Las siguientes solo cuentan para la racha.

El monitor revisa lotes de intentos vencidos cada 15 segundos en la API. Revalida el vencimiento bajo los mismos bloqueos de cuenta, economía e intento que los comandos. Usa el plazo original para calcular el consumo y omite cuentas ocupadas por otra transacción para volver a revisarlas más tarde.
