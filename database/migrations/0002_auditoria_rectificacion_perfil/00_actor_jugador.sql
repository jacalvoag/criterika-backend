-- Criterika · migración 0002 · 00_actor_jugador.sql
-- PostgreSQL 18; ejecutar mediante aplicar.py / aplicar.sql.

-- La bitácora admite un actor más: el jugador titular. Solo para la rectificación propia
-- de su perfil (ver 10_rectificacion_perfil.sql); el autor sigue sin identificador
-- administrativo (ck_eventos_auditoria_autor exige administrador_id nulo para este actor).
ALTER TABLE criterika."eventos_auditoria" DROP CONSTRAINT "ck_eventos_auditoria_actor_tipo";
ALTER TABLE criterika."eventos_auditoria" ADD CONSTRAINT "ck_eventos_auditoria_actor_tipo"
  CHECK (actor_tipo IN ('JUGADOR','ADMINISTRADOR','SISTEMA','MANTENIMIENTO'));

-- Un evento de jugador solo puede ser la actualización de una cuenta, con su identificador.
ALTER TABLE criterika."eventos_auditoria" ADD CONSTRAINT "ck_eventos_auditoria_jugador"
  CHECK (actor_tipo<>'JUGADOR' OR (accion='UPDATE' AND recurso_tipo='cuentas' AND recurso_id IS NOT NULL));
