# Retención finita de idempotencia

La migración 0005 persiste una fecha de activación y un corte de UUID antiguos a los 30 días en `control_sql.protocolo_idempotencia`. Reiniciar, actualizar o restaurar código no reinicia la ventana. El login de aplicación solo puede leerla. Si falta, las operaciones fallan cerradas.

Las intenciones nuevas usan UUIDv7 (RFC 9562), con aleatoriedad criptográfica. El servidor rechaza una fecha de emisión con 24 horas cumplidas o más de 60 segundos en el futuro. Revalida después de las esperas de reclamación. Cambiar la fecha crea otra clave: nunca debe hacerse automáticamente para recuperar una operación incierta.

El formato antiguo funciona durante la transición. Después del corte se rechaza aun sin fila ni marca. Las marcas públicas antiguas se pueden retirar 30 días después del vencimiento de la intención y solo una vez cerrado el formato antiguo. Las v7 pueden retirarse al mismo plazo porque su antigüedad es verificable sin conservar una marca. Las marcas siguen siendo datos protegidos mientras existan.

El ámbito autenticado conserva además el piso de vida máxima de sesión. Las ventanas de replay y la vinculación de respuestas con tokens no se amplían. Una clave retirada nunca vuelve a `NEW` dentro del protocolo; las claves antiguas rechazadas producen `STATE_CONFLICT`, independientemente del cuerpo.

## Despliegue

1. Publicar primero el cliente móvil adaptado (solo cambia el generador de claves nuevas; conserva las intenciones guardadas).
2. Aplicar 0004 y 0005 con el operador de migraciones. Consultar `SELECT activado_en, legado_hasta FROM control_sql.protocolo_idempotencia` y registrar el corte.
3. Desplegar API y mantenimiento del mismo conjunto de migraciones. No volver a una API anterior que ignore el corte después de empezar a borrar marcas.
4. Durante 30 días ambos formatos conviven. Actualizar clientes restantes antes del corte. No mover manualmente el corte para prolongarlo ni eliminar la tabla.
5. Probar en una base desechable: claves nuevas, reintento con la misma clave, espera que cruza el vencimiento, formato antiguo a ambos lados del corte y reintento después de eliminar la marca.

El número de migración es técnico y no supone publicación de documentos legales. Esta entrega no acredita operación en RDS ni los controles externos de privacidad.
