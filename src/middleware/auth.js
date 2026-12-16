const jwt = require("jsonwebtoken");
const prisma = require("../config/db");
const {
  getEffectivePermissions,
  hasPermission,
  hasProjectAccess,
} = require("../utils/permission");

async function verifyToken(req, res, next) {
  const header = req.headers.authorization;
  if (!header || !header.startsWith("Bearer ")) {
    return res.status(401).json({ error: "No se envió un token de sesión." });
  }

  const token = header.replace("Bearer ", "");
  let payload;

  try {
    payload = jwt.verify(token, process.env.JWT_SECRET);
  } catch (err) {
    return res.status(401).json({ error: "La sesión expiró o el token no es válido." });
  }

  try {
    const dbUser = await prisma.user.findUnique({
      where: { id: payload.id },
      select: {
        id: true,
        name: true,
        email: true,
        active: true,
        squad: { select: { id: true, name: true, active: true } },
        squadId: true,
        isTemporary: true,
        accessExpiresAt: true,
        role: { include: { permissions: true } },
        squad: {
          include: {
            projects: true,
            chapterMember: true,
          },
        },
        projects: true,
        extraPermissions: {
          where: {
            OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
          },
          include: { permission: true },
        },
      },
    });

    if (!dbUser) {
      return res.status(401).json({
        code: "ACCOUNT_INACTIVE",
        error: "Tu cuenta no existe o fue eliminada.",
      });
    }

    const now = new Date();

    // 1. Bloqueo automático si venció el acceso temporal (préstamo)
    if (
      dbUser.isTemporary &&
      dbUser.accessExpiresAt &&
      new Date(dbUser.accessExpiresAt) <= now
    ) {
      if (dbUser.active) {
        await prisma.user.update({
          where: { id: dbUser.id },
          data: { active: false, reminderSentLevel: 4 },
        });
      }
      return res.status(401).json({
        code: "TEMPORARY_ACCESS_EXPIRED",
        error:
          "Tu acceso temporal (préstamo) ha vencido. Contacta al Admin de tu Squad para extenderlo o hacerlo permanente.",
      });
    }

    if (dbUser.active === false) {
      return res.status(401).json({
        code: "ACCOUNT_INACTIVE",
        error: "Tu cuenta ha sido desactivada. Contacta al administrador.",
      });
    }

    // 2. Detectar si actúa como Segundo Mando delegado de su Squad
    const isDelegatedSquadAdmin =
      Boolean(dbUser.squad) &&
      dbUser.squad.delegateUserId === dbUser.id &&
      Boolean(dbUser.squad.delegateUntil) &&
      new Date(dbUser.squad.delegateUntil) > now;

    const baseRoleName = (dbUser.role?.name || payload.role || "").toUpperCase();
    const effectiveRole =
      baseRoleName === "ADMIN"
        ? "ADMIN"
        : baseRoleName === "ADMIN_SQUAD" || isDelegatedSquadAdmin
        ? "ADMIN_SQUAD"
        : baseRoleName;

    // 3. Herencia automática de proyectos a nivel de Squad + proyectos extra puntuales
    const projectMap = new Map();
    [...(dbUser.squad?.projects || []), ...(dbUser.projects || [])].forEach((proj) => {
      projectMap.set(proj.id, proj);
    });
    const mergedProjects = Array.from(projectMap.values());

    const userContext = {
      ...payload,
      id: dbUser.id,
      name: dbUser.name,
      email: dbUser.email,
      squadId: dbUser.squadId,
      squad: dbUser.squad,
      isTemporary: dbUser.isTemporary,
      accessExpiresAt: dbUser.accessExpiresAt,
      role: effectiveRole,
      baseRole: baseRoleName,
      isDelegatedSquadAdmin,
      roleObj: dbUser.role,
      squad: dbUser.squad ?? null,
      extraPermissions: dbUser.extraPermissions || [],
      projects: mergedProjects,
    };

    const basePermissions = getEffectivePermissions(userContext);
    const squadAdminImplicitPerms =
      effectiveRole === "ADMIN_SQUAD"
        ? ["USUARIOS_GESTIONAR", "HISTORIAL_VER_SQUAD", "TICKETS_APROBAR_SQUAD"]
        : [];

    req.user = {
      ...userContext,
      permissions: Array.from(new Set([...basePermissions, ...squadAdminImplicitPerms])),
    };

    next();
  } catch (dbErr) {
    return res.status(500).json({ error: "Error al verificar el estado de la cuenta." });
  }
}

// Uso: requireRole('ADMIN') o requireRole('ADMIN', 'ADMIN_SQUAD')
function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.user || !roles.includes(req.user.role)) {
      return res.status(403).json({ error: "No tienes permiso para esta acción." });
    }
    next();
  };
}

const requirePermission = (action) => (req, res, next) => {
  if (!hasPermission(req.user, action)) {
    return res.status(403).json({
      message: `No tienes el permiso requerido (${action}). Puedes solicitarlo mediante un ticket.`,
      missingPermission: action,
    });
  }
  next();
};

const requireProjectAccess = (req, res, next) => {
  const projectId = req.body.projectId || req.params.projectId || req.query.projectId;
  if (projectId && !hasProjectAccess(req.user, projectId)) {
    return res.status(403).json({
      message: "No tienes acceso asignado a este proyecto. Solicítalo mediante un ticket.",
      missingProjectId: Number(projectId),
    });
  }
  next();
};

module.exports = {
  verifyToken,
  requireRole,
  requirePermission,
  requireProjectAccess,
};
