# Preparación de la publicación legal inicial desde rc2

La herramienta `tools/legal/prepare-rc2-publication.mjs` trabaja solo con los dos documentos rc2 identificados por sus huellas y con los cuatro pendientes originales. No accede a la red, al correo ni a la base de datos. El operador conserva los documentos privados fuera del repositorio.

## Revisión y límites

Antes de usar `--reviewed-operational`, revisar la evidencia ya reunida de HTTPS, procesos y permisos separados, retención, copias/restauración y tratamiento de correo. Las pruebas desechables y las comprobaciones reales deben distinguirse. El ensayo nativo de restauración y la recuperación lógica acotada son complementarios; no se afirma que existiera otro snapshot nativo con el fixture. La limpieza de correos de prueba no constituye por sí sola una cancelación de una cuenta real.

La revisión de esta preparación conserva responsables, domicilio y contacto de los documentos aportados; mantiene las cuatro finalidades necesarias y los compromisos de inactividad, respaldos y derechos. Actualiza fecha/versión, referencias a HTTPS y al almacenamiento privado de archivos, aclara la eliminación de registros de correo y códigos operativos y reemplaza la cláusula de licencias por una que respeta los permisos de los componentes licenciados. No publica los textos privados en GitHub.

El indicador explícito del operador permite generar un manifiesto `APROBADO` sin los cuatro pendientes conocidos. No descubre ni certifica la configuración operativa. Si el paquete, las finalidades o los pendientes cambiaron, la preparación se detiene. No añadir opciones para ignorar una huella o un pendiente nuevo.

## Ejecución local

Usar Node compatible con el backend y una carpeta de salida nueva:

```bash
node --check tools/legal/prepare-rc2-publication.mjs
node tools/legal/prepare-rc2-publication.mjs --bundle .secrets/legal-inicial/CRITERIKA_CARGA_LEGAL_INICIAL.json --out .secrets/legal-publicacion-2026-11-29 --reviewed-operational
npm run legal:check -- --bundle .secrets/legal-publicacion-2026-11-29/CRITERIKA_CARGA_LEGAL_2026-11-29.json
```

En Git Bash de Windows, usar `node.exe` si el alias de Node introduce problemas de terminal. La herramienta no sobrescribe los originales ni una carpeta de salida existente. Si falla una escritura, revisar el resultado parcial; no reutilizar automáticamente una salida incompleta. Las comprobaciones de entrada ocurren antes de escribir.

Revisar los Markdown generados. El CLI existente debe devolver `ready`, cero pendientes y ningún bloqueo. Solo entonces usar la publicación administrativa existente, con comprobación de identidad y confirmación de la versión y huella. La publicación es una acción separada; el preparador no la ejecuta. Conservar las contraseñas, claves y códigos únicamente en la terminal privada correspondiente.

## Validación de esta entrega

Se contrastaron en memoria las transformaciones estructurales sobre las plantillas rc3 revisadas, adaptadas a los encabezados de entrada. No equivale a ejecutar Node ni a probar el paquete rc2 real. El entorno ejecutor del asistente no estaba disponible: quedan por ejecutar en el equipo del operador `node --check`, la preparación con los bytes rc2 de huella conocida y `legal:check`. No se presentan esas comprobaciones como aprobadas hasta recibir la salida.

Fuentes contrastadas para el texto: [ley vigente, Cámara de Diputados](https://www.diputados.gob.mx/LeyesBiblio/pdf/LFPDPPP.pdf), [reglas de retención de Brevo](https://help.brevo.com/hc/en-us/articles/4415743225746-Configure-a-custom-retention-period-for-your-transactional-logs-and-email-previews) y [eliminación manual de logs de Brevo](https://help.brevo.com/hc/en-us/articles/360021533839-Manage-your-transactional-logs-and-email-previews). La revisión puntual no se presenta como certificación jurídica.
