# Cambios contractuales entre revisiones editoriales

La decisión de acceso conserva las obligaciones de aceptación publicadas después de la versión que aceptó el jugador y hasta la revisión vigente. Una revisión editorial no elimina un cambio contractual intermedio pendiente. Si todo el intervalo es editorial, no se solicita otra aceptación.

La consulta usa tipo de documento y fechas de publicación; nunca interpreta etiquetas de versión ni ordena UUID como versiones. Ante fechas iguales se conserva la obligación de otra revisión contractual del intervalo. La revisión ya aceptada se excluye. La evidencia inexistente, de otro tipo o posterior a la vigente falla de forma cerrada.

Aceptar explícitamente los documentos vigentes cubre sus cambios intermedios. Solo se bloquean operaciones nuevas y compras; los intentos en curso conservan su tratamiento. Los comandos mantienen el bloqueo de publicación existente y las lecturas usan su snapshot. No hay migraciones, nuevas rutas ni modificaciones al bloque de economía.

Se prueba la secuencia aceptada → contractual → editorial y su variante exclusivamente editorial con PostgreSQL y el login limitado de aplicación. Se comprueba la nueva aceptación y el rechazo de referencias inconsistentes. Las pruebas unitarias cubren términos, privacidad y las operaciones permitidas.
