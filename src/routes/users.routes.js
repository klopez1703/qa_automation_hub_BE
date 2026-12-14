const express = require('express');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const nodemailer = require('nodemailer');
const prisma = require('../config/db');
const { verifyToken, requireRole } = require('../middleware/auth');

const router = express.Router();
router.use(verifyToken);

// Permisos operativos estándar (todas las ventanas excepto Administración)
const OPERATIONAL_ACTIONS = [
  'PRUEBAS_EJECUTAR',
  'DISPOSITIVO_GESTIONAR',
  'EVIDENCIA_DESCARGAR',
  'MATRIZ_VER',
  'MATRIZ_GENERAR',
  'MATRIZ_DESCARGAR',
  'HISTORIAL_VER_PROPIO',
];

const SQUAD_ADMIN_ACTIONS = [
  ...OPERATIONAL_ACTIONS,
  'HISTORIAL_VER_SQUAD',
  'USUARIOS_GESTIONAR',
  'TICKETS_APROBAR_SQUAD',
];

const ROLE_DESCRIPTIONS = {
  ADMIN: 'Super Admin: acceso global a todos los Squads, proyectos y Visto Bueno (VB) de tickets',
  ADMIN_SQUAD: 'Admin de Squad / Chapter Member: gestiona usuarios, préstamos, historial y tickets de su Squad',
  QA_AUTOMATIZADOR: 'QA Automatizador: acceso a ventanas operativas y gestión de dispositivos',
  QA_FUNCIONAL: 'QA Funcional: acceso a ventanas operativas y generación de matrices',
};

function createMailTransporter() {
  if (!process.env.SMTP_HOST || !process.env.SMTP_USER || !process.env.SMTP_PASS) {
    return null;
  }
  return nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: Number(process.env.SMTP_PORT || 587),
    secure: Number(process.env.SMTP_PORT) === 465,
    auth: {
      user: process.env.SMTP_USER,
      pass: process.env.SMTP_PASS,
    },
  });
}

function generateTempPassword() {
  const random = crypto.randomBytes(5).toString('base64').replace(/[^a-zA-Z0-9]/g, '');
  return `QA#${random}${Math.floor(10 + Math.random() * 89)}`;
}

async function resolveRoleId(roleId, roleName) {
  if (roleId) return Number(roleId);
  if (roleName) {
    const normalized = String(roleName).trim().toUpperCase().replace(/\s+/g, '_');
    const found = await prisma.role.findUnique({ where: { name: normalized } });
    if (found) return found.id;
  }
  const defaultRole = await prisma.role.findFirst({
    where: { name: { in: ['QA_FUNCIONAL', 'QA_AUTOMATIZADOR', 'QA_MANUAL', 'QA'] } },
    orderBy: { id: 'asc' },
  });
  if (defaultRole) return defaultRole.id;

  const anyRole = await prisma.role.findFirst({ orderBy: { id: 'asc' } });
  return anyRole ? anyRole.id : 1;
}

// Obtiene los IDs de proyectos pertenecientes a un Squad para herencia automática
async function getSquadProjectIds(squadId) {
  if (!squadId) return [];
  const projects = await prisma.project.findMany({
    where: { squadId: Number(squadId) },
    select: { id: true },
  });
  return projects.map((p) => ({ id: p.id }));
}

// ==========================================
// ROLES DE USUARIO (TABLA ROLE)
// ==========================================

router.get('/roles', async (req, res) => {
  try {
    const roles = await prisma.role.findMany({
      include: {
        permissions: {
          select: { id: true, action: true, category: true },
        },
      },
      orderBy: { id: 'asc' },
    });
    res.json(roles);
  } catch (error) {
    res.status(500).json({ message: 'Error al obtener roles', error: error.message });
  }
});

// Solo Super Admin (ADMIN) puede crear roles
router.post('/roles', requireRole('ADMIN'), async (req, res) => {
  try {
    const { name, description } = req.body;
    if (!name || !name.trim()) {
      return res.status(400).json({ message: 'El nombre del rol es obligatorio.' });
    }

    const normalized = name.trim().toUpperCase().replace(/\s+/g, '_');
    const exists = await prisma.role.findUnique({ where: { name: normalized } });
    if (exists) {
      return res.status(400).json({ message: `El rol "${normalized}" ya existe en la base de datos.` });
    }

    const allPerms = await prisma.permission.findMany();
    let targetPerms = [];

    if (normalized === 'ADMIN') {
      targetPerms = allPerms;
    } else if (normalized === 'ADMIN_SQUAD') {
      targetPerms = allPerms.filter((p) => SQUAD_ADMIN_ACTIONS.includes(p.action));
    } else {
      targetPerms = allPerms.filter((p) => OPERATIONAL_ACTIONS.includes(p.action));
    }

    const created = await prisma.role.create({
      data: {
        name: normalized,
        description: description?.trim() || ROLE_DESCRIPTIONS[normalized] || `Rol operativo ${normalized}`,
        ...(targetPerms.length > 0
          ? { permissions: { connect: targetPerms.map((p) => ({ id: p.id })) } }
          : {}),
      },
      include: {
        permissions: { select: { id: true, action: true } },
      },
    });

    res.status(201).json(created);
  } catch (error) {
    res.status(500).json({ message: 'Error al crear rol', error: error.message });
  }
});

// ==========================================
// ESTRUCTURA ORGANIZACIONAL (JEFE QA -> CHAPTER MEMBER -> SQUADS)
// ==========================================

router.get('/org-structure', async (req, res) => {
  try {
    const isSquadAdmin = req.user?.role === 'ADMIN_SQUAD' && req.user?.squadId;

    const chapterMembers = await prisma.chapterMember.findMany({
      where: {
        active: true,
        ...(isSquadAdmin ? { squads: { some: { id: Number(req.user.squadId) } } } : {}),
      },
      include: {
        squads: {
          where: {
            active: true,
            ...(isSquadAdmin ? { id: Number(req.user.squadId) } : {}),
          },
          include: {
            users: {
              select: {
                id: true,
                name: true,
                email: true,
                roleId: true,
                role: true,
                active: true,
                isTemporary: true,
                accessExpiresAt: true,
              },
              orderBy: { name: 'asc' },
            },
          },
          orderBy: { name: 'asc' },
        },
      },
      orderBy: { name: 'asc' },
    });

    const squads = await prisma.squad.findMany({
      where: {
        active: true,
        ...(isSquadAdmin ? { id: Number(req.user.squadId) } : {}),
      },
      include: {
        chapterMember: true,
        delegateUser: {
          select: { id: true, name: true, email: true },
        },
        users: {
          select: {
            id: true,
            name: true,
            email: true,
            roleId: true,
            role: true,
            active: true,
            isTemporary: true,
            accessExpiresAt: true,
          },
          orderBy: { name: 'asc' },
        },
      },
      orderBy: { name: 'asc' },
    });

    const qaHeadName = chapterMembers[0]?.qaHeadName || 'Joseph';

    res.json({
      qaHeadName,
      chapterMembers,
      squads,
    });
  } catch (error) {
    res.status(500).json({ message: 'Error al obtener estructura QA', error: error.message });
  }
});

// POST /api/users/chapter-members -> Crea el Chapter Member Y su cuenta User con rol ADMIN_SQUAD
router.post('/chapter-members', requireRole('ADMIN'), async (req, res) => {
  try {
    const { name, email, password, qaHeadName } = req.body;

    if (!name || !name.trim()) {
      return res.status(400).json({ message: 'El nombre del Chapter Member es obligatorio.' });
    }
    if (!email || !email.trim()) {
      return res.status(400).json({ message: 'El correo del Chapter Member es obligatorio para que pueda iniciar sesión.' });
    }

    const cleanName = name.trim();
    const cleanEmail = email.trim().toLowerCase();

    const existsChapter = await prisma.chapterMember.findUnique({ where: { name: cleanName } });
    if (existsChapter) {
      return res.status(400).json({ message: 'Ya existe un Chapter Member con ese nombre.' });
    }

    const existsUser = await prisma.user.findUnique({ where: { email: cleanEmail } });
    if (existsUser) {
      return res.status(400).json({ message: 'Ya existe un usuario registrado con ese correo.' });
    }

    let adminSquadRole = await prisma.role.findUnique({ where: { name: 'ADMIN_SQUAD' } });
    if (!adminSquadRole) {
      const allPerms = await prisma.permission.findMany();
      const squadPerms = allPerms.filter((p) => SQUAD_ADMIN_ACTIONS.includes(p.action));
      adminSquadRole = await prisma.role.create({
        data: {
          name: 'ADMIN_SQUAD',
          description: ROLE_DESCRIPTIONS.ADMIN_SQUAD,
          permissions: { connect: squadPerms.map((p) => ({ id: p.id })) },
        },
      });
    }

    const plainPassword = password && password.trim().length >= 6 ? password.trim() : generateTempPassword();
    const passwordHash = await bcrypt.hash(plainPassword, 10);

    const result = await prisma.$transaction(async (tx) => {
      const chapterMember = await tx.chapterMember.create({
        data: {
          name: cleanName,
          email: cleanEmail,
          qaHeadName: qaHeadName?.trim() || 'Joseph',
          active: true,
        },
      });

      const user = await tx.user.create({
        data: {
          name: cleanName,
          email: cleanEmail,
          password: passwordHash,
          roleId: adminSquadRole.id,
          active: true,
          mustChangePassword: true,
        },
        include: { role: true },
      });

      return { chapterMember, user };
    });

    res.status(201).json({
      ...result.chapterMember,
      userId: result.user.id,
      assignedRole: result.user.role?.name || 'ADMIN_SQUAD',
      tempPassword: password && password.trim().length >= 6 ? undefined : plainPassword,
    });
  } catch (error) {
    res.status(500).json({ message: 'Error al crear Chapter Member y su cuenta ADMIN_SQUAD', error: error.message });
  }
});

// POST /api/users/squads -> Solo Super Admin (ADMIN)
router.post('/squads', requireRole('ADMIN'), async (req, res) => {
  try {
    const { name, description, chapterMemberId } = req.body;
    if (!name || !name.trim()) {
      return res.status(400).json({ message: 'El nombre del Squad es obligatorio.' });
    }
    if (!chapterMemberId) {
      return res.status(400).json({ message: 'Debes asignar un Chapter Member responsable del Squad.' });
    }

    const exists = await prisma.squad.findUnique({ where: { name: name.trim() } });
    if (exists) {
      return res.status(400).json({ message: 'Ya existe un Squad con ese nombre.' });
    }

    const chapter = await prisma.chapterMember.findUnique({
      where: { id: Number(chapterMemberId) },
    });

    const created = await prisma.squad.create({
      data: {
        name: name.trim(),
        description: description?.trim() || null,
        chapterMemberId: Number(chapterMemberId),
        active: true,
      },
      include: { chapterMember: true },
    });

    // Vincular automáticamente la cuenta ADMIN_SQUAD del Chapter Member al Squad si no tenía uno
    if (chapter?.email) {
      await prisma.user.updateMany({
        where: { email: chapter.email, squadId: null },
        data: { squadId: created.id },
      });
    }

    res.status(201).json(created);
  } catch (error) {
    res.status(500).json({ message: 'Error al crear Squad', error: error.message });
  }
});

// ==========================================
// USUARIOS Y PERFIL DEL EJECUTADOR
// ==========================================

router.get('/', async (req, res) => {
  try {
    const isSquadAdmin = req.user?.role === 'ADMIN_SQUAD' && req.user?.squadId;

    const users = await prisma.user.findMany({
      where: isSquadAdmin ? { squadId: Number(req.user.squadId) } : {},
      include: {
        role: true,
        squad: {
          include: { chapterMember: true },
        },
        _count: {
          select: { ejecuciones: true },
        },
      },
      orderBy: { id: 'asc' },
    });

    const formatted = users.map((u) => ({
      id: u.id,
      name: u.name,
      email: u.email,
      roleId: u.roleId,
      role: u.role?.name || 'QA_FUNCIONAL',
      squadId: u.squadId,
      squadName: u.squad?.name || null,
      chapterMemberId: u.squad?.chapterMember?.id || null,
      chapterMemberName: u.squad?.chapterMember?.name || null,
      qaHeadName: u.squad?.chapterMember?.qaHeadName || 'Joseph',
      active: u.active !== false,
      isTemporary: Boolean(u.isTemporary),
      accessExpiresAt: u.accessExpiresAt || null,
      executionsCount: u._count?.ejecuciones || 0,
    }));

    res.json(formatted);
  } catch (error) {
    res.status(500).json({ message: 'Error al obtener usuarios', error: error.message });
  }
});

router.get('/:id/profile', async (req, res) => {
  try {
    const userId = Number(req.params.id);
    const user = await prisma.user.findUnique({
      where: { id: userId },
      include: {
        role: true,
        squad: {
          include: {
            chapterMember: {
              include: {
                squads: {
                  select: { id: true, name: true },
                  orderBy: { name: 'asc' },
                },
              },
            },
            users: {
              select: {
                id: true,
                name: true,
                email: true,
                roleId: true,
                role: true,
                active: true,
                isTemporary: true,
                accessExpiresAt: true,
              },
              orderBy: { name: 'asc' },
            },
          },
        },
        ejecuciones: {
          include: {
            scenario: { select: { name: true } },
          },
          orderBy: { id: 'desc' },
          take: 15,
        },
      },
    });

    if (!user) {
      return res.status(404).json({ message: 'Usuario no encontrado.' });
    }

    const allExecutions = await prisma.executionHistory.findMany({
      where: { userId },
    });

    const totalExecutions = allExecutions.length;

    const passedExecutions = allExecutions.filter((e) => {
      const st = String(e.status || e.estado || e.result || '').trim().toUpperCase();
      return ['EXITO', 'ÉXITO', 'EXITOSO', 'COMPLETADO', 'PASSED', 'PASS', 'SUCCESS', 'OK'].includes(st);
    }).length;

    const failedExecutions = allExecutions.filter((e) => {
      const st = String(e.status || e.estado || e.result || '').trim().toUpperCase();
      return ['FALLO', 'FALLIDO', 'FAILED', 'FAIL', 'ERROR'].includes(st);
    }).length;

    const passRate = totalExecutions > 0 ? Math.round((passedExecutions / totalExecutions) * 100) : 0;
    const chapterMember = user.squad?.chapterMember || null;

    res.json({
      id: user.id,
      name: user.name,
      email: user.email,
      active: user.active !== false,
      isTemporary: Boolean(user.isTemporary),
      accessExpiresAt: user.accessExpiresAt || null,
      roleId: user.roleId,
      role: user.role?.name || 'QA_FUNCIONAL',
      qaHeadName: chapterMember?.qaHeadName || 'Joseph',
      chapterMember: chapterMember
        ? {
            id: chapterMember.id,
            name: chapterMember.name,
            email: chapterMember.email,
            assignedSquads: chapterMember.squads,
          }
        : null,
      squad: user.squad
        ? {
            id: user.squad.id,
            name: user.squad.name,
            description: user.squad.description,
            members: user.squad.users.map((m) => ({
              id: m.id,
              name: m.name,
              email: m.email,
              role: m.role?.name || 'QA_FUNCIONAL',
              active: m.active,
              isTemporary: Boolean(m.isTemporary),
              accessExpiresAt: m.accessExpiresAt || null,
            })),
          }
        : null,
      stats: {
        totalExecutions,
        passedExecutions,
        failedExecutions,
        passRate,
      },
      recentExecutions: user.ejecuciones.map((e) => ({
        id: e.id,
        title: e.scenario?.name || e.scenarioName || e.nombre || `Ejecución #${e.id}`,
        status: e.status || e.estado || e.result || 'COMPLETADO',
        date: e.startedAt || e.createdAt || null,
      })),
    });
  } catch (error) {
    res.status(500).json({ message: 'Error al obtener perfil del ejecutador', error: error.message });
  }
});

// POST /api/users - Crear usuario permanente o préstamo temporal (hereda proyectos del Squad)
router.post('/', async (req, res) => {
  if (!['ADMIN', 'ADMIN_SQUAD'].includes(req.user?.role)) {
    return res.status(403).json({ message: 'No tienes permiso para gestionar usuarios.' });
  }

  try {
    const {
      name,
      email,
      password,
      roleId,
      role,
      squadId,
      isTemporary = false,
      accessExpiresAt = null,
    } = req.body;

    const cleanEmail = String(email || '').trim().toLowerCase();
    const exists = await prisma.user.findUnique({ where: { email: cleanEmail } });
    if (exists) {
      return res.status(400).json({ message: 'Ya existe un usuario con ese correo.' });
    }

    const resolvedRoleId = await resolveRoleId(roleId, role);
    const targetRoleRecord = await prisma.role.findUnique({ where: { id: resolvedRoleId } });
    const targetRoleUpper = (targetRoleRecord?.name || '').toUpperCase();

    if (req.user?.role === 'ADMIN_SQUAD' && targetRoleUpper === 'ADMIN') {
      return res.status(403).json({
        message: 'Como Admin de Squad no puedes asignar el rol Super Admin (ADMIN).',
      });
    }

    const targetSquadId =
      req.user?.role === 'ADMIN_SQUAD' && req.user?.squadId
        ? Number(req.user.squadId)
        : squadId
        ? Number(squadId)
        : null;

    // Heredar automáticamente los proyectos creados para este Squad
    const squadProjectIds = await getSquadProjectIds(targetSquadId);
    const hash = await bcrypt.hash(password, 10);

    const created = await prisma.user.create({
      data: {
        name: name.trim(),
        email: cleanEmail,
        password: hash,
        roleId: resolvedRoleId,
        squadId: targetSquadId,
        active: true,
        mustChangePassword: true,
        isTemporary: Boolean(isTemporary),
        accessExpiresAt: isTemporary && accessExpiresAt ? new Date(accessExpiresAt) : null,
        ...(squadProjectIds.length > 0
          ? { projects: { connect: squadProjectIds } }
          : {}),
      },
      include: {
        role: true,
        squad: { include: { chapterMember: true } },
        projects: { select: { id: true, name: true } },
      },
    });

    res.status(201).json({
      id: created.id,
      name: created.name,
      email: created.email,
      roleId: created.roleId,
      role: created.role?.name,
      squadId: created.squadId,
      squadName: created.squad?.name || null,
      chapterMemberName: created.squad?.chapterMember?.name || null,
      projects: created.projects || [],
      active: created.active,
      isTemporary: created.isTemporary,
      accessExpiresAt: created.accessExpiresAt,
    });
  } catch (error) {
    res.status(500).json({ message: 'Error al crear usuario', error: error.message });
  }
});

// PUT /api/users/:id - Actualizar usuario y sincronizar proyectos si cambia de Squad
router.put('/:id', async (req, res) => {
  if (!['ADMIN', 'ADMIN_SQUAD'].includes(req.user?.role)) {
    return res.status(403).json({ message: 'No tienes permiso para gestionar usuarios.' });
  }

  try {
    const userId = Number(req.params.id);
    const {
      name,
      email,
      roleId,
      role,
      squadId,
      isTemporary,
      accessExpiresAt,
    } = req.body;

    const existingUser = await prisma.user.findUnique({
      where: { id: userId },
      include: { role: true },
    });
    if (!existingUser) {
      return res.status(404).json({ message: 'Usuario no encontrado.' });
    }

    if (req.user?.role === 'ADMIN_SQUAD') {
      if ((existingUser.role?.name || '').toUpperCase() === 'ADMIN') {
        return res.status(403).json({ message: 'No tienes permisos para modificar a un Super Admin.' });
      }
      if (Number(existingUser.squadId) !== Number(req.user.squadId)) {
        return res.status(403).json({ message: 'Solo puedes editar integrantes de tu propio Squad.' });
      }
    }

    const emailInUse = await prisma.user.findFirst({
      where: { email, NOT: { id: userId } },
    });
    if (emailInUse) {
      return res.status(400).json({ message: 'El correo ya pertenece a otro usuario.' });
    }

    const resolvedRoleId = await resolveRoleId(roleId, role);
    const targetRoleRecord = await prisma.role.findUnique({ where: { id: resolvedRoleId } });
    const targetRoleUpper = (targetRoleRecord?.name || '').toUpperCase();

    if (req.user?.role === 'ADMIN_SQUAD' && targetRoleUpper === 'ADMIN') {
      return res.status(403).json({
        message: 'Como Admin de Squad no puedes asignar el rol Super Admin (ADMIN).',
      });
    }

    const nextSquadId =
      req.user?.role === 'ADMIN_SQUAD'
        ? Number(req.user.squadId)
        : squadId
        ? Number(squadId)
        : null;

    const squadChanged = Number(existingUser.squadId || 0) !== Number(nextSquadId || 0);
    const squadProjectIds = squadChanged ? await getSquadProjectIds(nextSquadId) : null;

    const dataToUpdate = {
      name,
      email,
      roleId: resolvedRoleId,
      squadId: nextSquadId,
      // Si se mueve el usuario a otro Squad (o préstamo), reemplaza sus proyectos por los del nuevo Squad
      ...(squadChanged ? { projects: { set: squadProjectIds } } : {}),
    };

    if (typeof isTemporary === 'boolean') {
      dataToUpdate.isTemporary = isTemporary;
      dataToUpdate.accessExpiresAt =
        isTemporary && accessExpiresAt ? new Date(accessExpiresAt) : null;
    }

    const updated = await prisma.user.update({
      where: { id: userId },
      data: dataToUpdate,
      include: {
        role: true,
        squad: { include: { chapterMember: true } },
        projects: { select: { id: true, name: true } },
      },
    });

    res.json({
      id: updated.id,
      name: updated.name,
      email: updated.email,
      roleId: updated.roleId,
      role: updated.role?.name,
      squadId: updated.squadId,
      squadName: updated.squad?.name || null,
      chapterMemberName: updated.squad?.chapterMember?.name || null,
      projects: updated.projects || [],
      active: updated.active,
      isTemporary: updated.isTemporary,
      accessExpiresAt: updated.accessExpiresAt,
    });
  } catch (error) {
    res.status(500).json({ message: 'Error al actualizar usuario', error: error.message });
  }
});

// PATCH /api/users/:id/status
router.patch('/:id/status', async (req, res) => {
  try {
    const userId = Number(req.params.id);
    const { active } = req.body;

    if (req.user?.id === userId && active === false) {
      return res.status(400).json({ message: 'No puedes desactivar tu propia cuenta en sesión.' });
    }

    const nextActive = Boolean(active);

    const updated = await prisma.user.update({
      where: { id: userId },
      data: {
        active: nextActive,
        // Al reactivar, se reinicia el contador de 15 días de gracia
        ...(nextActive
          ? { lastLoginAt: new Date(), deactivatedReason: null }
          : { deactivatedReason: 'MANUAL' }),
      },
    });

    res.json({
      id: updated.id,
      active: updated.active,
      lastLoginAt: updated.lastLoginAt,
      deactivatedReason: updated.deactivatedReason,
    });
  } catch (error) {
    res.status(500).json({ message: 'Error al actualizar el estado', error: error.message });
  }
});

// PUT /api/users/:id/password
router.put('/:id/password', async (req, res) => {
  try {
    const userId = Number(req.params.id);
    const { newPassword, mustChangePassword = false } = req.body;

    if (!newPassword || String(newPassword).trim().length < 6) {
      return res.status(400).json({
        message: 'La nueva contraseña debe tener al menos 6 caracteres.',
      });
    }

    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user) {
      return res.status(404).json({ message: 'Usuario no encontrado.' });
    }

    const hash = await bcrypt.hash(String(newPassword).trim(), 10);

    await prisma.user.update({
      where: { id: userId },
      data: {
        password: hash,
        mustChangePassword: Boolean(mustChangePassword),
      },
    });

    res.json({
      success: true,
      message: `Contraseña actualizada correctamente para ${user.name}.`,
    });
  } catch (error) {
    res.status(500).json({
      message: 'Error al actualizar la contraseña',
      error: error.message,
    });
  }
});

// PUT /api/users/:id/self-profile
router.put('/:id/self-profile', async (req, res) => {
  try {
    const userId = Number(req.params.id);
    const { name, email } = req.body;

    if (!name || !name.trim()) {
      return res.status(400).json({ message: 'El nombre completo es obligatorio.' });
    }
    if (!email || !email.trim()) {
      return res.status(400).json({ message: 'El correo electrónico es obligatorio.' });
    }

    const cleanEmail = email.trim().toLowerCase();
    const emailInUse = await prisma.user.findFirst({
      where: { email: cleanEmail, NOT: { id: userId } },
    });
    if (emailInUse) {
      return res.status(400).json({ message: 'Ese correo ya está registrado por otro usuario.' });
    }

    const updated = await prisma.user.update({
      where: { id: userId },
      data: {
        name: name.trim(),
        email: cleanEmail,
      },
      include: {
        role: true,
        squad: { include: { chapterMember: true } },
      },
    });

    res.json({
      message: 'Datos de perfil actualizados correctamente.',
      user: {
        id: updated.id,
        name: updated.name,
        email: updated.email,
        role: updated.role?.name,
        squadName: updated.squad?.name || null,
        chapterMemberName: updated.squad?.chapterMember?.name || null,
      },
    });
  } catch (error) {
    res.status(500).json({ message: 'Error al actualizar el perfil', error: error.message });
  }
});

// PUT /api/users/:id/self-password
router.put('/:id/self-password', async (req, res) => {
  try {
    const userId = Number(req.params.id);
    const { currentPassword, newPassword } = req.body;

    if (!currentPassword || !newPassword) {
      return res.status(400).json({ message: 'Debes ingresar la contraseña actual y la nueva.' });
    }
    if (String(newPassword).trim().length < 6) {
      return res.status(400).json({ message: 'La nueva contraseña debe tener al menos 6 caracteres.' });
    }

    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user) {
      return res.status(404).json({ message: 'Usuario no encontrado.' });
    }

    const isValid = await bcrypt.compare(String(currentPassword), user.password);
    if (!isValid) {
      return res.status(400).json({ message: 'La contraseña actual es incorrecta.' });
    }

    const hash = await bcrypt.hash(String(newPassword).trim(), 10);

    await prisma.user.update({
      where: { id: userId },
      data: {
        password: hash,
        mustChangePassword: false,
      },
    });

    res.json({ message: 'Contraseña actualizada exitosamente.' });
  } catch (error) {
    res.status(500).json({ message: 'Error al cambiar la contraseña', error: error.message });
  }
});

// POST /api/users/:id/reset-password
router.post('/:id/reset-password', async (req, res) => {
  try {
    const userId = Number(req.params.id);
    const user = await prisma.user.findUnique({ where: { id: userId } });

    if (!user) {
      return res.status(404).json({ message: 'Usuario no encontrado.' });
    }

    const tempPassword = generateTempPassword();
    const hash = await bcrypt.hash(tempPassword, 10);

    await prisma.user.update({
      where: { id: userId },
      data: {
        password: hash,
        mustChangePassword: true,
      },
    });

    const transporter = createMailTransporter();
    let emailSent = false;

    if (transporter) {
      await transporter.sendMail({
        from: process.env.SMTP_FROM || `"QA Automation Hub" <${process.env.SMTP_USER}>`,
        to: user.email,
        subject: 'Contraseña temporal - QA Automation Hub',
        html: `
          <div style="font-family: Arial, sans-serif; color: #0f172a; max-width: 520px; margin: 0 auto; padding: 20px; border: 1px solid #e2e8f0; border-radius: 12px;">
            <h2 style="margin-top: 0;">Hola, ${user.name}</h2>
            <p style="color: #475569; font-size: 14px;">
              Se ha generado una contraseña temporal para tu acceso al portal <strong>QA Automation Hub</strong>.
            </p>
            <div style="background: #f8fafc; border: 1px solid #cbd5e1; border-radius: 8px; padding: 14px; margin: 16px 0; text-align: center;">
              <span style="display: block; font-size: 12px; color: #64748b; margin-bottom: 4px;">Contraseña temporal</span>
              <strong style="font-size: 18px; letter-spacing: 1px; font-family: monospace; color: #0f172a;">${tempPassword}</strong>
            </div>
            <p style="color: #64748b; font-size: 12px; margin-bottom: 0;">
              Al iniciar sesión el sistema te solicitará definir una contraseña personalizada.
            </p>
          </div>
        `,
      });
      emailSent = true;
    }

    res.json({
      message: emailSent
        ? `Contraseña temporal enviada a ${user.email}`
        : 'Contraseña temporal generada (configura SMTP en .env para enviarla por correo).',
      emailSent,
      tempPassword: emailSent ? undefined : tempPassword,
    });
  } catch (error) {
    res.status(500).json({ message: 'Error al restablecer contraseña', error: error.message });
  }
});

// DELETE /api/users/:id
router.delete('/:id', async (req, res) => {
  try {
    const userId = Number(req.params.id);

    if (req.user?.id === userId) {
      return res.status(400).json({ message: 'No puedes eliminar tu propia cuenta en sesión.' });
    }

    await prisma.user.delete({ where: { id: userId } });
    res.json({ message: 'Usuario eliminado correctamente.' });
  } catch (error) {
    if (error.code === 'P2003') {
      return res.status(400).json({
        message: 'No se puede eliminar porque tiene ejecuciones en la bitácora. Desactívalo en su lugar.',
      });
    }
    res.status(500).json({ message: 'Error al eliminar usuario', error: error.message });
  }
});

module.exports = router;