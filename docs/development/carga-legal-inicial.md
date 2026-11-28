# Carga inicial de documentos legales

Operación local del equipo para instalar los primeros términos, aviso y finalidades. Reutiliza los repositorios de publicación existentes y el aprovisionamiento administrativo. No crea rutas HTTP, roles SQL ni migraciones. La verificación inicial del correo debe haberse integrado primero.

## Paquete local

Guardar juntos, por ejemplo en `.secrets/legal-inicial/`, el manifiesto JSON y los dos Markdown referidos por él. No incluir portadas académicas, notas internas ni contraseñas. `.secrets` está excluido de Git.

El manifiesto admite exclusivamente `formato` (1), `estado` (`BORRADOR` o `APROBADO`), `version`, `motivo`, `pendientesRevision`, `documentos` y `finalidades`. Contiene un documento de tipo `TERMINOS` y otro de tipo `AVISO_PRIVACIDAD`; cada entrada tiene `tipo`, `archivo` (nombre Markdown de la misma carpeta) y `sha256` hexadecimal. La versión es común al par. El motivo administrativo tiene entre 10 y 500 caracteres.

Las finalidades llevan `id`, `descripcion` y `necesaria: true`, conforme al contrato v1. Los términos no reciben finalidades. Una finalidad opcional no debe convertirse en obligatoria para superar esta validación. No se reciclan códigos existentes para otro significado.

Los Markdown deben ser UTF-8 sin BOM; se conservan espacios, Unicode y saltos de línea, incluidos CRLF si coinciden con la huella. No se transforma el contenido para hacer coincidir una huella. Se rechazan rutas externas, enlaces fuera de la carpeta, archivos demasiado grandes y propiedades desconocidas.

## Comprobación sin conexión

```bash
npm run legal:check -- --bundle .secrets/legal-inicial/CRITERIKA_CARGA_LEGAL_INICIAL.json
```

Esta operación lee únicamente archivos locales: no necesita credenciales, `.env`, SMTP ni PostgreSQL y no escribe en la base. Devuelve versión, huellas de los dos textos, cantidad de finalidades, huella del paquete y bloqueos.

Un paquete técnicamente válido puede devolver `status: review_required` y terminar con código 1. Eso ocurre si el manifiesto sigue en `BORRADOR`, conserva pendientes o los textos llevan los encabezados `Versión propuesta:` o `Última actualización del borrador:`. No es un error de RDS o Brevo.

El paquete de los borradores entregados al equipo debe conservar ese estado hasta resolver sus puntos de revisión. Cambiar únicamente la bandera a `APROBADO` no convierte los textos en versiones finales. Revisar datos del responsable, Gmail, compromisos de conservación/eliminación, restauración, HTTPS y funcionalidades declaradas contra su operación real. Los ajustes de Brevo y los siete días de respaldo comprobados no acreditan los demás controles.

Después de acordar los textos finales, actualizar sus encabezados, versión y huellas exactas; documentar la revisión y retirar únicamente los pendientes resueltos. El manifiesto final queda `APROBADO` con `pendientesRevision: []`. Repetir `legal:check` y comprobar `status: ready`. El comando comprueba integridad y estado editorial; la revisión del contenido corresponde al equipo responsable.

## Publicación explícita

Mantener el `.env` de aplicación que pasó `db:check` y `registration:check` en sus verificaciones de base y SMTP. Las tres variables `PRIVACY_*` deben contener los datos reales acordados. No reemplazar `DB_USER`/`DB_PASSWORD` por la credencial maestra.

```bash
npm run legal:bootstrap -- --bundle .secrets/legal-inicial/CRITERIKA_CARGA_LEGAL_INICIAL.json --roster .secrets/admin-roster.json --email CORREO_ADMIN_CONFIRMADO --operator LOGIN_OPERADOR --apply
```

Sin `--apply`, el comando solo muestra la comprobación y termina con `LEGAL_APPLY_REQUIRED`, sin solicitar credenciales ni conectarse. Si hay puntos de revisión, devuelve `LEGAL_REVIEW_REQUIRED` antes de cualquier escritura o envío de correo.

Para publicar un paquete listo, solicita la frase `PUBLICAR VERSION`, contraseña del operador y contraseña del administrador. El operador SQL debe poder asumir `criterika_owner` y ser distinto del login de aplicación. El administrador debe estar en el manifiesto de tres identidades, habilitado y con correo confirmado. Ambos controles son necesarios; conocer un UUID no autentica a una persona.

Envía un código nuevo al correo del administrador para aprobar específicamente la publicación, indicando versión y huella del paquete. No es el código de registro, confirmación inicial o login. No escribirlo en el chat ni en argumentos. Se reutilizan el SMTP validado y el código efímero con cinco intentos, diez minutos máximos y descarte al terminar el proceso. La contraseña debe seguir dentro de la ventana de autenticación reciente de cinco minutos. El tiempo de espera en terminal se limita a la menor vigencia restante y se restaura la entrada al cancelar o vencer.

El código y su verificador no se guardan como un desafío LOGIN_ADMIN ni en archivos. Es una herramienta privilegiada local, con límites por ejecución; no es un endpoint público con cuotas persistidas ni sustituye la autorización HTTP pendiente de Uzzi.

En Git Bash puede ejecutarse directamente, después de compilar:

```bash
node.exe dist/check-legal-package.js --bundle .secrets/legal-inicial/CRITERIKA_CARGA_LEGAL_INICIAL.json
node.exe dist/publish-initial-legal.js --bundle .secrets/legal-inicial/CRITERIKA_CARGA_LEGAL_INICIAL.json --roster .secrets/admin-roster.json --email CORREO_ADMIN_CONFIRMADO --operator LOGIN_OPERADOR --apply
```

## Transacción, auditoría y recuperación

No se mantiene una transacción abierta mientras se introduce el código o se envía correo. Después de aprobar, se bloquea la cuenta y se vuelven a comprobar su correo, contraseña observada, estado y confirmación. Se toman primero los bloqueos de etiquetas y después el bloqueo legal compartido con los lectores/publicadores existentes. La caducidad se revisa después de esperas y antes de terminar.

La creación de los dos borradores, sus finalidades, las dos publicaciones y sus eventos de auditoría se confirman juntos. Cualquier rechazo o fallo revierte toda la instalación. Se fija una hora obtenida de PostgreSQL, huellas UTF-8 y aceptación explícita para ambos documentos. La auditoría se atribuye a la cuenta administrativa comprobada con un request ID y el motivo del paquete. No se fabrican aceptaciones retroactivas de jugadores.

El instalador solo acepta una base sin versiones legales. Repetir exactamente el mismo par inicial publicado y vigente devuelve `already_published`, con los mismos identificadores y sin modificar fechas, versiones, finalidades o auditoría. Cualquier otro estado produce `LEGAL_INITIAL_STATE_CONFLICT`; no borra borradores ni reemplaza publicaciones para forzar la instalación. Una finalidad ya existente con otra descripción base o distinta necesidad produce `LEGAL_PURPOSE_CONFLICT`.

Ante `COMMIT_UNCERTAIN`, revisar el estado y repetir el mismo paquete con autenticación nueva. No cambiar versiones ni eliminar registros para resolver una confirmación perdida. Las actualizaciones futuras pertenecen al flujo ordinario de administración legal.

Después de `published` o `already_published`, ejecutar:

```bash
npm run registration:check
```

Esperar `database: ok`, `legalDocuments: ok` y `smtp: ok`; después probar un registro y su entrega real. La publicación no acredita por sí sola la implementación completa de privacidad, mantenimiento o frontend.

## Pruebas

Las pruebas de paquete comprueban huellas, codificación, archivos externos, forma, finalidades y separación entre borrador/aprobación. Las pruebas PostgreSQL solo admiten bases locales desechables con operador y aplicación separados; cubren lectura desde registro, publicación atómica, rollback de segunda publicación/auditoría, concurrencia, repetición, conflictos y autenticación/caducidad. Los textos y cuentas de prueba son ficticios. No se utilizan documentos privados en fixtures ni se accede a RDS desde las suites.
