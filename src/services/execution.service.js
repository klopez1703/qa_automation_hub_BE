const ExcelJS = require('exceljs');
const path = require('path');
const fs = require('fs');
const prisma = require('../config/db');

async function actualizarMatrizExistenteOEstado(rutaArchivoOriginal, resultadosEjecucion) {
  const workbook = new ExcelJS.Workbook();
  let rutaDestino = '';

  if (rutaArchivoOriginal && fs.existsSync(rutaArchivoOriginal)) {
    await workbook.xlsx.readFile(rutaArchivoOriginal);
    rutaDestino = rutaArchivoOriginal;
  } else {
    const plantillaPath = path.join(__dirname, '../templates/Plan Detallado de Pruebas.xlsx');
    await workbook.xlsx.readFile(plantillaPath);
    rutaDestino = path.join(__dirname, `../output/Matriz_Ejecutada_${Date.now()}.xlsx`);
  }

  (Array.isArray(resultadosEjecucion) ? resultadosEjecucion : []).forEach((res) => {
    const hojaFBQA =
      workbook.getWorksheet(res.id) ||
      workbook.worksheets.find((w) => w.name.includes(res.id));

    if (hojaFBQA) {
      hojaFBQA.getCell('E17').value = res.exitoso ? 'PASÓ' : 'FALLÓ';

      if (Array.isArray(res.pasosEjecutados)) {
        res.pasosEjecutados.forEach((paso, idx) => {
          const filaPaso = 21 + idx;
          if (paso.evidenciaPath && fs.existsSync(paso.evidenciaPath)) {
            const imageId = workbook.addImage({
              filename: paso.evidenciaPath,
              extension: 'png',
            });
            hojaFBQA.addImage(imageId, `H${filaPaso}:I${filaPaso + 5}`);
          }
        });
      }
    }
  });

  await workbook.xlsx.writeFile(rutaDestino);
  return rutaDestino;
}

// Corregido: usar `resultadosPython` (plural) y soportar distintos nombres de propiedad
const actualizarHistorialConPasos = async (executionId, resultadosPython) => {
  const pasos =
    resultadosPython?.pasos ||
    resultadosPython?.steps ||
    resultadosPython?.pasosEjecutados ||
    [];

  await prisma.executionHistory.update({
    where: { id: Number(executionId) },
    data: {
      ...(resultadosPython?.status ? { status: resultadosPython.status } : {}),
      ...(resultadosPython?.logs ? { logOutput: resultadosPython.logs } : {}),
      steps: JSON.stringify(Array.isArray(pasos) ? pasos : []),
      completedAt: new Date(),
    },
  });
};

module.exports = {
  actualizarMatrizExistenteOEstado,
  actualizarHistorialConPasos,
};