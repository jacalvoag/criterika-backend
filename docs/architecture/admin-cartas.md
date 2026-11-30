# Administración de cartas y evoluciones (bloque A5)

Ocho operaciones bajo `/api/v1/admin`. Reutilizan los guards administrativos, el permiso explícito `ADMIN_MANAGE` por operación (se rechaza si falta) y el límite de tasa por dirección antes de la autenticación (60/min lecturas, 20/min escrituras). No se otorga nada a jugadores: la carta se consulta con soluciones de administración y solo su última revisión publicada llega al jugador.

| Operación                                                          | Efecto                                                                                                                           |
| ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------- |
| `GET /admin/units/{unitId}/card`                                   | Carta de la unidad; 404 si no la tiene. ETag: versión de la carta.                                                               |
| `PUT /admin/units/{unitId}/card`                                   | Crea la carta única de la unidad o modifica su borrador. `If-Match` de la unidad; el ETag devuelto es el de la carta.            |
| `GET /admin/cards/{cardId}`                                        | Carta administrativa con tres evoluciones, precios fijos (150/350/500) y `tieneCambiosSinPublicar`.                              |
| `POST /admin/cards/{cardId}/publish`                               | Copia el borrador a lo publicado. Exige imagen base y tres imágenes distintas de evoluciones; motivo obligatorio.                |
| `POST /admin/cards/{cardId}/disable` · `enable`                    | Deshabilita una carta publicada; habilita una deshabilitada que se publicó antes. No cambia lo publicado ni quita adquisiciones. |
| `POST /admin/cards/{cardId}/evolutions/{stage}/disable` · `enable` | Alterna la compra de una etapa (1 a 3); no borra etapas adquiridas ni salta el requisito secuencial.                             |

## Escrituras

Todas pasan por `AdminWriteExecutor` (bloqueo de cuenta y sesión, clave de idempotencia, revalidación de sesión tras cada espera y antes de confirmar). La auditoría la escriben los disparadores de la base con el administrador de la sesión y el motivo. Cualquier rechazo revierte efecto, clave y auditoría. `Idempotency-Key` UUID; `If-Match` fuerte `"v<n>"` (428 si falta, 400 si está mal formado, 412 si no coincide).

## Versiones

- El PUT compara la versión de la unidad, como indica el contrato. Crear o editar el borrador y publicar, deshabilitar o habilitar la carta suben la versión de la unidad, porque las advertencias de la unidad dependen de su carta. Dos guardados con la misma versión de unidad producen un 200 y un 412.
- Publicar, deshabilitar, habilitar y las operaciones de etapa comparan la versión de la carta, que sube con cada cambio, también el de una etapa.
- Todo escritor bloquea primero la unidad y luego la carta, el orden de las transiciones de unidad, así que no hay interbloqueos.

## Borrador

`nombre` y `descripcion` son obligatorios. `imagenBaseMediaId` omitido conserva la imagen; `null` la limpia. `evoluciones` omitido conserva las tres imágenes; presente las reemplaza todas (las etapas no indicadas quedan sin imagen). Etapas repetidas son 422; forma incorrecta (campos desconocidos, etapa fuera de 1 a 3, más de tres etapas) es 400. El borrador admite imágenes faltantes.

Cada imagen debe existir, estar `ACTIVO`, ser PNG, JPEG o WebP y haberse subido para esa posición (`CARTA_BASE` para la base, `EVOLUCION` para las etapas): `MEDIA_NOT_FOUND`, `MEDIA_NOT_ACTIVE`, `MEDIA_NOT_IMAGE`, `MEDIA_WRONG_USE` en 422 con la ruta. Las imágenes quedan bloqueadas con `FOR SHARE` durante la operación. Crear la carta de una unidad con estructura fijada es 409 `STRUCTURE_LOCKED`; editar su borrador está permitido.

## Publicación

Un error por requisito en un solo 422: `MISSING_BASE_IMAGE`, `MISSING_EVOLUTION_IMAGE`, `DUPLICATE_IMAGE` (reutiliza `validateCardPublication`) más los errores de imagen anteriores, que se revalidan al publicar. Una carta publicada sin cambios, o deshabilitada, es 409 `STATE_CONFLICT`. Con cambios, publicar los promueve sin quitar adquisiciones.

## Advertencia de etapas

Deshabilitar una etapa cuando alguna posterior sigue habilitada deja esas etapas temporalmente inaccesibles, y el contrato pide advertirlo. `AdminCard` es un esquema cerrado sin campo para eso, así que la advertencia va en el encabezado `X-Admin-Warning: LATER_STAGES_UNREACHABLE`, documentado en el OpenAPI como `components/headers/AdminWarning` y referenciado en la respuesta 200 de `disableEvolution`.

- Aparece solo al deshabilitar una etapa (`.../evolutions/{stage}/disable`) cuando existe una etapa posterior habilitada, calculado sobre la carta devuelta. Habilitar nunca lo emite.
- En una repetición idempotente se recalcula sobre la respuesta original almacenada, de modo que el replay trae el mismo encabezado que el original.
- No retira etapas adquiridas ni salta el orden secuencial de compra; la disponibilidad editorial no sustituye la autorización de compra del jugador.

## Pruebas

- Unitarias: `admin-card-request.spec`, `admin-card-view.spec`, `admin-card.service.spec`.
- HTTP con guards reales y servicio simulado: `test/admin-cards.e2e-spec.ts`.
- PostgreSQL desechable (`ADMIN_CARDS_HTTP_TEST=1`, configuración e2e): `test/admin-cards-postgres.e2e-spec.ts`, con esperas observadas mediante `pg_blocking_pids`, revocación de sesión durante una espera y datos ficticios.
- Mutaciones comprobadas (restauradas): publicar sin reglas, sin revalidar imágenes, sin subir la unidad, sin copiar etapas, `tieneCambios` siempre falso, republicar sin cambios, borrar imágenes al omitir evoluciones, advertencia siempre, versión de carta sin subir con etapas y bloqueo de unidad sin `FOR UPDATE`.

No ejecutado: RDS, S3, varias instancias ni dispositivo real. Los medios que sustituye una edición no se programan para borrado; el ciclo de vida de los archivos es del bloque de medios.
