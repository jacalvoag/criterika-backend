-- Control operativo separado del conjunto funcional, sin referencias que retengan al titular.
CREATE TABLE control_sql.bloqueos_conservacion (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 categoria text NOT NULL CHECK (categoria IN ('CUENTA','ACEPTACIONES_IP','AUDITORIA','ADJUNTOS','SOLICITUD')),
 recurso_id uuid NOT NULL,
 fundamento text NOT NULL CHECK (length(btrim(fundamento)) BETWEEN 10 AND 500),
 administrador_id uuid NOT NULL,
 creada_en timestamptz NOT NULL,
 vence_en timestamptz NOT NULL CHECK (vence_en>creada_en AND vence_en<=creada_en+interval '180 days'),
 levantado_en timestamptz,
 levantado_por uuid,
 motivo_levantamiento text,
 CHECK ((levantado_en IS NULL AND levantado_por IS NULL AND motivo_levantamiento IS NULL)
   OR (levantado_en IS NOT NULL AND levantado_por IS NOT NULL AND length(btrim(motivo_levantamiento)) BETWEEN 10 AND 500))
);
CREATE INDEX ix_bloqueos_recurso ON control_sql.bloqueos_conservacion(categoria,recurso_id,vence_en) WHERE levantado_en IS NULL;
REVOKE ALL ON control_sql.bloqueos_conservacion FROM PUBLIC;
GRANT SELECT,INSERT,UPDATE ON control_sql.bloqueos_conservacion TO criterika_app,criterika_maintenance;
ALTER TABLE control_sql.bloqueos_conservacion OWNER TO criterika_owner;
ALTER TABLE criterika.aceptaciones_legales ALTER COLUMN ip DROP NOT NULL;
ALTER TABLE criterika.archivos
 ADD COLUMN reserva_borrado uuid,
 ADD COLUMN reservada_en timestamptz,
 ADD COLUMN borrado_en timestamptz,
 ALTER COLUMN clave_objeto DROP NOT NULL,
 ALTER COLUMN sha256 DROP NOT NULL,
 ADD CONSTRAINT ck_archivos_contenido_presente CHECK (estado='BORRADO' OR (clave_objeto IS NOT NULL AND sha256 IS NOT NULL));
