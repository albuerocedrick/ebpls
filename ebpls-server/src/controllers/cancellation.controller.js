const { z } = require('zod');
const { supabaseAdmin } = require('../config/supabase');
const { createError } = require('../middlewares/error.middleware');

const applicationNumber = z.string().min(1).max(20);
const reason = z.string().trim().min(3).max(500);
const proofRevision = z.number().int().positive();

function checkDatabaseError(error) {
  if (!error) return;
  if (error.code === '42501') throw createError('This action requires Treasury authorization.', 403);
  if (error.code === 'P0002') throw createError(error.message, 404);
  if (error.code === '22023') throw createError(error.message, 409);
  console.error('[application cancellation]', error.code);
  throw createError('Unable to complete the cancellation or short payment operation.', 500);
}

async function cancelApplication(req, res, next) {
  try {
    const input = z.object({ reason, action: z.enum(['cancel', 'request']) }).parse(req.body);
    const { data, error } = await supabaseAdmin.rpc('cancel_application', {
      p_application_no: applicationNumber.parse(req.params.app_no),
      p_actor: req.user.userId,
      p_reason: input.reason,
      p_expected_action: input.action,
    });
    checkDatabaseError(error);
    res.json({ success: true, data: { outcome: data } });
  } catch (error) { next(error); }
}

async function recordShortPayment(req, res, next) {
  try {
    const input = z.object({
      proof_revision: proofRevision,
      amount_received: z.string().regex(/^\d{1,10}(\.\d{1,2})?$/),
    }).parse(req.body);
    const { error } = await supabaseAdmin.rpc('record_short_payment', {
      p_transaction_id: z.uuid().parse(req.params.id),
      p_actor: req.user.userId,
      p_revision: input.proof_revision,
      p_amount: input.amount_received,
    });
    checkDatabaseError(error);
    res.json({ success: true });
  } catch (error) { next(error); }
}

async function listShortPayments(_req, res, next) {
  try {
    const { data, error } = await supabaseAdmin.from('application_short_payments').select(`
      application_no, transaction_id, proof_revision, amount_received, recorded_at,
      requested_at, requested_reason, applications!inner(
        businesses(business_name), assessments(total_amount)
      )
    `).is('resolved_at', null).order('requested_at', { ascending: true, nullsFirst: false }).order('recorded_at');
    checkDatabaseError(error);
    const items = data.map(({ applications, ...payment }) => ({
      ...payment,
      business_name: applications.businesses?.business_name,
      amount_due: (Array.isArray(applications.assessments) ? applications.assessments[0] : applications.assessments)?.total_amount,
    }));
    res.json({ success: true, data: items });
  } catch (error) { next(error); }
}

async function resolveShortPayment(req, res, next) {
  try {
    const input = z.object({
      transaction_id: z.uuid(), proof_revision: proofRevision, cancel: z.boolean(), note: reason,
    }).parse(req.body);
    const { error } = await supabaseAdmin.rpc('resolve_short_payment', {
      p_application_no: applicationNumber.parse(req.params.app_no),
      p_actor: req.user.userId,
      p_transaction_id: input.transaction_id,
      p_revision: input.proof_revision,
      p_cancel: input.cancel,
      p_note: input.note,
    });
    checkDatabaseError(error);
    res.json({ success: true });
  } catch (error) { next(error); }
}

module.exports = { cancelApplication, recordShortPayment, listShortPayments, resolveShortPayment };
