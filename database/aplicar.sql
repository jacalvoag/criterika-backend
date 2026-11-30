\set ON_ERROR_STOP on
-- Ejecutar con aplicar.py: verifica contenido de cada SQL antes de invocar psql.
SELECT pg_advisory_lock(763151,1000);
\ir bootstrap/registro.sql
SELECT NOT EXISTS(SELECT 1 FROM control_sql.migraciones WHERE version='0001') AS pendiente \gset
\if :pendiente
BEGIN;
\ir migrations/0001_inicial/00_esquemas_roles.sql
\ir migrations/0001_inicial/10_tablas_cuentas.sql
\ir migrations/0001_inicial/11a_tablas_aprendizaje.sql
\ir migrations/0001_inicial/11b_tablas_cartas_diccionario_archivos.sql
\ir migrations/0001_inicial/12_tablas_participacion.sql
\ir migrations/0001_inicial/13_tablas_economia.sql
\ir migrations/0001_inicial/14a_tablas_aceptaciones.sql
\ir migrations/0001_inicial/14b_tablas_derechos_privacidad.sql
\ir migrations/0001_inicial/14c_tablas_moderacion_auditoria.sql
\ir migrations/0001_inicial/15_tablas_soportes.sql
\ir migrations/0001_inicial/20_claves_y_relaciones.sql
\ir migrations/0001_inicial/21_restricciones.sql
\ir migrations/0001_inicial/22_indices.sql
\ir migrations/0001_inicial/30_funciones_contexto_auditoria.sql
\ir migrations/0001_inicial/31_funciones_proteccion.sql
\ir migrations/0001_inicial/32_funciones_integridad_diferida.sql
\ir migrations/0001_inicial/40_triggers.sql
\ir migrations/0001_inicial/50_permisos.sql
\ir migrations/0001_inicial/60_datos_base.sql
INSERT INTO control_sql.migraciones(version,descripcion,checksum) VALUES ('0001','Base inicial modular', :'huella_0001');
COMMIT;
\else
SELECT checksum = :'huella_0001' AS coincide FROM control_sql.migraciones WHERE version='0001' \gset
\if :coincide
\echo Migracion 0001 ya aplicada; sin cambios.
\else
DO $$ BEGIN RAISE EXCEPTION 'Migracion aplicada modificada: agregar otra version'; END $$;
\endif
\endif
SELECT NOT EXISTS(SELECT 1 FROM control_sql.migraciones WHERE version='0002') AS pendiente \gset
\if :pendiente
BEGIN;
\ir migrations/0002_auditoria_rectificacion_perfil/00_actor_jugador.sql
\ir migrations/0002_auditoria_rectificacion_perfil/10_rectificacion_perfil.sql
INSERT INTO control_sql.migraciones(version,descripcion,checksum) VALUES ('0002','Auditoria de la rectificacion propia del perfil', :'huella_0002');
COMMIT;
\else
SELECT checksum = :'huella_0002' AS coincide FROM control_sql.migraciones WHERE version='0002' \gset
\if :coincide
\echo Migracion 0002 ya aplicada; sin cambios.
\else
DO $$ BEGIN RAISE EXCEPTION 'Migracion aplicada modificada: agregar otra version'; END $$;
\endif
\endif
SELECT NOT EXISTS(SELECT 1 FROM control_sql.migraciones WHERE version='0003') AS pendiente \gset
\if :pendiente
BEGIN;
\ir migrations/0003_propietario_auditoria_perfil/00_propietario_funcion.sql
INSERT INTO control_sql.migraciones(version,descripcion,checksum) VALUES ('0003','Propietario tecnico de la funcion de auditoria del perfil', :'huella_0003');
COMMIT;
\else
SELECT checksum = :'huella_0003' AS coincide FROM control_sql.migraciones WHERE version='0003' \gset
\if :coincide
\echo Migracion 0003 ya aplicada; sin cambios.
\else
DO $$ BEGIN RAISE EXCEPTION 'Migracion aplicada modificada: agregar otra version'; END $$;
\endif
\endif
SELECT NOT EXISTS(SELECT 1 FROM control_sql.migraciones WHERE version='0004') AS pendiente \gset
\if :pendiente
BEGIN;
\ir migrations/0004_marcas_idempotencia_vencida/00_marcas_idempotencia_vencida.sql
INSERT INTO control_sql.migraciones(version,descripcion,checksum) VALUES ('0004','Marca minima de antirrepeticion de claves de idempotencia vencidas', :'huella_0004');
COMMIT;
\else
SELECT checksum = :'huella_0004' AS coincide FROM control_sql.migraciones WHERE version='0004' \gset
\if :coincide
\echo Migracion 0004 ya aplicada; sin cambios.
\else
DO $$ BEGIN RAISE EXCEPTION 'Migracion aplicada modificada: agregar otra version'; END $$;
\endif
\endif
SELECT NOT EXISTS(SELECT 1 FROM control_sql.migraciones WHERE version='0005') AS pendiente \gset
\if :pendiente
BEGIN;
\ir migrations/0005_transicion_idempotencia/00_protocolo.sql
INSERT INTO control_sql.migraciones(version,descripcion,checksum) VALUES ('0005','Transicion persistida y rechazo temporal de claves idempotentes', :'huella_0005');
COMMIT;
\else
SELECT checksum = :'huella_0005' AS coincide FROM control_sql.migraciones WHERE version='0005' \gset
\if :coincide
\echo Migracion 0005 ya aplicada; sin cambios.
\else
DO $$ BEGIN RAISE EXCEPTION 'Migracion aplicada modificada: agregar otra version'; END $$;
\endif
\endif
SELECT NOT EXISTS(SELECT 1 FROM control_sql.migraciones WHERE version='0006') AS pendiente \gset
\if :pendiente
BEGIN;
\ir migrations/0006_retencion_bloqueos/00_estructura.sql
\ir migrations/0006_retencion_bloqueos/10_coordinacion.sql
INSERT INTO control_sql.migraciones(version,descripcion,checksum) VALUES ('0006','Bloqueos justificados y coordinacion del borrado fisico', :'huella_0006');
COMMIT;
\else
SELECT checksum = :'huella_0006' AS coincide FROM control_sql.migraciones WHERE version='0006' \gset
\if :coincide
\echo Migracion 0006 ya aplicada; sin cambios.
\else
DO $$ BEGIN RAISE EXCEPTION 'Migracion aplicada modificada: agregar otra version'; END $$;
\endif
\endif
SELECT NOT EXISTS(SELECT 1 FROM control_sql.migraciones WHERE version='0007') AS pendiente \gset
\if :pendiente
BEGIN;
\ir migrations/0007_ejecucion_privacidad/00_trabajos.sql
INSERT INTO control_sql.migraciones(version,descripcion,checksum) VALUES ('0007','Ejecución reanudable de privacidad', :'huella_0007');
COMMIT;
\else
SELECT checksum = :'huella_0007' AS coincide FROM control_sql.migraciones WHERE version='0007' \gset
\if :coincide
\echo Migracion 0007 ya aplicada; sin cambios.
\else
DO $$ BEGIN RAISE EXCEPTION 'Migracion aplicada modificada: agregar otra version'; END $$;
\endif
\endif
SELECT NOT EXISTS(SELECT 1 FROM control_sql.migraciones WHERE version='0008') AS pendiente \gset
\if :pendiente
BEGIN;
\ir migrations/0008_inactividad/00_actividad.sql
INSERT INTO control_sql.migraciones(version,descripcion,checksum) VALUES ('0008','Avisos y actividad personal de inactividad', :'huella_0008');
COMMIT;
\else
SELECT checksum = :'huella_0008' AS coincide FROM control_sql.migraciones WHERE version='0008' \gset
\if :coincide
\echo Migracion 0008 ya aplicada; sin cambios.
\else
DO $$ BEGIN RAISE EXCEPTION 'Migracion aplicada modificada: agregar otra version'; END $$;
\endif
\endif
SELECT NOT EXISTS(SELECT 1 FROM control_sql.migraciones WHERE version='0009') AS pendiente \gset
\if :pendiente
BEGIN;
\ir migrations/0009_restauracion_privacidad/00_puerta.sql
INSERT INTO control_sql.migraciones(version,descripcion,checksum) VALUES ('0009','Puerta de restauración con exclusiones externas', :'huella_0009');
COMMIT;
\else
SELECT checksum = :'huella_0009' AS coincide FROM control_sql.migraciones WHERE version='0009' \gset
\if :coincide
\echo Migracion 0009 ya aplicada; sin cambios.
\else
DO $$ BEGIN RAISE EXCEPTION 'Migracion aplicada modificada: agregar otra version'; END $$;
\endif
\endif
SELECT NOT EXISTS(SELECT 1 FROM control_sql.migraciones WHERE version='0010') AS pendiente \gset
\if :pendiente
BEGIN;
\ir migrations/0010_retencion_indices_auditoria/00_auditoria.sql
\ir migrations/0010_retencion_indices_auditoria/10_indices.sql
INSERT INTO control_sql.migraciones(version,descripcion,checksum) VALUES ('0010','Retención indexada y auditoría mínima del perfil', :'huella_0010');
COMMIT;
\else
SELECT checksum = :'huella_0010' AS coincide FROM control_sql.migraciones WHERE version='0010' \gset
\if :coincide
\echo Migracion 0010 ya aplicada; sin cambios.
\else
DO $$ BEGIN RAISE EXCEPTION 'Migracion aplicada modificada: agregar otra version'; END $$;
\endif
\endif
SELECT NOT EXISTS(SELECT 1 FROM control_sql.migraciones WHERE version='0011') AS pendiente \gset
\if :pendiente
BEGIN;
\ir migrations/0011_acceso_datos_personales/00_registro_acceso.sql
INSERT INTO control_sql.migraciones(version,descripcion,checksum) VALUES ('0011','Registro auditado del acceso a datos personales', :'huella_0011');
COMMIT;
\else
SELECT checksum = :'huella_0011' AS coincide FROM control_sql.migraciones WHERE version='0011' \gset
\if :coincide
\echo Migracion 0011 ya aplicada; sin cambios.
\else
DO $$ BEGIN RAISE EXCEPTION 'Migracion aplicada modificada: agregar otra version'; END $$;
\endif
\endif
SELECT NOT EXISTS(SELECT 1 FROM control_sql.migraciones WHERE version='0012') AS pendiente \gset
\if :pendiente
BEGIN;
\ir migrations/0012_encolado_cancelacion_privacidad/00_encolado_cancelacion.sql
INSERT INTO control_sql.migraciones(version,descripcion,checksum) VALUES ('0012','Encolado de cancelaciones de privacidad desde la API con privilegios minimos', :'huella_0012');
COMMIT;
\else
SELECT checksum = :'huella_0012' AS coincide FROM control_sql.migraciones WHERE version='0012' \gset
\if :coincide
\echo Migracion 0012 ya aplicada; sin cambios.
\else
DO $$ BEGIN RAISE EXCEPTION 'Migracion aplicada modificada: agregar otra version'; END $$;
\endif
\endif
SELECT NOT EXISTS(SELECT 1 FROM control_sql.migraciones WHERE version='0013') AS pendiente \gset
\if :pendiente
BEGIN;
\ir migrations/0013_auditoria_confirmacion_correo/00_registro_confirmacion.sql
INSERT INTO control_sql.migraciones(version,descripcion,checksum) VALUES ('0013','Auditoria de la confirmacion del nuevo correo de una rectificacion', :'huella_0013');
COMMIT;
\else
SELECT checksum = :'huella_0013' AS coincide FROM control_sql.migraciones WHERE version='0013' \gset
\if :coincide
\echo Migracion 0013 ya aplicada; sin cambios.
\else
DO $$ BEGIN RAISE EXCEPTION 'Migracion aplicada modificada: agregar otra version'; END $$;
\endif
\endif
SELECT NOT EXISTS(SELECT 1 FROM control_sql.migraciones WHERE version='0014') AS pendiente \gset
\if :pendiente
BEGIN;
\ir migrations/0014_avisos_privacidad/00_avisos.sql
INSERT INTO control_sql.migraciones(version,descripcion,checksum) VALUES ('0014','Tareas durables de aviso por correo de privacidad', :'huella_0014');
COMMIT;
\else
SELECT checksum = :'huella_0014' AS coincide FROM control_sql.migraciones WHERE version='0014' \gset
\if :coincide
\echo Migracion 0014 ya aplicada; sin cambios.
\else
DO $$ BEGIN RAISE EXCEPTION 'Migracion aplicada modificada: agregar otra version'; END $$;
\endif
\endif
SELECT pg_advisory_unlock(763151,1000);
