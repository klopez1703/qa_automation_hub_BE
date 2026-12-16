const express = require('express');
const prisma = require('../config/db');
const asyncHandler = require('../utils/asyncHandler');
const { verifyToken } = require('../middleware/auth');
const pythonRunner = require('../services/pythonRunner.service');
const { actualizarMatrizExistenteOEstado } = require('../services/execution.service');
const { cancelTest } = require('../services/pythonRunner.service');
const fs = require('fs');
const path = require('path');

const router = express.Router();
router.use(verifyToken);

// Helper para extraer pasos desde logOutput si una corrida histórica tiene steps = null
function extractStepsFromLog(logOutput = '') {
  if (!logOutput) return [];
  const lines = String(logOutput)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(
      (l) =>
        /^(\[?PASO|STEP|\d+[\.\)\-]|Given|When|Then|And|Dado|Cuando|Entonces|Y\b|Escenario|Scenario)/i.test(
          l
        ) && !/^={3,}/.test(l)
    );

  return lines.map((line, index) => ({
    numero: index + 1,
    stepNumber: index + 1,
    nombre: line,
    name: line,
    descripcion: line,
    estado: /error|fail|fallo|exception|timeout/i.test(line) ? 'FALLO' : 'EXITO',
    status: /error|fail|fallo|exception|timeout/i.test(line) ? 'FALLO' : 'EXITO',
  }));
}

function parseExecutionParams(rawParams) {
  if (!rawParams) return {};
  if (typeof rawParams === 'object') return rawParams;
  try {
    return JSON.parse(rawParams);
  } catch {
    return {};
  }
}

async function getUserAccessContext(reqUser) {
  const userId = Number(reqUser.id);
  const dbUser = await prisma.user.findUnique({
    where: { id: userId },
    include: { role: true, squad: true },
  });

  // Respetamos el rol efectivo calculado en verifyToken (incluye Segundo Mando)
  const roleName = (
    reqUser?.role ||
    dbUser?.role?.name ||
    ''
  ).toUpperCase();

  return {
    userId,
    roleName,
    squadId: dbUser?.squadId || reqUser?.squadId || null,
    isAdmin: roleName === 'ADMIN',
    isSquadAdmin: roleName === 'ADMIN_SQUAD',
  };
}

// ==========================================
// RUTA UNIFICADA: GET /api/executions (según rol y Squad)
// ==========================================
router.get('/', asyncHandler(async (req, res) => {
  const { escenario, fecha, squadId, chapterMemberId, page = 1, limit = 10 } = req.query;
  const { userId, squadId: mySquadId, isAdmin, isSquadAdmin } = await getUserAccessContext(req.user);

  const pageNum = parseInt(page, 10) || 1;
  const limitNum = parseInt(limit, 10) || 10;
  const skip = (pageNum - 1) * limitNum;

  const whereClause = {};

  // Control de acceso por rol:
  // - ADMIN (Super Admin): ve todo y puede filtrar por Chapter Member y/o Squad
  // - ADMIN_SQUAD (Chapter Member / Segundo Mando): ve todas las ejecuciones de su Squad
  // - QA_AUTOMATIZADOR / QA_FUNCIONAL: ven únicamente sus propias ejecuciones
  if (isAdmin) {
    if (squadId || chapterMemberId) {
      whereClause.user = {
        ...(squadId ? { squadId: Number(squadId) } : {}),
        ...(chapterMemberId
          ? { squad: { chapterMemberId: Number(chapterMemberId) } }
          : {}),
      };
    }
  } else if (isSquadAdmin && mySquadId) {
    whereClause.user = {
      squadId: Number(mySquadId),
    };
  } else {
    whereClause.userId = userId;
  }

  // Filtro por nombre de escenario relacionado
  if (escenario && escenario.trim() !== '') {
    whereClause.scenario = {
      name: {
        contains: escenario.trim(),
      },
    };
  }

  // Filtro por fecha
  if (fecha && fecha.trim() !== '') {
    let fechaLimpia = fecha.trim();

    if (fechaLimpia.includes('/')) {
      const partes = fechaLimpia.split('/');
      if (partes.length === 3) {
        fechaLimpia = `${partes[2]}-${partes[1]}-${partes[0]}`;
      }
    }

    const startOfDay = new Date(`${fechaLimpia}T00:00:00.000Z`);
    const endOfDay = new Date(`${fechaLimpia}T23:59:59.999Z`);

    if (!isNaN(startOfDay.getTime()) && !isNaN(endOfDay.getTime())) {
      whereClause.startedAt = {
        gte: startOfDay,
        lte: endOfDay,
      };
    }
  }

  const totalRuns = await prisma.executionHistory.count({ where: whereClause });

  const rawRuns = await prisma.executionHistory.findMany({
    where: whereClause,
    include: {
      scenario: { select: { id: true, name: true } },
      user: {
        select: {
          id: true,
          name: true,
          email: true,
          role: true,
          squadId: true,
          squad: {
            select: {
              id: true,
              name: true,
              chapterMemberId: true,
              chapterMember: {
                select: { id: true, name: true, qaHeadName: true },
              },
            },
          },
        },
      },
    },
    orderBy: {
      startedAt: 'desc',
    },
    skip,
    take: limitNum,
  });

  // Resolver nombres de escenarios históricos guardados en parameters
  const missingScenarioIds = [
    ...new Set(
      rawRuns
        .filter((r) => !r.scenario)
        .map((r) => {
          const p = parseExecutionParams(r.parameters);
          const rawId = p._codigoEscenarioEjecutado ?? p.scenarioId;
          return rawId !== undefined && !isNaN(Number(rawId)) ? Number(rawId) : null;
        })
        .filter((id) => id !== null)
    ),
  ];

  const resolvedScenarios =
    missingScenarioIds.length > 0
      ? await prisma.scenario.findMany({
          where: { id: { in: missingScenarioIds } },
          select: { id: true, name: true },
        })
      : [];

  const scenarioMap = new Map(resolvedScenarios.map((s) => [s.id, s.name]));

  const runs = rawRuns.map((r) => {
    const p = parseExecutionParams(r.parameters);
    const rawCode = p._codigoEscenarioEjecutado ?? p.scenarioId;
    const resolvedName =
      r.scenario?.name ||
      p._nombreEscenario ||
      p.scenarioName ||
      p.nombreEscenario ||
      (rawCode !== undefined && !isNaN(Number(rawCode))
        ? scenarioMap.get(Number(rawCode))
        : null) ||
      (rawCode ? `Escenario ${rawCode}` : null);

    return {
      ...r,
      scenarioName: resolvedName,
    };
  });

  res.json({
    runs,
    total: totalRuns,
    totalPages: Math.ceil(totalRuns / limitNum),
    currentPage: pageNum,
    isAdmin,
    isSquadAdmin,
  });
}));

// GET /api/executions/:id
router.get('/:id', asyncHandler(async (req, res) => {
  const executionId = Number(req.params.id);
  if (!Number.isInteger(executionId) || executionId <= 0) {
    return res.status(400).json({ error: 'ID de ejecución inválido.' });
  }

  const execution = await prisma.executionHistory.findUnique({
    where: { id: executionId },
    include: {
      scenario: { select: { name: true } },
      user: { select: { id: true, name: true, squadId: true } },
    },
  });

  if (!execution) {
    return res.status(404).json({ error: 'Ejecución no encontrada.' });
  }

  res.json(execution);
}));

// GET /api/executions/:id/details - Devuelve detalles y pasos parseados
router.get('/:id/details', async (req, res) => {
  try {
    const { userId, squadId: mySquadId, isAdmin, isSquadAdmin } = await getUserAccessContext(req.user);
    const executionId = parseInt(req.params.id, 10);
    const execution = await prisma.executionHistory.findUnique({
      where: { id: executionId },
      include: { scenario: true, user: true },
    });

    if (!execution) {
      return res.status(404).json({ error: 'Ejecución no encontrada' });
    }

    const canViewSquadExecution =
      isSquadAdmin && mySquadId && Number(execution.user?.squadId) === Number(mySquadId);

    if (!isAdmin && !canViewSquadExecution && execution.userId !== userId) {
      return res.status(403).json({ error: 'No tienes permiso para ver el detalle de esta ejecución.' });
    }

    const parsedParams = parseExecutionParams(execution.parameters);
    let stepsList = [];

    // 1. Intentar desde columna `steps` de BD
    if (execution.steps) {
      try {
        const parsed =
          typeof execution.steps === 'string' ? JSON.parse(execution.steps) : execution.steps;
        if (Array.isArray(parsed)) stepsList = parsed;
      } catch {
        stepsList = [];
      }
    }

    // 2. Intentar desde pasos guardados dentro de `parameters`
    if (stepsList.length === 0 && Array.isArray(parsedParams.pasos)) {
      stepsList = parsedParams.pasos;
    }

    // 3. Intentar leer resultado_matriz.json (buscando en rutas posibles del proyecto)
    if (stepsList.length === 0) {
      const candidatePaths = [
        path.join(__dirname, '../../pos_screenplay_framework/resultado_matriz.json'),
        path.join(__dirname, '../../../pos_screenplay_framework/resultado_matriz.json'),
        path.join(process.cwd(), 'pos_screenplay_framework/resultado_matriz.json'),
        path.join(process.cwd(), '../pos_screenplay_framework/resultado_matriz.json'),
      ];

      const foundJsonPath = candidatePaths.find((p) => fs.existsSync(p));
      if (foundJsonPath) {
        try {
          const pyData = JSON.parse(fs.readFileSync(foundJsonPath, 'utf8'));
          const rawPasos = pyData.pasos || pyData.steps || [];
          if (Array.isArray(rawPasos) && rawPasos.length > 0) {
            stepsList = rawPasos;
          }
        } catch {
          // Ignorar JSON corrupto
        }
      }
    }

    // 4. Respaldo final: reconstruir pasos desde logOutput para corridas históricas sin JSON
    if (stepsList.length === 0 && execution.logOutput) {
      stepsList = extractStepsFromLog(execution.logOutput);
    }

    res.json({
      ...execution,
      scenarioName:
        execution.scenario?.name ||
        parsedParams._nombreEscenario ||
        parsedParams.scenarioName ||
        'Escenario ejecutado',
      steps: stepsList,
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// GET /api/executions/:id/download-matrix
router.get('/:id/download-matrix', asyncHandler(async (req, res) => {
  const executionId = parseInt(req.params.id, 10);

  if (isNaN(executionId)) {
    return res.status(400).json({ error: "ID de ejecución inválido" });
  }

  const execution = await prisma.executionHistory.findUnique({
    where: { id: executionId }
  });

  if (!execution) {
    return res.status(404).json({ error: "Ejecución no encontrada en la base de datos." });
  }

  const matrizDir = path.join(__dirname, '../../matricez');

  if (!fs.existsSync(matrizDir)) {
    return res.status(404).json({ error: "La carpeta 'matricez' no existe en el servidor." });
  }

  const archivos = fs.readdirSync(matrizDir).filter(f => f.endsWith('.xlsx'));

  if (archivos.length === 0) {
    return res.status(404).json({ error: "No hay archivos de matriz disponibles en la carpeta." });
  }

  const tiempoEjecucion = new Date(execution.startedAt || execution.startTime || Date.now()).getTime();

  let archivoCercano = archivos[0];
  let menorDiferencia = Infinity;

  archivos.forEach(archivo => {
    const rutaArchivo = path.join(matrizDir, archivo);
    const stats = fs.statSync(rutaArchivo);
    const diferencia = Math.abs(stats.mtimeMs - tiempoEjecucion);

    if (diferencia < menorDiferencia) {
      menorDiferencia = diferencia;
      archivoCercano = archivo;
    }
  });

  const rutaFinal = path.join(matrizDir, archivoCercano);

  if (!fs.existsSync(rutaFinal)) {
    return res.status(404).json({ error: "No se encontró el archivo Excel físico correspondiente." });
  }

  res.download(rutaFinal, archivoCercano);
}));

// GET /api/executions/:id/log
router.get('/:id/log', asyncHandler(async (req, res) => {
  const { id } = req.params;
  const execution = await prisma.executionHistory.findUnique({
    where: { id: parseInt(id) },
    select: { logOutput: true }
  });

  if (!execution) {
    return res.status(404).send('Ejecución no encontrada');
  }

  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.send(execution.logOutput || 'No hay logs registrados todavía...');
}));

// POST /api/executions
router.post('/', asyncHandler(async (req, res) => {
  const {
    scenarioIds,
    executionType,
    connection,
    parameters,
    history,
    escenarios,
    moduleName,
    submoduleName,
    rutaMatrizCargada,
  } = req.body;

  const userId = Number(req.user.id);

  if (!scenarioIds || !Array.isArray(scenarioIds) || scenarioIds.length === 0) {
    return res.status(400).json({ error: 'scenarioIds es obligatorio y debe ser un arreglo.' });
  }

  const executionsCreated = [];

  for (const id of scenarioIds) {
    const numericId = Number(id);
    const dbScenario =
      !isNaN(numericId) && numericId > 0
        ? await prisma.scenario.findUnique({ where: { id: numericId } }).catch(() => null)
        : null;

    const matchedEscenario = Array.isArray(escenarios)
      ? escenarios.find((e) => String(e.id) === String(id) || String(e.codigo) === String(id))
      : null;

    const enrichedParams = {
      ...(parameters || {}),
      _codigoEscenarioEjecutado: id,
      _nombreEscenario:
        dbScenario?.name ||
        matchedEscenario?.name ||
        matchedEscenario?.casoPrueba ||
        parameters?._nombreEscenario ||
        `Escenario ${id}`,
    };

    const execution = await prisma.executionHistory.create({
      data: {
        user: { connect: { id: userId } },
        ...(dbScenario ? { scenario: { connect: { id: dbScenario.id } } } : {}),
        status: 'PENDIENTE',
        parameters: JSON.stringify(enrichedParams),
      },
    });

    executionsCreated.push(execution);

    pythonRunner
      .executeTest(
        execution.id,
        connection,
        enrichedParams,
        executionType,
        moduleName,
        submoduleName,
        history,
        escenarios
      )
      .then(async (resultadosEjecucion) => {
        try {
          const rutaExcelActualizado = await actualizarMatrizExistenteOEstado(
            rutaMatrizCargada,
            resultadosEjecucion || []
          );

          // Extraer pasos devueltos por Python o desde resultado_matriz.json
          let pasosFinales = [];
          if (Array.isArray(resultadosEjecucion)) {
            const item =
              resultadosEjecucion.find((r) => String(r.id) === String(id)) ||
              resultadosEjecucion[0];
            pasosFinales = item?.pasosEjecutados || item?.pasos || item?.steps || [];
          } else if (resultadosEjecucion && typeof resultadosEjecucion === 'object') {
            pasosFinales = resultadosEjecucion.pasos || resultadosEjecucion.steps || [];
          }

          const currentExec = await prisma.executionHistory.findUnique({
            where: { id: execution.id },
            select: { logOutput: true, steps: true },
          });

          const existingSteps = currentExec?.steps ? JSON.parse(currentExec.steps) : [];
          const finalStepsToSave =
            existingSteps.length > 0 ? existingSteps : pasosFinales;

          await prisma.executionHistory.update({
            where: { id: execution.id },
            data: {
              status: 'EXITO',
              completedAt: new Date(),
              ...(finalStepsToSave.length > 0
                ? { steps: JSON.stringify(finalStepsToSave) }
                : {}),
              logOutput: `${currentExec?.logOutput || ''}\nMatriz actualizada correctamente en: ${rutaExcelActualizado}`.trim(),
            },
          });
        } catch (excelErr) {
          console.error('Error al actualizar archivo Excel:', excelErr);
        }
      })
      .catch(async (error) => {
        console.error(`Error durante la ejecución del ID ${execution.id}:`, error);
        await prisma.executionHistory.update({
          where: { id: execution.id },
          data: {
            status: 'FALLO',
            completedAt: new Date(),
            logOutput: String(error),
          },
        });
      });
  }

  res.status(202).json({
    message: `Ejecución iniciada en el orquestador para ${executionsCreated.length} escenario(s)`,
    executionId: executionsCreated[0].id,
    executionIds: executionsCreated.map((e) => e.id),
  });
}));

// POST /api/executions/:id/cancel
router.post('/:id/cancel', async (req, res) => {
  try {
    const executionId = Number(req.params.id);

    if (isNaN(executionId)) {
      return res.status(400).json({ success: false, message: 'ID de ejecución no válido.' });
    }

    const cancelado = cancelTest(executionId);

    await prisma.executionHistory.update({
      where: { id: executionId },
      data: {
        status: 'CANCELADO',
        logOutput: '\n⚠️ Ejecución cancelada manualmente por el usuario.',
        completedAt: new Date()
      }
    }).catch(() => {});

    return res.json({
      success: true,
      message: cancelado ? 'Ejecución cancelada en el servidor.' : 'Proceso finalizado previamente.'
    });
  } catch (error) {
    console.error('Error al procesar la cancelación:', error);
    return res.status(500).json({ success: false, message: 'Error interno del servidor.' });
  }
});

router.get('/:id/status', async (req, res) => {
  try {
    const executionId = Number(req.params.id);
    const history = await prisma.executionHistory.findUnique({
      where: { id: executionId }
    });

    if (!history) {
      return res.status(404).json({ success: false, message: 'Ejecución no encontrada.' });
    }

    return res.json({
      status: history.status,
      logOutput: history.logOutput,
      evidenceUrl: history.evidenceUrl,
      completedAt: history.completedAt
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Error consultando estado.' });
  }
});

module.exports = router;