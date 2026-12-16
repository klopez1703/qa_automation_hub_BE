# Configuración de repositorios para el Centro de Automatizaciones QA

QA Hub muestra los pipelines de la carpeta QA que pertenecen al squad activo del usuario en el portal. Esta regla también aplica al rol **ADMIN** y al historial de ejecuciones.

## Qué configurar en cada repositorio de automatización

1. Identifica el repositorio **Azure Repos Git** asociado al pipeline y su rama predeterminada protegida.
2. En el portal, abre **Usuarios y Squads → Squads** y copia el nombre del squad activo tal como aparece en la lista. Revisa en **Usuarios** que cada persona tenga asignado ese squad.
3. Escribe el nombre en el campo **squad** de **qa-portal.json**. El backend recorta los espacios de los extremos y compara el nombre respetando mayúsculas y tildes.
4. Publica **qa-portal.json** y, si dispones de un inventario, **test-inventory.json** en la raíz de la rama predeterminada. Varios pipelines del mismo repositorio comparten esos archivos y su asignación de squad. El backend lee la asignación desde esa rama incluso cuando el usuario ejecuta otra.

Los archivos de [ejemplo para Azure DevOps Test Plan Import](ejemplos-qa-hub/azure-devops-test-plan-import/) y [ejemplo para Excel Import Orchestrator](ejemplos-qa-hub/excel-import-orchestrator/) usan nombres ilustrativos que comienzan con **REEMPLAZAR**. Sustituye esos nombres por los del portal y adapta los parámetros, rutas y casos a tu automatización.

### qa-portal.json

Describe la suite y los parámetros que el catálogo expone para configurar una futura ejecución. Ejemplo para una suite web con Playwright.

~~~json
{
  "displayName": "Transferencias web",
  "description": "Valida transferencias y el estado de las operaciones.",
  "category": "Web E2E",
  "stack": ["Playwright", "TypeScript"],
  "squad": "REEMPLAZAR_POR_NOMBRE_EXACTO_DEL_SQUAD",
  "estimatedDurationMin": 6,
  "parameters": [
    {
      "name": "environment",
      "label": "Ambiente",
      "type": "select",
      "options": ["QA", "UAT"],
      "defaultValue": "QA",
      "required": true
    },
    {
      "name": "suiteTag",
      "label": "Grupo de pruebas",
      "type": "select",
      "options": ["@smoke", "@regression"],
      "defaultValue": "@smoke",
      "required": true
    },
    {
      "name": "browser",
      "label": "Navegador",
      "type": "select",
      "options": ["chromium", "firefox"],
      "defaultValue": "chromium"
    }
  ]
}
~~~

| Campo | Cómo llenarlo |
|---|---|
| **displayName** | Nombre de la suite en el portal. Si se omite, el catálogo usa el nombre del pipeline. |
| **squad** | Nombre obligatorio del squad en **Usuarios y Squads**. Usa el valor exacto registrado en el portal. |
| **description** | Resumen breve de lo que prueba la suite. Si se omite, queda vacío. |
| **category** | Categoría como **Web E2E**, **API**, **Appian**, **Performance** o **Mobile**. Si se omite, queda **Sin clasificar**. |
| **stack** | Arreglo de tecnologías. Si se omite, queda vacío. |
| **estimatedDurationMin** | Duración estimada en minutos, como número mayor o igual a cero. Si se omite, se suman los segundos del inventario y se redondea a minutos hacia arriba. |
| **parameters** | Arreglo de parámetros. Si se omite, queda vacío. |

Cada parámetro necesita **name**, **label**, **type** y **defaultValue**. Usa **name** para la clave exacta declarada en el YAML y **label** para el texto visible en el portal. **type** admite **select**, **text** y **boolean**. Para un **select**, declara **options** como arreglo de textos y elige uno para **defaultValue**. **defaultValue** siempre es texto, así que para un **boolean** escribe **"true"** o **"false"**. Si incluyes **required**, usa un booleano JSON, por ejemplo **true**.

### test-inventory.json

Enumera los casos que la suite puede ejecutar. Guarda una entrada por caso, con un **id** estable y único en el inventario, el título y la ruta relativa del archivo de prueba. Usa en **tags** las etiquetas que aplica el runner y que ofreces en **suiteTag**. Registra **avgDurationSec** como número de segundos mayor o igual a cero.

~~~json
{
  "testCases": [
    {
      "id": "TC-104",
      "title": "Transferencia exitosa entre cuentas propias",
      "file": "tests/transferencias/propias.spec.ts",
      "tags": ["@smoke", "@regression"],
      "avgDurationSec": 45
    },
    {
      "id": "TC-105",
      "title": "Rechazo de transferencia por saldo insuficiente",
      "file": "tests/transferencias/validaciones.spec.ts",
      "tags": ["@regression"],
      "avgDurationSec": 80
    }
  ]
}
~~~

El catálogo acepta también un arreglo de casos directamente en la raíz del JSON. Si **test-inventory.json** falta, devuelve un inventario vacío. Si el inventario o los metadatos de ejecución de un pipeline autorizado tienen una estructura inválida, el catálogo devuelve **HTTP 502** con el nombre del archivo y el ID del pipeline.

Un **qa-portal.json** ausente, con JSON inválido o con un **squad** ausente o inválido deja al pipeline fuera del alcance. El backend registra la causa de configuración con el ID del pipeline. El catálogo devuelve `suites: []` cuando el usuario carece de squad activo o de pipelines asignados.

## Qué revisar en el YAML de Azure Pipelines

### Parámetros de ejecución

Mantén alineados los nombres, las opciones y los valores iniciales de **qa-portal.json** con la sección **parameters** del YAML. Conecta esos parámetros con los comandos reales del runner para seleccionar el ambiente, aplicar el filtro de etiquetas y elegir el navegador. Este fragmento corresponde al ejemplo anterior. [Parámetros de Azure Pipelines](https://learn.microsoft.com/en-us/azure/devops/pipelines/process/runtime-parameters?view=azure-devops)

~~~yaml
parameters:
  - name: environment
    type: string
    default: QA
    values: [QA, UAT]

  - name: suiteTag
    type: string
    default: '@smoke'
    values: ['@smoke', '@regression']

  - name: browser
    type: string
    default: chromium
    values: [chromium, firefox]
~~~

### Resultados y evidencias

Para que el portal muestre los casos ejecutados, confirma que el runner publique resultados en la pestaña **Tests** de Azure DevOps. Si el runner genera JUnit, puedes agregar **PublishTestResults@2** después del paso de pruebas. Si genera un reporte HTML o trazas, publícalos como artefacto de la ejecución. Ajusta ambas rutas a las salidas reales del runner. La condición del ejemplo permite publicar también cuando fallan las pruebas. [Publicar resultados](https://learn.microsoft.com/en-us/azure/devops/pipelines/tasks/reference/publish-test-results-v2?view=azure-pipelines) · [Publicar artefactos](https://learn.microsoft.com/en-us/azure/devops/pipelines/tasks/reference/publish-pipeline-artifact-v1?view=azure-pipelines) · [Condiciones de ejecución](https://learn.microsoft.com/en-us/azure/devops/pipelines/process/conditions?view=azure-devops)

~~~yaml
steps:
  # Agrega estas tareas después de los pasos de ejecución de pruebas.
  - task: PublishTestResults@2
    displayName: Publicar resultados de pruebas
    condition: succeededOrFailed()
    inputs:
      testResultsFormat: JUnit
      testResultsFiles: reports/junit.xml
      failTaskOnMissingResultsFile: true

  - task: PublishPipelineArtifact@1
    displayName: Publicar reporte Playwright
    condition: succeededOrFailed()
    inputs:
      targetPath: '$(System.DefaultWorkingDirectory)/playwright-report'
      artifact: playwright-report
      publishLocation: pipeline
~~~

## Configuración del backend

| Variable en **backEnd/.env** | Valor |
|---|---|
| **ADO_ORG_URL** | URL HTTPS de la organización, por ejemplo **https://dev.azure.com/mi-organizacion**. |
| **ADO_PROJECT** | Nombre o ID del proyecto que contiene los pipelines. |
| **ADO_PAT** | PAT con lectura de Code y Agent Pools, y acceso a Build. Para el disparo, usa **Build (Read & execute)** y una cuenta con permiso para encolar el pipeline. Para el detalle por caso, agrega **Test Management (Read)**. Guárdalo en el entorno local o en el gestor de secretos del despliegue. |
| **ADO_QA_FOLDER** | Ruta exacta de la carpeta en Azure Pipelines. Para los dos pipelines actuales en la raíz, usa el valor que se muestra abajo. |
| **ADO_CATALOG_TTL_MS** | Opcional. La caché de cada squad dura **300000** ms de forma predeterminada. Cada solicitud verifica el alcance vigente antes de reutilizarla. |
| **ADO_REQUEST_TIMEOUT_MS** | Opcional. El tiempo de espera es **10000** ms de forma predeterminada. |

~~~dotenv
ADO_QA_FOLDER='\'
~~~

El [archivo .env.example](../.env.example) contiene la plantilla de estas variables. Las rutas de QA Hub usan el JWT del portal y requieren el permiso **PRUEBAS_EJECUTAR**. [Permisos para ejecutar un pipeline](https://learn.microsoft.com/en-us/rest/api/azure/devops/pipelines/runs/run-pipeline?view=azure-devops-rest-7.1)

## Disparo parametrizado desde el portal

Aplica la migración de auditoría en la base de datos del backend y genera el cliente Prisma. Ejecuta estos comandos desde **backEnd** con **DATABASE_URL** apuntando a la base del entorno donde usarás el endpoint.

~~~powershell
npm exec -- prisma migrate deploy
npm run prisma:generate
~~~

La ruta **POST /api/qa-hub/runs/trigger** encola una ejecución real. Usa el **pipelineId** devuelto en el catálogo, una rama existente y los valores publicados en **qa-portal.json**. Si el procesamiento de nuevas ejecuciones está deshabilitado en Azure DevOps, el portal devuelve **HTTP 409**. Puedes revisar ese ajuste en **Pipelines → pipeline → ⋯ → Settings → Processing of new run requests**. [Configuración de Azure Pipelines](https://learn.microsoft.com/en-us/azure/devops/pipelines/customize-pipeline?view=azure-devops#pipeline-settings)

~~~json
{
  "pipelineId": 42,
  "branch": "refs/heads/main",
  "templateParameters": {
    "environment": "QA",
    "suiteTag": "@smoke",
    "browser": "chromium"
  }
}
~~~

Se acepta también el nombre corto de la rama, por ejemplo **main**. Envía los parámetros obligatorios y representa todos los valores del cuerpo como texto. Si el **qa-portal.json** del pipeline autorizado declara una lista de parámetros vacía u omite ese campo, envía **templateParameters** como un objeto vacío para usar los valores predeterminados del YAML.

La respuesta incluye **runId**, **pipelineId**, **state**, **webUrl** y **triggeredAt**. La auditoría registra el usuario autenticado y la rama antes de solicitar el disparo, y asocia el **runId** cuando Azure lo confirma. Si el portal devuelve que Azure no confirmó la operación, consulta las ejecuciones del pipeline antes de volver a enviar la solicitud.

## Consulta de ejecuciones

El historial se filtra por la asignación actual del pipeline antes de aplicar `limit`, incluso si el build se ejecutó en otra rama o el pipeline cambió de squad posteriormente. Si el usuario carece de squad activo, o si el `pipelineId` filtrado queda fuera de su alcance, el listado devuelve **HTTP 200** con `[]`. Las operaciones directas sobre pipelines o ejecuciones fuera del alcance devuelven **HTTP 404**.

La ruta **GET /api/qa-hub/runs** devuelve un arreglo con las ejecuciones de la carpeta configurada en **ADO_QA_FOLDER**. Muestra primero las en cola, en progreso o en cancelación y completa el listado con el historial reciente. Cada grupo se ordena desde la ejecución más reciente. Usa **pipelineId** para filtrar por una suite y **limit** para solicitar entre 1 y 100 ejecuciones. El valor predeterminado es 20. Por ejemplo, **GET /api/qa-hub/runs?pipelineId=12&limit=20**.

Cada ejecución incluye estado, resultado y etapas publicadas por Azure DevOps. Cuando Azure aún no dispone de una línea de tiempo, **stages** queda vacío. **triggeredBy** se obtiene de la auditoría del portal cuando hay un registro asociado y, para el historial externo o previo a la migración de auditoría, de la identidad que reporta Azure DevOps. [Listado de builds](https://learn.microsoft.com/en-us/rest/api/azure/devops/build/builds/list?view=azure-devops-rest-7.1) · [Línea de tiempo de builds](https://learn.microsoft.com/en-us/rest/api/azure/devops/build/timeline/get?view=azure-devops-rest-7.1)

## Detalle de resultados y evidencias

Consulta **GET /api/qa-hub/runs/{runId}/results** con el **runId** devuelto por el listado. Para una ejecución activa devuelve el estado y las etapas disponibles, con el resumen en cero y listas vacías de casos y artefactos. Para una ejecución completada agrega los casos que Azure DevOps publicó, incluyendo duración, mensaje de error y traza cuando están disponibles.

El backend relaciona las pruebas con la URI del build mediante **buildUri**, lo que permite consultar el historial sin la ventana de fechas que exige **buildIds**. En **summary**, el total incluye los casos inconclusos y **skipped** cuenta los omitidos. [Listado por URI del build](https://learn.microsoft.com/en-us/rest/api/azure/devops/test/runs/list?view=azure-devops-rest-7.1) · [Consulta por ID y fechas](https://learn.microsoft.com/en-us/rest/api/azure/devops/test/runs/query?view=azure-devops-rest-7.1)

Los enlaces de descarga se incluyen para usuarios con **EVIDENCIA_DESCARGAR** cuando Azure DevOps proporciona una URL HTTPS. Azure DevOps puede pedir su propia sesión para abrir un enlace. [Artefactos de un build](https://learn.microsoft.com/en-us/rest/api/azure/devops/build/artifacts/list?view=azure-devops-rest-7.1)

## Cancelación de una ejecución

Envía **POST /api/qa-hub/runs/{runId}/cancel** con el JWT del portal. Usa el **runId** de una ejecución de la carpeta configurada en **ADO_QA_FOLDER**. El PAT requiere **Build (Read & execute)** y su cuenta en Azure DevOps debe tener el permiso **Stop builds** para el pipeline. [Actualizar un build](https://learn.microsoft.com/en-us/rest/api/azure/devops/build/builds/update-build?view=azure-devops-rest-7.1) · [Permisos de Azure Pipelines](https://learn.microsoft.com/en-us/azure/devops/pipelines/policies/permissions?view=azure-devops)

La respuesta **HTTP 200** con **{"success": true}** confirma que Azure inició la cancelación o que la ejecución ya está cancelada. Puedes consultar el detalle para seguir el estado hasta **completed** con resultado **canceled**. El endpoint devuelve **HTTP 409** si la ejecución terminó con otro resultado, y **HTTP 404** si el ID no existe en la carpeta de QA.

## Checklist de verificación y trabajo pendiente

- [x] Confirmar la lectura real de los dos pipelines, sus repositorios y sus últimas ejecuciones.
- [ ] Publicar ambos JSON en la rama predeterminada de cada repositorio de automatización.
- [ ] Consultar **GET /api/qa-hub/catalog?refresh=true** con un JWT del portal y comprobar **displayName**, **parameters**, **testCases** y **cachedAt** en la respuesta.
- [ ] Verificar en Azure DevOps que el YAML acepta los valores anunciados y que una ejecución de prueba publica casos en **Tests** y, si corresponde, reportes en **Artifacts**.
- [x] Implementar en el backend el disparo parametrizado con auditoría del usuario.
- [ ] Aplicar la migración de auditoría en el entorno de destino y validar un disparo real con un pipeline de prueba.
- [x] Implementar el listado de ejecuciones activas e historial reciente.
- [ ] Validar el listado con ejecuciones reales cuando se retomen las pruebas de Azure DevOps.
- [x] Implementar el detalle con casos y artefactos.
- [ ] Validar el detalle con un pipeline que publique casos y artefactos al retomar las pruebas en Azure DevOps.
- [x] Implementar la cancelación de ejecuciones en cola o en progreso.
- [ ] Validar la cancelación real y el permiso **Stop builds** cuando se retomen las pruebas en Azure DevOps.
