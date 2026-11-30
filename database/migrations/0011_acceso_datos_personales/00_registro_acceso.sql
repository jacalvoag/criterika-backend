-- Criterika · migración 0011 · 00_registro_acceso.sql
-- PostgreSQL 18; ejecutar mediante aplicar.py / aplicar.sql.

-- Registra que un administrador consultó los datos personales de un jugador. Una lectura no
-- dispara auditar_cambio y el rol de aplicación no puede insertar en eventos_auditoria, por lo
-- que el evento nace aquí, dentro de la misma transacción que la consulta.
-- Garantías: el contexto debe ser ADMINISTRADOR con una cuenta de ese rol; el titular es una
-- cuenta JUGADOR; si se indica solicitud de privacidad, debe pertenecer al mismo titular; el
-- motivo sale del contexto (nunca de un argumento) y es obligatorio; el evento no copia ningún
-- dato del perfil: solo el titular como sujeto y la solicitud como referencia protegida.
CREATE FUNCTION criterika.registrar_acceso_datos_personales(p_jugador uuid,p_solicitud uuid DEFAULT NULL)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,criterika,pg_temp AS $$
DECLARE v_actor uuid; v_req uuid; v_motivo text; v_evento uuid;
BEGIN
 IF nullif(current_setting('criterika.actor_tipo',true),'') IS DISTINCT FROM 'ADMINISTRADOR' THEN
  RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Operación administrativa requerida';
 END IF;
 v_actor:=nullif(current_setting('criterika.actor_id',true),'')::uuid;
 IF NOT EXISTS (SELECT 1 FROM criterika.cuentas WHERE id=v_actor AND rol='ADMINISTRADOR') THEN
  RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Actor de operación no válido';
 END IF;
 v_motivo:=nullif(current_setting('criterika.motivo',true),'');
 IF v_motivo IS NULL OR length(v_motivo)<10 THEN
  RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Motivo de acceso requerido';
 END IF;
 v_req:=nullif(current_setting('criterika.request_id',true),'')::uuid;
 IF v_req IS NULL THEN
  RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Identificador de solicitud requerido';
 END IF;
 IF NOT EXISTS (SELECT 1 FROM criterika.cuentas WHERE id=p_jugador AND rol='JUGADOR') THEN
  RAISE EXCEPTION USING ERRCODE='P0002',MESSAGE='Titular inexistente';
 END IF;
 IF p_solicitud IS NOT NULL AND NOT EXISTS
  (SELECT 1 FROM criterika.solicitudes_privacidad WHERE id=p_solicitud AND titular_cuenta_id=p_jugador) THEN
  RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Solicitud de otro titular';
 END IF;
 INSERT INTO criterika.eventos_auditoria(actor_tipo,administrador_id,accion,recurso_tipo,recurso_id,
  ocurrido_en,motivo,cambios_permitidos,request_id,resultado,expira_en)
 VALUES('ADMINISTRADOR',v_actor,'ACCESO_DATOS_PERSONALES','cuentas',p_jugador,clock_timestamp(),v_motivo,
  CASE WHEN p_solicitud IS NULL THEN '[]'::jsonb
   ELSE jsonb_build_array(jsonb_build_object('campo','solicitud_privacidad_id','anterior','null'::jsonb,'posterior','null'::jsonb)) END,
  v_req,'CONFIRMADO',clock_timestamp()+interval '179 days')
 RETURNING id INTO v_evento;
 INSERT INTO criterika.auditoria_sujetos VALUES(v_evento,p_jugador);
 RETURN v_evento;
END $$;

ALTER FUNCTION criterika.registrar_acceso_datos_personales(uuid,uuid) OWNER TO criterika_owner;
REVOKE ALL ON FUNCTION criterika.registrar_acceso_datos_personales(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION criterika.registrar_acceso_datos_personales(uuid,uuid) TO criterika_app;
