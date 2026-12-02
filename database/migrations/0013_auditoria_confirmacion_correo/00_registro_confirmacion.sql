-- Criterika · migración 0013 · 00_registro_confirmacion.sql
-- PostgreSQL 18; ejecutar mediante aplicar.py / aplicar.sql.

-- La confirmación pública del nuevo correo de una rectificación aprobada la ejecuta el contexto
-- SISTEMA, y el disparador general solo audita contextos de administrador o mantenimiento. El
-- contrato exige dejar constancia con el administrador y el expediente de origen, y el rol de
-- aplicación no puede insertar en eventos_auditoria: el evento nace aquí, dentro de la misma
-- transacción que el cambio, y se revierte con ella.
-- Garantías: contexto SISTEMA con solicitud de operación; el expediente es una rectificación con una
-- confirmación de correo ya usada en esta transacción y titular jugador; el administrador de origen
-- se toma de la auditoría del propio expediente, nunca de un argumento; el evento no copia el correo
-- anterior ni el nuevo, solo el titular como sujeto y el expediente y el administrador en el motivo.
CREATE FUNCTION criterika.registrar_confirmacion_correo(p_solicitud uuid)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,pg_temp AS $$
DECLARE v_req uuid; v_titular uuid; v_admin uuid; v_evento uuid; v_ahora timestamptz:=clock_timestamp();
BEGIN
 IF nullif(current_setting('criterika.actor_tipo',true),'') IS DISTINCT FROM 'SISTEMA' THEN
  RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Operación del sistema requerida';
 END IF;
 v_req:=nullif(current_setting('criterika.request_id',true),'')::uuid;
 IF v_req IS NULL THEN
  RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Identificador de solicitud requerido';
 END IF;
 SELECT s.titular_cuenta_id INTO v_titular
   FROM criterika.solicitudes_privacidad s
  WHERE s.id=p_solicitud AND s.tipo='RECTIFICACION' AND s.titular_cuenta_id IS NOT NULL
    AND EXISTS (SELECT 1 FROM criterika.desafios_verificacion d
                 WHERE d.solicitud_privacidad_id=s.id AND d.finalidad='RECTIFICACION_CORREO'
                   AND d.cuenta_id=s.titular_cuenta_id AND d.usado_en=transaction_timestamp())
    AND EXISTS (SELECT 1 FROM criterika.cuentas c WHERE c.id=s.titular_cuenta_id AND c.rol='JUGADOR');
 IF v_titular IS NULL THEN
  RAISE EXCEPTION USING ERRCODE='55000',MESSAGE='Confirmación de correo no registrable';
 END IF;
 SELECT e.administrador_id INTO v_admin FROM criterika.eventos_auditoria e
  WHERE e.actor_tipo='ADMINISTRADOR' AND e.recurso_tipo='solicitudes_privacidad' AND e.recurso_id=p_solicitud
  ORDER BY e.ocurrido_en DESC LIMIT 1;
 INSERT INTO criterika.eventos_auditoria(actor_tipo,administrador_id,accion,recurso_tipo,recurso_id,
  ocurrido_en,motivo,cambios_permitidos,request_id,resultado,expira_en)
 VALUES('SISTEMA',NULL,'CONFIRMACION_CORREO','cuentas',v_titular,v_ahora,
  left('Confirmación del nuevo correo; expediente '||p_solicitud||'; autorizado por el administrador '||coalesce(v_admin::text,'desconocido')||'.',500),
  '[]'::jsonb,v_req,'CONFIRMADO',v_ahora+interval '179 days')
 RETURNING id INTO v_evento;
 INSERT INTO criterika.auditoria_sujetos VALUES(v_evento,v_titular);
 RETURN v_evento;
END $$;

ALTER FUNCTION criterika.registrar_confirmacion_correo(uuid) OWNER TO criterika_owner;
REVOKE ALL ON FUNCTION criterika.registrar_confirmacion_correo(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION criterika.registrar_confirmacion_correo(uuid) TO criterika_app;
