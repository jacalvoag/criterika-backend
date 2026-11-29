# Retención integral

El proceso separado de mantenimiento usa su propio login. Un bloqueo consultivo de sesión excluye otros trabajadores durante todo el ciclo, incluidas las llamadas externas, sin mantener una transacción SQL abierta. El pool necesita dos conexiones. Las escrituras de retención toman primero la puerta transaccional global; después bloquean filas con lotes acotados y `SKIP LOCKED`. Los candidatos omitidos siguen contando como pendientes.

Las IP se suprimen a los treinta días, conservando la evidencia legal. Auditoría utiliza su `expira_en`. Desafíos ARCO usados o vencidos se retiran después de una hora. Los adjuntos se programan al vencer su retención o a los treinta días del cierre; todas sus referencias deben ser elegibles. Un bloqueo de cuenta, recurso o expediente impide la supresión hasta su vencimiento o levantamiento administrativo motivado. Se requiere sesión administrativa con confirmación de identidad de los últimos cinco minutos. Los bloqueos no se renuevan silenciosamente y su máximo técnico es de 180 días.

La reserva de borrado precede a S3. Impide nuevas referencias y bloqueos tardíos sobre un objeto que puede estar desapareciendo. Una caída deja una reserva recuperable después de cinco minutos; una respuesta perdida se reconcilia repitiendo el borrado. La confirmación exige el nonce de la reserva actual. Solo entonces se limpian clave, hash y metadatos; los adjuntos se eliminan después del binario. No se declara éxito por un delete marker.

El adaptador invoca AWS CLI sin shell, con rol de instancia en producción. Recorre versiones y marcadores paginados, filtra la clave exacta, borra en lotes y comprueba ausencia. Rechaza claves fuera del prefijo y respuestas parciales. El endpoint alternativo solo se permite en loopback fuera de producción. Configuración: `AWS_REGION`, `PRIVACY_S3_BUCKET`, `PRIVACY_S3_PREFIX` (predeterminado `privacy/`), `AWS_CLI_BIN` opcional. Sin almacenamiento configurado el resultado conserva ADJUNTOS sin cobertura. El bucket de datos debe estar separado del bucket de releases.

`IntegralRetentionService` agrega los resultados de todas las categorías y del almacenamiento. Un fallo produce ERROR; un bloqueo, lote parcial o adaptador ausente produce PENDIENTE. La retención de controles depende de la evidencia de copias y del registro externo del bloque de restauración, nunca solo de que haya pasado una fecha SQL.

Pruebas: PostgreSQL 18.6 desechable, permisos separados; versiones y marcadores contra S3 compatible local. Estas pruebas no certifican IAM, configuración ni objetos de AWS real.
