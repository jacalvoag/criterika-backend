-- Criterika · migración 0002 · 10_rectificacion_perfil.sql
-- PostgreSQL 18; ejecutar mediante aplicar.py / aplicar.sql.

-- Registra una rectificación efectiva de nombre o apellidos hecha por su titular. El
-- disparador genérico auditar_cambio no se modifica: sigue sin registrar al jugador, de modo
-- que ninguna otra escritura propia genera eventos y las ediciones administrativas o de
-- mantenimiento no se duplican (esta función las ignora).
-- Garantías: el contexto debe ser JUGADOR; el actor del contexto es una cuenta de rol JUGADOR
-- y es la misma cuenta que se modifica, así que un jugador no atribuye cambios a otro.
-- El evento no copia nombres anteriores ni nuevos: cambios_auditables solo conserva el nombre
-- de los campos y los valores de la lista blanca (aquí, la versión).
CREATE FUNCTION criterika.auditar_rectificacion_perfil() RETURNS trigger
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
  criterika.cambios_auditables(to_jsonb(OLD),to_jsonb(NEW)),v_req,'CONFIRMADO',
  clock_timestamp()+interval '179 days')
 RETURNING id INTO v_evento;
 INSERT INTO criterika.auditoria_sujetos VALUES(v_evento,NEW.id);
 RETURN NULL;
END $$;

REVOKE ALL ON FUNCTION criterika.auditar_rectificacion_perfil() FROM PUBLIC;

CREATE TRIGGER "z_auditoria_rectificacion" AFTER UPDATE OF nombre,apellidos ON criterika."cuentas"
 FOR EACH ROW WHEN (OLD.nombre IS DISTINCT FROM NEW.nombre OR OLD.apellidos IS DISTINCT FROM NEW.apellidos)
 EXECUTE FUNCTION criterika.auditar_rectificacion_perfil();
