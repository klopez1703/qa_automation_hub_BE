const express = require('express');
const router = express.Router();
const prisma = require('../config/db');
const { verifyToken } = require('../middleware/auth');

router.use(verifyToken);

// GET /api/projects -> Lista proyectos según el Squad del usuario (o todos si es Super Admin)
router.get('/', async (req, res) => {
  try {
    const { id: userId, role, squadId } = req.user;
    const roleUpper = String(role || '').toUpperCase();
    let where = {};

    if (roleUpper !== 'ADMIN') {
      where = {
        OR: [
          ...(squadId ? [{ squadId: Number(squadId) }] : []),
          { users: { some: { id: Number(userId) } } },
        ],
      };
    }

    const projects = await prisma.project.findMany({
      where,
      orderBy: { name: 'asc' },
    });

    res.json(projects);
  } catch (error) {
    console.error('[GET /api/projects] Error:', error);
    res.status(500).json({ message: 'Error al obtener proyectos', error: error.message });
  }
});

// POST /api/projects -> Crea el proyecto, lo vincula al Squad y da acceso automático a todos sus integrantes
router.post('/', async (req, res) => {
  if (!['ADMIN', 'ADMIN_SQUAD'].includes(String(req.user?.role || '').toUpperCase())) {
    return res.status(403).json({ message: 'No tienes permisos para crear proyectos.' });
  }

  try {
    const { name, description, squadId } = req.body;
    if (!name || !name.trim()) {
      return res.status(400).json({ message: 'El nombre del proyecto es obligatorio.' });
    }

    const targetSquadId =
      String(req.user.role || '').toUpperCase() === 'ADMIN_SQUAD' && req.user.squadId
        ? Number(req.user.squadId)
        : squadId
        ? Number(squadId)
        : null;

    if (!targetSquadId) {
      return res.status(400).json({ message: 'Debes seleccionar el Squad dueño del proyecto.' });
    }

    const squadUsers = await prisma.user.findMany({
      where: { squadId: targetSquadId },
      select: { id: true },
    });

    const created = await prisma.project.create({
      data: {
        name: name.trim(),
        description: description?.trim() || null,
        squadId: targetSquadId,
        ...(squadUsers.length > 0
          ? { users: { connect: squadUsers.map((u) => ({ id: u.id })) } }
          : {}),
      },
    });

    res.status(201).json(created);
  } catch (error) {
    console.error('[POST /api/projects] Error:', error);
    res.status(500).json({ message: 'Error al crear proyecto', error: error.message });
  }
});

module.exports = router;