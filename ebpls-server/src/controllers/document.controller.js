// =================================================================
// File: src/controllers/document.controller.js
// Purpose: PDF document generation endpoints for Phase 8.
//          Generates and streams Business Permit, E-Resibo, TOP,
//          and Barangay Clearance PDFs.
// Policy:  PDFs are generated on-demand (not stored). Each request
//          fetches fresh data and renders a new PDF.
// =================================================================

const { supabaseAdmin } = require('../config/supabase');
const { logAction, AUDIT_ACTIONS } = require('../services/audit.service');
const pdfService = require('../services/pdf.service');
const { generatePresignedDownloadUrl } = require('../services/storage.service');
const { createError } = require('../middlewares/error.middleware');
const { ERROR_CODES, ROLES, STATUSES } = require('../utils/constants');

// -----------------------------------------------------------------
// HELPERS
// -----------------------------------------------------------------

const { issueBusinessPermit } = require('../services/permit.service');

// -----------------------------------------------------------------
// HANDLERS
// -----------------------------------------------------------------

async function getApplicationDocumentPreview(req, res, next) {
  try {
    const { taxpayerId } = req.user;
    const { filePath } = req.body || {};
    if (typeof filePath !== 'string' || filePath.length > 500) {
      throw createError('Provide a valid uploaded file.', 400, ERROR_CODES.VALIDATION_ERROR);
    }
    const [owner, name, ...extra] = filePath.split('/');
    if (!taxpayerId || owner !== taxpayerId || extra.length || !name
      || !/^[a-z0-9_.-]+\.(pdf|jpe?g|png)$/i.test(name) || name.includes('..')) {
      throw createError('You do not have access to this file.', 403, ERROR_CODES.FORBIDDEN);
    }
    const url = await generatePresignedDownloadUrl(filePath, 300);
    res.setHeader('Cache-Control', 'no-store');
    return res.json({ success: true, data: { url } });
  } catch (error) { return next(error); }
}

async function getApplicationFormPDF(req, res, next) {
  try {
    const { app_no } = req.params;
    let buffer;
    if (!app_no) {
      const { data } = await supabaseAdmin.storage.from('document-templates').download('application-form.pdf');
      if (data) {
        const uploaded = Buffer.from(await data.arrayBuffer());
        if (uploaded.subarray(0, 5).toString('ascii') === '%PDF-') buffer = uploaded;
      }
      if (!buffer) buffer = await pdfService.generateApplicationFormPDF();
    } else {
      let query = supabaseAdmin.from('applications').select(`
        application_no, application_types(name),
        businesses!inner(
          business_name,trade_name,bin,organization_types(name),dti_sec_cda_reg_no,address_line1,barangay,city,province,
          tenancy_type,monthly_rental,lessor_name,lessor_address,lessor_contact,lessor_email,
          applicant_gender,male_employees,female_employees,lgu_male_employees,lgu_female_employees,
          taxpayers(first_name,middle_name,last_name,suffix,tin_no,contact_no,users(email))
        ),
        application_activities(psic_code,capitalization,gross_sales_prev_year,
          business_activities(name,psic_code),business_branches(branch_name))
      `).eq('application_no', app_no);
      if (req.user.roleName === ROLES.APPLICANT) {
        if (!req.user.taxpayerId) throw createError('Application not found.', 404);
        query = query.eq('businesses.taxpayer_id', req.user.taxpayerId);
      }
      const { data, error } = await query.maybeSingle();
      if (error) throw createError('Unable to load the application form.', 500);
      if (!data) throw createError('Application not found.', 404);
      buffer = await pdfService.generateApplicationFormPDF(data);
    }
    return res.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': 'attachment; filename="Liliw_Business_Permit_Application_Form.pdf"',
      'Cache-Control': 'private, no-store',
    }).send(buffer);
  } catch (error) { next(error); }
}

/**
 * GET /api/documents/permit/:app_no
 * Generates and returns the Business Permit PDF.
 */
const getPermitPDF = async (req, res, next) => {
  try {
    const { app_no } = req.params;
    const userId = req.user.userId;

    // 1. Fetch application with business and owner data
    const { data: app, error: appErr } = await supabaseAdmin
      .from('applications')
      .select(`
        application_no, status,
        businesses (
          taxpayer_id,
          business_name, trade_name, address_line1, barangay, city, province,
          taxpayers ( first_name, middle_name, last_name )
        )
      `)
      .eq('application_no', app_no)
      .single();

    if (appErr || !app) {
      throw createError('Application not found.', 404, ERROR_CODES.NOT_FOUND);
    }

    if (req.user.roleName === ROLES.APPLICANT && app.businesses?.taxpayer_id !== req.user.taxpayerId) {
      throw createError('You do not own this application.', 403);
    }

    // Guard: must be Paid or Completed
    if (![STATUSES.PAID, STATUSES.COMPLETED].includes(app.status)) {
      throw createError('Permit is not yet available. Application must be paid first.', 403, ERROR_CODES.FORBIDDEN);
    }

    // 2. Get or create permit record
    const permit = await issueBusinessPermit(app_no, userId);

    // 3. Fetch activities
    const { data: activities } = await supabaseAdmin
      .from('application_activities')
      .select('business_activities ( name )')
      .eq('application_no', app_no);

    const activityNames = activities?.map((a) => a.business_activities?.name).filter(Boolean) || [];

    // 4. Build owner name
    const tp = app.businesses?.taxpayers;
    const ownerName = tp
      ? `${tp.first_name} ${tp.middle_name ? tp.middle_name + ' ' : ''}${tp.last_name}`
      : 'Business Owner';

    // 5. Build address
    const biz = app.businesses;
    const address = biz
      ? `${biz.address_line1 || ''}, ${biz.barangay || ''}, ${biz.city || 'Liliw'}, ${biz.province || 'Laguna'}`
      : 'Liliw, Laguna';

    // 6. Generate PDF
    const pdfBuffer = await pdfService.generatePermitPDF({
      permitNo: permit.permit_no,
      applicationNo: app_no,
      businessName: biz?.business_name || 'Business',
      tradeName: biz?.trade_name,
      ownerName,
      address,
      activities: activityNames,
      issuedAt: permit.issued_at,
      expiresAt: permit.expires_at,
      layoutVersion: permit.layout_version ?? 1,
      issuedBy: 'Hon. Municipal Mayor',
    }, { useUploadedTemplate: true });

    // 7. Audit
    await logAction({
      userId,
      action: AUDIT_ACTIONS.PERMIT_GENERATED,
      entityType: 'permits',
      entityId: permit.id,
      newValue: { permit_no: permit.permit_no, application_no: app_no },
      ipAddress: req.ip || null,
    });

    // 8. Send PDF
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="Permit_${app_no}.pdf"`);
    return res.send(pdfBuffer);
  } catch (err) {
    next(err);
  }
};

/**
 * GET /api/documents/eresibo/:app_no
 * Generates and returns the E-Resibo (Official Receipt) PDF.
 */
const getEResiboPDF = async (req, res, next) => {
  try {
    const { app_no } = req.params;
    const userId = req.user.userId;

    // 1. Fetch application + business + owner
    const { data: app, error: appErr } = await supabaseAdmin
      .from('applications')
      .select(`
        application_no, status,
        businesses (
          taxpayer_id,
          business_name,
          taxpayers ( first_name, middle_name, last_name )
        )
      `)
      .eq('application_no', app_no)
      .single();

    if (appErr || !app) {
      throw createError('Application not found.', 404, ERROR_CODES.NOT_FOUND);
    }

    if (req.user.roleName === ROLES.APPLICANT && app.businesses?.taxpayer_id !== req.user.taxpayerId) {
      throw createError('You do not own this application.', 403);
    }

    if (![STATUSES.PAID, STATUSES.COMPLETED].includes(app.status)) {
      throw createError('Receipt not available. Payment has not been recorded.', 403, ERROR_CODES.FORBIDDEN);
    }

    // 2. Fetch assessment + line items
    const { data: assessment } = await supabaseAdmin
      .from('assessments')
      .select(`
        id, total_amount, penalty_amount, penalty_reason, created_at,
        assessment_line_items ( fee_type_id, amount, fee_types ( name ) )
      `)
      .eq('application_no', app_no)
      .single();

    // 3. Fetch transaction
    const { data: transaction } = await supabaseAdmin
      .from('transactions')
      .select('*, users:cashier_id ( email )')
      .eq('assessment_id', assessment?.id)
      .single();

    if (!transaction || (transaction.proof_file_path && transaction.verification_status !== 'Verified')) {
      throw createError('Receipt is only available for a confirmed payment.', 403);
    }

    // Build data
    const tp = app.businesses?.taxpayers;
    const ownerName = tp
      ? `${tp.first_name} ${tp.middle_name ? tp.middle_name + ' ' : ''}${tp.last_name}`
      : 'Business Owner';

    const lineItems = assessment?.assessment_line_items?.map((item) => ({
      name: item.fee_types?.name || `Fee #${item.fee_type_id}`,
      amount: item.amount,
    })) || [];

    // 4. Generate PDF
    const pdfBuffer = await pdfService.generateEResiboPDF({
      orNumber: transaction?.or_number || transaction?.payment_reference_no || 'N/A',
      businessName: app.businesses?.business_name || 'Business',
      ownerName,
      applicationNo: app_no,
      paidAt: transaction?.paid_at,
      lineItems,
      penaltyAmount: Number(assessment?.penalty_amount || 0),
      penaltyReason: assessment?.penalty_reason || null,
      totalAmount: assessment?.total_amount || 0,
      tenderedType: transaction?.tendered_type || 'Cash',
      amountTendered: transaction?.amount_tendered || 0,
      changeAmount: transaction?.change_amount || 0,
      cashierName: transaction?.users?.email || 'Treasury Officer',
    }, { useUploadedTemplate: true });

    // 5. Audit
    await logAction({
      userId,
      action: AUDIT_ACTIONS.ERESIBO_GENERATED,
      entityType: 'transactions',
      entityId: transaction?.transaction_id || app_no,
      newValue: { or_number: transaction?.or_number, application_no: app_no },
      ipAddress: req.ip || null,
    });

    // 6. Send PDF
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="EResibo_${app_no}.pdf"`);
    return res.send(pdfBuffer);
  } catch (err) {
    next(err);
  }
};

/**
 * GET /api/documents/top/:app_no
 * Generates and returns the Tax Order of Payment (TOP) PDF.
 */
const getTOPPDF = async (req, res, next) => {
  try {
    const { app_no } = req.params;
    const userId = req.user.userId;

    // 1. Fetch application + business + owner
    const { data: app, error: appErr } = await supabaseAdmin
      .from('applications')
      .select(`
        application_no, status,
        businesses (
          business_name,
          taxpayers ( first_name, middle_name, last_name )
        )
      `)
      .eq('application_no', app_no)
      .single();

    if (appErr || !app) {
      throw createError('Application not found.', 404, ERROR_CODES.NOT_FOUND);
    }

    // TOP is available once assessed
    const validStatuses = [STATUSES.ASSESSED, STATUSES.FOR_PAYMENT, STATUSES.PAYMENT_PROCESSING, STATUSES.PAID, STATUSES.COMPLETED];
    if (!validStatuses.includes(app.status)) {
      throw createError('TOP not available. Assessment has not been completed.', 403, ERROR_CODES.FORBIDDEN);
    }

    // 2. Fetch the saved assessment, including the calculation used on the bill.
    const { data: assessment } = await supabaseAdmin
      .from('assessments')
      .select(`
        id, total_amount, penalty_amount, penalty_reason, created_at, calculation_context,
        users!assessments_assessed_by_fkey(email),
        assessment_line_items ( fee_type_id, amount, computation, fee_types ( name ) )
      `)
      .eq('application_no', app_no)
      .single();

    if (!assessment) {
      throw createError('Assessment not found for this application.', 404, ERROR_CODES.NOT_FOUND);
    }

    // Build data
    const tp = app.businesses?.taxpayers;
    const ownerName = tp
      ? `${tp.first_name} ${tp.middle_name ? tp.middle_name + ' ' : ''}${tp.last_name}`
      : 'Business Owner';

    const lineItems = assessment.assessment_line_items?.map((item) => ({
      name: item.fee_types?.name || `Fee #${item.fee_type_id}`,
      amount: item.amount,
      computation: item.computation,
    })) || [];

    // 3. Generate PDF
    const pdfBuffer = await pdfService.generateTOPPDF({
      applicationNo: app_no,
      businessName: app.businesses?.business_name || 'Business',
      ownerName,
      assessedAt: assessment.created_at,
      lineItems,
      apartmentClearances: assessment.calculation_context?.apartment_clearances,
      penaltyAmount: Number(assessment.penalty_amount || 0),
      penaltyReason: assessment.penalty_reason || null,
      assessorName: assessment.users?.email || 'Municipal Treasury',
      totalAmount: assessment.total_amount,
    }, { useUploadedTemplate: true });

    // 4. Audit
    await logAction({
      userId,
      action: AUDIT_ACTIONS.TOP_GENERATED,
      entityType: 'assessments',
      entityId: assessment.id,
      newValue: { application_no: app_no, total_amount: assessment.total_amount },
      ipAddress: req.ip || null,
    });

    // 5. Send PDF
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="TOP_${app_no}.pdf"`);
    return res.send(pdfBuffer);
  } catch (err) {
    next(err);
  }
};

/**
 * GET /api/documents/barangay-clearance/:id
 * Generates and returns the Barangay Clearance PDF.
 */
const getBarangayClearancePDF = async (req, res, next) => {
  try {
    const { id } = req.params;
    const userId = req.user.userId;

    // 1. Fetch clearance with application and business data
    const { data: clearance, error: clrErr } = await supabaseAdmin
      .from('barangay_clearances')
      .select(`
        *,
        applications (
          application_no,
          businesses (
            taxpayer_id, business_name, address_line1, barangay, city,
            taxpayers ( first_name, middle_name, last_name )
          )
        )
      `)
      .eq('id', id)
      .single();

    if (clrErr || !clearance) {
      throw createError('Barangay clearance not found.', 404, ERROR_CODES.NOT_FOUND);
    }

    if (req.user.roleName === ROLES.APPLICANT &&
        (!req.user.taxpayerId || clearance.applications?.businesses?.taxpayer_id !== req.user.taxpayerId)) {
      throw createError('You do not own this application.', 403, ERROR_CODES.FORBIDDEN);
    }

    if (clearance.status !== 'Issued') {
      throw createError('Clearance has not been issued yet.', 403, ERROR_CODES.FORBIDDEN);
    }

    // Build data
    const biz = clearance.applications?.businesses;
    const tp = biz?.taxpayers;
    const ownerName = tp
      ? `${tp.first_name} ${tp.middle_name ? tp.middle_name + ' ' : ''}${tp.last_name}`
      : 'Business Owner';

    // 2. Generate PDF
    const pdfBuffer = await pdfService.generateBarangayClearancePDF({
      clearanceId: id,
      clearanceNo: clearance.clearance_no,
      applicationNo: clearance.application_no,
      businessName: biz?.business_name || 'Business',
      ownerName,
      barangay: biz?.barangay || 'Poblacion',
      address: `${biz?.address_line1 || ''}, ${biz?.barangay || ''}, ${biz?.city || 'Liliw'}, Laguna`,
      issuedAt: clearance.issued_at,
      expiresAt: clearance.expires_at,
      processedBy: 'Punong Barangay',
    }, { useUploadedTemplate: true });

    // 3. Audit
    await logAction({
      userId,
      action: AUDIT_ACTIONS.CLEARANCE_ISSUED,
      entityType: 'barangay_clearances',
      entityId: id,
      newValue: { generated_pdf: true },
      ipAddress: req.ip || null,
    });

    // 4. Send PDF
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="BarangayClearance_${id}.pdf"`);
    return res.send(pdfBuffer);
  } catch (err) {
    next(err);
  }
};

module.exports = {
  getPermitPDF,
  getEResiboPDF,
  getTOPPDF,
  getBarangayClearancePDF,
  getApplicationFormPDF,
  getApplicationDocumentPreview,
};
