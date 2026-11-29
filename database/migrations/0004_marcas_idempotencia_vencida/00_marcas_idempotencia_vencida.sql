-- Criterika · migración 0004 · 00_marcas_idempotencia_vencida.sql
-- PostgreSQL 18; ejecutar mediante aplicar.py / aplicar.sql.

-- Distingue las claves del almacén público (registro, login, refresh y recuperación: su ámbito se
-- deriva de la clave y la ruta, no de una sesión) de las del autenticado, cuyo ámbito incluye la
-- sesión. Las filas existentes bajo /api/v1/auth/ se tratan como públicas: es el lado conservador,
-- porque una marca pública no se elimina automáticamente.
ALTER TABLE criterika."controles_idempotencia" ADD COLUMN "ambito_publico" boolean NOT NULL DEFAULT false;
UPDATE criterika."controles_idempotencia" SET ambito_publico = true WHERE ruta_normalizada LIKE '/api/v1/auth/%' OR ruta_normalizada LIKE '/api/v1/admin/auth/%';

-- Marca mínima que impide tratar como operación nueva una clave de idempotencia ya vencida, sin
-- referencias a cuenta ni sesión (no hay FK): así no impide eliminar sesiones ni cuentas.
-- No es dato anónimo. marca_hash y huella_solicitud derivan de valores protegidos del ámbito de la
-- cuenta o sesión y permiten relacionar la marca con una persona; sujeto_hash existe solo para poder
-- suprimirla al cancelar la cuenta (sha256 del identificador de la cuenta, nunca el identificador).
-- Propósito: rechazar el reintento tardío de una clave vencida.
-- Conservación (política técnica, no plazo legal):
--  * Autenticada (publica = false): ámbito con sesión, que no puede volver a presentar la clave tras
--    su vencimiento absoluto; se elimina en conservar_hasta, nunca antes de la vida máxima de sesión
--    (lo valida el repositorio) y como máximo a los 30 días (CHECK).
--  * Pública (publica = true): no hay vencimiento verificable que haga imposible el reintento, así
--    que conservar_hasta es NULL y la purga automática no la elimina. Solo se suprime al cancelar la
--    cuenta cuando tiene sujeto_hash. La conservación pública sigue pendiente de un mecanismo
--    finito que mantenga la protección.
CREATE TABLE criterika."marcas_idempotencia_vencida" (
  "marca_hash" bytea NOT NULL,
  "huella_solicitud" bytea NOT NULL,
  "sujeto_hash" bytea,
  "publica" boolean NOT NULL,
  "creada_en" timestamptz NOT NULL,
  "conservar_hasta" timestamptz,
  CONSTRAINT "pk_marcas_idempotencia_vencida" PRIMARY KEY ("marca_hash"),
  CONSTRAINT "ck_marcas_idempotencia_vencida_marca" CHECK (octet_length(marca_hash)=32),
  CONSTRAINT "ck_marcas_idempotencia_vencida_huella" CHECK (octet_length(huella_solicitud)>=16),
  CONSTRAINT "ck_marcas_idempotencia_vencida_sujeto" CHECK (sujeto_hash IS NULL OR octet_length(sujeto_hash)=32),
  CONSTRAINT "ck_marcas_idempotencia_vencida_plazo" CHECK (
    (publica AND conservar_hasta IS NULL)
    OR (NOT publica AND conservar_hasta IS NOT NULL AND conservar_hasta>creada_en AND conservar_hasta<=creada_en+interval '30 days')
  )
);

CREATE INDEX "ix_marcas_idempotencia_vencida_conservar_hasta" ON criterika."marcas_idempotencia_vencida" (conservar_hasta) WHERE conservar_hasta IS NOT NULL;
CREATE INDEX "ix_marcas_idempotencia_vencida_sujeto" ON criterika."marcas_idempotencia_vencida" (sujeto_hash) WHERE sujeto_hash IS NOT NULL;

COMMENT ON TABLE criterika."marcas_idempotencia_vencida" IS 'Marca mínima antirrepetición de una clave vencida; dato protegido, sin FK a cuenta ni sesión. Autenticada: máximo 30 días. Pública: sin purga automática (pendiente).';

REVOKE ALL ON criterika."marcas_idempotencia_vencida" FROM PUBLIC;
GRANT SELECT,INSERT,UPDATE,DELETE ON criterika."marcas_idempotencia_vencida" TO criterika_app,criterika_maintenance;
ALTER TABLE criterika."marcas_idempotencia_vencida" OWNER TO criterika_owner;
