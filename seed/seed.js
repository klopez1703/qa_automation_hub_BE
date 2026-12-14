require("dotenv").config();
const bcrypt = require("bcryptjs");
const prisma = require("../src/config/db");

// ==========================================
// 1. CATÁLOGO DE PERMISOS DEL PORTAL
// ==========================================
const PERMISSIONS = [
  // Operativos (Ventanas para QA Funcional, QA Automatizador y Admins)
  {
    action: "PRUEBAS_EJECUTAR",
    category: "EJECUCIÓN",
    description: "Ejecutar escenarios automatizados y lanzar pruebas en dispositivos",
  },
  {
    action: "DISPOSITIVO_GESTIONAR",
    category: "DISPOSITIVOS",
    description: "Conectar POS por ADB/WiFi/Serial, iniciar servicios y hacer port-forward",
  },
  {
    action: "EVIDENCIA_DESCARGAR",
    category: "EVIDENCIAS",
    description: "Descargar reportes y evidencias generadas tras las ejecuciones",
  },
  {
    action: "MATRIZ_VER",
    category: "MATRICES",
    description: "Acceder al gestor de matrices FBQA y visualizar casos de prueba",
  },
  {
    action: "MATRIZ_GENERAR",
    category: "MATRICES",
    description: "Importar historias desde Azure DevOps, editar pasos y generar matrices .xlsx",
  },
  {
    action: "MATRIZ_DESCARGAR",
    category: "MATRICES",
    description: "Descargar archivos de matriz .xlsx generados",
  },
  {
    action: "HISTORIAL_VER_PROPIO",
    category: "HISTORIAL",
    description: "Consultar el historial de ejecuciones propias",
  },
  {
    action: "HISTORIAL_VER_SQUAD",
    category: "HISTORIAL",
    description: "Consultar ejecuciones de todos los integrantes de su mismo Squad",
  },

  // Administrativos (Exclusivos de Super Admin / Admin de Squad según alcance)
  {
    action: "HISTORIAL_VER_TODO",
    category: "HISTORIAL",
    description: "Consultar la bitácora global de todos los usuarios, squads y chapters",
  },
  {
    action: "CATALOGO_GESTIONAR",
    category: "ADMINISTRACIÓN",
    description: "Crear y administrar proyectos, módulos, submódulos y escenarios",
  },
  {
    action: "USUARIOS_GESTIONAR",
    category: "ADMINISTRACIÓN",
    description: "Administrar usuarios, roles, préstamos temporales y delegación de mando",
  },
  {
    action: "TICKETS_APROBAR",
    category: "TICKETS",
    description: "Aprobar, escalar o rechazar solicitudes de permisos y acceso",
  },
];

// ==========================================
// 2. DEFINICIÓN DE ROLES BASE
// ==========================================
// Todos los roles operativos ven todas las ventanas del portal EXCEPTO las de Admin
// ("USUARIOS_GESTIONAR", "CATALOGO_GESTIONAR", "HISTORIAL_VER_TODO", "TICKETS_APROBAR").
const PERMISOS_OPERATIVOS_QA = [
  "PRUEBAS_EJECUTAR",
  "DISPOSITIVO_GESTIONAR",
  "EVIDENCIA_DESCARGAR",
  "MATRIZ_VER",
  "MATRIZ_GENERAR",
  "MATRIZ_DESCARGAR",
  "HISTORIAL_VER_PROPIO",
];

const ROLES_CONFIG = [
  {
    name: "ADMIN",
    description: "Super Admin: acceso total al portal, gestión global y Visto Bueno (VB) de tickets",
    actions: PERMISSIONS.map((p) => p.action),
  },
  {
    name: "ADMIN_SQUAD",
    description: "Chapter Member / Admin de Squad: gestiona usuarios, préstamos, historial y tickets de su Squad",
    actions: [
      ...PERMISOS_OPERATIVOS_QA,
      "HISTORIAL_VER_SQUAD",
      "USUARIOS_GESTIONAR",
      "TICKETS_APROBAR",
    ],
  },
  {
    name: "QA_AUTOMATIZADOR",
    description: "Ejecutador QA Automatizador: acceso a todas las ventanas operativas del Squad",
    actions: PERMISOS_OPERATIVOS_QA,
  },
  {
    name: "QA_FUNCIONAL",
    description: "Ejecutador QA Funcional: acceso a todas las ventanas operativas del Squad",
    actions: PERMISOS_OPERATIVOS_QA,
  },
];

async function main() {
  console.log("🚀 Iniciando poblamiento inicial de base de datos...");

  // 1. Crear / actualizar catálogo de permisos
  const permissionRecords = {};
  for (const perm of PERMISSIONS) {
    const record = await prisma.permission.upsert({
      where: { action: perm.action },
      update: {
        category: perm.category,
        description: perm.description,
      },
      create: perm,
    });
    permissionRecords[perm.action] = record;
  }
  console.log(`✅ ${PERMISSIONS.length} permisos sincronizados.`);

  // 2. Crear / actualizar roles base
  const roleRecords = {};
  for (const roleCfg of ROLES_CONFIG) {
    const role = await prisma.role.upsert({
      where: { name: roleCfg.name },
      update: {
        description: roleCfg.description,
        permissions: {
          set: roleCfg.actions.map((act) => ({ id: permissionRecords[act].id })),
        },
      },
      create: {
        name: roleCfg.name,
        description: roleCfg.description,
        permissions: {
          connect: roleCfg.actions.map((act) => ({ id: permissionRecords[act].id })),
        },
      },
    });
    roleRecords[roleCfg.name] = role;
  }
  console.log(`✅ Roles configurados: ${Object.keys(roleRecords).join(", ")}.`);

  // 3. Crear únicamente el usuario Super Admin inicial
  const superAdminEmail = process.env.SEED_ADMIN_EMAIL || "kevin.lopez@ficohsa.com";
  const superAdminPassword = process.env.SEED_ADMIN_PASSWORD || "Admin123!";
  const passwordHash = await bcrypt.hash(superAdminPassword, 10);

  const superAdmin = await prisma.user.upsert({
    where: { email: superAdminEmail },
    update: {
      name: "Kevin Agustin López Hernández",
      roleId: roleRecords["ADMIN"].id,
      active: true,
      isTemporary: false,
      accessExpiresAt: null,
    },
    create: {
      email: superAdminEmail,
      name: "Kevin Agustin López Hernández",
      password: passwordHash,
      roleId: roleRecords["ADMIN"].id,
      active: true,
      mustChangePassword: false,
      isTemporary: false,
    },
  });

  console.log("\n🎉 Seed completado con éxito:");
  console.log(`   Super Admin -> ${superAdmin.email} / ${superAdminPassword}`);
  console.log("   A partir de aquí puedes crear Chapter Members, Squads, Proyectos y Usuarios desde el portal.");
}

main()
  .catch((e) => {
    console.error("❌ Error ejecutando seed:", e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });