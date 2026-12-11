// =================================================================
// File: src/routes/application.routes.js
// Purpose: Route definitions for the Applicant Module.
// Policy:  Public tracking exposes a limited status for a tracking code, BIN, or APP number.
//          All other routes require authentication.
//          RBAC enforcement applied where specific roles are required.
// =================================================================

const express = require('express');
const router = express.Router();

// Middlewares
const { authenticate } = require('../middlewares/auth.middleware');
const { authorize }    = require('../middlewares/rbac.middleware');
const { ROLES }        = require('../utils/constants');

// Controllers
const applicationController = require('../controllers/application.controller');
const { getJointInspectionListReport } = require('../controllers/admin.controller');
const { cancelApplication } = require('../controllers/cancellation.controller');
const { lookupPublicStatus, resolveApplicantTrackingCode } = require('../controllers/application-tracking.controller');
const { getPublicFeeNotice } = require('../controllers/scheduled-fee.controller');

const trackingWindowMs = 60_000;
const lookupAttempts = new Map();
let trackingWindowEnds = 0;

function limitPublicTracking(req, res, next) {
  const now = Date.now();
  if (now >= trackingWindowEnds) {
    lookupAttempts.clear();
    trackingWindowEnds = now + trackingWindowMs;
  }
  const attempts = lookupAttempts.get(req.ip) || 0;
  res.set('Cache-Control', 'no-store');
  if (attempts >= 20 || (!attempts && lookupAttempts.size >= 2_000)) {
    return res.set('Retry-After', String(Math.ceil((trackingWindowEnds - now) / 1000)))
      .status(429).json({ success: false, message: 'Too many tracking requests. Wait a minute and try again.' });
  }
  lookupAttempts.set(req.ip, attempts + 1);
  next();
}

router.post('/track', limitPublicTracking, lookupPublicStatus);
router.get('/public-fee-notice', getPublicFeeNotice);
router.post('/track/resolve', authenticate, authorize(ROLES.APPLICANT), resolveApplicantTrackingCode);

// -----------------------------------------------------------------
// 1. DRAFT ROUTES (Autosave functionality)
// Both endpoints require the user to be authenticated.
// -----------------------------------------------------------------
router.get(
  '/drafts',
  authenticate,
  applicationController.getDraft
);

router.post(
  '/drafts',
  authenticate,
  applicationController.saveDraft
);

router.delete(
  '/drafts',
  authenticate,
  applicationController.deleteDraft
);

// -----------------------------------------------------------------
// 2. SUBMISSION ROUTE
// Strict RBAC: Only users with the 'Applicant' role can submit a UAF.
// -----------------------------------------------------------------
router.post(
  '/uaf',
  authenticate,
  authorize(ROLES.APPLICANT),
  applicationController.submitUAF
);

// -----------------------------------------------------------------
// 3. UTILITY ROUTES (Uploads & Status Polling)
// -----------------------------------------------------------------
router.get(
  '/lookups',
  authenticate,
  applicationController.getUafLookups
);

router.get(
  '/barangays',
  authenticate,
  applicationController.getActiveBarangays
);

router.get(
  '/requirements',
  authenticate,
  applicationController.getApplicableRequirements
);
router.post('/requirements/branches', authenticate, authorize(ROLES.APPLICANT), applicationController.getBranchRequirements);

router.post(
  '/upload',
  authenticate,
  applicationController.requestUploadUrl
);

router.get(
  '/list',
  authenticate,
  applicationController.getApplicationsList
);

router.get('/reports/joint-inspection-list', authenticate, authorize(ROLES.APPLICANT), getJointInspectionListReport);

router.get(
  '/:app_no/assessment',
  authenticate,
  applicationController.getAssessmentForApplicant
);

router.get(
  '/:app_no/status',
  authenticate,
  applicationController.getStatus
);

router.post('/:app_no/cancel', authenticate, authorize(ROLES.APPLICANT), cancelApplication);

router.get(
  '/:app_no/edit',
  authenticate,
  applicationController.getApplicationForEdit
);


// -----------------------------------------------------------------
// 4. RENEWAL HUB ROUTES (Phase 4: Revision 2 & 7)
// -----------------------------------------------------------------
router.get(
  '/my-approved-businesses',
  authenticate,
  authorize(ROLES.APPLICANT, ROLES.ADMIN),
  applicationController.getMyApprovedBusinesses
);

router.get(
  '/business/:businessId/renewal-data',
  authenticate,
  authorize(ROLES.APPLICANT, ROLES.ADMIN),
  applicationController.getBusinessRenewalData
);

router.post(
  '/renew',
  authenticate,
  authorize(ROLES.APPLICANT),
  applicationController.submitRenewal
);

// -----------------------------------------------------------------
// 5. BUSINESS AMENDMENT ROUTES (Phase 5: Revision 5 & 13)
// -----------------------------------------------------------------
router.get(
  '/business/:businessId/amendment-data',
  authenticate,
  authorize(ROLES.APPLICANT, ROLES.ADMIN),
  applicationController.getBusinessAmendmentData
);

router.post(
  '/amend-location',
  authenticate,
  authorize(ROLES.APPLICANT),
  applicationController.submitAddressAmendmentController
);

module.exports = router;
