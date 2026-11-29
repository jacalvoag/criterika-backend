# Operar el despliegue de Criterika en AWS

Estado documentado el 28 de noviembre de 2026 (America/Mexico_City). La infraestructura y el despliegue automático están comprobados; el registro real continúa pendiente de la publicación legal y de sus pruebas de correo.

## Arquitectura instalada

| Componente | Configuración |
| --- | --- |
| Región de los recursos | México Central, `mx-central-1` |
| API pública | https://criterika.duckdns.org |
| Salud | `GET /api/v1/health` |
| EC2 | `criterika-api-dev`, `i-06df2e963abee7aa7` |
| Sistema y arquitectura | Ubuntu Server 24.04 LTS, x86_64 |
| Capacidad | t3.micro, 2 vCPU, 1 GiB; créditos Standard |
| Volumen raíz | 20 GiB gp3 cifrado, 3000 IOPS, 125 MiB/s |
| VPC y subred | `vpc-0add68557fe069445`; `subnet-0255c374531e295f6`, mx-central-1a |
| IP elástica | `78.12.200.100`, `eipalloc-0c183f876dea26145` |
| RDS | `criterika-dev`, base `criterika`, PostgreSQL 18 |
| Endpoint PostgreSQL | `criterika-dev.c1cocci6mnqg.mx-central-1.rds.amazonaws.com:5432` |
| Grupo de EC2 | `sg-0c437855929d00629`, entradas TCP 80 y 443 |
| Grupo de RDS | `sg-0cf69720138c6db84`, PostgreSQL autorizado desde el grupo de EC2; conserva también las IP de administración existentes |
| Runtime acordado | Node.js 26.13.0 y npm 11.11.0 |
| Artefactos S3 | `criterika-deploy-340514595798-mx-central-1/releases/` |

EC2 y RDS están en la misma VPC. Caddy recibe HTTPS y reenvía la API a `127.0.0.1:3000`. En producción, Node solo escucha en esa dirección y Express confía únicamente en el proxy local. Caddy sobrescribe las cabeceras reenviadas de IP/protocolo y retira `Forwarded` y `X-Real-IP`. Las pantallas web de acceso y los archivos de asociación se sirven desde `/var/www/criterika-mobile/current` cuando están instalados.

El certificado público y la redirección HTTP se gestionan con Caddy. DuckDNS apunta a la IP elástica; no se instaló un actualizador periódico.

## Administración y roles

Desde **AWS CloudShell**, con la identidad administrativa de la cuenta:

```bash
aws ssm start-session --target i-06df2e963abee7aa7 --region mx-central-1
```

CloudShell puede abrirse en una región compatible, como Virginia; los comandos regionales de este entorno deben indicar `mx-central-1`. Dentro de EC2 ya se está en la sesión del servidor: no hace falta ejecutar otro `start-session`.

La instancia se lanzó sin par de claves SSH, con IMDSv2 obligatorio. Su rol `criterika-ec2-role`, asociado mediante `criterika-ec2-profile`, tiene Systems Manager y lectura de los objetos bajo su prefijo `releases/`.

GitHub utiliza otro rol, `criterika-github-deploy-role`, mediante el proveedor OIDC existente. La confianza exige la audiencia `sts.amazonaws.com` y este subject:

```text
repo:jacalvoag@230941869/criterika-backend@1459407796:ref:refs/heads/develop
```

Ese rol puede subir/leer sus artefactos, enviar `AWS-RunShellScript` a la EC2 indicada y consultar el resultado. `GetCommandInvocation` usa recurso `*` porque la acción no admite delimitación por recurso.

## Procesos y configuración privada

| Servicio | Usuario Linux | Entorno | Entrada compilada |
| --- | --- | --- | --- |
| `criterika-api.service` | `criterika` | `/etc/criterika/api.env` | `dist/main.js` |
| `criterika-registration-worker.service` | `criterika` | `/etc/criterika/api.env` | `dist/run-registration-worker.js` |
| `criterika-purge-worker.service` | `criterika-maintenance` | `/etc/criterika/maintenance.env` | `dist/run-purge-worker.js` |

Los servicios se ejecutan sin root, reinician ante fallos, están habilitados al arrancar y reciben SIGTERM para cerrar conexiones. Se usa un único proceso HTTP. Las purgas se planifican mediante servicio continuo; no se añadió un temporizador paralelo.

- `api.env` y `maintenance.env`: root:root, modo 600; systemd suministra las variables a cada servicio.
- `/etc/criterika/keys`: root:criterika, modo 750.
- `/etc/criterika/keys/jwt-private.pem`: root:criterika, modo 640.
- CA regional: `/etc/criterika/certs/mx-central-1-bundle.pem`, pública y legible por los servicios.
- Versiones y enlaces: `/opt/criterika/releases/`, `/opt/criterika/current`, `/opt/criterika/previous`.
- Código instalado: propiedad de root; los procesos de aplicación no lo modifican.
- Caché de instalación: `/var/cache/criterika-npm`, propiedad de `criterika`.

En EC2 se configura `NODE_ENV=production`, `DB_TLS_MODE=verify-full` y `DB_CA_FILE` con la ruta Linux anterior. El pool configurado de la API y correo es 5 por proceso; el trabajador de mantenimiento fuerza un pool de 1.

El login de la API es `criterika_api`. Las purgas usan `criterika_maintenance_worker`, miembro efectivo de `criterika_maintenance`. Su archivo contiene `MAINTENANCE_DB_USER` y `MAINTENANCE_DB_PASSWORD`; `DB_USER=criterika_api` permite comprobar que sean distintos. Las credenciales de mantenimiento se mantienen fuera de `api.env`.

Las cuatro claves de registro/idempotencia y la clave JWT se trasladaron conservando los valores existentes. No se regeneran durante el despliegue. Las contraseñas, claves, SMTP y datos privados se suministran en EC2 y quedan fuera de Git, artefactos y documentación. El remitente SMTP debe estar autorizado en Brevo.

## Flujo de despliegue

El [workflow](../../.github/workflows/deploy.yml) valida tipos, lint, suites unitarias/HTTP ordinarias, scripts Bash, ShellCheck, sintaxis Python y compilación/empaquetado. Las pruebas PostgreSQL que requieren banderas explícitas no se activan en ese workflow.

Los PR contra `develop` y la rama de preparación validan sin desplegar. Los push a `develop`, o una ejecución manual seleccionando esa rama, pueden desplegar después de validar. `main` no es actualmente la rama de despliegue.

1. [Empaquetar](../../deploy/package-release.sh): compilados, manifiestos npm, scripts operativos y unidades; identifica la release por commit, ejecución e intento y genera SHA-256.
2. Subir el archivo y su huella a S3 usando OIDC.
3. Enviar por SSM el [script de descarga](../../deploy/deploy-release.sh) del mismo código validado.
4. Comprobar la huella esperada, entradas permitidas del archivo y marcadores de release; extraer e instalar dependencias de producción como usuario sin root.
5. Dejar el código propiedad de root y ejecutar la [activación](../../deploy/activate-release.sh).
6. Validar unidades, Caddy y la conexión del nuevo backend antes de cambiar la versión activa.
7. Respaldar las unidades y Caddyfile; detener API y ambos trabajadores; sustituir `current`, instalar configuración y reiniciar.
8. Comprobar los cuatro servicios y el cuerpo de salud localmente y por HTTPS. El despliegue automático exige además que `GET /api/v1/me/attempts/current` sin sesión responda por HTTPS con 401 y `AUTHENTICATION_REQUIRED`. Registrar la versión anterior en `previous`.
9. Aplicar [retención local](../../deploy/prune-releases.py) después de una activación correcta.
10. Esperar el estado terminal de SSM, exigir código 0 y comprobar la API pública desde el runner.

El deploy tiene exclusión mutua y la activación/retención comparten otro bloqueo. Los comandos SSM tienen tiempo de ejecución limitado y el workflow espera explícitamente su resultado.

## Comprobaciones y diagnóstico

Ejecutar **dentro de EC2**, uno por uno:

```bash
systemctl is-active caddy.service criterika-api.service criterika-registration-worker.service criterika-purge-worker.service
sudo ss -ltnp 'sport = :3000'
readlink -e /opt/criterika/current
readlink -e /opt/criterika/previous
sudo journalctl -u criterika-api.service -b -n 50 --no-pager
sudo journalctl -u criterika-registration-worker.service -u criterika-purge-worker.service -b -n 50 --no-pager
free -h
df -h /
```

Desde un cliente externo:

```bash
curl -i --max-time 20 https://criterika.duckdns.org/api/v1/health
curl -i --max-time 20 http://criterika.duckdns.org/api/v1/health
```

Salud consulta PostgreSQL en el momento de la petición; no acredita por sí misma SMTP, documentos legales o todos los procesos funcionales. Esperar HTTPS 200 con `estado: OK`, `Cache-Control: no-store` y HTTP 308 hacia HTTPS conservando la ruta.

## Publicar el enlace de recuperación

1. Compilar el proyecto móvil con `npx expo export --platform web`, configurando `EXPO_PUBLIC_API_URL` con el origen HTTPS de la API. Preparar un directorio de release legible por Caddy en `/var/www/criterika-mobile/releases/<id>` con `index.html`, `assets`, `_expo` y `favicon.ico` de la exportación.
2. Para abrir directamente en Android o iOS, colocar en `.well-known` los archivos `assetlinks.json` y `apple-app-site-association` de las plataformas distribuidas, con las identidades y firmas de la app instalada. La pantalla web puede publicarse antes de tener esos datos.
3. Una vez completa la release, apuntar `/var/www/criterika-mobile/current` a ella. Conservar la anterior hasta verificar el cambio. Comprobar por HTTPS que `/nueva-contrasena` entrega el HTML, sus recursos cargan y cada archivo de asociación instalado entrega JSON sin redirecciones.
4. Una vez accesible la página, configurar `PASSWORD_RECOVERY_URL` en `/etc/criterika/api.env` con el origen HTTPS y la ruta `/nueva-contrasena`. Reiniciar `criterika-api.service` y `criterika-registration-worker.service`. Probar la recepción de Brevo y el cambio de contraseña con una cuenta de prueba habilitada y de correo confirmado.

Para ejecutar comprobadores compilados con la identidad y entorno reales:

```bash
sudo systemd-run --unit=criterika-check-db --collect --wait --pipe --property=User=criterika --property=Group=criterika --property=EnvironmentFile=/etc/criterika/api.env --property=WorkingDirectory=/opt/criterika/current /usr/local/bin/node dist/check-database.js
```

```bash
sudo systemd-run --unit=criterika-check-registration --collect --wait --pipe --property=User=criterika --property=Group=criterika --property=EnvironmentFile=/etc/criterika/api.env --property=WorkingDirectory=/opt/criterika/current /usr/local/bin/node dist/check-registration.js
```

El segundo comprueba documentos vigentes y autenticación SMTP; no envía correos. `legal:check` comprueba un paquete de archivos con `--bundle`, conforme a [la guía de publicación](../development/carga-legal-inicial.md). No sustituye la lectura de documentos vigentes desde RDS.

Un `DB_CONNECTION_FAILED` es un diagnóstico general. En la instalación se aisló un `ENOTFOUND` debido a un `DB_HOST` incorrecto en el archivo del servidor; se corrigió sin cambiar contraseñas ni permisos.

## Rollback

Si falla la activación después de empezar a cambiar los servicios, el script restaura el enlace activo, el enlace anterior, las unidades y Caddyfile respaldados; reinicia API y ambos trabajadores y vuelve a comprobar servicios y HTTPS. El proceso devuelve fallo aunque la restauración haya sido correcta, para que Actions informe del incidente.

Para una reversión manual de código, identificar primero la versión deseada y preparar una copia estable del activador. Estos comandos reinician servicios:

```bash
sudo install -o root -g root -m 755 /opt/criterika/current/deploy/activate-release.sh /usr/local/sbin/criterika-activate-release
criterika_previous_id=$(basename "$(readlink -e /opt/criterika/previous)")
sudo /usr/local/sbin/criterika-activate-release "$criterika_previous_id"
```

La copia en `/usr/local/sbin` permite conservar la herramienta si se vuelve a una release inicial que no la incluía. El activador requiere una release ya instalada con sus dependencias y marcadores.

El rollback de código no revierte cambios de esquema ni recupera datos eliminados por las purgas. Las migraciones y las restauraciones de base se gestionan de forma separada y compatible.

## Retención

En EC2 se conservan hasta cinco directorios elegibles. `current` y `previous` siempre quedan reservados; el resto se elige por la fecha de modificación más reciente del directorio.

La simulación por defecto muestra `PROTEGIDA`, `CONSERVAR` y `ELIMINAR`. `--apply` efectúa las eliminaciones. Se rechazan enlaces protegidos inválidos antes de borrar y se omiten carpetas ajenas, staging y enlaces entre los candidatos.

```bash
sudo python3 /opt/criterika/current/deploy/prune-releases.py
```

La retención implementada limpia las carpetas locales. El flujo conserva los artefactos de S3; no incorpora una expiración por edad que pueda retirar el paquete activo o anterior. Este bucket es para código, no para datos de usuarios ni respaldos de RDS.

## Evidencia y alcance

| Comprobación | Resultado |
| --- | --- |
| PostgreSQL desde EC2 y desde Node | PostgreSQL 18, TLSv1.3 y certificado verificado; login de API y mantenimiento separados |
| SMTP desde EC2 | Autenticación correcta; recepción de registro aún pendiente |
| HTTP, HTTPS y escucha interna | HTTP 308, HTTPS 200 y Node en 127.0.0.1:3000 |
| Reinicio de EC2 | Caddy y los tres servicios arrancaron automáticamente; trabajadores emitieron ciclos sin fallos |
| Despliegue inicial automático | [Ejecución 46228106311](https://github.com/jacalvoag/criterika-backend/actions/runs/46228106311), commit 42a02950, OIDC/S3/SSM y comprobación pública correctos |
| Rollback inducido | Copia con trabajador de correo fallido; código 1, restauración de servicios, enlaces y configuración; HTTPS 200 posterior |
| Evidencia del rollback | Registro conservado por el operador en `/var/log/criterika/rollback-test-42a02950.log`; copia de prueba retirada |
| Cabeceras IP manipuladas | 65 peticiones con valores distintos: 60 respuestas 200 y 5 respuestas 429 |
| Retención | Simulación real con activa/anterior protegidas; [ejecución 46230675603](https://github.com/jacalvoag/criterika-backend/actions/runs/46230675603) aplicó máximo 5 y pasó HTTPS |
| Memoria inicial con API y dos trabajadores | 449 MiB disponibles de 909 MiB visibles en la medición aportada; sin swap |

La retención automática mostró cinco candidatas y protegió sus dos enlaces. Esa ejecución no necesitó eliminar excedentes; la eliminación y los casos de protección se ejercitaron con carpetas temporales. La prueba temporal incluyó las dos protegidas más antiguas, simulación, enlaces rotos, ausencia de previous y bloqueo concurrente; no es una suite versionada del repositorio.

## Pendientes para la aceptación funcional completa

- Resolver la revisión y publicar los documentos legales finales mediante el procedimiento existente, con administrador confirmado y auditoría. La última consulta real mostró cero documentos y `LEGAL_CONFIGURATION_MISSING`; los archivos rc2 siguen en borrador.
- Repetir `check-registration.js` hasta obtener base, documentos y SMTP correctos; probar registro, recepción real, verificación, reenvío y procesamiento de pendientes tras detener/reanudar el trabajador con cuentas de prueba autorizadas.
- Comprobar los flujos de acceso implementados desde sus consumidores. El arranque de una ruta o un resultado HTTP de salud no acredita su recorrido funcional completo.
- Probar con datos de prueba identificados las retenciones y el mantenimiento que correspondan. Los ciclos observados con cero candidatos y sin fallos no demuestran todos los casos de eliminación.
- Mantener explícito el alcance de purgas: registros pendientes, desafíos, sesiones y respuestas idempotentes; no atribuirle por eso toda la ejecución de ARCO, inactividad, eliminación de archivos o restauración de respaldos.
- Completar las políticas y pruebas pendientes de privacidad, inactividad, copias y restauración conforme a lo declarado en los documentos legales.

La infraestructura operativa no equivale al cierre de estos pendientes. La promoción futura a `main` deberá cambiar coordinadamente el workflow y la confianza IAM.
