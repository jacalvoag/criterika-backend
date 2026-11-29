-- Ventana de transición persistida. Una actualización no reinicia la fecha.
CREATE TABLE control_sql.protocolo_idempotencia (
 unico boolean PRIMARY KEY DEFAULT true CHECK (unico),
 activado_en timestamptz NOT NULL DEFAULT clock_timestamp(),
 legado_hasta timestamptz NOT NULL,
 CHECK (legado_hasta = activado_en + interval '30 days')
);
INSERT INTO control_sql.protocolo_idempotencia(activado_en,legado_hasta)
 SELECT at,at+interval '30 days' FROM (SELECT clock_timestamp() AS at) t;
REVOKE ALL ON control_sql.protocolo_idempotencia FROM PUBLIC;
GRANT USAGE ON SCHEMA control_sql TO criterika_app,criterika_maintenance;
GRANT SELECT ON control_sql.protocolo_idempotencia TO criterika_app,criterika_maintenance;
ALTER TABLE control_sql.protocolo_idempotencia OWNER TO criterika_owner;
ALTER TABLE criterika.marcas_idempotencia_vencida
 ADD COLUMN solicitud_vencio_en timestamptz DEFAULT clock_timestamp(),
 ADD COLUMN clave_version7 boolean NOT NULL DEFAULT false;
UPDATE criterika.marcas_idempotencia_vencida SET solicitud_vencio_en=creada_en;
ALTER TABLE criterika.marcas_idempotencia_vencida ALTER COLUMN solicitud_vencio_en SET NOT NULL;
CREATE INDEX ix_marcas_vencimiento ON criterika.marcas_idempotencia_vencida(solicitud_vencio_en);
