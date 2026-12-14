const prisma = require("../config/db");

// 1. Conteo de tickets pendientes según el rol efectivo
// - ADMIN (Super Admin): cuenta tickets escalados o creados por ADMIN_SQUAD (PENDING_SUPER_ADMIN)
// - ADMIN_SQUAD: cuenta los pendientes de su Squad (PENDING_SQUAD, VB_SUPER_ADMIN)
async function getPendingCount(req, res) {
  try {
    const { role, squadId } = req.user;
    let where = null;

    if (role === "ADMIN") {
      where = { status: "PENDING_SUPER_ADMIN" };
    } else if (role === "ADMIN_SQUAD" && squadId) {
      where = {
        squadId: Number(squadId),
        status: { in: ["PENDING_SQUAD", "VB_SUPER_ADMIN"] },
      };
    } else {
      return res.json({ pendingCount: 0, latestTicket: null });
    }

    const [pendingCount, latestTicket] = await Promise.all([
      prisma.accessTicket.count({ where }),
      prisma.accessTicket.findFirst({
        where,
        orderBy: { createdAt: "desc" },
        include: {
          requester: { select: { id: true, name: true, email: true } },
          permission: { select: { id: true, action: true } },
          project: { select: { id: true, name: true } },
        },
      }),
    ]);

    res.json({ pendingCount, latestTicket });
  } catch (err) {
    res.status(500).json({ error: "Error contando tickets pendientes." });
  }
}

// 2. Opciones para formulario de ticket
async function getTicketOptions(req, res) {
  try {
    const { role, squadId } = req.user;
    const permissions = await prisma.permission.findMany({ orderBy: { category: "asc" } });

    // - ADMIN_SQUAD puede ver todos los proyectos (para solicitar añadir uno ya trabajado o pedir uno nuevo)
    // - Operativos ya heredan automáticamente los proyectos de su Squad, así que solo se muestran externos si aplica
    const projects =
      role === "ADMIN_SQUAD" || !squadId
        ? await prisma.project.findMany({ orderBy: { name: "asc" } })
        : await prisma.project.findMany({
            where: { NOT: { squadId: Number(squadId) } },
            orderBy: { name: "asc" },
          });

    res.json({ permissions, projects });
  } catch (err) {
    res.status(500).json({ error: "Error cargando opciones de tickets." });
  }
}

// 3. Listado filtrado según jerarquía
// - ADMIN: ve el historial global de todos los tickets
// - ADMIN_SQUAD: ve los tickets de su Squad Y sus propias solicitudes enviadas al Super Admin
// - Operativo: ve sus propias solicitudes
async function listTickets(req, res) {
  try {
    const { id: userId, role, squadId } = req.user;
    const canApprove = ["ADMIN", "ADMIN_SQUAD"].includes(role);
    let where = {};

    if (role === "ADMIN") {
      where = {};
    } else if (role === "ADMIN_SQUAD" && squadId) {
      where = {
        OR: [{ squadId: Number(squadId) }, { requesterId: Number(userId) }],
      };
    } else {
      where = { requesterId: Number(userId) };
    }

    const tickets = await prisma.accessTicket.findMany({
      where,
      orderBy: { createdAt: "desc" },
      include: {
        requester: {
          select: {
            id: true,
            name: true,
            email: true,
            isTemporary: true,
            accessExpiresAt: true,
            role: { select: { name: true } },
            squad: { select: { name: true } },
          },
        },
        squad: { select: { id: true, name: true } },
        permission: true,
        project: true,
        reviewer: { select: { id: true, name: true } },
        superAdmin: { select: { id: true, name: true } },
      },
    });

    res.json({ tickets, canApprove });
  } catch (err) {
    res.status(500).json({ message: "Error listando tickets.", error: err.message });
  }
}

// 4. Crear ticket
// - Si crea ADMIN_SQUAD (proyecto nuevo/existente o mejora) -> va directo a PENDING_SUPER_ADMIN
// - Si crea un operativo de un Squad -> entra a PENDING_SQUAD para su Chapter Member
async function createTicket(req, res) {
  try {
    const { id: requesterId, role, squadId } = req.user;
    const { requestType, permissionId, projectId, justification, expiresAt } = req.body;

    if (!justification || !justification.trim()) {
      return res.status(400).json({ message: "La justificación es obligatoria." });
    }

    const isSquadAdminRequester = (role || "").toUpperCase() === "ADMIN_SQUAD";
    const initialStatus =
      isSquadAdminRequester || !squadId ? "PENDING_SUPER_ADMIN" : "PENDING_SQUAD";

    const ticket = await prisma.accessTicket.create({
      data: {
        requestType: requestType || "PERMISSION",
        status: initialStatus,
        requesterId,
        squadId: squadId ? Number(squadId) : null,
        permissionId: permissionId ? Number(permissionId) : null,
        projectId: projectId ? Number(projectId) : null,
        justification: justification.trim(),
        expiresAt: expiresAt ? new Date(expiresAt) : null,
      },
      include: {
        requester: { select: { id: true, name: true, email: true } },
        squad: { select: { id: true, name: true } },
        permission: true,
        project: true,
      },
    });

    if (initialStatus === "PENDING_SUPER_ADMIN") {
      // Notificar a los Super Admins (ADMIN)
      const superAdmins = await prisma.user.findMany({
        where: { active: true, role: { name: "ADMIN" } },
        select: { id: true },
      });

      const typeLabels = {
        NEW_PROJECT: "un nuevo proyecto a automatizar",
        EXISTING_PROJECT: "añadir un proyecto existente",
        IMPROVEMENT: "una mejora en el portal/automatización",
        PROJECT: "acceso/asignación de proyecto",
      };
      const reqDesc =
        typeLabels[ticket.requestType] ||
        ticket.project?.name ||
        ticket.permission?.action ||
        "una solicitud";

      for (const sa of superAdmins) {
        await prisma.notification
          .create({
            data: {
              userId: sa.id,
              title: `Nueva solicitud #${ticket.id} de Admin Squad${
                ticket.squad?.name ? ` (${ticket.squad.name})` : ""
              }`,
              message: `${req.user.name} solicitó ${reqDesc}.`,
              type: "TICKET_UPDATE",
              actionUrl: "/tickets",
            },
          })
          .catch(() => {});
      }
    } else if (squadId) {
      // Notificar al ADMIN_SQUAD y/o Segundo Mando del Squad
      const squad = await prisma.squad.findUnique({
        where: { id: Number(squadId) },
        include: { users: { include: { role: true } } },
      });

      const recipients = new Set();
      (squad?.users || []).forEach((u) => {
        if (u.role?.name?.toUpperCase() === "ADMIN_SQUAD") recipients.add(u.id);
      });
      if (
        squad?.delegateUserId &&
        squad.delegateUntil &&
        new Date(squad.delegateUntil) > new Date()
      ) {
        recipients.add(squad.delegateUserId);
      }

      for (const targetId of recipients) {
        await prisma.notification
          .create({
            data: {
              userId: targetId,
              title: `Nueva solicitud #${ticket.id} en Squad ${squad.name}`,
              message: `${req.user.name} solicitó ${
                ticket.requestType === "EXTENSION_TEMPORAL"
                  ? "extensión de acceso temporal"
                  : ticket.permission?.action || ticket.project?.name || "acceso"
              }.`,
              type: "TICKET_UPDATE",
              actionUrl: "/tickets",
            },
          })
          .catch(() => {});
      }
    }

    res.status(201).json(ticket);
  } catch (err) {
    res.status(500).json({ message: "Error al crear la solicitud.", error: err.message });
  }
}

// 5. Admin de Squad escala el ticket a Super Admin con detalle obligatorio
async function escalateTicketToSuperAdmin(req, res) {
  try {
    const { id: reviewerId, role, squadId } = req.user;
    if (role !== "ADMIN_SQUAD") {
      return res
        .status(403)
        .json({ message: "Solo el Admin del Squad puede escalar tickets a Super Admin." });
    }

    const reason = (
      req.body.escalationReason ||
      req.body.comment ||
      req.body.reviewerComment ||
      ""
    ).trim();

    if (!reason) {
      return res.status(400).json({
        message: "Debes adjuntar el detalle o motivo por el cual escalas este ticket.",
      });
    }

    const ticket = await prisma.accessTicket.findUnique({
      where: { id: Number(req.params.id) },
      include: { requester: true, squad: true },
    });

    if (!ticket || Number(ticket.squadId) !== Number(squadId)) {
      return res.status(404).json({ message: "Ticket no encontrado en tu Squad." });
    }

    const updated = await prisma.accessTicket.update({
      where: { id: ticket.id },
      data: {
        status: "PENDING_SUPER_ADMIN",
        reviewerId,
        reviewerComment: reason,
        reviewedAt: new Date(),
      },
    });

    const superAdmins = await prisma.user.findMany({
      where: { active: true, role: { name: "ADMIN" } },
      select: { id: true },
    });

    for (const sa of superAdmins) {
      await prisma.notification
        .create({
          data: {
            userId: sa.id,
            title: `⬆️ Ticket #${ticket.id} escalado (${ticket.squad?.name || "Squad"})`,
            message: `${req.user.name} escaló la solicitud de ${ticket.requester.name}: "${reason}"`,
            type: "TICKET_UPDATE",
            actionUrl: "/tickets",
          },
        })
        .catch(() => {});
    }

    res.json(updated);
  } catch (err) {
    res.status(500).json({ message: "Error escalando ticket.", error: err.message });
  }
}

// 6. Super Admin da Visto Bueno (VB) y devuelve el ticket al Admin del Squad
async function superAdminApproveVB(req, res) {
  try {
    const { id: superAdminId, role } = req.user;
    if (role !== "ADMIN") {
      return res
        .status(403)
        .json({ message: "Solo el Super Admin puede otorgar el Visto Bueno." });
    }

    const ticket = await prisma.accessTicket.findUnique({
      where: { id: Number(req.params.id) },
      include: { requester: true },
    });

    if (!ticket) return res.status(404).json({ message: "Ticket no encontrado." });

    const nextStatus = ticket.squadId ? "VB_SUPER_ADMIN" : "APPROVED";

    const updated = await prisma.accessTicket.update({
      where: { id: ticket.id },
      data: {
        status: nextStatus,
        superAdminId,
        superAdminComment:
          req.body.comment ||
          req.body.reviewerComment ||
          "Visto Bueno (VB) aprobado por Super Admin.",
        superAdminReviewedAt: new Date(),
      },
    });

    if (ticket.reviewerId) {
      await prisma.notification
        .create({
          data: {
            userId: ticket.reviewerId,
            title: `✓ VB Super Admin otorgado en Ticket #${ticket.id}`,
            message: `El Super Admin aprobó el VB para ${ticket.requester.name}. Ya puedes ejecutar la aprobación final.`,
            type: "TICKET_UPDATE",
            actionUrl: "/tickets",
          },
        })
        .catch(() => {});
    }

    res.json(updated);
  } catch (err) {
    res.status(500).json({ message: "Error otorgando VB de Super Admin.", error: err.message });
  }
}

// 7. Aprobación final o rechazo por Admin Squad (o Super Admin)
async function resolveTicket(req, res) {
  try {
    const { id: actorId, role, squadId } = req.user;
    if (!["ADMIN", "ADMIN_SQUAD"].includes(role)) {
      return res.status(403).json({ message: "No tienes permisos para resolver tickets." });
    }

    const ticket = await prisma.accessTicket.findUnique({
      where: { id: Number(req.params.id) },
    });

    if (!ticket) return res.status(404).json({ message: "Ticket no encontrado." });
    if (role === "ADMIN_SQUAD" && Number(ticket.squadId) !== Number(squadId)) {
      return res.status(403).json({ message: "Este ticket pertenece a otro Squad." });
    }

    const finalDecision = req.body.decision || req.body.status;
    const finalComment = (req.body.comment || req.body.reviewerComment || "").trim();
    const rawExpiry = req.body.customExpiresAt || req.body.expiresAt;
    const isApproved = finalDecision === "APPROVED";
    const finalExpiry = rawExpiry ? new Date(rawExpiry) : ticket.expiresAt;

    if (isApproved) {
      if (ticket.permissionId) {
        await prisma.userPermission.upsert({
          where: {
            userId_permissionId: {
              userId: ticket.requesterId,
              permissionId: ticket.permissionId,
            },
          },
          update: { expiresAt: finalExpiry },
          create: {
            userId: ticket.requesterId,
            permissionId: ticket.permissionId,
            expiresAt: finalExpiry,
          },
        });
      }

      if (ticket.projectId) {
        await prisma.user.update({
          where: { id: ticket.requesterId },
          data: { projects: { connect: { id: ticket.projectId } } },
        });
      }

      if (ticket.requestType === "EXTENSION_TEMPORAL" && finalExpiry) {
        await prisma.user.update({
          where: { id: ticket.requesterId },
          data: {
            isTemporary: true,
            active: true,
            accessExpiresAt: finalExpiry,
            reminderSentLevel: 0,
          },
        });
      }
    }

    const updateData =
      role === "ADMIN"
        ? {
            status: isApproved ? "APPROVED" : "REJECTED",
            superAdminId: actorId,
            superAdminComment:
              finalComment ||
              (isApproved
                ? "Aprobado por Super Admin."
                : "Rechazado por Super Admin."),
            superAdminReviewedAt: new Date(),
            ...(ticket.reviewerId ? {} : { reviewerId: actorId, reviewedAt: new Date() }),
          }
        : {
            status: isApproved ? "APPROVED" : "REJECTED",
            reviewerId: actorId,
            reviewerComment:
              finalComment || (isApproved ? "Aprobado y aplicado." : "Solicitud rechazada."),
            reviewedAt: new Date(),
          };

    const updated = await prisma.accessTicket.update({
      where: { id: ticket.id },
      data: updateData,
    });

    await prisma.notification
      .create({
        data: {
          userId: ticket.requesterId,
          title: isApproved
            ? `✅ Solicitud #${ticket.id} aprobada`
            : `❌ Solicitud #${ticket.id} rechazada`,
          message:
            finalComment ||
            (isApproved
              ? "Tu solicitud ya fue aprobada y habilitada."
              : "Tu solicitud fue rechazada por el administrador."),
          type: "TICKET_UPDATE",
          actionUrl: "/tickets",
        },
      })
      .catch(() => {});

    res.json(updated);
  } catch (err) {
    res.status(500).json({ message: "Error resolviendo ticket.", error: err.message });
  }
}

async function cancelTicket(req, res) {
  try {
    const ticket = await prisma.accessTicket.findUnique({
      where: { id: Number(req.params.id) },
    });
    if (!ticket || ticket.requesterId !== req.user.id) {
      return res.status(403).json({ message: "No puedes cancelar este ticket." });
    }
    await prisma.accessTicket.delete({ where: { id: ticket.id } });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ message: "Error cancelando ticket.", error: err.message });
  }
}

async function revokeTicket(req, res) {
  try {
    if (!["ADMIN", "ADMIN_SQUAD"].includes(req.user.role)) {
      return res.status(403).json({ message: "No autorizado." });
    }
    const ticket = await prisma.accessTicket.findUnique({
      where: { id: Number(req.params.id) },
    });
    if (!ticket) return res.status(404).json({ message: "Ticket no encontrado." });

    if (ticket.permissionId) {
      await prisma.userPermission.deleteMany({
        where: { userId: ticket.requesterId, permissionId: ticket.permissionId },
      });
    }
    if (ticket.projectId) {
      await prisma.user.update({
        where: { id: ticket.requesterId },
        data: { projects: { disconnect: { id: ticket.projectId } } },
      });
    }

    const updated = await prisma.accessTicket.update({
      where: { id: ticket.id },
      data: {
        status: "REVOKED",
        reviewerComment: req.body.reviewerComment || "Acceso revocado manualmente.",
      },
    });
    res.json(updated);
  } catch (err) {
    res.status(500).json({ message: "Error revocando ticket.", error: err.message });
  }
}

module.exports = {
  getPendingCount,
  getTicketOptions,
  listTickets,
  createTicket,
  escalateTicketToSuperAdmin,
  superAdminApproveVB,
  resolveTicket,
  revokeTicket,
  cancelTicket,
};