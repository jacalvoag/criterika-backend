-- Only meaningful personal actions: initial login, evaluated answer and profile edit.
-- Refresh, heartbeat and ordinary background GETs do not count.
CREATE FUNCTION control_sql.registrar_actividad_personal() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,criterika,pg_temp AS $$
DECLARE cuenta uuid;
BEGIN
 IF TG_TABLE_NAME='sesiones' THEN cuenta:=NEW.cuenta_id;
 ELSIF TG_TABLE_NAME='interacciones_evaluadas' THEN
  SELECT i.jugador_id INTO cuenta FROM criterika.ejecuciones_actividad e JOIN criterika.intentos_nivel i ON i.id=e.intento_id WHERE e.id=NEW.ejecucion_id;
 ELSE cuenta:=NEW.id;
 END IF;
 IF TG_TABLE_NAME='cuentas' THEN
  NEW.ultimo_uso_personal_en:=greatest(NEW.ultimo_uso_personal_en,clock_timestamp());
  NEW.aviso_inactividad_en:=NULL;NEW.eliminacion_inactividad_prevista_en:=NULL;RETURN NEW;
 END IF;
 UPDATE criterika.cuentas SET ultimo_uso_personal_en=greatest(ultimo_uso_personal_en,clock_timestamp()),aviso_inactividad_en=NULL,eliminacion_inactividad_prevista_en=NULL WHERE id=cuenta AND rol='JUGADOR' AND situacion_operativa='HABILITADA';
 RETURN NEW;
END $$;
ALTER FUNCTION control_sql.registrar_actividad_personal() OWNER TO criterika_owner;
REVOKE ALL ON FUNCTION control_sql.registrar_actividad_personal() FROM PUBLIC;
CREATE TRIGGER registrar_actividad_login AFTER INSERT ON criterika.sesiones FOR EACH ROW EXECUTE FUNCTION control_sql.registrar_actividad_personal();
CREATE TRIGGER registrar_actividad_respuesta AFTER INSERT ON criterika.interacciones_evaluadas FOR EACH ROW EXECUTE FUNCTION control_sql.registrar_actividad_personal();
CREATE TRIGGER registrar_actividad_perfil BEFORE UPDATE OF nombre,apellidos ON criterika.cuentas FOR EACH ROW WHEN (current_setting('criterika.actor_tipo',true)='JUGADOR' AND (OLD.nombre IS DISTINCT FROM NEW.nombre OR OLD.apellidos IS DISTINCT FROM NEW.apellidos)) EXECUTE FUNCTION control_sql.registrar_actividad_personal();
CREATE TABLE control_sql.avisos_inactividad (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),cuenta_id uuid NOT NULL REFERENCES criterika.cuentas(id) ON DELETE CASCADE,
 actividad_referencia timestamptz NOT NULL,creado_en timestamptz NOT NULL,
 aceptado_smtp_en timestamptz,vence_en timestamptz,reserva uuid,reservado_en timestamptz,intentos integer NOT NULL DEFAULT 0,
 codigo_error text,UNIQUE(cuenta_id,actividad_referencia),CHECK(intentos>=0)
);
ALTER TABLE control_sql.avisos_inactividad OWNER TO criterika_owner;
REVOKE ALL ON control_sql.avisos_inactividad FROM PUBLIC,criterika_app;
GRANT SELECT,INSERT,UPDATE,DELETE ON control_sql.avisos_inactividad TO criterika_maintenance;
CREATE INDEX avisos_inactividad_pendientes ON control_sql.avisos_inactividad(creado_en,id) WHERE aceptado_smtp_en IS NULL;
