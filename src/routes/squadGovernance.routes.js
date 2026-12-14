// backend/src/routes/squadGovernance.routes.js
const express = require("express");
const router = express.Router();
const prisma = require("../config/db");
const { verifyToken } = require("../middleware/auth");

router.use(verifyToken);

// 1. Extender préstamo o hacer permanente a un usuario del Squad
router.patch("/users/:id/access-type", async (req, res) => {
  try {
    const { role, squadId } = req.user;
    if (!["ADMIN", "ADMIN_SQUAD"].includes(role)) {
      return res.status(403).json({ message: "No autorizado." });
    }

    const target = await prisma.user.findUnique({
      where: { id: Number(req.params.id) },
    });
    if (!target) return res.status(404).json({ message: "Usuario no encontrado." });

    if (role === "ADMIN_SQUAD" && Number(target.squadId) !== Number(squadId)) {
      return res.status(403).json({ message: "Este usuario pertenece a otro Squad." });
    }

    const { makePermanent, accessExpiresAt } = req.body;

    if (!makePermanent && !accessExpiresAt) {
      return res.status(400).json({ message: "Debes indicar la nueva fecha de expiración." });
    }

    const updated = await prisma.user.update({
      where: { id: target.id },
      data: makePermanent
        ? {
            isTemporary: false,
            accessExpiresAt: null,
            active: true,
            reminderSentLevel: 0,
          }
        : {
            isTemporary: true,
            accessExpiresAt: new Date(accessExpiresAt),
            active: true,
            reminderSentLevel: 0,
          },
    });

    await prisma.notification
      .create({
        data: {
          userId: target.id,
          title: makePermanent
            ? "✅ Acceso convertido a permanente"
            : "🔄 Préstamo extendido",
          message: makePermanent
            ? "El Admin de tu Squad te ha asignado acceso permanente en el equipo."
            : `Tu acceso temporal fue extendido hasta ${new Date(accessExpiresAt).toLocaleString("es-HN")}.`,
          type: "TICKET_UPDATE",
        },
      })
      .catch(() => {});

    res.json(updated);
  } catch (err) {
    res.status(500).json({ message: "Error actualizando tipo de acceso.", error: err.message });
  }
});

// 2. Designar o revocar Segundo Mando temporal en un Squad
router.post("/users/squads/:squadId/delegate", async (req, res) => {
  try {
    const { role, squadId: mySquadId, id: currentUserId } = req.user;
    const targetSquadId = Number(req.params.squadId);

    if (!["ADMIN", "ADMIN_SQUAD"].includes(role)) {
      return res.status(403).json({ message: "No autorizado para delegar mando." });
    }
    if (role === "ADMIN_SQUAD" && targetSquadId !== Number(mySquadId)) {
      return res.status(403).json({ message: "Solo puedes delegar mando dentro de tu Squad." });
    }

    const { delegateUserId, delegateUntil } = req.body;

    if (!delegateUserId) {
      const cleared = await prisma.squad.update({
        where: { id: targetSquadId },
        data: { delegateUserId: null, delegateUntil: null },
      });
      return res.json(cleared);
    }

    if (!delegateUntil) {
      return res.status(400).json({ message: "Debes especificar la fecha límite de delegación." });
    }

    const candidate = await prisma.user.findUnique({
      where: { id: Number(delegateUserId) },
    });

    if (
      !candidate ||
      !candidate.active ||
      Number(candidate.squadId) !== targetSquadId ||
      Number(candidate.id) === Number(currentUserId)
    ) {
      return res.status(400).json({
        message: "Debes elegir otro integrante activo del mismo Squad.",
      });
    }

    const updatedSquad = await prisma.squad.update({
      where: { id: targetSquadId },
      data: {
        delegateUserId: candidate.id,
        delegateUntil: new Date(delegateUntil),
      },
      include: { delegateUser: { select: { id: true, name: true, email: true } } },
    });

    await prisma.notification
      .create({
        data: {
          userId: candidate.id,
          title: `🛡️ Segundo Mando asignado (${updatedSquad.name})`,
          message: `Tienes permisos de Admin de Squad hasta el ${new Date(delegateUntil).toLocaleString("es-HN")}.`,
          type: "DELEGATION",
          actionUrl: "/users",
        },
      })
      .catch(() => {});

    res.json(updatedSquad);
  } catch (err) {
    res.status(500).json({ message: "Error configurando delegación de mando.", error: err.message });
  }
});

// GET /api/squad-governance/notifications -> Solo devuelve notificaciones NO leídas
router.get('/notifications', verifyToken, async (req, res) => {
  try {
    const userId = Number(req.user.id);
    const items = await prisma.notification.findMany({
      where: {
        userId,
        isRead: false,
      },
      orderBy: { createdAt: 'desc' },
      take: 20,
    });

    res.json({
      items,
      unreadCount: items.length,
    });
  } catch (error) {
    res.status(500).json({ message: 'Error al obtener notificaciones', error: error.message });
  }
});

// PATCH /api/squad-governance/notifications/:id/read -> Marca una notificación como leída
router.patch('/notifications/:id/read', verifyToken, async (req, res) => {
  try {
    const userId = Number(req.user.id);
    const notifId = Number(req.params.id);

    await prisma.notification.updateMany({
      where: { id: notifId, userId },
      data: { isRead: true },
    });

    res.json({ ok: true });
  } catch (error) {
    res.status(500).json({ message: 'Error al marcar notificación', error: error.message });
  }
});

// PATCH /api/squad-governance/notifications/read-all -> Limpia todas las notificaciones del usuario
router.patch('/notifications/read-all', verifyToken, async (req, res) => {
  try {
    const userId = Number(req.user.id);

    await prisma.notification.updateMany({
      where: { userId, isRead: false },
      data: { isRead: true },
    });

    res.json({ ok: true });
  } catch (error) {
    res.status(500).json({ message: 'Error al limpiar notificaciones', error: error.message });
  }
});

module.exports = router;