const { z } = require('zod');
const { supabaseAdmin } = require('../config/supabase');
const { createError } = require('../middlewares/error.middleware');
const { ERROR_CODES, STATUSES } = require('../utils/constants');

const publicCode = z.string().trim().toLowerCase().pipe(z.uuidv4('Enter the tracking code from your application.'));
const trackingRequest = z.object({
  code: z.union([
    publicCode,
    z.string().trim().max(64).toUpperCase().regex(/^(BIN|APP)-\d{4}-\d{5,}$/),
  ], { error: 'Enter a valid BIN, application number, or public tracking code.' }),
});

const BPLO = 'Business Permits and Licensing Office';
const TREASURY = 'Municipal Treasury Office';
const agencyNames = {
  MHO: 'Municipal Health Office',
  BFB: 'Bureau of Fire Protection',
  AMILYAR: 'Real Property Tax Office (Amilyar)',
};
const progress = {
  [STATUSES.PENDING]: ['Application received', BPLO],
  [STATUSES.UNDER_REVIEW]: ['Under review', BPLO],
  [STATUSES.RETURNED]: ['Applicant action needed', BPLO],
  [STATUSES.VERIFIED]: ['Documents verified', BPLO],
  [STATUSES.FOR_ASSESSMENT]: ['Fee assessment', TREASURY],
  [STATUSES.ASSESSED]: ['Fees assessed', TREASURY],
  [STATUSES.FOR_PAYMENT]: ['Ready for payment', TREASURY],
  [STATUSES.PAYMENT_VERIFICATION_PENDING]: ['Payment under review', TREASURY],
  [STATUSES.PAYMENT_PROCESSING]: ['Payment under review', TREASURY],
  [STATUSES.PAID]: ['Preparing permit', BPLO],
  [STATUSES.COMPLETED]: ['Application completed', BPLO],
  [STATUSES.CANCELLED]: ['Application cancelled', BPLO],
};
const manilaDate = new Intl.DateTimeFormat('en-PH', { timeZone: 'Asia/Manila', dateStyle: 'long' });
const statusColumns = 'status,updated_at,regulatory_clearances(agency_code,status)';

function trackingStatus(data) {
  const pendingOffices = data.status === STATUSES.UNDER_REVIEW
    ? (data.regulatory_clearances || []).filter(clearance => clearance.status === 'Pending')
      .map(clearance => agencyNames[clearance.agency_code]).filter(Boolean).sort()
    : [];
  const [stage, office] = progress[data.status] || ['Application in progress', BPLO];
  return {
    stage: pendingOffices.length ? 'Awaiting regulatory clearance' : stage,
    offices: pendingOffices.length ? pendingOffices : [office],
    last_updated: manilaDate.format(new Date(data.updated_at)),
  };
}

function filterTrackingReference(query, code) {
  if (code.startsWith('BIN-')) {
    return query.eq('businesses.bin', code)
      .order('submitted_at', { ascending: false, nullsFirst: false })
      .order('created_at', { ascending: false })
      .order('application_no', { ascending: false }).limit(1);
  }
  return query.eq(code.startsWith('APP-') ? 'application_no' : 'public_tracking_code', code);
}

async function lookupPublicStatus(req, res, next) {
  try {
    const { code } = trackingRequest.parse(req.body);
    const columns = code.startsWith('BIN-') ? `${statusColumns},businesses!inner(bin)` : statusColumns;
    const query = supabaseAdmin.from('applications').select(columns).neq('status', STATUSES.DRAFT);
    const { data, error } = await filterTrackingReference(query, code).maybeSingle();
    if (error) throw createError('Tracking is temporarily unavailable.', 503);
    if (!data) throw createError('No application matches that BIN, APP number, or tracking code.', 404, ERROR_CODES.NOT_FOUND);

    return res.json({ success: true, data: trackingStatus(data) });
  } catch (error) {
    next(error);
  }
}

async function resolveApplicantTrackingCode(req, res, next) {
  try {
    res.set('Cache-Control', 'no-store');
    const { code } = trackingRequest.parse(req.body);
    const { taxpayerId } = req.user;
    if (!taxpayerId) throw createError('Application not found for this account.', 404, ERROR_CODES.NOT_FOUND);
    const query = supabaseAdmin.from('applications')
      .select(`application_no,${statusColumns},businesses!inner(taxpayer_id,bin)`)
      .neq('status', STATUSES.DRAFT).eq('businesses.taxpayer_id', taxpayerId);

    const { data, error } = await filterTrackingReference(query, code).maybeSingle();
    if (error) throw createError('Tracking is temporarily unavailable.', 503);
    if (!data) throw createError('Application not found for this account.', 404, ERROR_CODES.NOT_FOUND);
    return res.json({ success: true, data: { application_no: data.application_no, ...trackingStatus(data) } });
  } catch (error) {
    next(error);
  }
}

module.exports = { lookupPublicStatus, resolveApplicantTrackingCode };
