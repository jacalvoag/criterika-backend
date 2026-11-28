# 0003 — Retención, idempotencia, almacenamiento y orden de desarrollo

Estado: adoptada por José el 28 de noviembre de 2026. Son decisiones técnicas del producto tomadas en esa fecha; no son acuerdos anteriores ni afirmaciones sobre plazos impuestos por ley. Antes de publicar un compromiso nuevo para personas usuarias se actualizan los documentos públicos.

Distinción usada en todo el documento: **implementado y validado localmente** no equivale a **operativo y verificado**. Lo segundo exige la prueba en entorno real (sección 7).

## 1. Idempotencia (D2)

- Las marcas se eliminan 30 días después de `expira_en`, solo cuando exista el mecanismo que rechaza claves antiguas aunque su marca ya no exista.
- Una clave vencida no se convierte en una operación nueva.
- Las intenciones nuevas usan UUIDv7, conservando el control SQL de duplicados, ámbito y huella del cuerpo. La fecha se valida con el reloj del servidor: máximo 24 horas de antigüedad y 60 segundos de tolerancia futura, y se revalida tras esperas de bloqueo y antes de aceptar efectos.
- Las ventanas actuales de replay se mantienen, incluida la menor para respuestas con tokens. UUIDv7 no sustituye la idempotencia ni las amplía.
- Transición: el formato antiguo se admite 30 días desde el despliegue del protocolo nuevo y se conservan sus marcas. Después se rechaza antes de buscar o crear intenciones. Las fechas de transición se persisten y no se reinician con cada despliegue.
- Una clave antigua solo se depura cuando su plazo terminó y el formato antiguo ya está rechazado.
- Vencido el replay se limpia la respuesta cifrada y se desvincula cuenta o sesión cuando las restricciones lo permiten, conservando el ámbito mínimo.
- El cliente reconcilia operaciones inciertas con consulta de estado o recibo; no genera otra clave automáticamente.
- No se afirma que todo `sessionsBlocked` desaparecerá: cualquier impedimento restante se sigue reportando.
- Ramas propias: protocolo y transición, adaptación de clientes, depuración. `IDEMPOTENCIA` sale de las categorías sin cubrir cuando el conjunto esté integrado y probado.

## 2. Almacenamiento físico (D5)

- Proveedor: Amazon S3, misma cuenta y región que RDS, bucket privado dedicado a evidencias. Acceso público bloqueado, ACL deshabilitadas, cifrado, HTTPS e IAM mínimo. Sin versionado ni replicación al inicio.
- Bucket, región y prefijos configurables; credenciales por la cadena estándar del SDK, sin valores en el código.
- D5 no queda cerrado por existir el contrato y el servicio: faltan adaptador, conexión a `maintenance:purge` y comprobación operativa. Sin configuración real se informa la categoría como pendiente; no hay adaptador ficticio en producción.
- Eliminación recuperable por fases: reservar y marcar en SQL, borrar fuera de la transacción, confirmar después. La reserva se coordina con nuevas referencias y bloqueos para que un archivo seleccionado no pase a estar protegido mientras se elimina.
- Tras el borrado se retiran metadatos innecesarios (clave del objeto, hash, nombre original) y queda el comprobante mínimo.

## 3. Políticas por categoría

| Categoría               | Decisión                                                                                                                                                                                                       |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `IDEMPOTENCIA`          | Respuestas según vencimiento; marcas 30 días después de `expira_en`, con la transición de la sección 1.                                                                                                        |
| Sesiones                | 30 días desde la primera fecha entre vencimiento y revocación; las referencias se resuelven sin saltarse restricciones.                                                                                        |
| `ACEPTACIONES_IP`       | IP eliminada a los 30 días de la aceptación, salvo bloqueo vigente. Evidencia mínima mientras exista la cuenta; al eliminarla, suprimir o disociar identificadores en 30 días, salvo conservación justificada. |
| `AUDITORIA`             | Cada evento según su `expira_en`, hoy generado a 179 días. No se renueva automáticamente.                                                                                                                      |
| `ADJUNTOS`              | Al cesar la necesidad y como máximo 30 días tras el cierre, salvo bloqueo fundado vigente.                                                                                                                     |
| `CONTROLES_ELIMINACION` | 60 días desde la purga confirmada, sin reiniciar al restaurar; antes se comprueba la caducidad de respaldos relevantes y la exclusión externa.                                                                 |
| `DESAFIOS_ARCO`         | Valores usados o vencidos limpiados tras una hora, resolviendo dependencias sin perder el expediente; también para rectificación de correo.                                                                    |
| Exportaciones           | Disponibles como máximo 24 horas; después se elimina archivo y datos de acceso.                                                                                                                                |

Las categorías siguen visibles en `UNCOVERED_CATEGORIES` hasta que exista ejecución completa y probada. `DEPURACION` permanece `PENDIENTE` mientras haya categorías sin cubrir o trabajo vencido pendiente.

### Bloqueos de conservación

Migración nueva (la `0001` no se modifica) con alcance tipado, fundamento, administrador responsable, creación y vencimiento obligatorio. Aplicar y levantar exigen motivo, confirmación reciente y auditoría. El vencimiento ordinario queda separado de la excepción y no se extiende `expira_en`; se resuelve explícitamente la compatibilidad con el límite SQL de auditoría. Al vencer el bloqueo, los datos cuyo plazo ordinario terminó vuelven a ser elegibles. La concurrencia entre bloqueo y eliminación se protege en SQL; una consulta previa aislada no basta.

## 4. Mantenimiento

Proceso separado de la API y del correo, con login dedicado miembro de `criterika_maintenance`. Lote inicial de 20 por categoría, configurable entre 1 y 100; ciclos secuenciales cada cinco segundos. Bloqueos por tarea y filas compatibles con los escritores funcionales. Los fallos transitorios se reintentan en ciclos posteriores; un `COMMIT` incierto no se repite a ciegas. Una fila por tarea: `ERROR` ante fallo, `PENDIENTE` ante alcance incompleto, `OK` solo con alcance completo y sin trabajo vencido. Se informan por separado datos procesables, retenidos y fallidos; una conservación vigente bien aplicada no es un fallo.

## 5. Privacidad y eliminación

Inactividad de 24 meses con aviso de al menos 30 días y cancelación si hay retorno válido. Eliminación por pasos persistidos, idempotentes y reanudables (acceso, base, intentos, archivos, proveedores, evidencias). Respaldos automáticos de siete días; ninguna copia bajo nuestro control supera el máximo de 30 días. Se mantiene un registro mínimo de exclusiones fuera del conjunto restaurable, con acceso restringido.

## 6. Autenticación

Reutilizar criptografía y repositorios existentes. Sesión de jugador de 30 días absolutos y de administrador de ocho horas; el refresh no prolonga ese límite. Access token de 15 minutos, acotado por el vencimiento de la sesión. Se valida sesión revocada y estado de cuenta en operaciones protegidas. Confirmación reciente: cinco minutos. La reutilización detectada de un refresh anterior revoca la sesión afectada; se prueba la concurrencia y la recuperación de respuestas sin crear sesiones adicionales.

## 7. Pruebas en entorno real

José ejecuta el guion de cada bloque cuando esté integrado y la infraestructura configurada, antes de declararlo operativo. El guion incluye comandos, variables requeridas sin valores secretos, resultado esperado y recuperación. Primero con datos de prueba controlados; no se ejecuta una purga general de RDS como primera prueba. Se comprueban permisos separados, TLS `verify-full`, SMTP, almacenamiento físico y ejecución supervisada. Cada comprobación se registra como tarea de operación vinculada a su entrega.

## 8. Orden de desarrollo

1. Documentar estas decisiones y cerrar lo integrado (PR #51 a #54 y COORD-J01 con #53).
2. Autenticación: identidad/JWT y permisos, login del jugador, sesiones, refresh, reutilización y revocación.
3. Recuperación y cambio de contraseña, y reautenticación.
4. Acceso administrativo con contraseña y código, sesión y permisos.
5. Integración móvil y web de acceso y almacenamiento seguro de sesión.
6. Protocolo de idempotencia, transición y adaptación de clientes.
7. Adaptador S3 y eliminación física recuperable.
8. Categorías de retención y bloqueos, en ramas independientes.
9. Privacidad, inactividad, eliminación y pruebas operativas.
10. Integración de juego, economía y administración.
