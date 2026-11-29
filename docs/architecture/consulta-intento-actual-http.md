# Consulta del intento actual

`GET /api/v1/me/attempts/current` consulta en una instantánea de solo lectura la sesión y el intento activo del jugador autenticado. Devuelve `intento: null` si no existe un intento vigente o si ya alcanzó el límite de comunicación; no renueva el heartbeat ni liquida el vencimiento. Para liquidarlo se requiere el comando correspondiente o un monitor independiente.

La respuesta incluye el orden de actividades pendientes, la ejecución actual y la recompensa prevista, sin exponer contenido privado ni soluciones. Una sesión inválida recibe 401. Un estado de persistencia inconsistente se trata como error interno y no se repara durante la lectura.

La consulta no inicia intentos ni implementa envío de respuestas, abandono, recompensas o un monitor de vencimientos. La disponibilidad de esas operaciones se debe verificar por separado.
