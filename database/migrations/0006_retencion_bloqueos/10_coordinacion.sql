CREATE FUNCTION control_sql.retencion_bloqueada(p_categoria text,p_recurso uuid,p_cuenta uuid,p_at timestamptz)
RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog,control_sql AS $$
 SELECT EXISTS (SELECT 1 FROM control_sql.bloqueos_conservacion b
  WHERE b.levantado_en IS NULL AND b.vence_en>p_at
   AND ((b.categoria=p_categoria AND b.recurso_id=p_recurso) OR (b.categoria='CUENTA' AND b.recurso_id=p_cuenta)))
$$;
ALTER FUNCTION control_sql.retencion_bloqueada(text,uuid,uuid,timestamptz) OWNER TO criterika_owner;
REVOKE ALL ON FUNCTION control_sql.retencion_bloqueada(text,uuid,uuid,timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION control_sql.retencion_bloqueada(text,uuid,uuid,timestamptz) TO criterika_app,criterika_maintenance;

CREATE FUNCTION control_sql.proteger_bloqueo() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,criterika,control_sql,pg_temp AS $$
DECLARE actor uuid; sesion uuid; fila record;
BEGIN
 PERFORM pg_advisory_xact_lock(hashtextextended('criterika:retention:v1',0));
 actor:=nullif(current_setting('criterika.actor_id',true),'')::uuid;
 sesion:=nullif(current_setting('criterika.hold_session',true),'')::uuid;
 IF current_setting('criterika.actor_tipo',true) IS DISTINCT FROM 'ADMINISTRADOR' OR NOT EXISTS (
  SELECT 1 FROM criterika.cuentas c JOIN criterika.sesiones s ON s.cuenta_id=c.id
  WHERE c.id=actor AND s.id=sesion AND c.rol='ADMINISTRADOR' AND c.situacion_operativa='HABILITADA'
   AND s.revocada_en IS NULL AND s.creada_en<=clock_timestamp() AND s.expira_en>clock_timestamp()
   AND s.identidad_confirmada_en<=clock_timestamp()
   AND s.identidad_confirmada_en>clock_timestamp()-interval '5 minutes') THEN
  RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Confirmación administrativa reciente requerida';
 END IF;
 IF TG_OP='INSERT' THEN
  IF NEW.administrador_id<>actor OR NEW.levantado_en IS NOT NULL THEN
   RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Autor de bloqueo inválido';
  END IF;
  IF NEW.categoria='ADJUNTOS' AND NOT EXISTS(SELECT 1 FROM criterika.archivos WHERE id=NEW.recurso_id AND estado<>'BORRADO') THEN
   RAISE EXCEPTION USING ERRCODE='40001',MESSAGE='Archivo ya no conservable';
  END IF;
  IF NEW.categoria='CUENTA' AND EXISTS(SELECT 1 FROM criterika.cuentas WHERE id=NEW.recurso_id AND situacion_operativa='CANCELACION_EN_PROCESO') THEN
   RAISE EXCEPTION USING ERRCODE='40001',MESSAGE='Eliminación ya iniciada';
  END IF;
  IF EXISTS(SELECT 1 FROM criterika.archivos a WHERE a.reserva_borrado IS NOT NULL AND a.estado<>'BORRADO'
   AND ((NEW.categoria='ADJUNTOS' AND a.id=NEW.recurso_id)
    OR (NEW.categoria='CUENTA' AND (a.propietario_cuenta_id=NEW.recurso_id OR EXISTS(SELECT 1 FROM criterika.adjuntos_privacidad ap JOIN criterika.solicitudes_privacidad s ON s.id=ap.solicitud_id WHERE ap.archivo_id=a.id AND s.titular_cuenta_id=NEW.recurso_id)))
    OR (NEW.categoria='SOLICITUD' AND EXISTS(SELECT 1 FROM criterika.adjuntos_privacidad ap WHERE ap.archivo_id=a.id AND ap.solicitud_id=NEW.recurso_id)))) THEN
   RAISE EXCEPTION USING ERRCODE='40001',MESSAGE='Borrado físico ya reservado';
  END IF;
 ELSE
  IF OLD.levantado_en IS NOT NULL OR NEW.levantado_por IS DISTINCT FROM actor OR NEW.levantado_en IS NULL
   OR (to_jsonb(NEW)-'levantado_en'-'levantado_por'-'motivo_levantamiento')<>(to_jsonb(OLD)-'levantado_en'-'levantado_por'-'motivo_levantamiento') THEN
   RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Bloqueo inmutable: levantar con motivo';
  END IF;
 END IF;
 RETURN NEW;
END $$;
ALTER FUNCTION control_sql.proteger_bloqueo() OWNER TO criterika_owner;
REVOKE ALL ON FUNCTION control_sql.proteger_bloqueo() FROM PUBLIC;
CREATE TRIGGER proteger_bloqueo BEFORE INSERT OR UPDATE ON control_sql.bloqueos_conservacion FOR EACH ROW EXECUTE FUNCTION control_sql.proteger_bloqueo();
CREATE TRIGGER z_auditoria AFTER INSERT OR UPDATE ON control_sql.bloqueos_conservacion FOR EACH ROW EXECUTE FUNCTION criterika.auditar_cambio();

CREATE FUNCTION control_sql.proteger_referencia_adjunto() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,criterika,control_sql,pg_temp AS $$
DECLARE estado_archivo text;
BEGIN
 PERFORM pg_advisory_xact_lock(hashtextextended('criterika:retention:v1',0));
 SELECT estado INTO estado_archivo FROM criterika.archivos WHERE id=NEW.archivo_id FOR UPDATE;
 IF estado_archivo NOT IN ('ACTIVO','REGISTRADO') THEN
  RAISE EXCEPTION USING ERRCODE='55000',MESSAGE='Archivo no admite nuevas referencias';
 END IF;
 RETURN NEW;
END $$;
ALTER FUNCTION control_sql.proteger_referencia_adjunto() OWNER TO criterika_owner;
REVOKE ALL ON FUNCTION control_sql.proteger_referencia_adjunto() FROM PUBLIC;
CREATE TRIGGER proteger_referencia_adjunto BEFORE INSERT OR UPDATE OF archivo_id ON criterika.adjuntos_privacidad FOR EACH ROW EXECUTE FUNCTION control_sql.proteger_referencia_adjunto();

CREATE FUNCTION control_sql.proteger_resolucion_reservada() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,criterika,pg_temp AS $$
BEGIN
 IF NEW.bloqueo_hasta IS NOT NULL AND NEW.bloqueo_hasta>clock_timestamp() THEN
  PERFORM pg_advisory_xact_lock(hashtextextended('criterika:retention:v1',0));
  IF EXISTS(SELECT 1 FROM criterika.adjuntos_privacidad ap JOIN criterika.archivos a ON a.id=ap.archivo_id
   WHERE ap.solicitud_id=NEW.solicitud_id AND (a.reserva_borrado IS NOT NULL OR a.estado='BORRADO')) THEN
   RAISE EXCEPTION USING ERRCODE='40001',MESSAGE='Borrado físico ya reservado';
  END IF;
 END IF;
 RETURN NEW;
END $$;
ALTER FUNCTION control_sql.proteger_resolucion_reservada() OWNER TO criterika_owner;
REVOKE ALL ON FUNCTION control_sql.proteger_resolucion_reservada() FROM PUBLIC;
CREATE TRIGGER proteger_resolucion_reservada BEFORE INSERT ON criterika.resoluciones_privacidad FOR EACH ROW EXECUTE FUNCTION control_sql.proteger_resolucion_reservada();
