/**
 * constants.js
 * Single source of truth for all system-level enumerations.
 * All objects are frozen to prevent accidental mutation.
 *
 * @policy No component should use a raw string for roles, routes, or statuses.
 *         Always reference from this file.
 */

// =========================================
// RBAC Role Types
/**
 * constants.js
 * Single source of truth for all system-level enumerations.
 * All objects are frozen to prevent accidental mutation.
 *
 * @policy No component should use a raw string for roles, routes, or statuses.
 *         Always reference from this file.
 */

// =========================================
// RBAC Role Types
// =========================================
export const ROLES = Object.freeze({
  APPLICANT:         'Applicant',
  BPLO_OFFICER:      'BPLO_Officer',
  TREASURY_OFFICER:  'Treasury_Officer', // Canonical key matching backend
  TREASURY:          'Treasury_Officer', // Alias for frontend compatibility
  BARANGAY_OFFICER:  'Barangay_Officer',
  MHO_OFFICER:       'MHO_Officer',
  BFB_OFFICER:       'BFB_Officer',
  AMILYAR_OFFICER:   'Amilyar_Officer',
  ADMIN:             'Admin',
});

// =========================================
// Liliw Barangay Master List
// Official DILG List of Barangays, Liliw, Laguna
// =========================================
export const BARANGAYS_LILIW = Object.freeze([
  'Bagong Anyo (Poblacion)',
  'Bayate',
  'Bongkol',
  'Bubukal',
  'Cabuyao',
  'Calumpang',
  'Culoy',
  'Dagatan',
  'Daniw',
  'Dita',
  'Ibabang Palina',
  'Ibabang San Roque',
  'Ibabang Sungi',
  'Ibabang Taykin',
  'Ilayang Palina',
  'Ilayang San Roque',
  'Ilayang Sungi',
  'Ilayang Taykin',
  'Kanlurang Bukal',
  'Laguan',
  'Luquin',
  'Malabo-Kalantukan',
  'Masikap (Poblacion)',
  'Maslun (Poblacion)',
  'Mojon',
  'Novaliches',
  'Oples',
  'Pag-asa (Poblacion)',
  'Palayan',
  'Rizal (Poblacion)',
  'San Isidro',
  'Silangang Bukal',
  'Tuy-Baanan'
]);

// =========================================
// Application State Machine — Valid Statuses
// Mirrors the state machine defined in the architecture.
// =========================================
export const STATUSES = Object.freeze({
  DRAFT:              'Draft',
  PENDING:            'Pending',
  UNDER_REVIEW:       'Under Review',
  RETURNED:           'Returned',
  VERIFIED:           'Verified',
  FOR_ASSESSMENT:     'For Assessment',
  ASSESSED:           'Assessed',
  FOR_PAYMENT:                  'For Payment',
  PAYMENT_VERIFICATION_PENDING: 'PaymentVerificationPending',
  PAYMENT_PROCESSING: 'PaymentProcessing',
  PAID:               'Paid',
  COMPLETED:          'Completed',
  CANCELLED:          'Cancelled',
  // Retirement sub-flow
  RETIREMENT_PENDING:  'Retirement Pending',
  RETIREMENT_ASSESSED: 'Retirement Assessed',
  RETIREMENT_PAID:     'Retirement Paid',
  RETIRED:             'Retired',
});

// Alias for compatibility with existing components
export const APP_STATUS = STATUSES;

// =========================================
// Route Paths
// Single source for all frontend navigation.
// =========================================
export const ROUTES = Object.freeze({
  // Public
  HOME: '/',
  // Auth
  LOGIN: '/login',
  REGISTER: '/register',
  FORGOT_PASSWORD: '/forgot-password',
  RESET_PASSWORD: '/reset-password',
  VERIFY_SUCCESS: '/verify-success',
  // Applicant
  APPLICANT_DASHBOARD: '/applicant/dashboard',
  APPLICANT_UAF: '/applicant/apply',
  APPLICANT_STATUS: '/applicant/status',
  APPLICANT_RETIRE: '/applicant/retire',
  APPLICANT_FEE_SCHEDULE: '/applicant/fee-schedule',
  APPLICANT_RENEW: '/applicant/renew/:businessId',
  APPLICANT_AMEND: '/applicant/amend/:businessId',
  // BPLO
  BPLO_DASHBOARD: '/bplo/dashboard',
  BPLO_VERIFIER: '/bplo/verify/:appNo',
  BPLO_RETIREMENTS: '/bplo/retirements',
  BPLO_CORRECTIONS: '/bplo/corrections',
  BPLO_COMPLETED: '/bplo/completed',
  // Treasury
  TREASURY_ASSESSMENT: '/treasury/assess',
  TREASURY_CASHIER: '/treasury/cashier',
  TREASURY_QUEUE: '/treasury/queue',
  TREASURY_VERIFY_PAYMENTS: '/treasury/verify-payments',
  TREASURY_FEE_SCHEDULE: '/treasury/fee-schedule',
  // Barangay
  BARANGAY_QUEUE: '/barangay/queue',
  MHO_QUEUE: '/mho/queue',
  BFB_QUEUE: '/bfb/queue',
  AMILYAR_QUEUE: '/amilyar/queue',
  // Admin
  ADMIN_DASHBOARD: '/admin/dashboard',
  ADMIN_APPLICATIONS: '/admin/applications',
  ADMIN_USERS: '/admin/users',
  ADMIN_MASTER_DATA: '/admin/master-data',
  ADMIN_DOCUMENT_BUILDER: '/admin/document-builder',
  ADMIN_AUDIT_LOGS: '/admin/audit-logs',
  ADMIN_EMAIL_LOGS: '/admin/email-logs',
});

export const REGULATORY_AGENCIES = Object.freeze({
  MHO: { label: 'Municipal Health Office', role: ROLES.MHO_OFFICER, route: ROUTES.MHO_QUEUE },
  BFB: { label: 'Bureau of Fire Protection', role: ROLES.BFB_OFFICER, route: ROUTES.BFB_QUEUE },
  AMILYAR: { label: 'Real Property Tax (Amilyar)', role: ROLES.AMILYAR_OFFICER, route: ROUTES.AMILYAR_QUEUE },
});

// =========================================
// Role → Dashboard Route Map
// =========================================
export const ROLE_DASHBOARDS = Object.freeze({
  [ROLES.APPLICANT]:        ROUTES.APPLICANT_DASHBOARD,
  [ROLES.BPLO_OFFICER]:     ROUTES.BPLO_DASHBOARD,
  [ROLES.TREASURY_OFFICER]: ROUTES.TREASURY_QUEUE,
  [ROLES.TREASURY]:         ROUTES.TREASURY_QUEUE,
  [ROLES.MHO_OFFICER]:      ROUTES.MHO_QUEUE,
  [ROLES.BFB_OFFICER]:      ROUTES.BFB_QUEUE,
  [ROLES.AMILYAR_OFFICER]:  ROUTES.AMILYAR_QUEUE,
  [ROLES.ADMIN]:            ROUTES.ADMIN_DASHBOARD,
});

// =========================================
// API Configuration
// =========================================
export const API_BASE_URL = import.meta.env?.VITE_API_BASE_URL || 'http://localhost:5000';

export const API_ENDPOINTS = Object.freeze({
  PUBLIC_FEE_NOTICE: '/api/applications/public-fee-notice',
  // Auth
  AUTH_LOGIN: '/api/auth/login',
  AUTH_REGISTER: '/api/auth/register',
  AUTH_FORGOT_PASSWORD: '/api/auth/forgot-password',
  // Applications
  APPLICATIONS_DRAFTS: '/api/applications/drafts',
  APPLICATIONS_SUBMIT: '/api/applications/uaf',
  APPLICATIONS_UPLOAD: '/api/applications/upload',
  APPLICATIONS_STATUS: (appNo) => `/api/applications/${appNo}/status`,
  APPLICATIONS_PUBLIC_TRACK: '/api/applications/track',
  APPLICATIONS_TRACK_RESOLVE: '/api/applications/track/resolve',
  APPLICATIONS_EDIT: (appNo) => `/api/applications/${appNo}/edit`,
  APPLICATIONS_BARANGAYS: '/api/applications/barangays',
  APPLICATIONS_LOOKUPS: '/api/applications/lookups',
  APPLICATIONS_APPROVED_BUSINESSES: '/api/applications/my-approved-businesses',
  APPLICATIONS_RENEWAL_DATA: (businessId) => `/api/applications/business/${businessId}/renewal-data`,
  APPLICATIONS_RENEW: '/api/applications/renew',
  APPLICATIONS_AMENDMENT_DATA: (businessId) => `/api/applications/business/${businessId}/amendment-data`,
  APPLICATIONS_AMEND_LOCATION: '/api/applications/amend-location',
  BPLO_AMENDMENTS: '/api/bplo/amendments',
  BPLO_AMENDMENT_DETAIL: (appNo) => `/api/bplo/amendments/${appNo}`,
  BPLO_APPROVE_AMENDMENT: (appNo) => `/api/bplo/amendments/${appNo}/approve`,
  BPLO_REJECT_AMENDMENT: (appNo) => `/api/bplo/amendments/${appNo}/reject`,
  // BPLO
  BPLO_PENDING: '/api/bplo/applications/pending',
  BPLO_VERIFY: (appNo) => `/api/bplo/applications/verify/${appNo}`,
  BPLO_RETURN: (appNo) => `/api/bplo/applications/return/${appNo}`,
  BPLO_REVIEW: (appNo) => `/api/bplo/applications/review/${appNo}`,
  BPLO_DOCUMENT_URL: (appNo, requirementId) => `/api/bplo/applications/${appNo}/document/${requirementId}`,
  BPLO_COMPLETED: '/api/bplo/applications/completed',
  BPLO_NOTIFY_READY: (appNo) => `/api/bplo/applications/${appNo}/notify-ready`,
  BPLO_REPORT_JIL: '/api/bplo/reports/joint-inspection-list',
  // Treasury
  TREASURY_ASSESS: '/api/treasury/assess',
  TREASURY_OTC_PAYMENT: '/api/treasury/payments/otc',
  TREASURY_FEE_SCHEDULE: '/api/treasury/fee-schedule',
  TREASURY_FEE_SCHEDULE_LOOKUP: '/api/treasury/fee-schedule/lookup',
  // Retirement
  RETIREMENT_SUBMIT: '/api/retirement/submit',
  RETIREMENT_MY: '/api/retirement/my',
  RETIREMENT_BUSINESSES: '/api/retirement/my-businesses',
  RETIREMENT_QUEUE: '/api/retirement/queue',
  RETIREMENT_ACKNOWLEDGE: (id) => `/api/retirement/${id}/acknowledge`,
  RETIREMENT_ASSESS: (id) => `/api/retirement/${id}/assess`,
  RETIREMENT_PAYMENT: (id) => `/api/retirement/${id}/record-payment`,
  RETIREMENT_COMPLETE: (id) => `/api/retirement/${id}/complete`,
  RETIREMENT_DETAIL: (id) => `/api/retirement/${id}`,
  // Documents
  DOCUMENTS_PERMIT: (appNo) => `/api/documents/permit/${appNo}`,
  DOCUMENTS_APPLICATION_PREVIEW: '/api/documents/application-preview',
  DOCUMENTS_ERESIBO: (transactionId) => `/api/documents/eresibo/${transactionId}`,
  DOCUMENTS_TOP: (appNo) => `/api/documents/top/${appNo}`,
  DOCUMENTS_BARANGAY: (id) => `/api/documents/barangay-clearance/${id}`,
  DOCUMENTS_APPLICATION_FORM: '/api/documents/application-form',
  // Barangay endpoints
  BARANGAY_DOCUMENT_URL: (appNo, reqId) => `/api/barangay/applications/${appNo}/documents/${reqId}/url`,
  // Admin
  ADMIN_HEALTH: '/api/admin/health',
  ADMIN_APPLICATIONS: '/api/admin/applications',
  ADMIN_APPLICANT_RECORD: appNo => `/api/admin/applications/${encodeURIComponent(appNo)}/applicant`,
  ADMIN_APPLICANT_DOCUMENT: (appNo, documentId) => `/api/admin/applications/${encodeURIComponent(appNo)}/applicant/documents/${encodeURIComponent(documentId)}`,
  ADMIN_EMAIL_LOGS: '/api/admin/email-logs',
  ADMIN_AUDIT_LOGS: '/api/admin/audit-logs',
  ADMIN_REPORT_JIL: '/api/admin/reports/joint-inspection-list',
  // Notifications (Phase 3)
  NOTIFICATIONS_UNREAD: '/api/notifications/unread',
  NOTIFICATIONS_MARK_READ: (id) => `/api/notifications/${id}/read`,
  NOTIFICATIONS_READ_ALL: '/api/notifications/read-all',
  // Corrections (Phase 1 Sub-Task)
  CORRECTIONS_SUBMIT: '/api/corrections',
  CORRECTIONS_UPLOAD: '/api/corrections/upload',
  CORRECTIONS_MY: '/api/corrections/my',
  BPLO_CORRECTIONS_PENDING: '/api/bplo/corrections/pending',
  BPLO_CORRECTIONS_DETAIL: (id) => `/api/bplo/corrections/${id}`,
  BPLO_CORRECTIONS_APPROVE: (id) => `/api/bplo/corrections/${id}/approve`,
  BPLO_CORRECTIONS_REJECT: (id) => `/api/bplo/corrections/${id}/reject`,
});

// =========================================
// State Transitions & Error Codes (Sync with Backend)
// =========================================
export const VALID_TRANSITIONS = Object.freeze({
  [STATUSES.DRAFT]:          [STATUSES.PENDING],
  [STATUSES.PENDING]:        [STATUSES.UNDER_REVIEW],
  [STATUSES.UNDER_REVIEW]:   [STATUSES.VERIFIED, STATUSES.RETURNED],
  [STATUSES.VERIFIED]:       [STATUSES.FOR_ASSESSMENT],
  [STATUSES.FOR_ASSESSMENT]: [STATUSES.ASSESSED],
  [STATUSES.ASSESSED]:       [STATUSES.FOR_PAYMENT],
  [STATUSES.FOR_PAYMENT]:    [STATUSES.PAID, STATUSES.PAYMENT_PROCESSING],
  [STATUSES.PAYMENT_PROCESSING]: [STATUSES.PAID, STATUSES.FOR_PAYMENT],
  [STATUSES.PAID]:           [STATUSES.COMPLETED],
  [STATUSES.RETURNED]:       [STATUSES.PENDING],
});

export const ERROR_CODES = Object.freeze({
  VALIDATION_ERROR:    'VALIDATION_ERROR',
  UNAUTHORIZED:        'UNAUTHORIZED',
  FORBIDDEN:           'FORBIDDEN',
  NOT_FOUND:           'NOT_FOUND',
  CONFLICT:            'CONFLICT',
  INTERNAL_ERROR:      'INTERNAL_ERROR',
  INVALID_TRANSITION:  'INVALID_TRANSITION',
});

export const PAYMENT_MODES = Object.freeze({
  CASH: 'Cash',
  MANAGERS_CHECK: 'Manager Check',
  ONLINE: 'Online',
});

export const EMAIL_TRIGGERS = Object.freeze({
  ACCOUNT_CREATED:            'ACCOUNT_CREATED',
  PASSWORD_RESET:             'PASSWORD_RESET',
  APPLICATION_SUBMITTED:      'APPLICATION_SUBMITTED',
  APPLICATION_UNDER_REVIEW:   'APPLICATION_UNDER_REVIEW',
  APPLICATION_APPROVED:       'APPLICATION_APPROVED',
  BARANGAY_CLEARANCE_REJECTED: 'BARANGAY_CLEARANCE_REJECTED',
  APPLICATION_RETURNED:       'APPLICATION_RETURNED',
  APPLICATION_VERIFIED:       'APPLICATION_VERIFIED',
  TOP_GENERATED:              'TOP_GENERATED',
  PAYMENT_RECORDED:           'PAYMENT_RECORDED',
  PAYMENT_PROOF_REJECTED:     'PAYMENT_PROOF_REJECTED',
  PERMIT_READY:               'PERMIT_READY',
  PERMIT_EXPIRY_WARNING_60:   'PERMIT_EXPIRY_WARNING_60',
  PERMIT_EXPIRY_WARNING_30:   'PERMIT_EXPIRY_WARNING_30',
  PERMIT_EXPIRY_WARNING_15:   'PERMIT_EXPIRY_WARNING_15',
  PERMIT_EXPIRY_WARNING_7:    'PERMIT_EXPIRY_WARNING_7',
  PERMIT_EXPIRED_UNRENEWED:   'PERMIT_EXPIRED_UNRENEWED',
  RETIREMENT_COMPLETE:        'RETIREMENT_COMPLETE',
  CERT_READY_NOTIFICATION:    'CERT_READY_NOTIFICATION',
  CORRECTION_APPROVED:        'CORRECTION_APPROVED',
  CORRECTION_REJECTED:        'CORRECTION_REJECTED',
});

export const DOC_VERIFICATION_STATUS = Object.freeze({
  PENDING:           'Pending',
  VERIFIED:          'Verified',
  YES:               'Yes',
  NO:                'No',
  RETURNED:          'Returned',
  NOT_NEEDED:        'Not Needed',
  AWAITING_ISSUANCE: 'Awaiting Issuance',
});

export const CORRECTION_STATUS = Object.freeze({
  PENDING:  'Pending',
  APPROVED: 'Approved',
  REJECTED: 'Rejected',
});

export const CORRECTABLE_FIELDS = Object.freeze([
  'address_line1', 'barangay', 'latitude', 'longitude',
  'contact_no',
  'business_name', 'trade_name',
  'first_name', 'middle_name', 'last_name',
]);

