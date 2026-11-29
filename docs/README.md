# Documentación de Criterika

Esta carpeta reúne las especificaciones vigentes que guían la implementación. El objetivo es una solución consistente y funcional, con complejidad proporcionada al proyecto.

## Orden de lectura

1. [Guía del contrato](openapi/criterika_guia_contrato_v1.md): reglas funcionales, operaciones y escenarios de aceptación.
2. [Contrato OpenAPI](openapi/criterika_openapi_v1.yaml): mensajes y comportamiento HTTP; OpenAPI 3.1.0, versión funcional 1.0.2.
3. [Modelo conceptual](database/criterika_modelo_conceptual_v1.md): conceptos y relaciones del negocio.
4. [Modelo lógico PostgreSQL](database/criterika_modelo_logico_postgresql_v1.md): tablas, atributos, claves y responsabilidades transaccionales.
5. [Base física modular](../database/README.md): instalación, migraciones y pruebas SQL.
6. [Responsabilidades del backend](../database/docs/responsabilidades_backend.md): reglas que el DDL no implementa por sí solo.
7. [Decisiones de trabajo](decisions/0001_fuentes_y_alcance.md): fuentes de referencia y mantenimiento de los documentos.
8. [Conexión a PostgreSQL](development/postgresql.md): preparación del login, variables de entorno y comprobación desde NestJS.
9. [Decisión de conexión](decisions/0002_conexion_postgresql.md): cliente SQL, permisos y TLS.
10. [Retención, idempotencia, almacenamiento y orden](decisions/0003_retencion_idempotencia_y_orden.md): decisiones del 28 de noviembre de 2026.
11. [Comprobación de conexión](development/verificacion_postgresql.md): pruebas y alcance de la integración inicial.
12. [Reparto del equipo](team/responsabilidades.md): responsabilidades, límites y dependencias de José, Uzzi y Rafael.
13. [Asignación de operaciones](team/operaciones.md): responsable funcional de cada operación del contrato.

El YAML se puede importar completo en [Swagger Editor](https://editor.swagger.io/). Su incorporación al repositorio no instala Swagger UI en la aplicación.

Los archivos terminados en `v1` conservan su nombre; la revisión puntual del contrato se consulta en `info.version`. Los modelos documentan su nivel de diseño y los SQL implementan la estructura física. Los modelos antiguos descartados no forman parte de esta base.

## Arquitectura e integración

- [Arquitectura del backend](architecture/backend.md): módulos, dependencias y coordinación transaccional.
- [Primer flujo de registro](architecture/registro.md): secuencia, firmas, persistencia y criterios de aceptación.
- [Firmas TypeScript de registro](architecture/registration-contracts.ts): acuerdos compilables, sin implementación de endpoints.
- [Persistencia del primer flujo jugable](architecture/flujo-jugable-persistencia.md): repositorios implementados, decisiones para Rafael, dependencias funcionales y pruebas de integración SQL.

## Guía compartible del equipo

[criterika_coordinacion_equipo.json](team/criterika_coordinacion_equipo.json) reúne el contexto vigente al preparar la guía, las responsabilidades, los límites de archivos, la matriz de operaciones y los acuerdos de commits pequeños dentro de una rama por bloque coherente.

- [Persistencia e infraestructura del registro](architecture/registro-persistencia.md).

- [Operación del registro](development/operacion-registro.md): preparación de claves, comprobación de dependencias y trabajador de correo/depuración.

- [Consultas del diccionario adquirido](architecture/diccionario-persistencia.md): listado, búsqueda, detalle y paginación por jugador; firmas y dependencias para integración.

- [Persistencia del perfil propio](architecture/perfil-persistencia.md): consulta y edición de nombre/apellidos, concurrencia y política de auditoría; integración funcional de `/me` para accounts.

- [Estado mínimo del jugador](architecture/estado-cuenta-persistencia.md): sanciones y finalidades restringidas vigentes para la proyección de perfil y las políticas de acceso de accounts.

- [Persistencia de contraseñas](architecture/contrasenas-persistencia.md): recuperación de un uso, cambio autenticado y revocación transaccional de sesiones/enlaces; integración para auth/accounts.

- [Documentos y aceptaciones posteriores](architecture/aceptaciones-legales-persistencia.md): consulta de versiones publicadas, historial propio y nueva evidencia explícita sin sobrescribir aceptaciones anteriores.

- [Administración y publicación legal](architecture/publicacion-legal-persistencia.md): repositorios separados de lectura, borradores y publicación; control de versión, vigencia y auditoría atómica.

- [Reglas puras de minijuegos](architecture/reglas-minijuegos.md): evaluación y resultado de cada actividad, motivos de rechazo, normalización de texto y generación de tableros para la integración de gameplay.

- [Proyecciones de economía y progreso](architecture/proyecciones-economia-progreso.md): hechos de entrada, salidas y motivos de vidas, racha, economía, recibos, progreso, camino y movimientos de gemas.

## Despliegue y operación

- [Operación en AWS](deployment/aws.md): infraestructura instalada, servicios, configuración privada, despliegue automático, diagnóstico, rollback, retención, evidencias y pendientes funcionales.
