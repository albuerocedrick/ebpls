// =================================================================
// File: src/routes/document.routes.js
// Purpose: PDF document generation endpoints — Phase 8.
// Policy:  Only the blank application form is public.
// =================================================================

const express = require('express');
const {
  getPermitPDF,
  getEResiboPDF,
  getTOPPDF,
  getBarangayClearancePDF,
  getApplicationFormPDF,
  getApplicationDocumentPreview,
} = require('../controllers/document.controller');

const { authenticate } = require('../middlewares/auth.middleware');
const { authorize } = require('../middlewares/rbac.middleware');
const { ROLES } = require('../utils/constants');

const router = express.Router();

router.get('/application-form', getApplicationFormPDF);
router.use(authenticate);
router.post('/application-preview', authorize(ROLES.APPLICANT), getApplicationDocumentPreview);

router.get('/application-form/:app_no',
  authorize(ROLES.APPLICANT, ROLES.BPLO_OFFICER, ROLES.ADMIN),
  getApplicationFormPDF
);

// Business Permit PDF
// Accessible by: Applicant (owner), BPLO, Admin
router.get(
  '/permit/:app_no',
  authorize(ROLES.APPLICANT, ROLES.BPLO_OFFICER, ROLES.ADMIN),
  getPermitPDF
);

// E-Resibo (Official Receipt) PDF
// Accessible by: Applicant (owner), Treasury, Admin
router.get(
  '/eresibo/:app_no',
  authorize(ROLES.APPLICANT, ROLES.TREASURY_OFFICER, ROLES.ADMIN),
  getEResiboPDF
);

// Tax Order of Payment (TOP) PDF
// Accessible by: Applicant (owner), Treasury, Admin
router.get(
  '/top/:app_no',
  authorize(ROLES.APPLICANT, ROLES.TREASURY_OFFICER, ROLES.ADMIN),
  getTOPPDF
);

// Barangay Clearance PDF
// Accessible by: Applicant (owner), Barangay, BPLO, Admin
router.get(
  '/barangay-clearance/:id',
  authorize(ROLES.APPLICANT, ROLES.BPLO_OFFICER, ROLES.ADMIN),
  getBarangayClearancePDF
);

module.exports = router;
