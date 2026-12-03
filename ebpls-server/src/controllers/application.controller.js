// =================================================================
// File: src/controllers/application.controller.js
// Purpose: HTTP request handling for the Applicant Module (UAF Wizard).
// Policy:  Distrust All Client Data. Parse everything through Zod.
//          Extract user context strictly from req.user (Auth Middleware).
// =================================================================

const applicationService = require('../services/application.service');
const requirementService = require('../services/requirement.service');
const storageService     = require('../services/storage.service');
const validators         = require('../utils/validators');
const { createError }    = require('../middlewares/error.middleware');
const { ERROR_CODES, ROLES, STATUSES } = require('../utils/constants');
const { dispatchEmail, EMAIL_TRIGGERS } = require('../services/email.service');

// -----------------------------------------------------------------
// 1. DRAFT ENDPOINTS
// -----------------------------------------------------------------

/**
 * GET /api/applications/drafts
 * Retrieves the active draft for the authenticated user.
 */
const getDraft = async (req, res, next) => {
  try {
    const taxpayerId = req.user.taxpayerId;
    const draft = await applicationService.getDraft(taxpayerId);

    // FIX: Instead of throwing a 404 error, return 200 with null data.
    // This prevents the browser console from showing ugly red fetch errors.
    return res.status(200).json({
      success: true,
      data: draft || null,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * POST /api/applications/drafts
 * Saves or updates the active draft for the authenticated user.
 */
const saveDraft = async (req, res, next) => {
  try {
    const taxpayerId = req.user.taxpayerId;

    if (!taxpayerId) {
      throw createError('Taxpayer profile not found. Only registered applicants can save drafts.', 403, ERROR_CODES.FORBIDDEN);
    }

    // Validate body via Zod
    const validatedData = validators.DraftPayloadSchema.parse(req.body);

    await applicationService.upsertDraft(
      taxpayerId,
      validatedData.current_step,
      validatedData.form_data
    );

    return res.status(200).json({
      success: true,
      message: 'Draft saved successfully.',
    });
  } catch (error) {
    next(error);
  }
};

/**
 * DELETE /api/applications/drafts
 * Discards the active draft for the authenticated user.
 */
const deleteDraft = async (req, res, next) => {
  try {
    const taxpayerId = req.user.taxpayerId;

    if (!taxpayerId) {
      throw createError('Taxpayer profile not found.', 403, ERROR_CODES.FORBIDDEN);
    }

    await applicationService.deleteDraft(taxpayerId);

    return res.status(200).json({
      success: true,
      message: 'Draft discarded successfully.',
    });
  } catch (error) {
    next(error);
  }
};

// -----------------------------------------------------------------
// 2. SUBMISSION ENDPOINTS
// -----------------------------------------------------------------

/**
 * POST /api/applications/uaf
 * Finalizes the Unified Application Form and transitions to Pending.
 */
const submitUAF = async (req, res, next) => {
  try {
    const taxpayerId = req.user.taxpayerId;

    // Strict validation of the decomposed payload
    const validatedData = validators.UAFSubmissionPayloadSchema.parse(req.body);
    if (validatedData.type_id === 2 && !validatedData.application_no) {
      throw createError('Start annual renewal from Approved Businesses on the applicant dashboard.', 400);
    }

    // Validate requirements, then commit the complete submission atomically.
    const applicationNo = await applicationService.submitApplication(taxpayerId, validatedData);

    // Return the response immediately — email is non-blocking (fire-and-forget below)
    res.status(201).json({
      success: true,
      message: 'Application submitted successfully.',
      data: {
        application_no: applicationNo,
      },
    });

    // Phase 9: Wire APPLICATION_SUBMITTED email trigger (fire-and-forget, after response)
    // Fetch the applicant's name for the email greeting — taxpayerId is already on req.user.
    // ASSUMPTION: taxpayer row always exists at this point (created during registration).
    const { supabaseAdmin } = require('../config/supabase');
    const { data: taxpayer } = await supabaseAdmin
      .from('taxpayers')
      .select('first_name, last_name')
      .eq('taxpayer_id', taxpayerId)
      .single();

    const fullName = taxpayer
      ? `${taxpayer.first_name} ${taxpayer.last_name}`
      : 'Applicant';

    dispatchEmail({
      triggerEvent:   EMAIL_TRIGGERS.APPLICATION_SUBMITTED,
      recipientEmail: req.user.email,
      applicationNo,
      payload: {
        name:           fullName,
        applicationNo,
        businessName:   validatedData.business_name,
      },
    });

  } catch (error) {
    next(error);
  }
};

// -----------------------------------------------------------------
// 3. UTILITY ENDPOINTS
// -----------------------------------------------------------------

/**
 * POST /api/applications/upload
 * Returns a 15-minute pre-signed URL to securely upload documents.
 */
const requestUploadUrl = async (req, res, next) => {
  try {
    const taxpayerId = req.user.taxpayerId;

    // Validate filename and strictly allow only PDF, JPEG, PNG
    const validatedData = validators.UploadRequestPayloadSchema.parse(req.body);

    const { signedUrl, path } = await storageService.generatePresignedUploadUrl(
      taxpayerId,
      validatedData.fileName
    );

    return res.status(200).json({
      success: true,
      data: {
        uploadUrl: signedUrl,
        filePath: path, // Client saves this path to include in the DB payload later
      },
    });
  } catch (error) {
    next(error);
  }
};

const cancellableStatuses = new Set([
  STATUSES.PENDING, STATUSES.UNDER_REVIEW, STATUSES.RETURNED, STATUSES.VERIFIED,
  STATUSES.FOR_ASSESSMENT, STATUSES.ASSESSED, STATUSES.FOR_PAYMENT,
]);

/**
 * GET /api/applications/:app_no/status
 * Polls the current state machine status of a specific application.
 */
const getStatus = async (req, res, next) => {
  try {
    const taxpayerId = req.user.taxpayerId;
    const { app_no } = req.params;

    const { supabaseAdmin } = require('../config/supabase');
    
    // FIX: Added return_remarks and business_name to the select query
    // so the frontend StatusTracker can display them.
    const { data, error } = await supabaseAdmin
      .from('applications')
      .select(`
        status,
        updated_at,
        public_tracking_code,
        return_remarks,
        cancelled_at,
        cancellation_reason,
        application_short_payments (amount_received, requested_at, requested_reason, resolved_at, resolution_note),
        application_types (name),
        permits (id),
        businesses!inner (
          business_id,
          taxpayer_id,
          business_name,
          bin
        ),
        assessments (
          id,
          total_amount,
        penalty_amount,
        penalty_reason,
          transactions (verification_status, or_number, paid_at, rejection_reason, tendered_type)
        )
      `)
      .eq('application_no', app_no)
      .eq('businesses.taxpayer_id', taxpayerId)
      .single();

    if (error || !data) {
      throw createError('Application not found.', 404, ERROR_CODES.NOT_FOUND);
    }

    const assessment = Array.isArray(data.assessments) ? data.assessments[0] : data.assessments;
    const transactions = [assessment?.transactions].flat().filter(Boolean);
    const shortPayments = [data.application_short_payments].flat().filter(Boolean);
    const shortPayment = shortPayments.find(payment => !payment.resolved_at);
    const resolvedShortPayment = shortPayments
      .filter(payment => payment.resolved_at)
      .sort((a, b) => new Date(b.resolved_at) - new Date(a.resolved_at))[0];
    const paymentBlocksCancellation = transactions.some(transaction => transaction.or_number || transaction.paid_at ||
      ['Verified', 'Pending'].includes(transaction.verification_status));
    const permitIssued = [data.permits].flat().some(Boolean);
    const cancellationAction = cancellableStatuses.has(data.status) && !permitIssued && !paymentBlocksCancellation && !shortPayment?.requested_at
      ? (shortPayment ? 'request' : 'cancel') : null;

    res.set('Cache-Control', 'no-store');
    return res.status(200).json({
      success: true,
      data: {
        application_no: app_no,
        type: data.application_types?.name,
        status: data.status,
        last_updated: data.updated_at,
        public_tracking_code: data.status === STATUSES.DRAFT ? null : data.public_tracking_code,
        return_remarks: data.return_remarks,
        cancellation: {
          action: cancellationAction,
          cancelled_at: data.cancelled_at,
          reason: data.cancellation_reason,
          requested_at: shortPayment?.requested_at ?? null,
          amount_received: shortPayment?.amount_received ?? null,
          resolution_note: data.cancelled_at ? (resolvedShortPayment?.resolution_note ?? null) : null,
        },
        businesses: {
          business_id: data.businesses.business_id,
          business_name: data.businesses.business_name,
          bin: data.businesses.bin
        },
        assessments: data.assessments
      },
    });
  } catch (error) {
    next(error);
  }
};

/**
 * GET /api/applications/list
 * Retrieves all applications owned by the authenticated taxpayer.
 * Used by the Applicant Dashboard.
 */
const getApplicationsList = async (req, res, next) => {
  try {
    const taxpayerId = req.user.taxpayerId;
    const { supabaseAdmin } = require('../config/supabase');

    const { data, error } = await supabaseAdmin
      .from('applications')
      .select(`
        application_no,
        status,
        submitted_at,
        businesses!inner (
          business_name,
          taxpayer_id
        )
      `)
        .eq('businesses.taxpayer_id', taxpayerId)
      .order('created_at', { ascending: false });

    if (error) {
      throw createError('Failed to retrieve applications.', 500, ERROR_CODES.INTERNAL_ERROR);
    }

    return res.status(200).json({
      success: true,
      data: data,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * GET /api/applications/:app_no/edit
 * Returns the full application data for resubmission after a return.
 * Includes business details, activities, documents, return remarks, and data review discrepancies.
 * Only works for applications in 'Returned' status owned by the authenticated taxpayer.
 */
const getApplicationForEdit = async (req, res, next) => {
  try {
    const taxpayerId = req.user.taxpayerId;
    const { app_no } = req.params;
    const { supabaseAdmin } = require('../config/supabase');

    // 1. Fetch application with full business data
    const { data: app, error: appError } = await supabaseAdmin
      .from('applications')
      .select(`
        application_no,
        status,
        type_id,
        return_remarks,
        businesses!inner (
          taxpayer_id,
          bin,
          business_name,
          trade_name,
          org_type_id,
          dti_sec_cda_reg_no,
          is_franchise,
          franchisor_name,
          address_line1,
          barangay,
          city,
          province,
          latitude,
          longitude,
          is_renting,
          tenancy_type,
          monthly_rental,
          lessor_name,
          lessor_address,
          lessor_contact,
          lessor_email,
          applicant_gender,
          male_employees,
          female_employees,
          lgu_male_employees,
          lgu_female_employees,
          stall_unit_numbers,
          business_branches ( branch_id, branch_key, branch_name, address_line1, barangay, tenancy_type, monthly_rental, lessor_name, lessor_address, lessor_contact, lessor_email, stall_unit_numbers, is_main )
        )
      `)
      .eq('application_no', app_no)
      .eq('businesses.taxpayer_id', taxpayerId)
      .single();

    if (appError || !app) {
      throw createError('Application not found.', 404, ERROR_CODES.NOT_FOUND);
    }

    if (app.status !== 'Returned') {
      throw createError('Only returned applications can be edited.', 400, ERROR_CODES.VALIDATION_ERROR);
    }

    // 2. Fetch activities
    const { data: activities, error: activitiesError } = await supabaseAdmin
      .from('application_activities')
      .select(`
        activity_id,
        capitalization,
        gross_sales_prev_year,
        gross_sales_declared,
        metric_count,
        branch_id,
        psic_code,
        business_activities ( name, psic_code )
      `)
      .eq('application_no', app_no);

    if (activitiesError) {
      throw createError('Unable to load the saved business activities. Please try again.', 500, ERROR_CODES.INTERNAL_ERROR);
    }

    // 3. Fetch data review discrepancies (remarks from BPLO)
    const { data: dataReviews } = await supabaseAdmin
      .from('application_data_reviews')
      .select('section, status, remarks')
      .eq('application_no', app_no);

    // 4. Fetch doc verification remarks AND existing file paths
    const { data: docRows, error: docsError } = await supabaseAdmin
      .from('doc_verifications')
      .select(`
        requirement_id,
        status,
        remarks,
        file_path,
        application_document_files ( file_path, position, unit_identifier, business_branches ( branch_key ) ),
        requirement_types ( name )
      `)
      .eq('application_no', app_no);

    if (docsError) throw createError('Unable to load the saved documents. Please try again.', 500);

    const biz = app.businesses;
    const toActivity = (a) => ({
      name: a.business_activities?.name || '',
      psic_code: a.psic_code || a.business_activities?.psic_code || '',
      capital_investment: String(a.capitalization || 0),
      gross_sales_prev_year: a.gross_sales_declared === false ? '' : String(a.gross_sales_prev_year ?? 0),
      units: 1,
      metric_count: a.metric_count ? String(a.metric_count) : '',
    });
    const apartmentUnitsByBranch = new Map();
    const orderedFiles = (docRows || [])
      .flatMap(row => row.application_document_files || [])
      .slice()
      .sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
    for (const file of orderedFiles) {
      if (!file.unit_identifier) continue;
      const key = file.business_branches?.branch_key ?? 'main';
      const units = apartmentUnitsByBranch.get(key) || [];
      if (!units.some(unit => unit.toLowerCase() === file.unit_identifier.toLowerCase())) {
        units.push(file.unit_identifier);
      }
      apartmentUnitsByBranch.set(key, units);
    }
    const branchIds = new Set((activities || []).map(a => a.branch_id).filter(Boolean));
    const branches = (biz.business_branches || []).filter(b => branchIds.has(b.branch_id))
      .sort((a, b) => Number(b.is_main) - Number(a.is_main) || a.branch_name.localeCompare(b.branch_name))
      .map(branch => ({ ...branch, apartment_units: apartmentUnitsByBranch.get(branch.branch_key) || [],
        lineOfBusinesses: activities.filter(a => a.branch_id === branch.branch_id).map(toActivity) }));

    return res.status(200).json({
      success: true,
      data: {
        application_no: app.application_no,
        bin: biz.bin,
        return_remarks: app.return_remarks,
        // Pre-fill data for the wizard
        step1: {
          type_id: app.type_id,
          // payment_mode_id removed — payment is always annual (migration 033)
          business_name: biz.business_name,
          trade_name: biz.trade_name,
          org_type_id: biz.org_type_id,
          dti_sec_cda_reg_no: biz.dti_sec_cda_reg_no,
          is_franchise: biz.is_franchise,
          franchisor_name: biz.franchisor_name,
          applicant_gender: biz.applicant_gender || '',
          male_employees: biz.male_employees ?? 0,
          female_employees: biz.female_employees ?? 0,
          lgu_male_employees: biz.lgu_male_employees ?? 0,
          lgu_female_employees: biz.lgu_female_employees ?? 0,
        },
        step2: {
          address_line1: biz.address_line1,
          barangay: biz.barangay,
          city: biz.city,
          province: biz.province,
          latitude: biz.latitude,
          longitude: biz.longitude,
          is_renting: biz.is_renting,
          tenancy_type: biz.tenancy_type,
          monthly_rental: biz.monthly_rental ?? '',
          lessor_name: biz.lessor_name || '',
          lessor_address: biz.lessor_address || '',
          lessor_contact: biz.lessor_contact || '',
          lessor_email: biz.lessor_email || '',
          ...(branches.length ? { branches } : {}),
        },
        step3: {
          stall_unit_numbers: biz.stall_unit_numbers || [],
          apartment_units: apartmentUnitsByBranch.get('main') || [],
          lineOfBusinesses: (activities || []).map(toActivity),
        },
        step4: {
          request_barangay_clearance: false,
          documents: (docRows || [])
            .filter(d => d.file_path)
            .flatMap(d => (d.application_document_files?.length
              ? d.application_document_files.sort((a, b) => a.position - b.position)
              : d.file_path.split(',').map(file_path => ({ file_path }))).map(file => ({
              requirement_id: d.requirement_id,
              ...(d.application_document_files?.length ? { branch_key: file.business_branches?.branch_key ?? null } : {}),
              unit_identifier: file.unit_identifier,
              file_path: file.file_path,
              file_name: file.file_path.split('/').pop(),
            })))
        },
        // BPLO feedback — so applicant knows what to fix
        feedback: {
          data_reviews: (dataReviews || [])
            .filter((r) => r.status === 'Discrepancy')
            .map((r) => ({ section: r.section, remarks: r.remarks })),
          doc_reviews: (docRows || [])
            .filter((d) => d.status === 'No' || d.status === 'Returned')
            .map((d) => ({
              requirement: d.requirement_types?.name || `Requirement ${d.requirement_id}`,
              status: d.status,
              remarks: d.remarks,
            })),
        },
      },
    });
  } catch (error) {
    next(error);
  }
};

const getActiveBarangays = async (req, res, next) => {
  try {
    const { supabaseAdmin } = require('../config/supabase');
    const { data, error } = await supabaseAdmin
      .from('barangays')
      .select('id, name, latitude, longitude, zone_id, zone:location_zones(id, name, foot_traffic_level, min_capital_floor, fee_multiplier, is_active)')
      .eq('is_active', true)
      .order('name', { ascending: true });

    if (error) {
      console.error('[getActiveBarangays] Database error:', error.message);
      throw createError('Failed to fetch barangays.', 500, ERROR_CODES.INTERNAL_ERROR);
    }

    return res.status(200).json({
      success: true,
      data,
    });
  } catch (error) {
    next(error);
  }
};

const getUafLookups = async (req, res, next) => {
  try {
    const { supabaseAdmin } = require('../config/supabase');
    
    // Fetch active barangays
    const { data: barangays } = await supabaseAdmin.from('barangays').select('name').eq('is_active', true).order('name', { ascending: true });
    // Fetch active business activities
    const { data: activities } = await supabaseAdmin.from('business_activities').select('id, name, psic_code, description').eq('is_active', true).order('name', { ascending: true });
    // Fetch organization types
    const { data: orgTypes } = await supabaseAdmin.from('organization_types').select('id, name').order('name', { ascending: true });

    // Fetch tiered fee items to build the metrics map
    const { data: tieredItems } = await supabaseAdmin
      .from('fee_schedule_items')
      .select('activity_match, tier_unit')
      .not('tier_label', 'is', null)
      .not('activity_match', 'is', null);

    const UNIT_LABEL_MAP = {
      'heads': 'Number of Heads',
      'boarders': 'Number of Boarders',
      'seating_capacity': 'Seating Capacity',
      'doors': 'Number of Doors',
    };

    // Build deduplicated map: activityName → metric config
    const metricsMap = {};
    (tieredItems || []).forEach(item => {
      if (!metricsMap[item.activity_match] && item.tier_unit) {
        metricsMap[item.activity_match] = {
          metric: UNIT_LABEL_MAP[item.tier_unit] || item.tier_unit,
          unit: item.tier_unit,
          type: 'number',
          min: 1,
        };
      }
    });

    return res.status(200).json({
      success: true,
      data: {
        barangays: barangays?.map(b => b.name) || [],
        business_activities: (activities || []).map(a => a.name).filter(name => name.trim().toLowerCase() !== 'other services'),
        business_activity_catalog: (activities || [])
          .filter(a => a.name && a.name.trim().toLowerCase() !== 'other services')
          .map(a => ({
            id: a.id,
            name: a.name,
            psic_code: a.psic_code || null,
            description: a.description || null,
          })),
        organization_types: orgTypes || [],
        business_activity_metrics: metricsMap,
      }
    });
  } catch (error) {
    next(error);
  }
};

/**
 * GET /api/applications/requirements
 * Dynamically resolves the applicable requirements based on application parameters.
 */
const getApplicableRequirements = async (req, res, next) => {
  try {
    const { type_id, org_type_id, activity_names, tenancy_type, is_renting } = validators.ApplicantRequirementsQuerySchema.parse(req.query);
    const tenancyType = tenancy_type || (is_renting === 'true' ? 'Rented' : 'Owned Commercial');

    const requirements = await requirementService.resolveApplicableRequirements({
      application_type_id: type_id,
      org_type_id,
      activity_names,
      tenancy_type: tenancyType,
      is_renting: tenancyType === 'Rented',
    });

    return res.status(200).json({
      success: true,
      data: requirements,
    });
  } catch (error) {
    next(error);
  }
};

const getBranchRequirements = async (req, res, next) => {
  try {
    const payload = validators.BranchRequirementsSchema.parse(req.body);
    res.status(200).json({ success: true, data: await requirementService.resolveBranchRequirements(payload) });
  } catch (error) {
    next(error);
  }
};

/**
 * GET /api/applications/:app_no/assessment
 * Retrieves the fee assessment breakdown for an application.
 */
const getAssessmentForApplicant = async (req, res, next) => {
  try {
    const { app_no } = req.params;
    const userRole = req.user.roleName;
    const taxpayerId = req.user.taxpayerId;
    const { supabaseAdmin } = require('../config/supabase');

    // 1 & 2. Ownership check
    let appQuery = supabaseAdmin
      .from('applications')
      .select('status, businesses!inner(taxpayer_id)')
      .eq('application_no', app_no);

    if (userRole === 'Applicant') {
      appQuery = appQuery.eq('businesses.taxpayer_id', taxpayerId);
    }
    
    const { data: appData, error: appError } = await appQuery.single();

    if (appError || !appData) {
      throw createError('Application not found or access denied.', 404, ERROR_CODES.NOT_FOUND);
    }

    // 3. Fetch assessment + line items + fee_types
    const { data: assessment, error: assError } = await supabaseAdmin
      .from('assessments')
      .select(`
        id,
        total_amount,
        penalty_amount,
        penalty_reason,
        bmbe_exempt,
        created_at,
        calculation_context,
        assessment_line_items (
          amount,
          base_amount,
          is_business_tax,
          computation,
          fee_types (name, computation_basis, percentage_of_id, percentage_value, id)
        )
      `)
      .eq('application_no', app_no)
      .single();

    if (assError || !assessment) {
      throw createError('Assessment not found.', 404, ERROR_CODES.NOT_FOUND);
    }

    // 4. Fetch application activities
    const { data: activities } = await supabaseAdmin
      .from('application_activities')
      .select(`
        gross_sales_prev_year,
        metric_count,
        business_activities (name)
      `)
      .eq('application_no', app_no);

    const totalGrossSales = (activities || []).reduce((sum, act) => sum + Number(act.gross_sales_prev_year || 0), 0);

    // 5 & 6. Build computation descriptions
    const line_items = [];
    let mpAmount = 0;
    
    // Find Mayor's Permit amount first for reference
    const mpItem = assessment.assessment_line_items.find(item => item.fee_types?.name === "Mayor's Permit Fee");
    if (mpItem) {
      mpAmount = Number(mpItem.amount);
    }

    for (const item of assessment.assessment_line_items) {
      const feeName = item.fee_types?.name || 'Unknown Fee';
      const amount = Number(item.amount);
      let computation = item.computation;

      if (!computation && feeName === "Mayor's Permit Fee") {
        // Find best match in fee_schedule_items
        let matchedCategory = '';
        let matchedBusinessType = '';
        
        for (const act of (activities || [])) {
          const actName = act.business_activities?.name;
          if (!actName) continue;
          
          const { data: feeItems } = await supabaseAdmin
            .from('fee_schedule_items')
            .select('business_type, fee_schedule_categories(name)')
            .ilike('activity_match', `%${actName}%`)
            .eq('is_active', true)
            .limit(1);
            
          if (feeItems && feeItems.length > 0) {
            matchedBusinessType = feeItems[0].business_type;
            matchedCategory = feeItems[0].fee_schedule_categories?.name;
            break;
          }
        }
        
        if (matchedBusinessType && matchedCategory) {
          computation = `Fixed — ${matchedBusinessType} (Revenue Code: ${matchedCategory})`;
        } else {
          computation = `Fixed — Revenue Code default (₱500.00)`;
        }
      } else if (!computation && feeName === 'Business Tax') {
        computation = `Based on Gross Sales (₱${totalGrossSales.toLocaleString(undefined, { minimumFractionDigits: 2 })})`;
      } else if (!computation && feeName === 'Fire Safety Inspection Fee') {
        computation = `10% of Mayor's Permit Fee (₱${mpAmount.toLocaleString(undefined, { minimumFractionDigits: 2 })})`;
      } else if (!computation && item.fee_types?.computation_basis === 'Fixed') {
        computation = 'Fixed municipal fee';
      } else if (!computation) {
        computation = 'Computed fee';
      }

      if (assessment.bmbe_exempt && (item.is_business_tax || feeName === 'Business Tax')) {
        const baseLabel = item.base_amount != null ? ` (base PHP ${Number(item.base_amount).toFixed(2)})` : '';
        computation = `${computation ? `${computation} · ` : ''}BMBE exempt${baseLabel}`;
      }

      line_items.push({
        name: feeName,
        amount: amount,
        computation: computation
      });
    }

    // Fallback for legacy seeded assessments that lack line items in the database
    if (line_items.length === 0 && assessment.total_amount > 0) {
      line_items.push({
        name: 'Legacy Assessment',
        amount: Number(assessment.total_amount),
        computation: 'Consolidated fees from previous system'
      });
    }

    const penaltyAmount = Number(assessment.penalty_amount || 0);
    line_items.push({
      name: 'Penalty',
      amount: penaltyAmount,
      computation: assessment.penalty_reason
        ? `Surcharge / Penalty — ${assessment.penalty_reason}`
        : 'No penalty assessed',
    });

    const special_notes = [
      "Late payment surcharge of 25% applies if not paid within the prescribed period (Sec. 3A.03)"
    ];

    return res.status(200).json({
      success: true,
      data: {
        total_amount: Number(assessment.total_amount),
        penalty_amount: penaltyAmount,
        penalty_reason: assessment.penalty_reason || null,
        bmbe_exempt: Boolean(assessment.bmbe_exempt),
        assessed_at: assessment.created_at,
        apartment_clearances: assessment.calculation_context?.apartment_clearances || [],
        line_items,
        special_notes
      }
    });

  } catch (error) {
    next(error);
  }
};


async function readApprovedBusinesses(taxpayerId, supabaseAdmin) {
  const { data, error } = await supabaseAdmin.from('businesses')
    .select(`
      business_id, bin, business_name, trade_name, org_type_id, address_line1, barangay,
      applicant_gender, male_employees, female_employees, lgu_male_employees, lgu_female_employees,
      monthly_rental, organization_types(name),
      business_branches(branch_id,branch_key,branch_name,address_line1,barangay,tenancy_type,
        monthly_rental,stall_unit_numbers,is_main,is_active),
      applications(application_no,type_id,status,created_at,
        permits(permit_no,issued_at,expires_at,created_at),
        application_activities(id,activity_id,branch_id,psic_code,capitalization,gross_sales_prev_year,metric_count,
          business_activities(name,psic_code)))
    `)
    .eq('taxpayer_id', taxpayerId).eq('is_retired', false).order('created_at', { ascending: false });
  if (error) throw error;

  const now = Date.now();
  return (data || []).flatMap(row => {
    const { organization_types, business_branches, applications, ...business } = row;
    const candidates = (applications || []).flatMap(application => [application.permits].flat()
      .filter(Boolean).map(permit => ({ permit, application })));
    candidates.sort((a, b) => Date.parse(b.permit.expires_at) - Date.parse(a.permit.expires_at) ||
      Date.parse(b.permit.created_at) - Date.parse(a.permit.created_at) ||
      b.permit.permit_no.localeCompare(a.permit.permit_no));
    if (!candidates.length) return [];

    const { application, permit } = candidates[0];
    const daysToExpiry = (Date.parse(permit.expires_at) - now) / 86400000;
    const pending = (applications || []).filter(app => Number(app.type_id) === 2 &&
      ![STATUSES.COMPLETED, STATUSES.RETURNED, STATUSES.CANCELLED].includes(app.status))
      .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))[0];
    const activities = (application.application_activities || []).slice().sort((a, b) => a.id - b.id);
    const branches = (business_branches || []).slice()
      .sort((a, b) => Number(b.is_main) - Number(a.is_main) || a.branch_name.localeCompare(b.branch_name))
      .map(branch => ({
        ...branch,
        activities: activities.filter(row => row.branch_id === branch.branch_id || (row.branch_id == null && branch.is_main))
          .map(({ activity_id, capitalization, gross_sales_prev_year, metric_count, psic_code, business_activities }) => ({
            activity_id, capitalization, gross_sales_prev_year, metric_count,
            name: business_activities?.name,
            psic_code: psic_code?.trim() || business_activities?.psic_code || null,
          })),
      }));
    return [{
      ...business, org_type_name: organization_types?.name, branches,
      permit_no: permit.permit_no, permit_issued_at: permit.issued_at, permit_expires_at: permit.expires_at,
      is_expired: daysToExpiry < 0, days_until_expiry: Math.max(0, Math.floor(daysToExpiry)),
      has_pending_renewal: Boolean(pending), pending_renewal_app_no: pending?.application_no ?? null,
    }];
  });
}

/** GET /api/applications/my-approved-businesses */
const getMyApprovedBusinesses = async (req, res, next) => {
  try {
    if (req.user.roleName === ROLES.ADMIN) return res.status(200).json({ success: true, data: [] });
    const taxpayerId = req.user.taxpayerId;
    if (!taxpayerId) throw createError('Taxpayer profile not found.', 403, ERROR_CODES.FORBIDDEN);
    const { supabaseAdmin } = require('../config/supabase');

    const { data, error } = await supabaseAdmin.rpc('get_taxpayer_approved_businesses', {
      p_taxpayer_id: taxpayerId
    });

    if (!error && Array.isArray(data)) return res.status(200).json({ success: true, data });
    try {
      const businesses = await readApprovedBusinesses(taxpayerId, supabaseAdmin);
      return res.status(200).json({ success: true, data: businesses });
    } catch (fallbackError) {
      console.error('[getMyApprovedBusinesses]', error?.message, fallbackError.message);
      throw createError('Unable to load approved businesses.', 500, ERROR_CODES.INTERNAL_ERROR);
    }
  } catch (error) {
    next(error);
  }
};

/**
 * GET /api/applications/business/:businessId/renewal-data
 * Pre-fills renewal information for the multi-branch renewal wizard.
 */
const getBusinessRenewalData = async (req, res, next) => {
  try {
    const taxpayerId = req.user.taxpayerId;
    const { businessId } = req.params;
    if (!taxpayerId) throw createError('Taxpayer profile not found.', 403, ERROR_CODES.FORBIDDEN);
    const { supabaseAdmin } = require('../config/supabase');

    const { data: biz, error: bizError } = await supabaseAdmin
      .from('businesses')
      .select('business_id, bin, business_name, trade_name, org_type_id, is_franchise, franchisor_name, dti_sec_cda_reg_no, address_line1, barangay, city, province, tenancy_type, monthly_rental, lessor_name, lessor_address, lessor_contact, lessor_email, applicant_gender, male_employees, female_employees, lgu_male_employees, lgu_female_employees, stall_unit_numbers, is_retired, organization_types(id, name)')
      .eq('business_id', businessId)
      .eq('taxpayer_id', taxpayerId)
      .maybeSingle();

    if (bizError) throw createError('Failed to load business details.', 500);
    if (!biz) throw createError('Business not found or access denied.', 404);
    if (biz.is_retired) throw createError('Cannot renew a retired business.', 400);

    const { data: permits, error: permitError } = await supabaseAdmin
      .from('permits')
      .select('permit_no, issued_at, expires_at, application_no, applications!inner(business_id)')
      .eq('applications.business_id', businessId)
      .order('expires_at', { ascending: false })
      .order('issued_at', { ascending: false })
      .limit(1);

    if (permitError) throw createError('Failed to load the business permit for renewal.', 500);
    const latestPermit = permits?.[0] || null;
    if (!latestPermit) throw createError('An issued business permit is required to renew.', 400);

    const { data: branches, error: branchError } = await supabaseAdmin
      .from('business_branches')
      .select('branch_id, branch_key, branch_name, address_line1, barangay, zone_id, tenancy_type, monthly_rental, lessor_name, lessor_address, lessor_contact, lessor_email, stall_unit_numbers, is_main, is_active')
      .eq('business_id', businessId)
      .order('is_main', { ascending: false });

    if (branchError) throw createError('Failed to load business branches.', 500);

    const latestAppNo = latestPermit?.application_no;
    let activities = [];
    let apartmentClearances = [];
    if (latestAppNo) {
      const [activityResult, clearanceResult] = await Promise.all([supabaseAdmin
        .from('application_activities')
        .select('id, activity_id, branch_id, capitalization, gross_sales_prev_year, metric_count, psic_code, business_activities(id, name, psic_code)')
        .eq('application_no', latestAppNo), supabaseAdmin
        .from('application_document_files')
        .select('branch_id, unit_identifier')
        .eq('application_no', latestAppNo)
        .order('position')]);
      if (activityResult.error || clearanceResult.error) throw createError('Unable to load the previous permit details. Please try again.', 500);
      activities = activityResult.data || [];
      apartmentClearances = clearanceResult.data || [];
    }

    const branchesWithActivities = (branches || []).map(b => {
      const branchActs = activities.filter(a => a.branch_id === b.branch_id || (!a.branch_id && b.is_main));
      return {
        ...b,
        apartment_units: apartmentClearances.filter(file => file.unit_identifier && file.branch_id === b.branch_id).map(file => file.unit_identifier),
        activities: branchActs.map(a => ({
          activity_id: a.activity_id,
          name: a.business_activities?.name,
          psic_code: a.psic_code || a.business_activities?.psic_code || null,
          capitalization: a.capitalization,
          gross_sales_prev_year: a.gross_sales_prev_year,
          metric_count: a.metric_count,
        })),
      };
    });

    return res.status(200).json({
      success: true,
      data: {
        business: biz,
        latest_permit: latestPermit,
        branches: branchesWithActivities,
      },
    });
  } catch (error) {
    next(error);
  }
};

/**
 * POST /api/applications/renew
 * Submits a selective renewal application for an existing permitted business.
 */
const submitRenewal = async (req, res, next) => {
  try {
    const taxpayerId = req.user.taxpayerId;
    if (!taxpayerId) throw createError('Taxpayer profile not found.', 403, ERROR_CODES.FORBIDDEN);

    const payload = validators.RenewalSubmissionPayloadSchema.parse(req.body);
    const { submitRenewalApplication } = require('../services/applicant-submission.service');

    const appNo = await submitRenewalApplication(taxpayerId, payload);

    return res.status(201).json({
      success: true,
      data: { application_no: appNo },
      message: 'Renewal application submitted successfully.',
    });
  } catch (error) {
    next(error);
  }
};

/**
 * GET /api/applications/business/:businessId/amendment-data
 * Retrieves active branches, current premises, available barangays, and premises clearance types for relocation.
 */
const getBusinessAmendmentData = async (req, res, next) => {
  try {
    const { businessId } = req.params;
    const taxpayerId = req.user.taxpayerId;
    if (!taxpayerId) throw createError('Taxpayer profile not found.', 403, ERROR_CODES.FORBIDDEN);
    const { supabaseAdmin } = require('../config/supabase');

    const { data: biz, error: bizError } = await supabaseAdmin
      .from('businesses')
      .select('business_id, bin, business_name, trade_name, org_type_id, is_retired')
      .eq('business_id', businessId)
      .eq('taxpayer_id', taxpayerId)
      .maybeSingle();

    if (bizError) throw createError('Failed to load business details.', 500);
    if (!biz) throw createError('Business not found or access denied.', 404);
    if (biz.is_retired) throw createError('Cannot amend a retired business.', 400);

    const { data: branches, error: branchesError } = await supabaseAdmin
      .from('business_branches')
      .select('branch_id, branch_key, branch_name, address_line1, barangay, zone_id, tenancy_type, stall_unit_numbers, is_main, is_active, location_zones(name, fee_multiplier)')
      .eq('business_id', businessId)
      .eq('is_active', true)
      .order('is_main', { ascending: false });

    if (branchesError) throw createError('Failed to load business branches.', 500);

    const { data: pendingAmendments, error: amendmentsError } = await supabaseAdmin
      .from('business_amendments')
      .select('amendment_id, application_no, branch_id, status, submitted_at, applications!inner(status)')
      .eq('business_id', businessId)
      .eq('status', 'Pending')
      .not('applications.status', 'in', '("Cancelled","Returned")');
    if (amendmentsError) throw createError('Failed to load pending relocations.', 500);

    const { data: barangays, error: barangaysError } = await supabaseAdmin
      .from('barangays')
      .select('id, name, zone_id, latitude, longitude, location_zones(name, fee_multiplier)')
      .eq('is_active', true)
      .order('name');
    if (barangaysError) throw createError('Failed to load barangays for relocation.', 500);

    const requirements = await requirementService.getRelocationRequirements();

    return res.status(200).json({
      success: true,
      data: {
        business: biz,
        branches: branches || [],
        pending_amendments: pendingAmendments || [],
        barangays: barangays || [],
        requirements: requirements || [],
      },
    });
  } catch (error) {
    next(error);
  }
};

/**
 * POST /api/applications/amend-location
 * Submits an address relocation amendment for a branch within Liliw.
 */
const submitAddressAmendmentController = async (req, res, next) => {
  try {
    const taxpayerId = req.user.taxpayerId;
    if (!taxpayerId) throw createError('Taxpayer profile not found.', 403, ERROR_CODES.FORBIDDEN);

    const payload = validators.AddressAmendmentPayloadSchema.parse(req.body);
    const { submitAddressAmendment } = require('../services/applicant-submission.service');

    const appNo = await submitAddressAmendment(taxpayerId, payload);

    return res.status(201).json({
      success: true,
      data: { application_no: appNo },
      message: 'Address amendment submitted successfully.',
    });
  } catch (error) {
    next(error);
  }
};

module.exports = {
  getBusinessAmendmentData,
  submitAddressAmendmentController,
  getMyApprovedBusinesses,
  getBusinessRenewalData,
  submitRenewal,
  getDraft,
  saveDraft,
  deleteDraft,
  submitUAF,
  requestUploadUrl,
  getStatus,
  getApplicationsList,
  getApplicationForEdit,
  getActiveBarangays,
  getUafLookups,
  getApplicableRequirements,
  getBranchRequirements,
  getAssessmentForApplicant,
};
