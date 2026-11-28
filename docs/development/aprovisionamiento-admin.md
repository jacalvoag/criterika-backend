# Aprovisionamiento inicial de administradores

Comando local del operador para crear las tres identidades administrativas predefinidas. No agrega rutas HTTP ni modifica la migración instalada. No crea usuarios LOGIN de PostgreSQL ni concede roles.

## Configuración y credenciales

Conservar el `.env` que ya pasó `db:check`. Se reutilizan host, puerto, base, CA y verificación TLS; `DB_USER` y `DB_PASSWORD` siguen siendo exclusivamente los del login de aplicación. El comando no modifica el archivo.

Copiar `docs/development/admin-roster.example.json` a `.secrets/admin-roster.json` y completar los tres nombres, apellidos y correos reales acordados. `.secrets` ya está excluido de Git. El archivo admite exactamente tres identidades únicas y ningún campo de contraseña, rol, confirmación o credencial SQL. No cambiar la lista a otra identidad para reemplazar administradores existentes.

Cada ejecución crea una cuenta del manifiesto. El operador utiliza una credencial distinta del login de aplicación que tenga permiso de asumir `criterika_owner`. Por ejemplo, el operador que instaló la migración puede disponer de esa membresía; debe verificarse, no concederse a `criterika_api` para resolver un rechazo. El comando pide la contraseña de ese operador en una entrada oculta y usa `criterika_owner` solo en sus conexiones de aprovisionamiento. No guardar la credencial maestra en el `.env` del backend ni compartirla con los titulares de las cuentas.

Ejecutar desde la raíz del backend en una terminal interactiva:

```bash
npm ci
npm run admin:provision -- --roster .secrets/admin-roster.json --email CORREO_DEL_ADMIN --operator LOGIN_DEL_OPERADOR
```

No reemplazar `CORREO_DEL_ADMIN` por el correo SMTP de Brevo. Es el correo personal de la cuenta administrativa seleccionada. `LOGIN_DEL_OPERADOR` es una identidad SQL autorizada, no el correo de una persona.

En Git Bash, si aparece `stdin is not a tty`, utilizar la terminal PowerShell de VS Code o, después de compilar, ejecutar directamente `node.exe`:

```bash
npm run build
node.exe dist/provision-admin.js --roster .secrets/admin-roster.json --email CORREO_DEL_ADMIN --operator LOGIN_DEL_OPERADOR
```

Solicita tres entradas privadas: contraseña del operador SQL, nueva contraseña de la cuenta y repetición. La contraseña de cuenta acepta entre 12 y 128 puntos de código Unicode, sin recortar ni normalizar, y se protege mediante el Argon2id existente (64 MiB, tres pasadas, un carril y sal aleatoria). La lectura no imprime caracteres ni acepta secretos por argumentos o por tuberías. Ctrl+C o Ctrl+D cancela. No poner contraseñas literales en comandos, archivos del manifiesto o mensajes compartidos. La terminal no almacena el texto como un comando; un software de captura de teclado ajeno al proceso queda fuera de ese control. JavaScript no garantiza el borrado físico de cadenas en memoria.

## Resultado y límites

Los errores de preparación se distinguen antes de solicitar contraseñas:

| Código                      | Qué revisar                                                                                                                    |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `ADMIN_ROSTER_UNREADABLE`   | El archivo indicado por `--roster` no existe, apunta a un directorio o no se puede leer. Comprobar nombre, carpeta y permisos. |
| `ADMIN_ROSTER_JSON_INVALID` | El archivo no es JSON válido. Se admite UTF-8 con o sin BOM, no HTML de una descarga ni documentos renombrados.                |
| `ADMIN_ROSTER_INVALID`      | El JSON no tiene exactamente las tres identidades y campos permitidos.                                                         |
| `ADMIN_ENV_UNREADABLE`      | No se puede leer `.env` desde la carpeta actual.                                                                               |
| `ADMIN_ENV_INVALID`         | Faltan datos de conexión o tienen formato inválido; revisar las variables usadas por `db:check`.                               |
| `ADMIN_CA_FILE_UNREADABLE`  | No se puede leer la CA indicada por `DB_CA_FILE` o está vacía.                                                                 |

Estos códigos no imprimen rutas privadas, contenido del archivo ni credenciales. No se necesita compartir el `.env` para informar de un error.

```json
{ "status": "created", "id": "UUID_REAL", "emailConfirmed": false }
```

El comando de creación conserva `correo_confirmado_en = NULL`. No envía correo, emite códigos, crea sesiones ni marca destinos como verificados. Las cuentas quedan pendientes de verificar por sus titulares mediante el comando de confirmación descrito a continuación; no ejecutar un `UPDATE` con la fecha actual para simularlo. La persistencia de desafíos LOGIN_ADMIN requiere correo confirmado y no sustituye por sí sola la verificación inicial.

Repetir la misma cuenta devuelve `status: existing` y no reemplaza su contraseña ni su estado/confirmación. Debe introducirse una contraseña válida para ejecutar el comando, pero en ese caso no se instala: no es un mecanismo de recuperación. Un correo ocupado por jugador, identidad distinta, cuenta en cancelación o administrador ajeno al manifiesto produce un conflicto y no se transforma ni rehabilita la cuenta.

La operación usa el mismo bloqueo que el trigger de límite de tres administradores. Creación y auditoría se confirman juntas con contexto `MANTENIMIENTO`, motivo y request ID, sin atribuir el aprovisionamiento a una cuenta humana inexistente. La auditoría conserva campos permitidos por los triggers; no incorpora contraseñas, hashes ni el manifiesto completo. Consultar los registros del operador SQL cuando sea necesario identificar a quien ejecutó el mantenimiento.

En caso de `COMMIT_UNCERTAIN`, revisar las cuentas antes de asumir que falló. Repetir con el mismo manifiesto y correo recupera la cuenta existente sin rotar contraseña. No borrar cuentas para resolver una respuesta perdida.

Verificación de solo lectura en `psql`:

```sql
SELECT id, nombre, rol, situacion_operativa,
       correo_confirmado_en IS NOT NULL AS correo_confirmado
FROM criterika.cuentas
WHERE rol = 'ADMINISTRADOR'
ORDER BY nombre;
```

## Confirmación inicial por correo

Una vez creada la cuenta, utilizar el mismo manifiesto, correo y operador:

```bash
npm run admin:verify-email -- --roster .secrets/admin-roster.json --email CORREO_DEL_ADMIN --operator LOGIN_DEL_OPERADOR
```

En Git Bash se admite la misma alternativa directa después de compilar:

```bash
node.exe dist/verify-admin-email.js --roster .secrets/admin-roster.json --email CORREO_DEL_ADMIN --operator LOGIN_DEL_OPERADOR
```

Solicita la contraseña del operador y la contraseña administrativa que se creó, sin mostrarlas. Comprueba la cuenta habilitada y su contraseña antes de enviar. Reutiliza la infraestructura SMTP del registro con `SMTP_URL`, `MAIL_FROM`, TLS obligatorio y sin reintentos automáticos. Requiere que la configuración del registro y su conexión de aplicación estén disponibles, pero no exige publicar los documentos legales para esta verificación.

Envía un código aleatorio de seis dígitos al correo del manifiesto vinculado a la cuenta. Escribirlo únicamente en la misma terminal y ejecución. No enviarlo al equipo por chat ni ponerlo en argumentos. El mensaje es de verificación inicial, no de inicio de sesión ni recuperación de contraseña. La aceptación SMTP indica que el proveedor aceptó el envío, no que ya apareció en la bandeja; comprobar también spam.

El código caduca a los diez minutos desde su generación, permite cinco intentos, se consume una vez y no se imprime ni se guarda en archivos, auditoría o tablas de desafíos de login. Se mantiene un verificador HMAC con clave efímera privada en esa ejecución. Cancelar o cerrar el proceso descarta su desafío. El tiempo de espera para introducirlo se cancela al alcanzar la caducidad y restaura la terminal. Una reejecución requiere de nuevo credencial de operador y contraseña administrativa, y genera otro desafío; no recupera el código anterior. Los límites son por ejecución privilegiada, no una cuota persistida de un endpoint público. No reutilizar este coordinador como autenticación HTTP.

No se mantiene una transacción abierta durante SMTP ni mientras el titular lee el correo. Después de verificar se bloquea la cuenta, se comprueba nuevamente identidad, correo, contraseña observada y estado, y se comprueba que la prueba no haya vencido por la espera. La fecha de confirmación procede de PostgreSQL. El incremento de versión y la auditoría se confirman en la misma transacción. Un fallo de auditoría o una prueba vencida revierte la confirmación. No se cambia la contraseña ni se crea una sesión/JWT.

Resultado esperado:

```json
{ "status": "confirmed", "id": "UUID_REAL", "emailConfirmed": true }
```

Si ya estaba confirmada, comprueba la contraseña y devuelve `already_confirmed` sin enviar otro mensaje, cambiar la fecha ni incrementar la versión. Si dos operadores verifican simultáneamente, solo una operación cambia la cuenta. Una confirmación perdida durante COMMIT se recupera consultando/reintentando el mismo correo, sin forzar fechas manuales.

| Código                                   | Acción                                                                                                  |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `ADMIN_ACCOUNT_NOT_FOUND`                | Aprovisionar primero la cuenta o revisar que siga habilitada.                                           |
| `ADMIN_PASSWORD_REJECTED`                | Usar la contraseña de la cuenta administrativa; no la maestra SQL ni SMTP.                              |
| `ADMIN_EMAIL_INFRASTRUCTURE_UNAVAILABLE` | Revisar configuración de registro, claves y conexión de aplicación.                                     |
| `ADMIN_EMAIL_DELIVERY_FAILED`            | Revisar SMTP/remitente y disponibilidad del proveedor. La cuenta permanece sin confirmar.               |
| `ADMIN_EMAIL_CODE_EXPIRED`               | Ejecutar nuevamente y recibir un código nuevo.                                                          |
| `ADMIN_EMAIL_CODE_REJECTED`              | Se agotaron los intentos o el desafío ya no admite verificación. Reejecutar el proceso autorizado.      |
| `ADMIN_ACCOUNT_CHANGED`                  | La identidad, contraseña o estado cambió durante el flujo. Revisar y empezar de nuevo; no sobrescribir. |

Confirmar este correo no acredita que estén implementados el login administrativo HTTP, JWT, permisos o el panel. Esos bloques conservan su integración funcional con Uzzi.

## Validación

La suite `database/tests/aprovisionamiento-admin.integration.ts` solo admite PostgreSQL local desechable `criterika_prueba_*`, con conexiones separadas de aplicación y operador. Comprueba hash real, confirmación nula, ausencia de estado de jugador, auditoría sin secretos, repetición sin cambios, concurrencia, conflictos, rechazo del rol de aplicación y rollback ante fallo de auditoría. No utiliza RDS, cuentas institucionales ni correo externo.

La suite de confirmación cubre contraseña/código, caducidad, agotamiento, cancelación, error SMTP, concurrencia, cambios de contraseña y rollback de auditoría. El código efímero tiene pruebas unitarias de consumo, vencimiento y ausencia de secretos serializables. Las pruebas usan únicamente datos ficticios.

Los correos reales del equipo se entregan como configuración local, no como constantes del código ni datos de prueba. La publicación legal es un paso separado; confirmar el correo no publica documentos.
