-- Criterika · migración 0014 · 00_avisos.sql
-- PostgreSQL 18; ejecutar mediante aplicar.py / aplicar.sql.

-- Sin disparador de auditoría: el emisor actúa sin contexto de operación, como el de los correos de
-- seguridad, y la actuación que origina el aviso ya está auditada en sus propias filas.
-- Vive en control_sql, como las demás tareas técnicas, para no alterar el modelo de datos de criterika.
-- Tarea durable de aviso por correo de una actuación administrativa sobre un expediente de privacidad
-- (mensaje, ampliación de plazo o resolución). Separa cuatro hechos que no deben confundirse:
--  1. el registro interno de la actuación (comunicaciones, ampliaciones, resoluciones);
--  2. esta tarea de envío (PENDIENTE), creada en la misma transacción que la actuación;
--  3. la aceptación por el servidor SMTP (ENVIADO + aceptado_smtp_en), único hecho que el sistema
--     puede comprobar por sí mismo;
--  4. la recepción por el titular, que ninguna columna afirma.
-- El contenido del aviso viaja sellado en mensaje_envio_cifrado y se elimina al ser aceptado; ni la
-- auditoría ni las columnas visibles copian el texto, el correo ni secretos. (tipo,referencia_id) es la
-- intención del aviso: un reintento reutiliza la fila y nunca crea otro aviso de la misma actuación.
CREATE TABLE control_sql.avisos_privacidad (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 solicitud_id uuid NOT NULL REFERENCES criterika.solicitudes_privacidad(id) ON DELETE CASCADE,
 tipo text NOT NULL CHECK (tipo IN ('MENSAJE','AMPLIACION','RESOLUCION')),
 referencia_id uuid NOT NULL,
 correo_destino text NOT NULL CHECK (length(correo_destino) BETWEEN 3 AND 254),
 estado_envio text NOT NULL DEFAULT 'PENDIENTE' CHECK (estado_envio IN ('PENDIENTE','ENVIADO','ERROR')),
 intentos smallint NOT NULL DEFAULT 0 CHECK (intentos BETWEEN 0 AND 10),
 creado_en timestamptz NOT NULL DEFAULT transaction_timestamp(),
 ultimo_intento_en timestamptz,
 reintentar_en timestamptz,
 aceptado_smtp_en timestamptz,
 codigo_error text CHECK (codigo_error IS NULL OR codigo_error IN ('PROVEEDOR_NO_DISPONIBLE','MENSAJE_NO_RECUPERABLE','AGOTADO')),
 mensaje_envio_cifrado bytea,
 UNIQUE (tipo,referencia_id),
 CHECK ((estado_envio='ENVIADO')=(aceptado_smtp_en IS NOT NULL)),
 CHECK (estado_envio<>'ENVIADO' OR mensaje_envio_cifrado IS NULL)
);
CREATE INDEX ix_avisos_privacidad_solicitud_id ON control_sql.avisos_privacidad(solicitud_id);
CREATE INDEX ix_avisos_privacidad_pendientes ON control_sql.avisos_privacidad(creado_en,id) WHERE estado_envio<>'ENVIADO';
COMMENT ON TABLE control_sql.avisos_privacidad IS 'Tarea durable de aviso por correo de una actuación sobre un expediente de privacidad; la aceptación SMTP no prueba la recepción.';
ALTER TABLE control_sql.avisos_privacidad OWNER TO criterika_owner;
REVOKE ALL ON control_sql.avisos_privacidad FROM PUBLIC;
GRANT SELECT,INSERT,UPDATE ON control_sql.avisos_privacidad TO criterika_app;
GRANT SELECT,INSERT,UPDATE,DELETE ON control_sql.avisos_privacidad TO criterika_maintenance;
