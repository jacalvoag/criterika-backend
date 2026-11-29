-- La función de 0002 se creó fuera del contexto SET LOCAL ROLE criterika_owner de 0001, por lo que su
-- propietario dependía del login que aplicó la migración. Al ser SECURITY DEFINER debe pertenecer al grupo
-- técnico, igual que criterika.auditar_cambio. Solo se cambia el propietario de esta función: el cuerpo,
-- search_path, SECURITY DEFINER y la revocación a PUBLIC se conservan, y no se concede nada nuevo.
-- Quien aplica la migración es miembro de criterika_owner (00_esquemas_roles.sql de 0001).
ALTER FUNCTION criterika.auditar_rectificacion_perfil() OWNER TO criterika_owner;
REVOKE ALL ON FUNCTION criterika.auditar_rectificacion_perfil() FROM PUBLIC;
