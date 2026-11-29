# Copias y restauración con privacidad

El registro de exclusiones está fuera de SQL y sus respaldos, en un bucket exclusivo privado, cifrado y sin versionado. Un único documento completo firmado con HMAC independiente evita asumir que una lista parcial es el registro entero. Las escrituras usan If-Match/If-None-Match y reintentos acotados desde la versión más reciente; los controles conservan fechas originales. El rol no puede borrar el objeto ni habilitar versionado; la política niega escrituras sin precondición.

La inicialización es explícita, condicionada a la instancia original y a ausencia de eliminaciones previas. Un registro perdido no se recrea vacío. El lector verifica firma, instalación, estructura, unicidad, revisión y frescura. No se llama anónimos a sus UUID. El trabajador actualiza el registro; si queda obsoleto, la API de producción falla cerrada.

El inventario comprueba la instancia/cuenta, PITR, retención automática, instantáneas manuales, permisos compartidos, exportaciones S3 y copias operativas del directorio privado. No usa la fecha de una exportación reciente para rejuvenecer el snapshot original. Objetos/copias no atribuibles impiden acreditar ausencia. La aplicación destructiva es explícita; solicitar la eliminación asíncrona de un snapshot no acredita que haya desaparecido. La autorización de borrado requiere la etiqueta del proyecto.

Después de sesenta días desde la purga original, un control solo se retira cuando un inventario reciente y completo confirma que ninguna copia conservada puede contener esos datos. Primero se retira del registro externo y se avanza su watermark; después se elimina SQL y el trabajo técnico terminado. Una copia anterior al watermark se rechaza. Un fallo entre fases conserva seguridad y permite reconciliar; no reinicia el plazo.

El restaurador se ejecuta sobre un destino aislado y cierra su puerta primero. Requiere una fuente RDS propia y fecha acreditada, registro fresco, trabajos originales completos, estabilidad del registro durante el corte, supresión de objetos y ausencia SQL. Reutiliza el eliminador común: no desactiva integridad ni crea un segundo algoritmo. Un fallo parcial deja el destino cerrado y permite repetir lotes. El último paso vincula el comprobante al DbiResourceId real; una puerta ABIERTA recuperada de un backup corresponde a otra instancia y no autoriza el nuevo destino.

La API valida esa vinculación y las exclusiones antes de escuchar. Durante el servicio se revalida con una caché máxima de cinco segundos y responde 503 si la evidencia deja de ser válida. La comprobación agregada SQL de completitud no permite al login API leer los UUID de los controles de eliminación.

El operador detiene escrituras y trabajadores del origen antes de la verificación final/cambio de destino. No se admite restauración directa sobre la base viva. Las copias del equipo fuera de los destinos administrados y sus configuraciones reales se comprueban en el procedimiento operativo; el programa no afirma descubrir discos privados, cuentas ajenas o regiones no declaradas.

Pruebas locales: pg_dump/pg_restore sobre otra base PostgreSQL 18.6; reaplicación del control y su fecha original; destino cerrado con registro ausente o identidad distinta; almacenamiento S3 compatible por HTTP con versiones y escrituras CAS concurrentes. Las pruebas de mantenimiento usan login sin superusuario y separado del login API; el operador solo prepara fixtures/restauraciones. Estos resultados no acreditan todavía los permisos o recursos AWS reales.

Comprobación de mutaciones: las pruebas detectan omitir la purga de IP, declarar OK ante un fallo externo, simular el borrado de S3, omitir la revalidación administrativa posterior a una espera y saltarse la puerta de restauración. El código original se restaura y se comprueba por huella después de cada mutación; esas variantes no forman parte de la entrega.

### Cierre del ejecutor de restauración

El CLI espera a que termine `withMaintenanceLease`, incluida la liberación del bloqueo, antes de cerrar el pool en `finally`. Devolver su promesa sin esperarla inicia el cierre mientras la restauración todavía necesita conexiones. Las regresiones del CLI con PostgreSQL y login de mantenimiento comprueban tanto `RESTORE_VERIFIED` como la propagación de `RESTORE_DELETION_PENDING`, conservando la puerta bloqueada al rechazar el registro. Un proceso terminado sin JSON final no acredita una restauración completa.
