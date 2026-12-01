# Avatar y medios protegidos por HTTP (P7, backend)

Implementa `PUT /me/avatar`, `DELETE /me/avatar` y `GET /media/{mediaId}` (prefijo `/api/v1`) para la sesión de jugador. Se compone con los medios administrativos de A6 (#116, ver `admin-medios.md`): comparte con ellos los adaptadores de `src/infrastructure/storage/`, el procesador de imágenes y el ciclo de borrado de archivos. La evidencia de privacidad (P5) debe reutilizar las mismas piezas, no duplicarlas.

## Piezas

| Pieza | Responsabilidad |
| --- | --- |
| `media/player-media-http.controller.ts` | Entrada HTTP delgada: clave de idempotencia, multipart, cabeceras y traducción a problem+json. |
| `media/multipart-upload.ts` | Lee un único campo `archivo` sin pasar de 5 MiB + 16 KiB: rechaza un `Content-Length` mayor sin leer y corta un cuerpo real mayor al cruzar el límite. |
| `media/image-sanitizer.ts` | Contrato de avatar sobre `MediaImageProcessor` de A6 (`media-image-processor.ts`), que decodifica y vuelve a codificar; aquí solo se traducen los rechazos y se conserva el primer cuadro de una animación. |
| `media/player-media.service.ts` | Orden registro → almacenamiento → activación, idempotencia, revalidación de sesión y lectura autorizada. |
| `media/repositories/player-media.repository.ts` | SQL de `archivos` y `cuentas.avatar_archivo_id`; la regla de lectura vive en una sola consulta. |
| `media/media-objects.port.ts` | Puerto `MediaObjects` (`put` sin sobrescribir, `read`) y token `MEDIA_OBJECTS`. |
| `infrastructure/storage/storage-settings.ts` | `privacyMediaObjects(env)`: mismo bucket y prefijo `PRIVACY_S3_*` que la exportación y el worker. |
| `system/repositories/file-deletion.repository.ts` | El ciclo de borrado procesa evidencia de privacidad y medios de contenido de A6 y, además, avatares pendientes que ninguna cuenta referencia. |

## Almacenamiento y coordinación

No hay bucket nuevo. La clave es `${PRIVACY_S3_PREFIX}media/avatar/<uuid>`, generada por el servidor y nunca enviada al cliente. Así la exportación personal (`personal-export.ts`) ya incluye el avatar en base64 y el worker (`run-purge-worker.ts`) ya puede borrarlo con todas sus versiones.

SQL y S3 no son una transacción. El reemplazo usa la coordinación de dos fases existente de `archivos`:

1. Transacción corta: sesión vigente y fila `AVATAR` en `PENDIENTE_BORRADO` con `eliminar_despues_de = ahora + 1 h`.
2. Fuera de SQL: `put-object` con `--if-none-match *` de la imagen ya recodificada.
3. Transacción con la clave: bloqueo de cuenta y sesión, reclamo de clave, sesión, activación (`ACTIVO` solo si sigue pendiente, sin reserva y antes del plazo), cambio de `avatar_archivo_id` con `version + 1`, el anterior a `PENDIENTE_BORRADO` con plazo inmediato, sesión otra vez y respuesta guardada.

Si algo falla entre pasos, la fila queda pendiente y el worker la borra al vencer; un `put` que sí llegó a S3 se borra con ella y uno que no llegó responde `ABSENT`. Si el worker ya reservó la fila, la activación responde 409 y no se pierde el avatar anterior. El avatar vigente nunca entra en la lista del worker, aunque una inconsistencia lo dejara pendiente.

### Condición del worker

`listDue` y `countHeld` usan una sola condición, `DELETABLE`, que suma las dos reglas sin que una sustituya a la otra:

- `uso IN ('EVIDENCIA_PRIVACIDAD','CARTA_BASE','EVOLUCION','ILUSTRACION_UNIDAD')`: evidencia y medios de contenido de A6. Su programación (eliminación administrativa y barrido de medios sin uso o de reservas abandonadas) ya comprobó las referencias bajo bloqueo.
- `uso = 'AVATAR'` sin ninguna `cuentas.avatar_archivo_id` que lo apunte: reemplazados, retirados o nunca confirmados. La referencia se vuelve a comprobar al borrar, así que el avatar vigente queda protegido.

Sobre ambas siguen aplicando el plazo, la reserva, los bloqueos de retención y el registro de fallos (`FILE_STORAGE_DELETE_FAILED`, retenidos en `held`). `requestDeletion` sigue programando solo evidencia de privacidad. Ni el barrido de A6 (solo `ACTIVO` o `REGISTRADO` de contenido) ni su eliminación administrativa (404 para `AVATAR`) tocan avatares.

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

La huella de la clave en `PUT` es el SHA-256 del archivo recibido: reintentar la misma intención con los mismos bytes repite la respuesta. Un reintento sube otro objeto pendiente que el worker limpia. `DELETE` sin avatar responde 204.

Límites por dirección y minuto: carga y retiro 20; lectura 240 (una pantalla de colección pide una imagen por carta y etapa obtenidas).

## Validación local

- Unitarias: `npx vitest run src/modules/media src/modules/system`.
- PostgreSQL 18 local desechable con el login limitado de la aplicación: `npm run test:persistence -- database/tests/avatar-medios.integration.ts database/tests/avatar-concurrencia.integration.ts database/tests/borrado-archivos.integration.ts`. `avatar-medios` incluye la regresión conjunta: un medio administrativo programado por la ruta de A6 y un avatar reemplazado se borran en el mismo ciclo, mientras el avatar vigente y la imagen base de una carta siguen `ACTIVO` y sin llamada al almacenamiento.
- HTTP con `AppModule`, guards y PostgreSQL reales: `AVATAR_HTTP_TEST=1 npm run test:e2e -- test/player-avatar-postgres.e2e-spec.ts`. Es la única prueba con un doble: `MEDIA_OBJECTS` en memoria en lugar de S3.
- Medios administrativos de A6: `ADMIN_MEDIA_HTTP_TEST=1 npm run test:e2e -- test/admin-media-postgres.e2e-spec.ts`. Exige la base desechable con la migración 0011 registrada.

No se probó contra RDS ni contra el bucket real, y no se ejecutó el worker contra S3.

## Pendiente

- Acceso `ADMINISTRADOR` a `/media/{mediaId}` (gestión de contenido y expedientes) con la autorización administrativa de A6/A9.
- Adjuntos de evidencia (P5): el contrato es distinto (PDF, 10 MiB, cinco por solicitud); debe reutilizar `MediaObjects`, el lector multipart y la regla de lectura, no otro almacenamiento.
- Aceptación en AWS para José: con `PRIVACY_S3_BUCKET`, `PRIVACY_S3_PREFIX` y `AWS_REGION` del despliegue, cargar un PNG con EXIF desde una cuenta ficticia, comprobar que el objeto existe bajo `media/avatar/`, que `GET /media/{id}` devuelve la imagen sin EXIF, reemplazarla, esperar el ciclo de `maintenance:purge` y comprobar que el objeto anterior y sus versiones desaparecieron.
