# Avatar y medios protegidos por HTTP (P7, backend)

Implementa `PUT /me/avatar`, `DELETE /me/avatar` y `GET /media/{mediaId}` (prefijo `/api/v1`) para la sesión de jugador. Se compone con los medios administrativos de A6 (#116, ver `admin-medios.md`): comparte con ellos los adaptadores de `src/infrastructure/storage/`, el procesador de imágenes y el ciclo de borrado de archivos. La evidencia de privacidad (P5) debe reutilizar las mismas piezas, no duplicarlas.

## Piezas

| Pieza | Responsabilidad |
| --- | --- |
| `media/player-media-http.controller.ts` | Entrada HTTP delgada: clave de idempotencia, multipart, cabeceras y traducción a problem+json. |
| `media/multipart-upload.ts` | Lee un único campo `archivo` sin pasar de 5 MiB + 16 KiB: rechaza un `Content-Length` mayor sin leer y corta un cuerpo real mayor al cruzar el límite. |
| `media/image-sanitizer.ts` | Contrato de avatar sobre `MediaImageProcessor` de A6 (`media-image-processor.ts`), que decodifica y vuelve a codificar; aquí solo se traducen los rechazos y se conserva el primer cuadro de una animación. |
| `media/player-media.service.ts` | Orden clave → reserva → escritura protegida → activación, revalidación de sesión, compensación y lectura autorizada. |
| `media/repositories/player-media.repository.ts` | SQL de `archivos` y `cuentas.avatar_archivo_id`: reserva, bloqueo de la reserva, activación, abandono y la regla de lectura en una sola consulta. |
| `media/media-objects.port.ts` | Puerto `MediaObjects` (`put` sin sobrescribir y con señal de cancelación, `read`) y token `MEDIA_OBJECTS`. |
| `infrastructure/storage/storage-settings.ts` | `privacyMediaObjects(env)`: mismo bucket y prefijo `PRIVACY_S3_*` que la exportación y el worker; el `put` es el de `S3ObjectStorage`, que acepta la señal de timeout. |
| `database/idempotency-store.ts` | `probe`: resuelve una clave conocida sin dejar un reclamo nuevo (`SAVEPOINT`). |
| `system/repositories/integral-retention.repository.ts` | El barrido de medios sin uso también retira reservas de avatar `REGISTRADO` de más de una hora, con `SKIP LOCKED`. |
| `system/repositories/file-deletion.repository.ts` | El ciclo de borrado procesa evidencia de privacidad y medios de contenido de A6 y, además, avatares pendientes que ninguna cuenta referencia. |

## Almacenamiento y coordinación

No hay bucket nuevo. La clave es `${PRIVACY_S3_PREFIX}media/avatar/<uuid>`, generada por el servidor y nunca enviada al cliente. Así la exportación personal (`personal-export.ts`) ya incluye el avatar en base64 y el worker (`run-purge-worker.ts`) ya puede borrarlo con todas sus versiones.

SQL y S3 no son una transacción. El reemplazo sigue el mismo protocolo que los medios administrativos de A6 (`admin-media.service.ts`):

1. **Intención primero.** Transacción corta: bloqueo de cuenta y sesión, `probe` de la clave y sesión vigente con un instante nuevo. Una clave conocida responde aquí, sin reserva ni escritura: repetición confirmada (mismo recibo), otro archivo (409 `IDEMPOTENCY_KEY_REUSED`), en curso o vencida (409). Solo una clave desconocida sigue, y en la misma transacción se registra la reserva: fila `AVATAR` en `REGISTRADO` con su `clave_objeto` y sin plazo. Desde ese COMMIT cualquier objeto con resultado incierto es localizable.
2. **Escritura protegida.** Transacción con la clave: bloqueo de cuenta y sesión, reclamo de la clave (un gemelo concurrente espera aquí y repite la respuesta sin escribir), sesión, `SELECT … FOR UPDATE` de la reserva (sigue `REGISTRADO`, del mismo dueño y con la misma clave de objeto), sesión otra vez con un instante nuevo porque ese bloqueo puede esperar, `put-object` con `--if-none-match *` y timeout de 20 s, activación (`REGISTRADO` → `ACTIVO`), cambio de `avatar_archivo_id` con `version + 1`, el anterior a `PENDIENTE_BORRADO` con plazo inmediato, sesión otra vez y respuesta guardada.
3. **Compensación.** Si la carga no quedó confirmada, la reserva pasa a `PENDIENTE_BORRADO` con 5 minutos de gracia (más que el timeout del PUT). Solo cambia una fila que siga `REGISTRADO`: si se perdió el acuse de un COMMIT que sí ocurrió, el avatar confirmado no se toca. Si la compensación falla, la fila queda `REGISTRADO` con su clave y la toma el barrido.

Coordinación con mantenimiento, igual que en A6:

- El barrido de medios sin uso (`sweepUnusedMedia`) toma reservas de avatar `REGISTRADO` de más de una hora con `FOR UPDATE SKIP LOCKED`. Mientras una carga sostiene la reserva, el barrido la salta. Si el barrido la retiró primero, el bloqueo de la carga ya no la encuentra y no hay PUT (409).
- Ningún plazo corre durante la escritura: la reserva no vence, así que una pausa larga dentro del PUT no la convierte en borrable. El ciclo de borrado solo ve filas `PENDIENTE_BORRADO`, a las que se llega cuando ya no puede empezar otra escritura.
- Un PUT que sí llegó a S3 se borra con su fila; uno que no llegó responde `ABSENT`. El avatar vigente nunca entra en la lista del worker, aunque una inconsistencia lo dejara pendiente.

### Condición del worker

`listDue` y `countHeld` usan una sola condición, `DELETABLE`, que suma las dos reglas sin que una sustituya a la otra:

- `uso IN ('EVIDENCIA_PRIVACIDAD','CARTA_BASE','EVOLUCION','ILUSTRACION_UNIDAD')`: evidencia y medios de contenido de A6. Su programación (eliminación administrativa y barrido de medios sin uso o de reservas abandonadas) ya comprobó las referencias bajo bloqueo.
- `uso = 'AVATAR'` sin ninguna `cuentas.avatar_archivo_id` que lo apunte: reemplazados, retirados o nunca confirmados. La referencia se vuelve a comprobar al borrar, así que el avatar vigente queda protegido.

Sobre ambas siguen aplicando el plazo, la reserva, los bloqueos de retención y el registro de fallos (`FILE_STORAGE_DELETE_FAILED`, retenidos en `held`). `requestDeletion` sigue programando solo evidencia de privacidad. El barrido de A6 conserva su condición de contenido (`REGISTRADO` de más de una hora o `ACTIVO` sin referencia de más de 24 horas) y suma, aparte, solo las reservas de avatar `REGISTRADO` de más de una hora; nunca un avatar `ACTIVO`. La eliminación administrativa sigue respondiendo 404 para `AVATAR`.

## Validación de la imagen

Antes de decodificar:

- Tipo por firma. Nombre, extensión y `Content-Type` de la parte se ignoran. Otro contenido (PDF, GIF, SVG): 415.
- Tamaño: más de 5 MiB es 413 en el multipart; el sanitizador tampoco decodifica nada mayor.

Decodificación con el `MediaImageProcessor` de A6 (`failOn: 'error'`, `limitInputPixels` de 4096 x 4096, 15 s de procesamiento, `sharp` sin caché y con un hilo, dos procesos simultáneos por instancia). El avatar usa su propia instancia (`avatarImageProcessor`), así que las cargas de jugadores y las administrativas no se bloquean entre sí:

- Lo que `sharp` no puede decodificar, o cuyo formato real no coincide con la firma: 422 `IMAGE_INVALID`.
- Un lado mayor a 4096: 422 `IMAGE_DIMENSIONS_EXCEEDED`. Los lados se leen del encabezado antes de decodificar los píxeles.
- `rotate()` aplica la orientación EXIF y luego la imagen se vuelve a codificar en el mismo formato (PNG con compresión 9, JPEG y WebP con calidad 90), sin metadatos: sin EXIF/GPS, XMP, ICC, texto ni comentarios. Lo posterior al marcador final (por ejemplo un ZIP o script pegado) no sobrevive. WebP y PNG conservan el canal alfa. El resultado tampoco puede pasar de 5 MiB.

Diferencias de contrato con los medios de contenido (las dos usan los mismos límites de bytes y píxeles y los mismos formatos):

| | Avatar (`inspectImage`) | Contenido (`MediaImageProcessor.process`) |
| --- | --- | --- |
| Imagen animada | Conserva el primer cuadro (`animated: 'firstFrame'`) | Rechazo `MEDIA_ANIMATED` |
| Forma del rechazo | Resultado con `UNSUPPORTED_TYPE`, `INVALID_IMAGE` o `DIMENSIONS_EXCEEDED` | Excepción `MediaRejected` con código HTTP y motivo |
| Vacío o sin firma conocida | `UNSUPPORTED_TYPE` (415) | Vacío: `MEDIA_EMPTY` (422); sin firma: 415 |
| Más de 5 MiB | `INVALID_IMAGE` (el multipart ya respondió 413 antes) | `PAYLOAD_TOO_LARGE` (413) |

## Lectura: `GET /media/{mediaId}`

Un jugador con sesión vigente lee un archivo `ACTIVO` solo si es:

| Uso | Regla |
| --- | --- |
| `AVATAR` | Es su avatar vigente (`cuentas.avatar_archivo_id`). |
| `CARTA_BASE` | Imagen base publicada de una carta en `cartas_obtenidas` del jugador. |
| `EVOLUCION` | Imagen publicada de una etapa en `evoluciones_obtenidas` del jugador. |
| `EVIDENCIA_PRIVACIDAD` | Adjunto propio de una solicitud cuyo titular es el jugador. |

Es la misma regla que `collection-card.reader.ts` usa para exponer `imagenBaseMediaId` e `imagenMediaId`. Cualquier otro caso, incluido un ID inexistente, es 404 sin distinguirlo. Después de leer S3 se comprueban tamaño y SHA-256 contra la fila y el derecho se revalida con un instante nuevo. Respuesta: los bytes con `Content-Type` verificado, `Content-Length`, `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `Content-Disposition: inline` (PDF: `attachment`), `Content-Security-Policy: default-src 'none'; sandbox` y `X-Request-Id`. Nunca URL firmada, clave ni token en la URL.

Para Rafael (cartas): el punto de consumo es `GET /api/v1/media/{imagenBaseMediaId | imagenMediaId}` con el Bearer de la sesión, exactamente los IDs que ya entrega la colección. El componente móvil compartido se entrega en `feat/jose-perfil-avatar-mobile`.

## Códigos

| Caso | Respuesta |
| --- | --- |
| Sin Bearer o sesión revocada/vencida | 401 `AUTHENTICATION_REQUIRED` con `WWW-Authenticate: Bearer` |
| Falta `Idempotency-Key` | 400 `IDEMPOTENCY_KEY_REQUIRED` |
| Consulta no declarada, campo distinto de `archivo`, varias partes, multipart mal formado, `mediaId` no UUID | 400 `INVALID_REQUEST` |
| Cuerpo no `multipart/form-data` o archivo que no es PNG/JPEG/WebP | 415 `UNSUPPORTED_MEDIA_TYPE` |
| Más de 5 MiB | 413 `PAYLOAD_TOO_LARGE`, `Connection: close` |
| Sin archivo, imagen dañada o mayor a 4096 | 422 `VALIDATION_FAILED` con `errors[].path = archivo` |
| Misma clave con otro archivo / en curso / vencida / registro ya no activable | 409 |
| Medio no autorizado o inexistente | 404 `RESOURCE_NOT_FOUND` |
| Bucket no configurado o S3 caído | 503 `SERVICE_UNAVAILABLE`, `Retry-After: 5` |

La huella de la clave en `PUT` es el SHA-256 del archivo recibido: reintentar la misma intención con los mismos bytes repite la respuesta sin crear otra reserva ni otro objeto. `DELETE` sin avatar responde 204.

Límites por dirección y minuto: carga y retiro 20; lectura 240 (una pantalla de colección pide una imagen por carta y etapa obtenidas).

## Validación local

- Unitarias: `npx vitest run src/modules/media src/modules/system`.
- PostgreSQL 18 local desechable con el login limitado de la aplicación: `npm run test:persistence -- database/tests/avatar-medios.integration.ts database/tests/avatar-concurrencia.integration.ts database/tests/avatar-idempotencia-carga.integration.ts database/tests/avatar-reserva-carga.integration.ts database/tests/borrado-archivos.integration.ts database/tests/retencion-integral.integration.ts`. `avatar-medios` incluye la regresión conjunta: un medio administrativo programado por la ruta de A6 y un avatar reemplazado se borran en el mismo ciclo, mientras el avatar vigente y la imagen base de una carta siguen `ACTIVO` y sin llamada al almacenamiento.
- `avatar-idempotencia-carga` (R1) y `avatar-reserva-carga` (R2) usan SQL, sesiones, idempotencia, barrido y ciclo de borrado reales; solo el almacenamiento es un mapa en memoria. La coordinación se observa con bloqueos reales y `pg_blocking_pids`, no con esperas: la prueba sostiene la cuenta, la reserva o el barrido abierto y suelta cuando ve a la carga bloqueada. Bloqueos y conexiones se liberan en `finally`.
  - R1: primera carga; repetición con un solo `put` y una sola reserva; misma clave con otro archivo sin escritura; dos peticiones concurrentes con un solo efecto; acuse de COMMIT perdido, reintento que recupera el recibo y mantenimiento que conserva el avatar.
  - R2: mantenimiento gana antes de proteger la reserva (sin `put`); la carga gana (el barrido la salta y otro escritor espera); pausa dentro del PUT que cruza todo plazo sin dejar objeto huérfano; sesión vencida mientras espera la reserva (401, sin activación); PUT con acuse perdido y compensación fallida (la fila queda `REGISTRADO` con su clave y el barrido y el ciclo la retiran).
- HTTP con `AppModule`, guards y PostgreSQL reales: `AVATAR_HTTP_TEST=1 npm run test:e2e -- test/player-avatar-postgres.e2e-spec.ts`. Es la única prueba con un doble: `MEDIA_OBJECTS` en memoria en lugar de S3.
- Medios administrativos de A6: `ADMIN_MEDIA_HTTP_TEST=1 npm run test:e2e -- test/admin-media-postgres.e2e-spec.ts`. Exige la base desechable con la migración 0011 registrada.

No se probó contra RDS ni contra el bucket real, y no se ejecutó el worker contra S3.

## Pendiente

- Acceso `ADMINISTRADOR` a `/media/{mediaId}` (gestión de contenido y expedientes) con la autorización administrativa de A6/A9.
- Adjuntos de evidencia (P5): el contrato es distinto (PDF, 10 MiB, cinco por solicitud); debe reutilizar `MediaObjects`, el lector multipart y la regla de lectura, no otro almacenamiento.
- Aceptación en AWS para José: con `PRIVACY_S3_BUCKET`, `PRIVACY_S3_PREFIX` y `AWS_REGION` del despliegue, cargar un PNG con EXIF desde una cuenta ficticia, comprobar que el objeto existe bajo `media/avatar/`, que `GET /media/{id}` devuelve la imagen sin EXIF, reemplazarla, esperar el ciclo de `maintenance:purge` y comprobar que el objeto anterior y sus versiones desaparecieron.
