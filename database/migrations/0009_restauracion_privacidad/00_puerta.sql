CREATE TABLE control_sql.puerta_restauracion (
 singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
 instalacion_id uuid NOT NULL DEFAULT gen_random_uuid(),
 estado text NOT NULL DEFAULT 'BLOQUEADA' CHECK(estado IN ('BLOQUEADA','ABIERTA')),
 destino_recurso_id text,
 registro_revision bigint, registro_sha256 bytea,
 verificada_en timestamptz,
 CHECK(estado='BLOQUEADA' OR (destino_recurso_id IS NOT NULL AND registro_revision IS NOT NULL AND octet_length(registro_sha256)=32 AND verificada_en IS NOT NULL))
);
ALTER TABLE control_sql.puerta_restauracion OWNER TO criterika_owner;
INSERT INTO control_sql.puerta_restauracion(singleton) VALUES(true);
REVOKE ALL ON control_sql.puerta_restauracion FROM PUBLIC;
GRANT SELECT ON control_sql.puerta_restauracion TO criterika_app;
GRANT SELECT,UPDATE ON control_sql.puerta_restauracion TO criterika_maintenance;
