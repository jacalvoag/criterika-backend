-- Criterika · migración 0012 · 00_encolado_cancelacion.sql
-- PostgreSQL 18; ejecutar mediante aplicar.py / aplicar.sql.

-- La cola control_sql.trabajos_eliminacion es del rol de mantenimiento: la API no tiene ningún
-- privilegio sobre ella y esta migración no se lo concede. Esta función es la única puerta para que
-- una cancelación ya resuelta por un administrador llegue a la cola, y solo permite encolar; el
-- borrado físico, las fases y la confirmación de proveedores siguen siendo exclusivos de
-- mantenimiento.
--
-- No se confía en ningún argumento: el único parámetro es la solicitud y todo lo demás se decide
-- aquí, sobre filas bloqueadas de esa misma transacción.
--  * El contexto debe ser ADMINISTRADOR, con una cuenta de ese rol, motivo y solicitud de operación
--    (igual que registrar_acceso_datos_personales).
--  * La solicitud es una CANCELACION con identidad verificada, titular jugador y una resolución
--    PROCEDENTE o PARCIAL; su estado es RESUELTA o EN_EJECUCION (reintento).
--  * Un bloqueo justificado vigente, o una retención de conservación, impide encolar.
--  * La cuenta ya debe estar en CANCELACION_EN_PROCESO y sin sesiones vivas: la restricción de la
--    cuenta y la revocación ocurren antes, en la misma transacción, y la función lo exige en lugar de
--    hacerlo por su cuenta. El control de eliminación (que la API tampoco puede escribir) lo registra
--    la función, una sola vez por cuenta.
--  * Reintento idempotente: un trabajo existente de la misma cuenta y solicitud se devuelve sin
--    duplicar; uno de otra solicitud se rechaza.
-- Todo se confirma o se revierte con el resto de la transacción del llamador (auditoría, clave de
-- idempotencia y cambio de estado).
CREATE FUNCTION criterika.encolar_eliminacion_cuenta(p_solicitud uuid)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,pg_temp AS $$
DECLARE
 v_actor uuid; v_motivo text; v_req uuid; v_ahora timestamptz:=clock_timestamp();
 v_titular uuid; v_estado text; v_control uuid:=gen_random_uuid(); v_trabajo uuid; v_solicitud_previa uuid;
BEGIN
 IF nullif(current_setting('criterika.actor_tipo',true),'') IS DISTINCT FROM 'ADMINISTRADOR' THEN
  RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Operación administrativa requerida';
 END IF;
 v_actor:=nullif(current_setting('criterika.actor_id',true),'')::uuid;
 IF v_actor IS NULL OR NOT EXISTS (SELECT 1 FROM criterika.cuentas WHERE id=v_actor AND rol='ADMINISTRADOR') THEN
  RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Actor de operación no válido';
 END IF;
 v_motivo:=nullif(current_setting('criterika.motivo',true),'');
 IF v_motivo IS NULL OR length(v_motivo)<10 THEN
  RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Motivo de operación requerido';
 END IF;
 v_req:=nullif(current_setting('criterika.request_id',true),'')::uuid;
 IF v_req IS NULL THEN
  RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Identificador de solicitud requerido';
 END IF;

 SELECT s.titular_cuenta_id,s.estado INTO v_titular,v_estado
   FROM criterika.solicitudes_privacidad s
  WHERE s.id=p_solicitud AND s.tipo='CANCELACION' AND s.identidad_verificada_en IS NOT NULL
  FOR UPDATE;
 IF NOT FOUND OR v_titular IS NULL OR v_estado NOT IN ('RESUELTA','EN_EJECUCION') THEN
  RAISE EXCEPTION USING ERRCODE='55000',MESSAGE='Solicitud de cancelación no ejecutable';
 END IF;
 IF NOT EXISTS (SELECT 1 FROM criterika.resoluciones_privacidad r
                 WHERE r.solicitud_id=p_solicitud AND r.resultado IN ('PROCEDENTE','PARCIAL')
                   AND (r.bloqueo_hasta IS NULL OR r.bloqueo_hasta<=v_ahora)) THEN
  RAISE EXCEPTION USING ERRCODE='55000',MESSAGE='Sin resolución efectiva o con bloqueo vigente';
 END IF;
 IF control_sql.retencion_bloqueada('CUENTA',v_titular,v_titular,v_ahora)
    OR control_sql.retencion_bloqueada('SOLICITUD',p_solicitud,v_titular,v_ahora) THEN
  RAISE EXCEPTION USING ERRCODE='55000',MESSAGE='Retención de conservación vigente';
 END IF;

 PERFORM 1 FROM criterika.cuentas
  WHERE id=v_titular AND rol='JUGADOR' AND situacion_operativa='CANCELACION_EN_PROCESO' FOR UPDATE;
 IF NOT FOUND THEN
  RAISE EXCEPTION USING ERRCODE='55000',MESSAGE='La cuenta no está restringida para cancelación';
 END IF;
 IF EXISTS (SELECT 1 FROM criterika.sesiones WHERE cuenta_id=v_titular AND revocada_en IS NULL) THEN
  RAISE EXCEPTION USING ERRCODE='55000',MESSAGE='La cuenta conserva sesiones sin revocar';
 END IF;
 INSERT INTO criterika.controles_eliminacion(id,sujeto_tecnico_id,clave_control_externo,registrado_en)
 VALUES(v_control,v_titular,v_control::text,v_ahora)
 ON CONFLICT(sujeto_tecnico_id) DO NOTHING;
 SELECT id INTO v_control FROM criterika.controles_eliminacion WHERE sujeto_tecnico_id=v_titular;

 SELECT id,solicitud_id INTO v_trabajo,v_solicitud_previa
   FROM control_sql.trabajos_eliminacion WHERE cuenta_id=v_titular FOR UPDATE;
 IF FOUND THEN
  IF v_solicitud_previa IS DISTINCT FROM p_solicitud THEN
   RAISE EXCEPTION USING ERRCODE='55000',MESSAGE='La cuenta ya tiene un trabajo de otra solicitud';
  END IF;
  RETURN v_trabajo;
 END IF;
 INSERT INTO control_sql.trabajos_eliminacion(cuenta_id,solicitud_id,control_id,creada_en)
 VALUES(v_titular,p_solicitud,v_control,v_ahora)
 RETURNING id INTO v_trabajo;
 RETURN v_trabajo;
END $$;

ALTER FUNCTION criterika.encolar_eliminacion_cuenta(uuid) OWNER TO criterika_owner;
REVOKE ALL ON FUNCTION criterika.encolar_eliminacion_cuenta(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION criterika.encolar_eliminacion_cuenta(uuid) TO criterika_app;
