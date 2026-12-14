const prisma = require("../config/db");

async function checkTemporaryUsersExpiration() {
  const now = new Date();
  const tempUsers = await prisma.user.findMany({
    where: {
      isTemporary: true,
      active: true,
      accessExpiresAt: { not: null },
    },
    include: {
      squad: {
        include: {
          users: { include: { role: true } },
        },
      },
    },
  });

  for (const user of tempUsers) {
    const hoursLeft =
      (new Date(user.accessExpiresAt).getTime() - now.getTime()) / (1000 * 60 * 60);

    const squadAdmins = (user.squad?.users || []).filter(
      (u) => u.role?.name?.toUpperCase() === "ADMIN_SQUAD"
    );

    if (hoursLeft <= 0 && user.reminderSentLevel < 4) {
      await prisma.$transaction([
        prisma.user.update({
          where: { id: user.id },
          data: { active: false, reminderSentLevel: 4 },
        }),
        prisma.notification.create({
          data: {
            userId: user.id,
            title: "⛔ Tu acceso temporal ha vencido",
            message:
              "Tu periodo de préstamo finalizó. Comunícate con el Admin de tu Squad para solicitar extensión.",
            type: "EXPIRED",
            actionUrl: "/tickets",
          },
        }),
        ...squadAdmins.map((admin) =>
          prisma.notification.create({
            data: {
              userId: admin.id,
              title: `Acceso vencido: ${user.name}`,
              message: `El préstamo de ${user.name} expiró y su cuenta fue desactivada automáticamente.`,
              type: "EXPIRED",
              actionUrl: "/users",
            },
          })
        ),
      ]);
      continue;
    }

    if (hoursLeft > 0 && hoursLeft <= 2 && user.reminderSentLevel < 3) {
      await sendWarning(user, squadAdmins, 3, "⚠️ Tu acceso vence en menos de 2 horas");
    } else if (hoursLeft > 2 && hoursLeft <= 24 && user.reminderSentLevel < 2) {
      await sendWarning(user, squadAdmins, 2, "⏰ Recordatorio: Tu acceso vence en 24 horas");
    } else if (hoursLeft > 24 && hoursLeft <= 72 && user.reminderSentLevel < 1) {
      await sendWarning(user, squadAdmins, 1, "📅 Aviso: Tu préstamo vence en 3 días");
    }
  }
}

async function sendWarning(user, squadAdmins, level, title) {
  const fecha = new Date(user.accessExpiresAt).toLocaleString("es-HN");
  await prisma.$transaction([
    prisma.user.update({
      where: { id: user.id },
      data: { reminderSentLevel: level },
    }),
    prisma.notification.create({
      data: {
        userId: user.id,
        title,
        message: `Tu acceso temporal vence el ${fecha}. Genera un ticket de extensión o avisa al Admin de tu Squad.`,
        type: "EXPIRATION_WARNING",
        actionUrl: "/tickets?type=EXTENSION_TEMPORAL",
      },
    }),
    ...squadAdmins.map((admin) =>
      prisma.notification.create({
        data: {
          userId: admin.id,
          title: `Préstamo por vencer: ${user.name}`,
          message: `El préstamo de ${user.name} vence el ${fecha}. Puedes extenderlo o hacerlo permanente.`,
          type: "EXPIRATION_WARNING",
          actionUrl: "/users",
        },
      })
    ),
  ]);
}

function startExpirationJob() {
  checkTemporaryUsersExpiration().catch(console.error);
  setInterval(() => checkTemporaryUsersExpiration().catch(console.error), 60 * 60 * 1000);
}

module.exports = { startExpirationJob, checkTemporaryUsersExpiration };