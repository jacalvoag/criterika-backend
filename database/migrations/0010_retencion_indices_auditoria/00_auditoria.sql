CREATE OR REPLACE FUNCTION criterika.auditar_rectificacion_perfil() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,criterika,pg_temp AS $$
DECLARE v_actor uuid; v_req uuid; v_evento uuid;
BEGIN
 IF nullif(current_setting('criterika.actor_tipo',true),'') IS DISTINCT FROM 'JUGADOR' THEN
  RETURN NULL;
 END IF;
 IF OLD.nombre IS NOT DISTINCT FROM NEW.nombre AND OLD.apellidos IS NOT DISTINCT FROM NEW.apellidos THEN
  RETURN NULL;
 END IF;
 v_actor:=nullif(current_setting('criterika.actor_id',true),'')::uuid;
 IF OLD.rol<>'JUGADOR' OR NEW.rol<>'JUGADOR' OR OLD.id<>NEW.id
    OR v_actor IS DISTINCT FROM NEW.id
    OR NOT EXISTS (SELECT 1 FROM criterika.cuentas WHERE id=v_actor AND rol='JUGADOR') THEN
  RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Recurso de otro titular';
 END IF;
 v_req:=coalesce(nullif(current_setting('criterika.request_id',true),'')::uuid,gen_random_uuid());
 INSERT INTO criterika.eventos_auditoria(actor_tipo,administrador_id,accion,recurso_tipo,recurso_id,
  ocurrido_en,motivo,cambios_permitidos,request_id,resultado,expira_en)
 VALUES('JUGADOR',NULL,'UPDATE','cuentas',NEW.id,clock_timestamp(),NULL,
  criterika.cambios_auditables(to_jsonb(OLD)-ARRAY['ultimo_uso_personal_en','aviso_inactividad_en','eliminacion_inactividad_prevista_en'],to_jsonb(NEW)-ARRAY['ultimo_uso_personal_en','aviso_inactividad_en','eliminacion_inactividad_prevista_en']),v_req,'CONFIRMADO',
  clock_timestamp()+interval '179 days')
 RETURNING id INTO v_evento;
 INSERT INTO criterika.auditoria_sujetos VALUES(v_evento,NEW.id);
 RETURN NULL;
END $$;

ALTER FUNCTION criterika.auditar_rectificacion_perfil() OWNER TO criterika_owner;
REVOKE ALL ON FUNCTION criterika.auditar_rectificacion_perfil() FROM PUBLIC;
-- API can check completeness without reading subject IDs from deletion controls.
CREATE FUNCTION control_sql.registro_completo(p_ids uuid[]) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,criterika,pg_temp AS $$
 SELECT NOT EXISTS(SELECT 1 FROM criterika.controles_eliminacion WHERE id<>ALL(p_ids))
$$;
ALTER FUNCTION control_sql.registro_completo(uuid[]) OWNER TO criterika_owner;
REVOKE ALL ON FUNCTION control_sql.registro_completo(uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION control_sql.registro_completo(uuid[]) TO criterika_app,criterika_maintenance;
