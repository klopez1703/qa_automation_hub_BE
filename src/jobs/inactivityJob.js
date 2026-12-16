const prisma = require('../config/db');

// Configuración de producción: 30 días de inactividad
const INACTIVITY_DAYS = 30;
const INACTIVITY_LIMIT_MS = INACTIVITY_DAYS * 24 * 60 * 60 * 1000;
const INACTIVITY_LABEL = `${INACTIVITY_DAYS} días`;

// Frecuencia de revisión: cada 6 horas
const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;

// Roles exentos de desactivación automática por inactividad
const EXEMPT_ROLES = ['ADMIN', 'ADMIN_SQUAD'];

async function deactivateInactiveUsers() {
  try {
    const cutoffDate = new Date(Date.now() - INACTIVITY_LIMIT_MS);

    const inactiveUsers = await prisma.user.findMany({
      where: {
        active: true,
        role: { name: { notIn: EXEMPT_ROLES } }, // Excluir Super Admin
        OR: [
          { lastLoginAt: { lt: cutoffDate } },
          { AND: [{ lastLoginAt: null }, { createdAt: { lt: cutoffDate } }] },
        ],
      },
      include: {
        squad: {
          include: {
            users: { include: { role: true } },
          },
        },
      },
    });

    if (inactiveUsers.length === 0) return;

    const idsToDeactivate = inactiveUsers.map((u) => u.id);

    await prisma.user.updateMany({
      where: { id: { in: idsToDeactivate } },
      data: {
        active: false,
        deactivatedReason: 'INACTIVITY_15_DAYS',
      },
    });

    // Notificar al ADMIN_SQUAD correspondiente de cada usuario desactivado
    for (const u of inactiveUsers) {
      const squadAdmins = (u.squad?.users || []).filter(
        (m) => m.active && m.role?.name === 'ADMIN_SQUAD'
      );

      for (const admin of squadAdmins) {
        await prisma.notification
          .create({
            data: {
              userId: admin.id,
              title: `Usuario desactivado por inactividad`,
              message: `${u.name} (${u.email}) fue desactivado tras superar ${INACTIVITY_LABEL} sin iniciar sesión.`,
              type: 'USER_INACTIVITY',
              actionUrl: '/admin/users',
            },
          })
          .catch(() => {});
      }
    }

    console.log(
      `[InactivityJob] ${inactiveUsers.length} usuario(s) desactivado(s) por >${INACTIVITY_LABEL} sin sesión.`
    );
  } catch (error) {
    console.error('[InactivityJob] Error al procesar usuarios inactivos:', error.message);
  }
}

function startInactivityWatcher() {
  console.log(`[InactivityJob] Watcher iniciado (umbral: ${INACTIVITY_LABEL}, revisión cada ${CHECK_INTERVAL_MS / 1000}s).`);
  deactivateInactiveUsers();
  setInterval(deactivateInactiveUsers, CHECK_INTERVAL_MS);
}

module.exports = { startInactivityWatcher, deactivateInactiveUsers, INACTIVITY_LIMIT_MS, EXEMPT_ROLES };