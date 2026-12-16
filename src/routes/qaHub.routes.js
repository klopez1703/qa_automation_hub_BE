const express = require('express');
const {
  getCatalog, triggerRun, listRuns, getRunResults, cancelRun, getRunLogs, getRunLogPreview, downloadRunLogs,
} = require('../controller/qaHub.controller');
const { verifyToken, requirePermission } = require('../middleware/auth');
const asyncHandler = require('../utils/asyncHandler');

const router = express.Router();
const requireExecution = requirePermission('PRUEBAS_EJECUTAR');
const requireEvidence = requirePermission('EVIDENCIA_DESCARGAR');

router.use('/runs/:runId/logs', (req, res, next) => {
  res.set('Cache-Control', 'private, no-store');
  next();
});
router.use(verifyToken);
router.get('/catalog', requirePermission('PRUEBAS_EJECUTAR'), asyncHandler(getCatalog));
router.get('/runs', requirePermission('PRUEBAS_EJECUTAR'), asyncHandler(listRuns));
router.get('/runs/:runId/results', requirePermission('PRUEBAS_EJECUTAR'), asyncHandler(getRunResults));
router.get('/runs/:runId/logs', requireExecution, asyncHandler(getRunLogs));
router.get('/runs/:runId/logs/download', requireExecution, requireEvidence, asyncHandler(downloadRunLogs));
router.get('/runs/:runId/logs/:logId', requireExecution, requireEvidence, asyncHandler(getRunLogPreview));
router.post('/runs/trigger', requirePermission('PRUEBAS_EJECUTAR'), asyncHandler(triggerRun));
router.post('/runs/:runId/cancel', requirePermission('PRUEBAS_EJECUTAR'), asyncHandler(cancelRun));

module.exports = router;
