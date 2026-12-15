# Instrucciones para agentes - Backend

## Alcance y estructura

Este directorio contiene la API del QA Automation Hub, implementada con Node.js, Express y Prisma. Mantén los cambios del backend aquí y respeta la organización existente:

- `src/server.js`: configuración de Express, middleware global y montaje de rutas.
- `src/routes/`: definición de endpoints y middleware por ruta.
- `src/controller/`: lógica de solicitudes/respuestas y coordinación con datos/servicios.
- `src/services/`: lógica reutilizable e integraciones, como ejecución de pruebas y generación de Excel.
- `src/middleware/` y `src/utils/`: autenticación, permisos y utilidades compartidas.
- `src/config/db.js`: instancia compartida de Prisma.
- `prisma/schema.prisma`, `prisma/migrations/` y `seed/`: modelo, migraciones y datos iniciales.

## Comandos

Ejecuta desde `backEnd/`:

- `npm run dev`: inicia el servidor con nodemon.
- `npm start`: inicia el servidor.
- `npm run prisma:generate`: genera el cliente Prisma.
- `npm run prisma:migrate`: crea/aplica una migración de desarrollo.
- `npm run seed`: ejecuta `seed/seed.js`.

No hay scripts de pruebas ni lint configurados en este `package.json`; no afirmes que una suite pasó si no existe o no se ejecutó. Para cambios de esquema, inspecciona el modelo y las migraciones existentes; actualiza el esquema mediante una migración, no editando la base SQLite manualmente. Genera el cliente cuando corresponda.

## Convenciones de implementación

- Usa CommonJS (`require`/`module.exports`) y conserva el estilo local de comillas e indentación del archivo que modificas.
- Registra endpoints en el router de su dominio y monta routers nuevos en `src/server.js` bajo `/api/<recurso>`.
- Mantén la lógica HTTP en rutas/controladores y la lógica reutilizable o de integración en servicios. Usa la instancia Prisma compartida de `src/config/db.js`.
- Conserva las respuestas JSON y los códigos HTTP existentes; valida entradas antes de operar con la base y devuelve errores explícitos.
- Los controladores async pueden usar `src/utils/asyncHandler.js` cuando encaje con el patrón del router. No ocultes fallos con valores de éxito ni captures errores sin reportarlos.
- Para operaciones que cambien varias entidades de forma conjunta, usa transacciones de Prisma cuando sea necesario para mantener la consistencia.
- No cambies nombres de campos, estados, permisos, relaciones o la forma de las respuestas sin actualizar los consumidores del frontend y los datos relacionados.

## Autenticación y autorización

- Los endpoints protegidos deben aplicar `verifyToken` desde `src/middleware/auth.js`.
- Usa `requireRole`, `requirePermission` y `requireProjectAccess` según la política del endpoint. Los permisos efectivos combinan permisos del rol y permisos individuales vigentes. En QA Hub, el rol `ADMIN` también está limitado por su squad activo. El acceso global del rol aplica fuera de QA Hub.
- Resuelve el squad del usuario en cada solicitud mediante `User.squad`. Verifica el squad del pipeline con `/qa-portal.json` en la rama predeterminada protegida de su repositorio antes de consultar builds o reutilizar datos del catálogo.
- La autorización del backend es obligatoria aunque exista una comprobación equivalente en la interfaz. No confíes en el rol, permisos o identificadores enviados por el cliente: obtén la identidad desde `req.user` y valida el acceso al recurso.
- No incluyas hashes de contraseña ni secretos en respuestas, logs o tokens. Las claves y URLs de conexión se leen de variables de entorno (`JWT_SECRET`, `DATABASE_URL` y, opcionalmente, `PORT`); no las escribas en el código.

## Datos e integraciones

- `prisma/schema.prisma` usa actualmente SQLite. Mantén el esquema y el comportamiento Prisma compatibles con el proveedor configurado.
- La ejecución de pruebas se integra con un proyecto Python externo; no asumas que ese proyecto forma parte de este directorio. Evita cambios incompatibles en argumentos, variables de entorno, estados de ejecución, logs o formato de resultados.
- Los archivos de matrices/descargas y las plantillas Excel son parte del flujo existente. Conserva rutas y formatos consumidos por el frontend.
- No agregues dependencias para tareas que puedan resolverse con las herramientas ya presentes. Actualiza `package.json` y el lockfile solo cuando sea necesario.
