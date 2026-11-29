# Comunicación de un intento

`POST /api/v1/attempts/{attemptId}/heartbeats` comprueba la sesión y titularidad
del jugador y renueva la comunicación de un intento vigente. Una señal recibida
en o después del plazo de 60 segundos cierra el intento por `TIMEOUT` en el
instante del vencimiento, consume la vida reservada y calcula la regeneración
posterior. Consultar de nuevo un intento terminado devuelve su estado sin otro
consumo. No recibe cuerpo, parámetros de consulta ni datos del jugador.

El servicio bloquea cuenta y sesión, estado de vidas e intento propio en ese
orden, toma la hora tras los bloqueos y revalida la sesión y la capacidad
`ONGOING_ATTEMPT`. El cierre, la ejecución activa y la liquidación de la vida
quedan dentro de una sola transacción; cualquier error técnico revierte todo.
La operación no necesita clave de idempotencia: la transición protegida por el
bloqueo y la condición `EN_CURSO` impiden liquidar dos veces.

Responde con `Cache-Control: no-store`, `X-Request-Id`, errores sanitizados y
un límite de 60 solicitudes por IP por minuto antes de la autenticación. El
limitador es local a un proceso; no soporta una topología de varias instancias.
La señal solo resuelve el vencimiento cuando llega una solicitud; un monitor
de intentos abandonados sigue siendo trabajo separado.

La prueba `database/tests/attempt-heartbeat.integration.ts` usa exclusivamente
una base local desechable `criterika_prueba_*`, con las URL y roles explicados
en `flujo-jugable-persistencia.md`. Reinicia sus tablas y no debe apuntar a un
entorno compartido. Comprueba con dos conexiones que señales simultáneas no
consuman dos vidas.
