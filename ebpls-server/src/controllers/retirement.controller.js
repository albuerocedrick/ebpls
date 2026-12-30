// =================================================================
// File: src/controllers/retirement.controller.js
// Purpose: Business Retirement / Cessation Module handlers.
// Policy:  Retirement has its own state machine (retirement_status enum):
//          Pending → Assessed → Paid → Completed.
//          Payment reuses the existing OTC flow (POST /api/treasury/payments/otc).
//          Completion flips businesses.is_retired = TRUE.
// =================================================================

const { z } = require('zod');
const { supabaseAdmin } = require('../config/supabase');
const { logAction, AUDIT_ACTIONS } = require('../services/audit.service');
const { dispatchEmail, EMAIL_TRIGGERS } = require('../services/email.service');
const { createError } = require('../middlewares/error.middleware');
const { ERROR_CODES, ROLES, STATUSES } = require('../utils/constants');

// -----------------------------------------------------------------
// RETIREMENT STATUS CONSTANTS (mirrors retirement_status enum in DB)
// -----------------------------------------------------------------
const RETIREMENT_STATUS = Object.freeze({
  PENDING:   'Pending',
  ASSESSED:  'Assessed',
  PAID:      'Paid',
  COMPLETED: 'Completed',
});

const manilaDate = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Manila' });
const moneyAmount = z.number().min(0).max(9_999_999_999_999.99).multipleOf(0.01);
const submissionSchema = z.object({
  business_id: z.uuid(),
  reason: z.string().trim().min(1, 'Reason for retirement is required.'),
  cessation_date: z.iso.date().refine(date => date <= manilaDate.format(new Date()), 'Cessation date cannot be in the future.'),
  final_gross_sales: moneyAmount.default(0),
});
const assessmentSchema = z.object({
  line_items: z.array(z.object({ fee_type_id: z.number().int().positive(), amount: moneyAmount.positive() })).min(1),
});
const paymentSchema = z.object({
  or_number: z.string().trim().min(1, 'OR number is required.'),
  amount_tendered: moneyAmount.positive(),
  tendered_type: z.enum(['Cash', 'Manager Check']),
  check_number: z.string().trim().optional(),
  bank_name: z.string().trim().optional(),
});

function ensureRetirementUpdated(error, data) {
  if (error) throw error;
  if (!data) throw createError('This retirement request has changed. Refresh the queue and try again.', 409, ERROR_CODES.CONFLICT);
}

// -----------------------------------------------------------------
// HANDLERS
// -----------------------------------------------------------------

/**
 * POST /api/retirement/submit
 * Applicant submits a retirement request for one of their businesses.
 */
const submitRetirement = async (req, res, next) => {
  try {
    const { business_id, reason, cessation_date, final_gross_sales } = submissionSchema.parse(req.body);
    const { userId, taxpayerId } = req.user;
    if (!taxpayerId) throw createError('Taxpayer profile not found.', 403, ERROR_CODES.FORBIDDEN);

    // 2. Ownership check — business must belong to the applicant's taxpayer record
    const { data: business, error: bizErr } = await supabaseAdmin
      .from('businesses')
      .select('business_id, taxpayer_id, is_retired')
      .eq('business_id', business_id)
      .maybeSingle();

    if (bizErr) throw bizErr;
    if (!business) {
      throw createError('Business not found.', 404, ERROR_CODES.NOT_FOUND);
    }

    if (business.taxpayer_id !== taxpayerId) {
      throw createError('You do not own this business.', 403, ERROR_CODES.FORBIDDEN);
    }

    // 3. Guard: business must not already be retired
    if (business.is_retired) {
      throw createError('This business is already retired.', 409, ERROR_CODES.CONFLICT);
    }

    // 3b. Guard: business must have at least one 'Completed' permit application
    const { data: completedApp, error: compAppErr } = await supabaseAdmin
      .from('applications')
      .select('application_no')
      .eq('business_id', business_id)
      .eq('status', STATUSES.COMPLETED)
      .limit(1)
      .maybeSingle();

    if (compAppErr) throw compAppErr;
    if (!completedApp) {
      throw createError(
        'This business is not eligible for retirement as it has never been successfully registered/completed.',
        400,
        ERROR_CODES.VALIDATION_ERROR
      );
    }

    // 4. Guard: no active (non-Completed) retirement application for this business
    const { data: existing, error: existErr } = await supabaseAdmin
      .from('retirement_applications')
      .select('id, status')
      .eq('business_id', business_id)
      .neq('status', RETIREMENT_STATUS.COMPLETED)
      .limit(1);

    if (existErr) throw existErr;
    if (existing?.length) {
      throw createError(
        'An active retirement application already exists for this business.',
        409,
        ERROR_CODES.CONFLICT
      );
    }

    // 5. Insert retirement application
    const { data: retirement, error: insertErr } = await supabaseAdmin
      .from('retirement_applications')
      .insert({
        business_id,
        submitted_by: userId,
        reason,
        cessation_date,
        final_gross_sales,
        status: RETIREMENT_STATUS.PENDING,
      })
      .select()
      .single();

    if (insertErr) {
      if (insertErr.code === '23505') {
        throw createError('This business is retired or already has an active retirement request.', 409, ERROR_CODES.CONFLICT);
      }
      console.error('[retirement.controller] Insert failed:', insertErr.message);
      throw createError('Failed to submit retirement application.', 500, ERROR_CODES.INTERNAL_ERROR);
    }

    // 6. Audit
    await logAction({
      userId,
      action: AUDIT_ACTIONS.RETIREMENT_SUBMITTED,
      entityType: 'retirement_applications',
      entityId: retirement.id,
      newValue: { business_id, reason, cessation_date, final_gross_sales },
      ipAddress: req.ip || null,
    });

    return res.status(201).json({
      success: true,
      message: 'Retirement application submitted successfully.',
      data: retirement,
    });
  } catch (err) {
    next(err);
  }
};

/**
 * GET /api/retirement/my
 * Applicant views their own retirement applications.
 */
const getMyRetirements = async (req, res, next) => {
  try {
    const userId = req.user.userId;

    const { data, error } = await supabaseAdmin
      .from('retirement_applications')
      .select(`
        *,
        businesses ( business_name, trade_name )
      `)
      .eq('submitted_by', userId)
      .order('created_at', { ascending: false });

    if (error) throw error;

    return res.status(200).json({ success: true, data });
  } catch (err) {
    next(err);
  }
};

/**
 * GET /api/retirement/queue
 * BPLO Officer views pending retirement applications.
 */
const getRetirementQueue = async (req, res, next) => {
  try {
    const { status } = req.query;
    let query = supabaseAdmin
      .from('retirement_applications')
      .select(`
        *,
        businesses ( business_name, trade_name, address_line1, barangay )
      `)
      .order('created_at', { ascending: true });

    // Filter by status if provided, otherwise show all non-completed
    if (status) {
      query = query.eq('status', status);
    } else {
      query = query.neq('status', RETIREMENT_STATUS.COMPLETED);
    }

    if (req.user.roleName === ROLES.TREASURY_OFFICER || req.query.queue === 'treasury') {
      query = query.or('status.neq.Pending,acknowledged_at.not.is.null');
    }

    const { data, error } = await query;

    if (error) throw error;

    // Enrich with submitter info from taxpayers table
    if (data && data.length > 0) {
      const submitterIds = [...new Set(data.map((r) => r.submitted_by))];
      const { data: taxpayers } = await supabaseAdmin
        .from('taxpayers')
        .select('user_id, first_name, last_name')
        .in('user_id', submitterIds);

      const taxpayerMap = {};
      if (taxpayers) {
        taxpayers.forEach((tp) => {
          taxpayerMap[tp.user_id] = tp;
        });
      }

      // Attach submitter info to each retirement record
      data.forEach((item) => {
        item.submitter = taxpayerMap[item.submitted_by] || null;
      });
    }

    return res.status(200).json({ success: true, data });
  } catch (err) {
    next(err);
  }
};

/**
 * PUT /api/retirement/:id/acknowledge
 * BPLO Officer acknowledges and forwards to Treasury for assessment.
 */
const acknowledgeRetirement = async (req, res, next) => {
  try {
    const { id } = req.params;
    const userId = req.user.userId;

    // 1. Fetch current retirement
    const { data: retirement, error: fetchErr } = await supabaseAdmin
      .from('retirement_applications')
      .select('*')
      .eq('id', id)
      .single();

    if (fetchErr || !retirement) {
      throw createError('Retirement application not found.', 404, ERROR_CODES.NOT_FOUND);
    }

    // 2. Guard: must be Pending
    if (retirement.status !== RETIREMENT_STATUS.PENDING) {
      throw createError(
        `Cannot acknowledge. Current status is "${retirement.status}".`,
        409,
        ERROR_CODES.CONFLICT
      );
    }

    // 3. Update
    const { data: updated, error: updateErr } = await supabaseAdmin
      .from('retirement_applications')
      .update({
        acknowledged_by: userId,
        acknowledged_at: new Date().toISOString(),
      })
      .eq('id', id)
      .eq('status', RETIREMENT_STATUS.PENDING)
      .is('acknowledged_at', null)
      .select()
      .maybeSingle();

    ensureRetirementUpdated(updateErr, updated);

    // 4. Audit
    await logAction({
      userId,
      action: AUDIT_ACTIONS.APPLICATION_STATUS_UPDATED,
      entityType: 'retirement_applications',
      entityId: id,
      oldValue: { status: retirement.status },
      newValue: { acknowledged_by: userId },
      ipAddress: req.ip || null,
    });

    return res.status(200).json({
      success: true,
      message: 'Retirement acknowledged and forwarded to Treasury for assessment.',
      data: updated,
    });
  } catch (err) {
    next(err);
  }
};

/**
 * PUT /api/retirement/:id/assess
 * Treasury Officer creates the final tax assessment for the retirement.
 * Retirement uses its own amount due because assessments require a permit application number.
 */
const assessRetirement = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { line_items } = assessmentSchema.parse(req.body);
    const userId = req.user.userId;

    // 1. Fetch retirement
    const { data: retirement, error: fetchErr } = await supabaseAdmin
      .from('retirement_applications')
      .select('*')
      .eq('id', id)
      .single();

    if (fetchErr || !retirement) {
      throw createError('Retirement application not found.', 404, ERROR_CODES.NOT_FOUND);
    }

    // 2. Guard: Treasury processes requests BPLO has forwarded.
    if (retirement.status !== RETIREMENT_STATUS.PENDING) {
      throw createError(
        `Cannot assess. Current status is "${retirement.status}".`,
        409,
        ERROR_CODES.CONFLICT
      );
    }

    if (!retirement.acknowledged_at) {
      throw createError('BPLO must acknowledge this request before Treasury assesses it.', 409, ERROR_CODES.CONFLICT);
    }

    const totalCents = line_items.reduce((sum, item) => sum + Math.round(item.amount * 100), 0);
    const totalAmount = moneyAmount.parse(totalCents / 100);

    // Store line items in the audit log and keep the applicant's gross sales declaration.
    const { data: updated, error: updateErr } = await supabaseAdmin
      .from('retirement_applications')
      .update({
        status: RETIREMENT_STATUS.ASSESSED,
        assessed_amount: totalAmount,
      })
      .eq('id', id)
      .eq('status', RETIREMENT_STATUS.PENDING)
      .not('acknowledged_at', 'is', null)
      .select()
      .maybeSingle();

    ensureRetirementUpdated(updateErr, updated);

    // 5. Audit (includes line_items for record-keeping)
    await logAction({
      userId,
      action: AUDIT_ACTIONS.RETIREMENT_ASSESSED,
      entityType: 'retirement_applications',
      entityId: id,
      oldValue: { status: RETIREMENT_STATUS.PENDING, final_gross_sales: retirement.final_gross_sales },
      newValue: { status: RETIREMENT_STATUS.ASSESSED, total_amount: totalAmount, line_items },
      ipAddress: req.ip || null,
    });

    return res.status(200).json({
      success: true,
      message: 'Retirement assessed. Applicant can now pay via OTC.',
      data: {
        retirement: updated,
        assessment: {
          total_amount: totalAmount,
          line_items,
        },
      },
    });
  } catch (err) {
    next(err);
  }
};

/**
 * PUT /api/retirement/:id/record-payment
 * Treasury Officer records OTC payment for a retirement.
 * NOTE: Since the assessments table requires application_no (NOT NULL FK),
 * retirement payments are tracked directly on the retirement record.
 * The OR number and payment details are stored in the audit log.
 */
const recordRetirementPayment = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { or_number, amount_tendered, tendered_type, check_number, bank_name } = paymentSchema.parse(req.body);
    const userId = req.user.userId;

    if (tendered_type === 'Manager Check' && (!check_number || !bank_name)) {
      throw createError('Check number and Bank name are required for Manager Check.', 400, ERROR_CODES.VALIDATION_ERROR);
    }

    // 2. Fetch retirement
    const { data: retirement, error: fetchErr } = await supabaseAdmin
      .from('retirement_applications')
      .select('*')
      .eq('id', id)
      .single();

    if (fetchErr || !retirement) {
      throw createError('Retirement application not found.', 404, ERROR_CODES.NOT_FOUND);
    }

    // 3. Guard: must be Assessed
    if (retirement.status !== RETIREMENT_STATUS.ASSESSED) {
      throw createError(
        `Cannot record payment. Current status is "${retirement.status}".`,
        409,
        ERROR_CODES.CONFLICT
      );
    }

    // Assessments saved before migration 066 stored the amount due in final_gross_sales.
    const totalAmount = Number(retirement.assessed_amount ?? retirement.final_gross_sales);

    if (Number(amount_tendered) < totalAmount) {
      throw createError('Tendered amount is less than the total amount due.', 400, ERROR_CODES.VALIDATION_ERROR);
    }

    const changeAmount = (Math.round(amount_tendered * 100) - Math.round(totalAmount * 100)) / 100;

    // 4. Transition retirement to Paid
    const { data: updated, error: updateErr } = await supabaseAdmin
      .from('retirement_applications')
      .update({ status: RETIREMENT_STATUS.PAID })
      .eq('id', id)
      .eq('status', RETIREMENT_STATUS.ASSESSED)
      .select()
      .maybeSingle();

    ensureRetirementUpdated(updateErr, updated);

    // 5. Audit — store full payment details in the audit log
    await logAction({
      userId,
      action: AUDIT_ACTIONS.PAYMENT_RECORDED,
      entityType: 'retirement_applications',
      entityId: id,
      newValue: {
        or_number,
        amount_due: totalAmount,
        amount_tendered: Number(amount_tendered),
        change_amount: changeAmount,
        tendered_type,
        check_number: check_number || null,
        bank_name: bank_name || null,
        paid_at: new Date().toISOString(),
      },
      ipAddress: req.ip || null,
    });

    return res.status(200).json({
      success: true,
      message: 'Payment recorded. Retirement can now be completed.',
      data: {
        retirement: updated,
        payment: {
          or_number,
          amount_due: totalAmount,
          amount_tendered: Number(amount_tendered),
          change_amount: changeAmount,
          tendered_type,
        },
      },
    });
  } catch (err) {
    next(err);
  }
};

/**
 * PUT /api/retirement/:id/complete
 * BPLO or Treasury Officer finalizes the retirement.
 * Sets businesses.is_retired = true.
 */
const completeRetirement = async (req, res, next) => {
  try {
    const { id } = req.params;
    const userId = req.user.userId;

    // 1. Fetch retirement
    const { data: retirement, error: fetchErr } = await supabaseAdmin
      .from('retirement_applications')
      .select('*')
      .eq('id', id)
      .single();

    if (fetchErr || !retirement) {
      throw createError('Retirement application not found.', 404, ERROR_CODES.NOT_FOUND);
    }

    // 2. Guard: must be Paid
    if (retirement.status !== RETIREMENT_STATUS.PAID) {
      throw createError(
        `Cannot complete. Current status is "${retirement.status}". Payment must be recorded first.`,
        409,
        ERROR_CODES.CONFLICT
      );
    }

    // The database marks the business retired within the same update.
    const { data: updated, error: updateErr } = await supabaseAdmin.rpc('complete_business_retirement', {
      p_id: id,
      p_officer_id: userId,
    });
    if (updateErr?.code === '40001') throw createError(updateErr.message, 409, ERROR_CODES.CONFLICT);
    ensureRetirementUpdated(updateErr, updated);

    // 5. Audit
    await logAction({
      userId,
      action: AUDIT_ACTIONS.RETIREMENT_COMPLETED,
      entityType: 'retirement_applications',
      entityId: id,
      oldValue: { status: RETIREMENT_STATUS.PAID },
      newValue: { status: RETIREMENT_STATUS.COMPLETED, is_retired: true },
      ipAddress: req.ip || null,
    });

    // Return response immediately — email is fire-and-forget below.
    res.status(200).json({
      success: true,
      message: 'Business retirement completed. The business is now officially retired.',
      data: updated,
    });

    // Phase 9: Wire RETIREMENT_COMPLETE email trigger.
    // Resolve the applicant via businesses → taxpayers → users join using business_id.
    const { data: retirementBiz } = await supabaseAdmin
      .from('businesses')
      .select('business_name, taxpayers ( first_name, last_name, users ( email ) )')
      .eq('business_id', retirement.business_id)
      .single();

    const retireeTaxpayer = retirementBiz?.taxpayers;
    const retireeUser     = retireeTaxpayer?.users;

    if (retireeTaxpayer && retireeUser?.email) {
      dispatchEmail({
        triggerEvent:   EMAIL_TRIGGERS.RETIREMENT_COMPLETE,
        recipientEmail: retireeUser.email,
        applicationNo:  null, // Retirement has no application_no
        payload: {
          name:         `${retireeTaxpayer.first_name} ${retireeTaxpayer.last_name}`,
          businessName: retirementBiz?.business_name || 'your business',
          retirementId: id,
          cessationDate: retirement.cessation_date ? new Date(retirement.cessation_date).toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' }) : 'N/A',
          completedAt:  updated.completed_at,
        },
      });
    }
  } catch (err) {
    next(err);
  }
};

/**
 * GET /api/retirement/my-businesses
 * Returns the applicant's active (non-retired) businesses for the retirement form dropdown.
 */
const getMyBusinesses = async (req, res, next) => {
  try {
    const { taxpayerId } = req.user;
    if (!taxpayerId) throw createError('Taxpayer profile not found.', 403, ERROR_CODES.FORBIDDEN);

    const { data, error } = await supabaseAdmin
      .from('businesses')
      .select('business_id, business_name, trade_name, address_line1, barangay, applications!inner(), retirement_applications()')
      .eq('taxpayer_id', taxpayerId)
      .eq('is_retired', false)
      .eq('applications.status', STATUSES.COMPLETED)
      .neq('retirement_applications.status', RETIREMENT_STATUS.COMPLETED)
      .is('retirement_applications', null)
      .order('business_name', { ascending: true })
      .order('business_id', { ascending: true });

    if (error) throw error;
    return res.json({ success: true, data: data || [] });
  } catch (err) {
    next(err);
  }
};

/**
 * GET /api/retirement/:id
 * Get a single retirement application detail.
 */
const getRetirementDetail = async (req, res, next) => {
  try {
    const { id } = req.params;

    const query = supabaseAdmin
      .from('retirement_applications')
      .select(`
        *,
        businesses ( business_name, trade_name, address_line1, barangay )
      `)
      .eq('id', id);
    if (req.user.roleName === ROLES.APPLICANT) query.eq('submitted_by', req.user.userId);
    const { data, error } = await query.single();

    if (error || !data) {
      throw createError('Retirement application not found.', 404, ERROR_CODES.NOT_FOUND);
    }

    // Enrich with submitter info
    if (data.submitted_by) {
      const { data: taxpayer } = await supabaseAdmin
        .from('taxpayers')
        .select('first_name, last_name')
        .eq('user_id', data.submitted_by)
        .single();
      data.submitter = taxpayer || null;
    }

    return res.status(200).json({ success: true, data });
  } catch (err) {
    next(err);
  }
};

module.exports = {
  submitRetirement,
  getMyRetirements,
  getMyBusinesses,
  getRetirementQueue,
  acknowledgeRetirement,
  assessRetirement,
  recordRetirementPayment,
  completeRetirement,
  getRetirementDetail,
};
