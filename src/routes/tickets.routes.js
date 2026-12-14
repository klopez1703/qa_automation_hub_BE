const express = require("express");
const router = express.Router();
const { verifyToken } = require("../middleware/auth");
const {
  getPendingCount,
  getTicketOptions,
  listTickets,
  createTicket,
  escalateTicketToSuperAdmin,
  superAdminApproveVB,
  resolveTicket,
  revokeTicket,
  cancelTicket,
} = require("../controller/tickets.controller");

router.use(verifyToken);

router.get("/pending-count", getPendingCount);
router.get("/options", getTicketOptions);
router.get("/", listTickets);
router.post("/", createTicket);

// Escalamiento a Super Admin y Visto Bueno (VB)
router.patch("/:id/escalate", escalateTicketToSuperAdmin);
router.patch("/:id/super-admin-vb", superAdminApproveVB);

// Aprobación final / rechazo por Admin Squad o Super Admin
router.patch("/:id/resolve", resolveTicket);
router.delete("/:id", cancelTicket);
router.patch("/:id/revoke", revokeTicket);

module.exports = router;