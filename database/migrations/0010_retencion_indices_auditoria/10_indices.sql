CREATE INDEX ix_retencion_ip ON criterika.aceptaciones_legales(aceptada_en,id) WHERE ip IS NOT NULL;
CREATE INDEX ix_retencion_auditoria ON criterika.eventos_auditoria(expira_en,id);
CREATE INDEX ix_retencion_expedientes ON criterika.solicitudes_privacidad(expira_informacion_personal_en,id) WHERE estado='COMPLETADA';
CREATE INDEX ix_retencion_adjuntos ON criterika.adjuntos_privacidad(expira_en,archivo_id);
CREATE INDEX ix_retencion_archivos ON criterika.archivos(estado,eliminar_despues_de,id) WHERE uso='EVIDENCIA_PRIVACIDAD';
