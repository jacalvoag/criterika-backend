-- Minimal technical continuation survives deletion of the case and its account.
CREATE TABLE control_sql.trabajos_eliminacion (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), cuenta_id uuid NOT NULL UNIQUE,
 solicitud_id uuid, control_id uuid NOT NULL, creada_en timestamptz NOT NULL,
 fase text NOT NULL DEFAULT 'REGISTRO' CHECK(fase IN ('REGISTRO','ARCHIVOS','PROVEEDORES','DATOS','COMPLETADA')),
 prueba_proveedores_sha256 bytea CHECK(octet_length(prueba_proveedores_sha256)=32),
 proveedores_confirmados_en timestamptz, confirmada_por uuid,
 completada_en timestamptz, codigo_error text,
 CHECK((fase='COMPLETADA')=(completada_en IS NOT NULL))
);
ALTER TABLE control_sql.trabajos_eliminacion OWNER TO criterika_owner;
REVOKE ALL ON control_sql.trabajos_eliminacion FROM PUBLIC,criterika_app;
GRANT SELECT,INSERT,UPDATE,DELETE ON control_sql.trabajos_eliminacion TO criterika_maintenance;
CREATE INDEX trabajos_eliminacion_pendientes ON control_sql.trabajos_eliminacion(creada_en,id) WHERE completada_en IS NULL;
