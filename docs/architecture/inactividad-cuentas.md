# Inactividad

Se cuentan veinticuatro meses de calendario en UTC desde el último uso personal. El login inicial, una respuesta de juego evaluada y una edición propia de perfil actualizan esa referencia. Refresh, heartbeat y consultas automáticas no la actualizan. La actualización cancela el aviso y la fecha de eliminación de la actividad anterior.

El aviso tiene una identidad estable por cuenta y actividad de referencia. Se reserva bajo bloqueo, se envía fuera de transacción por SMTP con TLS verificado y solo su aceptación confirmada inicia treinta días completos. La respuesta perdida puede producir otro mensaje con el mismo Message-ID; nunca una eliminación anticipada. Fallos quedan sanitizados, con espera de una hora entre envíos; el trabajo puede recuperarse tras una caída. Se vuelve a comprobar la actividad después del envío.

Antes de encolar una cancelación se bloquea la cuenta y se lee de nuevo el reloj y la actividad. Se reutiliza `enqueueCancellation` y su registro externo, archivos, proveedores y borrado SQL. No hay un segundo eliminador. Una controversia justificada mantiene el trabajo pendiente. Los contadores INACTIVIDAD y ELIMINACIONES se publican por separado, sin afirmar éxito con avisos fallidos o trabajo vencido.
