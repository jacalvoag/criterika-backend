# Cierre operativo de privacidad

Esta es la secuencia de operación para José. El código cubre A (retención), B (trámite y eliminación), C (inactividad) y D (copias/restauración). Las pruebas desechables no acreditan por sí solas que AWS, Gmail o Brevo estén configurados. No se publican documentos ni se borran datos reales al integrar estas ramas.

## 1. Integración y preparación

El bloque A llegó a `develop` mediante #94. Los bloques B (#95), C (#96) y D (#97) se fusionaron en las ramas de la serie y necesitan esta integración final directa a `develop`, que conserva también #90 y #91 de juego. Integrar el PR de `integration/jose-privacidad-develop` sin squash para conservar los commits por funcionalidad; no volver a fusionar las PR ya cerradas ni desplegar ramas parciales. Instalar **primero** la adaptación móvil UUIDv7. El backend da treinta días de transición a las claves antiguas desde la activación persistida por 0005. No volver a un backend que ignore ese protocolo después de purgar marcas.

Instalar con el lockfile, compilar y ejecutar las comprobaciones habituales. Usar Node 24.7 o superior, PostgreSQL 18 y AWS CLI v2 reciente con soporte de `s3api put-object --if-match`. Las pruebas de persistencia de estos bloques requieren `PERSISTENCE_TEST_MAINTENANCE_URL` sobre la misma base desechable, con login sin superusuario miembro de `criterika_maintenance`; el login API y el operador de fixtures siguen separados. Las pruebas SQL requieren psycopg; la validación de exportación contra OpenAPI requiere PyYAML y jsonschema. No instalar dependencias ni escribir claves dentro de un release activo.

Aplicar las migraciones con el instalador existente y el operador autorizado. Las versiones 0004–0010 de esta entrega solo se han ejercitado en bases desechables: comprobar `control_sql.migraciones` antes de desplegar. Si una huella ya fue aplicada en un entorno compartido, detener la aplicación y preparar una migración adicional; nunca reescribirla para hacerla pasar. No usar el login maestro como login del trabajador.

```bash
python database/aplicar.py
npm run build
npm run db:check
```

El operador toma su conexión mediante las variables `PG*` del instalador, con TLS verificado. No pasar contraseñas por argumentos ni pegarlas al chat. Conservar una copia compatible y el registro externo antes de una operación sobre datos. El rollback de código no debe reactivar clientes antiguos ni saltarse la puerta de restauración.

## 2. Variables y secretos

En `/etc/criterika/maintenance.env`, de acceso restringido, configurar:

- Conexión común `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER` (nombre del login API para comprobar separación), `DB_TLS_MODE=verify-full`, `DB_CA_FILE`; credenciales propias `MAINTENANCE_DB_USER` y `MAINTENANCE_DB_PASSWORD`.
- `AWS_REGION`, `AWS_ACCOUNT_ID`, `AWS_CLI_BIN` si no está en PATH. En producción se utiliza el rol de instancia; las claves AWS estáticas en el entorno están prohibidas.
- `PRIVACY_RDS_INSTANCE_ID`: instancia de origen bajo control del proyecto. `PRIVACY_RUNNING_DB_INSTANCE_ID`: instancia conectada; normalmente la misma, diferente en el ensayo aislado.
- `PRIVACY_ORIGIN_DB_RESOURCE_ID`: `DbiResourceId` real del origen, obtenido con `describe-db-instances`. Impide inicializar el registro desde un clon restaurado.
- `PRIVACY_INSTALLATION_ID`: UUID de `SELECT instalacion_id FROM control_sql.puerta_restauracion`. Es un identificador, no una contraseña.
- `PRIVACY_S3_BUCKET`, `PRIVACY_S3_PREFIX=privacy/`: archivos personales privados, incluidos avatares/evidencias y los medios administrativos (`<prefijo>media/`). Separar del bucket de releases. La API también necesita estas variables y `AWS_REGION` para cargar medios (ver `docs/architecture/admin-medios.md`).
- `PRIVACY_LEDGER_BUCKET`: bucket privado exclusivo del registro externo; **nunca habilitar versionado** en este bucket. No reutilizar el de archivos ni el de releases. El objeto fijo es `ledger/deletions-v1.json`.
- `PRIVACY_LEDGER_HMAC_KEY_BASE64`: 32 bytes aleatorios independientes; no reutilizar claves de registro/JWT. Generar y guardar de forma privada. Conservar una copia de recuperación fuera de SQL con acceso restringido. Perder esta clave impide acreditar restauraciones; no inicializar otro registro para ocultarlo.
- `PRIVACY_BACKUP_EXPORT_BUCKET`, `PRIVACY_BACKUP_EXPORT_PREFIX=backups/`: exportaciones nativas RDS administradas. No guardar copias sin registrar en otros prefijos/buckets/regiones.
- `PRIVACY_BACKUP_DIRECTORY=/var/lib/criterika-privacy/backups` y `PRIVACY_EXPORT_DIRECTORY=/var/lib/criterika-privacy/exports`: directorios privados de mantenimiento, distintos y fuera de releases.
- `SMTP_URL`, `MAIL_FROM` y `PRIVACY_CONTACT_EMAIL`: mismos valores verificados de Brevo/remitente, sin imprimir su contraseña. El trabajador de mantenimiento no necesita la clave privada JWT ni las claves del registro.
- Para el CLI humano: `JWT_PUBLIC_KEY_FILE`, `JWT_ISSUER`, `JWT_AUDIENCE`, `JWT_ADMIN_AUDIENCE`, `JWT_KEY_ID`. La audiencia administrativa debe ser distinta de la del jugador. Exportar solo la clave pública del par existente y hacerla legible al operador; no copiar la privada al trabajador.

La API necesita la configuración de lectura del registro, sus identificadores AWS y `PRIVACY_INSTALLATION_ID`, además de sus variables actuales. No darle las credenciales SQL de mantenimiento. La puerta de producción comprueba la firma, frescura, integridad, identidad RDS y exclusiones antes de escuchar y durante el servicio; un fallo devuelve indisponibilidad, no datos de una copia sin depurar.

No utilizar `PRIVACY_S3_TEST_ENDPOINT` en producción. Solo admite loopback en pruebas.

## 3. S3, IAM y copias

Crear los tres buckets privados en la región elegida. Para `mx-central-1`, `create-bucket` requiere su `LocationConstraint`. Activar las cuatro opciones de bloqueo público, cifrado predeterminado y propiedad del bucket sin ACL públicas. No crear URL pública permanente. El adaptador de archivos puede trabajar con versionado: borra todas las versiones y marcadores y verifica ausencia. El registro externo, en cambio, debe estar sin historial de versiones para no conservar marcas retiradas en versiones anteriores.

Generar una política con los identificadores ya revisados:

```bash
python3 deploy/privacy/iam-policy.py > /tmp/criterika-privacy-policy.json
```

Revisar el JSON y agregarlo al rol existente mediante el operador IAM. Los permisos de lectura descriptiva RDS usan `Resource: *` porque son operaciones de descubrimiento; el borrado se limita a snapshots de esta cuenta/región con etiqueta `criterika:backup-owner=criterika`. Etiquetar solamente copias propias después de inventariarlas. No conceder `iam:*`, `s3:*` ni `rds:*`. Si se usa KMS administrado por el cliente, agregar únicamente la clave concreta y las operaciones necesarias al rol correspondiente. La restauración/creación de instancias pertenece al operador de infraestructura, no al trabajador.

Revisar también copias compartidas, públicas, otras regiones/cuentas y descargas previas del equipo. El inventario automatizado cubre la instancia/región y los destinos administrados declarados; no descubre el disco personal de otro integrante. Retirar las copias ajenas al inventario o incorporarlas al procedimiento antes de aprobar ese pendiente legal. Prohibir nuevas copias/exportaciones fuera de los destinos administrados. No usar la conservación de releases como evidencia de respaldos de usuarios.

La retención automática RDS debe estar entre uno y treinta días; los siete días aportados son adecuados si siguen vigentes. El inventario usa la fecha original de las instantáneas y `SnapshotTime` de las exportaciones, no la fecha de una copia reciente que extendería la conservación. Un snapshot compartido requiere retirar el acceso o acreditar su recuperación; no se da por eliminado simplemente por solicitar su borrado.

Las copias operativas locales deben entrar en el directorio administrado mediante `register-local-copy --file RUTA --created-at INSTANTE_ORIGINAL --apply`. **La herramienta mueve la copia**: confirma el manifiesto firmado y elimina el archivo de origen. No inventar una fecha nueva para una copia vieja. Un archivo desconocido, modificado o un enlace simbólico hace fallar el inventario. No dejar copias adicionales fuera del directorio.

## 4. Inicialización única y servicio gestionado

En la primera entrega, detener temporalmente la API y los trabajadores anteriores y usar la release **preparada, todavía sin activar**. Inicializar desde `deploy/privacy/run-operation.sh --release ID_RELEASE backups ...` con las unidades/configuración nuevas disponibles. Esto evita depender de una API nueva que, correctamente, todavía rechaza una puerta sin inicializar. Después de `verify-live`, activar la release por el flujo de despliegue existente. No reabrir primero una API antigua para sortear la comprobación.

Preparar el directorio privado y actualizar la unidad systemd incluida. `StateDirectory` habilita escritura únicamente al usuario de mantenimiento; los exports y copias no quedan en un release de solo lectura.

```bash
sudo install -d -o criterika-maintenance -g criterika-maintenance -m 700 /var/lib/criterika-privacy/backups /var/lib/criterika-privacy/exports
sudo install -o root -g root -m 644 deploy/systemd/criterika-backup-retention.service deploy/systemd/criterika-backup-retention.timer /etc/systemd/system/
sudo systemctl daemon-reload
```

La envoltura `deploy/privacy/run-operation.sh` usa una terminal real y hace que systemd lea el archivo de entorno restringido; no imprime secretos ni ejecuta el CLI como root.

```bash
bash deploy/privacy/run-operation.sh backups initialize-ledger
bash deploy/privacy/run-operation.sh backups initialize-ledger --apply
bash deploy/privacy/run-operation.sh backups inventory
```

La inicialización se realiza **una sola vez**, en la instancia original, sin controles ni trabajos de eliminación previos. Es una creación condicional: jamás sobrescribe un registro existente. Si falta un registro que ya debería existir, detenerse y recuperarlo; no recrearlo vacío.

El inventario es simulación por omisión. Después de revisar sus candidatos, `inventory --apply` solicita la retirada de copias vencidas y borra las versiones de exportación administradas. La retirada se programa desde los 29 días de la copia original, dejando un día de margen operativo antes del máximo de 30; una copia reciente de datos viejos no reinicia ese plazo. Después de revisar alcances y permisos, instalar las unidades `criterika-backup-retention.service` y `.timer` y ejecutar `sudo systemctl enable --now criterika-backup-retention.timer`. Habilitarlas es la autorización explícita para la aplicación horaria; el CLI manual sigue simulando por omisión. Monitorizar salidas no cero: 1 indica fallo y 2 trabajo pendiente, incluida una eliminación asíncrona.

Repetir el inventario: una eliminación asíncrona de RDS todavía pendiente no cuenta como ausencia verificada. Los límites de lifecycle pueden servir como defensa adicional; no sustituyen esta comprobación ni extienden la fecha original.

```bash
bash deploy/privacy/run-operation.sh backups heartbeat
bash deploy/privacy/run-operation.sh backups verify-live
sudo systemctl restart criterika-purge-worker
sudo systemctl restart criterika-api
bash deploy/privacy/run-operation.sh purge --once
```

`verify-live` solo abre la instancia original conectada y comprueba que no quede una cuenta indicada por el registro externo. Un destino restaurado debe usar el procedimiento de restauración. El trabajador publica estados separados DEPURACION, INACTIVIDAD y ELIMINACIONES. ERROR indica fallo; PENDIENTE indica candidatos, reserva/bloqueo, lote parcial o proveedor pendiente. No presentar PENDIENTE como cierre global. El proceso mantiene exclusión consultiva entre trabajadores sin transacción SQL durante SMTP/S3. Sus errores son sanitizados.

Comprobar la unidad activa, sus reinicios y `estados_tareas`. La frescura del registro externo es de cinco minutos; mantener el ciclo habitual de un minuto y monitorizar los fallos. Si el registro se vuelve inaccesible u obsoleto, la API se cierra a datos hasta recuperar esa dependencia.

## 5. Trámite y evidencias de proveedores

Crear un JSON privado fuera del repositorio con una acción y sus campos. Ejecutar:

```bash
bash deploy/privacy/run-operation.sh privacy --request /RUTA/PRIVADA/operacion.json
```

Acciones admitidas:

| Acción | Campos propios | Resultado |
|---|---|---|
| `receive` | `accountId`, `type`, `description`, `rectifications` opcional, `purposes` opcional | Expediente recibido, todavía sin identidad acreditada |
| `verify` | `caseId`, `reason` | Constancia de comprobación proporcional de identidad |
| `resolve` | `caseId`, `reason`, `approve` booleano | Resolución independiente de la verificación |
| `execute` | `caseId`, `notificationEvidence` | Efecto autorizado o trabajo de cancelación pendiente |
| `export` | `caseId` | Copia privada JSON 1.0 en el directorio administrado; nombre opaco, caduca a las 24 h |
| `access-delivered` | `caseId`, `reason` | Entrega real acreditada del acceso; cierra su expediente |
| `provider-receipt` | `jobId`, `receiptFile` | Recibo privado de operaciones reales en proveedores; conserva solo SHA-256, fecha y autor |
| `hold` | `category`, `resourceId`, `reason`, `expiresAt` | Bloqueo concreto motivado y con vencimiento |
| `lift` | `holdId`, `reason` | Levantamiento administrativo auditado |

El CLI pide sin eco un access token administrativo de una sesión con confirmación de identidad de los últimos cinco minutos. No se entrega el token en el JSON, argumentos, commits ni chat. Revalidará después de las esperas. El operador debe acreditar al titular mediante evidencia proporcional; controlar el correo o conocer el UUID no basta. Las fechas de seguimiento de veinte y quince días naturales son alertas técnicas conservadoras, no una afirmación de cómputo legal oficial; atender antes el plazo aplicable cuando sea menor.

Rectificación admite nombre, apellidos y fecha de nacimiento adulta; el correo requiere su desafío propio, no una sustitución sin confirmar. Oposición y revocación señalan finalidades conocidas. Para entregar el acceso, comprobar nuevamente el destinatario acreditado y usar un canal privado; el JSON no contiene tokens ni hashes. Generarlo no equivale a entregarlo. No conservar la copia descargada por el operador después de las 24 horas.

La cancelación impide efectos nuevos y revoca sesiones antes de pasos externos. Si S3, registro o proveedor falla, permanece pendiente; el reintento reconcilia objetos ya ausentes y no repite efectos de juego. El control mínimo sobrevive al borrado y conserva su fecha original. Solo se retira tras sesenta días y desaparición verificada de todas las copias afectadas.

**Brevo:** comprobar en la cuenta real el plazo de un mes, desactivar vistas previas nuevas y revisar/eliminar las antiguas; verificar los registros de envío y contactos asociados cuando corresponda. **Gmail:** comprobar de forma independiente correo recibido/enviado, adjuntos y papelera; no hereda la retención de Brevo. Restringir acceso a la cuenta de soporte. El recibo del operador debe describir proveedor, fecha, alcance comprobado y resultado con referencias opacas; no copiar el contenido personal borrado. Solo entonces registrar `provider-receipt`, cuando el trabajo esté en PROVEEDORES. Antes de esa fase el ejecutor espera la reserva del remitente de seguridad y descarta los mensajes cifrados de la cuenta ya bloqueada, de modo que un envío previo no pueda llegar después de acreditar la limpieza del proveedor. El código no simula que esas configuraciones ya existen.

## 6. Ensayo aislado de restauración

Elegir una cuenta ficticia y un objeto ficticio. Crear una copia donde todavía existan. Tramitar su eliminación completa y comprobar el registro externo. El ensayo local de esta entrega usa `pg_dump`/`pg_restore` reales; la validación IAM, TLS de RDS y el destino AWS se comprueban aquí.

1. Crear una instancia destino con identificador `criterika-restore-*` a partir del snapshot propio. Usar subnet group privado, `--no-publicly-accessible`, cifrado y un grupo de seguridad que permita solo al operador de mantenimiento. No registrar su endpoint en la app ni habilitar Caddy/API.
2. Aplicar las migraciones pendientes al destino con el operador autorizado. El instalador no abre la puerta de privacidad. Preparar un archivo de entorno temporal privado: `DB_HOST` apunta al destino; `PRIVACY_RUNNING_DB_INSTANCE_ID` es su identificador. Mantener el origen, instalación, bucket y clave del **mismo registro externo**.
3. Antes del corte final, detener nuevas escrituras y los trabajadores del origen. Completar trabajos de eliminación pendientes y registrar un heartbeat fresco. Una orden externa sin `purgedAt`, un cambio concurrente del registro o su ausencia hacen fallar la reapertura. No excluir esas filas para obtener un resultado favorable.
4. Ejecutar en el destino aislado, con ese entorno y rol de mantenimiento:

```bash
node --env-file=/RUTA/PRIVADA/restauracion.env dist/run-backups.js restore --snapshot ARN_SNAPSHOT --target criterika-restore-ensayo
node --env-file=/RUTA/PRIVADA/restauracion.env dist/run-backups.js restore --snapshot ARN_SNAPSHOT --target criterika-restore-ensayo --apply
```

La primera llamada simula. La segunda verifica el ARN/fecha del snapshot contra AWS, endpoint y aislamiento real del destino; cierra su puerta, reaplica las exclusiones, borra todas las versiones de objetos personales y verifica ausencia antes de abrirla. La fecha original del control no se reinicia. Un lote de archivos pendiente requiere repetir; el destino permanece cerrado. No restaurar sobre la base viva ni desactivar triggers/FK para obtener un resultado.

5. Comprobar ausencia de la cuenta, sus datos y objetos/versiones. Probar además un registro ausente/alterado y una identidad RDS distinta: la puerta debe permanecer cerrada. Una copia anterior al watermark de marcas retiradas se rechaza.
6. Solo después, habilitar la API contra el destino verificado. La comprobación de producción vuelve a validar su identidad y el registro externo; un booleano ABIERTA restaurado de una copia no basta. Para un ensayo, retirar la instancia/copia ficticia mediante el operador y conservar evidencia mínima del resultado.

La política del rol de mantenimiento no permite crear/restaurar instancias: esa operación la hace el operador de infraestructura mediante AWS CLI/Consola y los permisos ya aprobados. La herramienta entregada ejecuta la reaplicación y la verificación, sin abrir accesos de red automáticamente.

## 7. Preflight legal y publicación

Reunir evidencia fechada, sin secretos, para cada compromiso: HTTPS verificado; retención con candidatos ficticios y sin categorías sin cobertura; archivos/versiones realmente ausentes; estados de privacidad e inactividad; inventario de copias sin vencidas y ensayo de restauración; comprobaciones reales de Gmail/Brevo. Un bloqueo justificado sigue documentado como excepción, no como borrado logrado. Las configuraciones y eliminaciones externas reales siguen pendientes hasta observarlas.

Revisar el texto y el manifiesto privados contra esa evidencia. No vaciar pendientes ni quitar BORRADOR mediante un script que solo ve pruebas verdes. Cuando el paquete esté aprobado y `legal:check` devuelva `ready`, publicar con el CLI existente y la identidad administrativa confirmada:

```bash
npm run legal:check -- --bundle .secrets/legal-inicial/CRITERIKA_CARGA_LEGAL_INICIAL.json
npm run legal:bootstrap -- --bundle .secrets/legal-inicial/CRITERIKA_CARGA_LEGAL_INICIAL.json --roster .secrets/admin-roster.json --email CORREO_ADMIN_CONFIRMADO --operator LOGIN_OPERADOR --apply
npm run registration:check
```

Introducir únicamente en la terminal privada la frase de versión, contraseñas y código específico recibidos por correo. Esperar `published` o `already_published` y después `database: ok`, `legalDocuments: ok`, `smtp: ok`. Si cambia la huella del paquete, volver a revisar y aprobar sus bytes exactos.

Finalmente probar desde el celular: documentos visibles, creación de cuenta ficticia, recepción/confirmación del código y recuperación de contraseña, reintentos y sesión real. La publicación de documentos no sustituye estas pruebas de extremo a extremo.

## Matriz de evidencia

| Capacidad | Implementación | Evidencia local | Verificación real necesaria |
|---|---|---|---|
| Retención A y bloqueos | SQL, reservas, ejecutor, CLI autorizado | PostgreSQL y errores/reintentos | RDS, permisos y frecuencia efectiva |
| Versiones y registro externo S3 | Adaptador real, CAS firmado | S3 compatible por HTTP | IAM, privacidad, cifrado y objetos AWS ficticios |
| Trámite/eliminación B | Identidad separada, resolución, fases y exportación | PostgreSQL y contrato OpenAPI con datos | Operador autenticado, canal privado y proveedores |
| Inactividad C | 24 meses, aviso real y 30 días, revalidación | Umbrales, fallos y actividad concurrente | SMTP real y proceso gestionado |
| Copias/restauración D | Inventario, manifiestos, reaplicación y puerta | Copia/restauración PostgreSQL real | Copias AWS/equipo, aislamiento y ensayo final |
| Publicación y móvil | CLI y contratos existentes | No equivale a aprobación del texto | José revisa, publica y prueba desde el celular |

## Ensayo complementario acotado de exclusiones en RDS

`deploy/privacy/restore-exclusion-probe.mjs` es una herramienta manual de ensayo, nunca un componente de la API ni de los trabajadores. Solo admite el endpoint privado `criterika-restore-ensayo`, exige TLS verificado, comprueba su identidad real en AWS y mantiene cerrada su puerta al finalizar. Se ejecuta como `criterika-maintenance`, con el archivo privado de entorno del ensayo. El operador PostgreSQL solo crea y recupera el fixture; el borrado, la reaplicación y sus verificaciones usan el login de mantenimiento separado. La contraseña del operador se solicita oculta en terminal y no se guarda en argumentos ni archivos.

El fixture usa exclusivamente la cuenta `c8656d59-7af4-48c7-b7f7-5d811e0ff6ce`, correo `example.invalid`, un hash ficticio no autenticable y el objeto `privacy/restore-tests/c8656d59-7af4-48c7-b7f7-5d811e0ff6ce/avatar.png`. Si ya existe la cuenta, se detiene. El operador de infraestructura carga antes el PNG ficticio en ese objeto con escritura condicional; el ejecutor verifica sus bytes antes de modificar SQL. El adaptador S3 de borrado queda limitado al prefijo exclusivo del fixture.

El ensayo guarda una copia lógica de tres filas ficticias en un directorio temporal privado fuera de PostgreSQL; elimina la cuenta y el archivo mediante los servicios reales; confirma el borrado; recupera esas filas y reaplica una exclusión firmada. Comprueba ausencia de cuenta y metadatos, ausencia efectiva de versiones del objeto S3, fechas originales al reintentar, rechazo de identidad distinta y registro ausente/alterado, y huellas inalteradas de las demás cuentas. El registro firmado de ensayo es un archivo local privado con clave independiente generada en memoria; no lee ni modifica el registro S3 de producción. El adaptador de archivo es de un solo proceso y no sustituye el CAS de S3.

**Alcance:** esta prueba complementa el ensayo nativo de snapshot RDS previamente ejecutado; no crea otro snapshot ni demuestra que un snapshot nativo nuevo ya contenga el fixture. Tampoco acredita la retención de Brevo/Gmail ni el procedimiento de cancelación completo con proveedores. El resultado `RESTORE_EXCLUSION_PROBE_OK` solo acredita las comprobaciones enumeradas. El proceso elimina sus temporales y deja bloqueada la copia; el control mínimo ficticio queda únicamente en ella hasta retirar la instancia. La eliminación del objeto ficticio S3 sí es real.

La prueba de persistencia `ensayo-exclusiones-operativo.integration.ts` ejecuta el mismo recorrido con PostgreSQL desechable y roles separados. Sustituye únicamente S3; esa prueba local no acredita permisos AWS reales. La validación operativa requiere observar después la salida de la EC2. Ante un fallo, conservar su paso y código sanitizados y no informar éxito global ni retirar recursos ajenos al ensayo.

### Evidencia operativa observada — 29 de noviembre de 2026

Salida aportada por el operador desde la EC2, unidad transitoria `run-u77.service` (invocación `cb18c32539f248bc86686912f23c2d8f`), duración 17.254 s, salida 0. Se comprobó antes de ejecutar el SHA-256 `3e704dc3f71b9b97cf627963f24f338cd1b910fd089d059b4ebbb0c62df0e4bb` del script del commit `3f76f234c55bed69b2394c1f919836bfc113140e`.

Resultado: `RESTORE_EXCLUSION_PROBE_OK`, `excluded: 1`. Confirmó recuperación lógica del fixture, ausencia final de cuenta y versiones del objeto, conservación de fechas al reintentar, rechazo de identidad distinta y de registro alterado/ausente, huellas de las demás cuentas inalteradas y `productionLedgerModified: false`. El registro fue `SIGNED_LOCAL_TEST_FILE` y la puerta terminó `BLOQUEADA`. No se copian contraseñas, claves, códigos ni datos personales en esta evidencia.

Como prueba separada previa, `run-u75.service` terminó con `RESTORE_VERIFIED`, `excluded: 0`, revisión 35, salida 0 (7.581 s), sobre la instancia privada `criterika-restore-ensayo`, restaurada desde `criterika-pre-privacidad-20261129-204220` y actualizada a 0010. Esa ejecución sí consultó el registro externo S3 de producción, sin exclusiones que reaplicar. Ambas evidencias son complementarias: no se afirma que el snapshot nativo contuviera la cuenta ficticia del ensayo lógico posterior.

El operador informó además que el archivo ficticio se creó en S3 con ETag `2c87e30e4f4eb7b604c46d18d91846fd` y `VersionId: null`; la prueba acredita ausencia final en ese estado real, no la eliminación de múltiples versiones históricas reales que no existían. La implementación elimina versiones y marcadores, pero ese caso sigue cubierto por pruebas locales separadas.

**Limpieza confirmada por el operador — 29 de noviembre de 2026:** CloudShell devolvió `DESTINO_TEMPORAL_CONFIRMADO`, estado `deleting`, esperó la desaparición de `criterika-restore-ensayo` y confirmó la eliminación del grupo exclusivo `sg-05a33748b929dc0b9` con `Return: true`; terminó con `INSTANCIA_Y_GRUPO_DE_ENSAYO_RETIRADOS`. José confirmó además la eliminación en EC2 de `/etc/criterika/restore-ensayo.env` y `/var/lib/criterika-privacy/restore-exclusion-probe.mjs`. Quedan cerrados el ensayo acotado y su limpieza; el archivo ficticio S3 ya había quedado ausente en la verificación operativa. Los comandos de retirada no incluían la instancia origen `criterika-dev`, el snapshot de respaldo ni el registro S3 original. Esta evidencia no cierra por sí sola las comprobaciones pendientes de Gmail/Brevo o la aprobación/publicación legal.
