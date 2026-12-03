// =================================================================
// File: src/routes/admin.routes.js
// Purpose: Admin module endpoints (Audit Logs, Email Logs).
// Mounted at /api/admin in app.js.
// =================================================================

const express = require('express');
const multer = require('multer');
const adminController = require('../controllers/admin.controller');
const applicantRecords = require('../controllers/admin-applicant.controller');
const { authenticate } = require('../middlewares/auth.middleware');
const { authorize } = require('../middlewares/rbac.middleware');
const { ROLES } = require('../utils/constants');
const { createError } = require('../middlewares/error.middleware');
const { MAX_TEMPLATE_BYTES } = require('../services/document-template.service');

const router = express.Router();
const uploadTemplate = multer({
  storage: multer.memoryStorage(), limits: { fileSize: MAX_TEMPLATE_BYTES, files: 1 },
}).single('template');

// Access control: Require authentication, then route by role
router.use(authenticate);
router.use((req, res, next) => {
  if (req.path.startsWith('/reports/')) {
    return authorize(ROLES.ADMIN, ROLES.BPLO_OFFICER)(req, res, next);
  }
  return authorize(ROLES.ADMIN)(req, res, next);
});

/**
 * @route   POST /api/admin/document-templates/:type
 * @desc    Upload a PDF document template.
 * @access  Admin
 */
router.get('/document-templates', adminController.getDocumentTemplateFields);
router.post('/document-templates/:type', (req, res, next) => uploadTemplate(req, res, error => {
  next(error?.code === 'LIMIT_FILE_SIZE' ? createError('Upload a PDF up to 5 MB.', 413) : error);
}), adminController.uploadDocumentTemplate);

/**
 * @route   GET /api/admin/email-logs
 * @desc    Fetch all email notifications.
 * @access  Admin
 */
router.get('/email-logs', adminController.getEmailLogs);

/**
 * @route   GET /api/admin/health
 * @desc    Fetch system health metrics (connections, storage)
 * @access  Admin
 */
router.get('/health', adminController.getHealth);

/**
 * @route   GET /api/admin/applications
 * @desc    Fetch all applications for the Master Queue
 * @access  Admin
 */
router.get('/applications', adminController.getAllApplications);
router.get('/applications/:app_no/applicant', applicantRecords.getApplicationApplicant);
router.get('/applications/:app_no/applicant/documents/:document', applicantRecords.getApplicantDocument);

/**
 * @route   GET /api/admin/users
 * @desc    Fetch all users, their roles, and taxpayer profile info
 * @access  Admin
 */
router.get('/users', adminController.getAllUsers);
router.post('/users', adminController.createManagedUser);
router.get('/roles', adminController.getAssignableRoles);

/**
 * @route   PATCH /api/admin/users/:id/status
 * @desc    Deactivate/activate a user account
 * @access  Admin
 */
router.patch('/users/:id/status', adminController.updateUserStatus);

/**
 * @route   PATCH /api/admin/users/:id/role
 * @desc    Change a user's role
 * @access  Admin
 */
router.patch('/users/:id/role', adminController.updateUserRole);

/**
 * @route   GET /api/admin/master-data/:table
 * @desc    Fetch lookup table data
 * @access  Admin
 */
router.get('/master-data/:table', adminController.getMasterData);

/**
 * @route   POST /api/admin/master-data/:table
 * @desc    Create new lookup record
 * @access  Admin
 */
router.post('/master-data/:table', adminController.createMasterData);

/**
 * @route   PUT /api/admin/master-data/:table/:id
 * @desc    Update lookup table data
 * @access  Admin
 */
router.put('/master-data/:table/:id', adminController.updateMasterData);

/**
 * @route   DELETE /api/admin/master-data/:table/:id
 * @desc    Delete lookup record
 * @access  Admin
 */
router.delete('/master-data/:table/:id', adminController.deleteMasterData);

/**
 * @route   GET /api/admin/audit-logs
 * @desc    Fetch paginated audit logs
 * @access  Admin
 */
router.get('/audit-logs', adminController.getAuditLogs);

/**
 * @route   GET /api/admin/reports/joint-inspection-list
 * @desc    Generate weekly Joint Inspection List (JIL) PDF for MHO & BFP
 * @access  Admin, BPLO_Officer
 */
router.get('/reports/joint-inspection-list', adminController.getJointInspectionListReport);


/**
 * PERMIT EXPIRY MONITOR ROUTES (Phase 6: Revision 6 & 11)
 */
router.post('/expiry-monitor/run', adminController.runExpiryMonitor);
router.get('/expiry-monitor/logs', adminController.getExpiryLogs);

module.exports = router;

