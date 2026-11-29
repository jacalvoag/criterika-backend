-- Criterika · migración 0004 · 00_marcas_idempotencia_vencida.sql
-- PostgreSQL 18; ejecutar mediante aplicar.py / aplicar.sql.

-- Marca mínima que impide tratar como operación nueva una clave de idempotencia ya vencida, sin
-- referencias a cuenta ni sesión (no hay FK): así no impide eliminar sesiones ni cuentas.
-- No es dato anónimo. marca_hash y huella_solicitud derivan de valores protegidos del ámbito de la
-- cuenta o sesión y permiten relacionar la marca con una persona; sujeto_hash existe solo para poder
-- suprimirla al cancelar la cuenta (sha256 del identificador de la cuenta, nunca el identificador).
-- Propósito: rechazar el reintento tardío de una clave vencida. Conservación: se crea al retirar la
-- fila vencida de controles_idempotencia y se elimina a más tardar a los 30 días (CHECK), plazo
-- técnico configurable en el trabajador, no impuesto por ley.
CREATE TABLE criterika."marcas_idempotencia_vencida" (
  "marca_hash" bytea NOT NULL,
  "huella_solicitud" bytea NOT NULL,
  "sujeto_hash" bytea,
  "creada_en" timestamptz NOT NULL,
  "conservar_hasta" timestamptz NOT NULL,
  CONSTRAINT "pk_marcas_idempotencia_vencida" PRIMARY KEY ("marca_hash"),
  CONSTRAINT "ck_marcas_idempotencia_vencida_marca" CHECK (octet_length(marca_hash)=32),
  CONSTRAINT "ck_marcas_idempotencia_vencida_huella" CHECK (octet_length(huella_solicitud)>=16),
  CONSTRAINT "ck_marcas_idempotencia_vencida_sujeto" CHECK (sujeto_hash IS NULL OR octet_length(sujeto_hash)=32),
  CONSTRAINT "ck_marcas_idempotencia_vencida_plazo" CHECK (conservar_hasta>creada_en AND conservar_hasta<=creada_en+interval '30 days')
);

CREATE INDEX "ix_marcas_idempotencia_vencida_conservar_hasta" ON criterika."marcas_idempotencia_vencida" (conservar_hasta);
CREATE INDEX "ix_marcas_idempotencia_vencida_sujeto" ON criterika."marcas_idempotencia_vencida" (sujeto_hash) WHERE sujeto_hash IS NOT NULL;

COMMENT ON TABLE criterika."marcas_idempotencia_vencida" IS 'Marca mínima antirrepetición de una clave vencida; dato protegido, sin FK a cuenta ni sesión, máximo 30 días.';

REVOKE ALL ON criterika."marcas_idempotencia_vencida" FROM PUBLIC;
GRANT SELECT,INSERT,UPDATE,DELETE ON criterika."marcas_idempotencia_vencida" TO criterika_app,criterika_maintenance;
ALTER TABLE criterika."marcas_idempotencia_vencida" OWNER TO criterika_owner;
