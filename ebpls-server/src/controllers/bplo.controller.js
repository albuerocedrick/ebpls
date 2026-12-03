// =================================================================
// File: src/controllers/bplo.controller.js
// Purpose: BPLO module handlers for verification workflow.
//          Handles pending queue retrieval, verification, and return flow.
// =================================================================

const { z } = require('zod');
const { supabaseAdmin } = require('../config/supabase');
const { createError } = require('../middlewares/error.middleware');
const { successResponse, getClientIp } = require('../utils/helpers');
const { ERROR_CODES, STATUSES, DOC_VERIFICATION_STATUS } = require('../utils/constants');
const { logAction, AUDIT_ACTIONS } = require('../services/audit.service');
const assessmentService = require('../services/assessment.service');
const { generatePresignedDownloadUrl } = require('../services/storage.service');
const { dispatchEmail, EMAIL_TRIGGERS } = require('../services/email.service');
const { getClearanceStatuses, clearancesComplete } = require('./regulatory.controller');

const formatFileBranchNames = (files = [], paths = []) => {
  const byPath = new Map(files.map(file => [file.file_path, [
    file.business_branches?.branch_name,
    file.unit_identifier ? `Door ${file.unit_identifier}` : null,
  ].filter(Boolean).join(' · ')]));
  return paths.map(path => byPath.get(path.trim()) ?? null);
};

// -----------------------------------------------------------------
// SHARED HELPER: Resolve applicant contact info for email dispatch.
// Follows the application → businesses → taxpayers → users chain.
// Returns null if any join fails — email dispatch will be skipped safely.
// -----------------------------------------------------------------
const _resolveApplicantForEmail = async (applicationNo) => {
  const { data, error } = await supabaseAdmin
    .from('applications')
    .select(`
      application_no,
      businesses (
        business_name,
        taxpayers (
          first_name,
          last_name,
          users ( email, user_id )
        )
      )
    `)
    .eq('application_no', applicationNo)
    .single();

  if (error || !data) {
    console.warn(`[bplo.controller] Could not resolve applicant for email on app ${applicationNo}:`, error?.message);
    return null;
  }

  const taxpayer = data.businesses?.taxpayers;
  const user     = taxpayer?.users;

  if (!taxpayer || !user?.email) return null;

  return {
    email:        user.email,
    userId:       user.user_id,
    name:         `${taxpayer.first_name} ${taxpayer.last_name}`,
    businessName: data.businesses?.business_name || 'your business',
  };
};

const verifySchema = z.object({
  checklist: z.array(
    z.object({
      requirementId: z.coerce.number().int().positive(),
      status: z.enum([
        DOC_VERIFICATION_STATUS.PENDING,
        DOC_VERIFICATION_STATUS.VERIFIED,
        DOC_VERIFICATION_STATUS.YES,
        DOC_VERIFICATION_STATUS.NO,
        DOC_VERIFICATION_STATUS.RETURNED,
        DOC_VERIFICATION_STATUS.NOT_NEEDED,
        DOC_VERIFICATION_STATUS.AWAITING_ISSUANCE,
      ]),
      remarks: z.string().trim().optional().nullable(),
    })
  ).default([]),
});

const returnSchema = z.object({
  remarks: z.string().trim().min(1, 'Return remarks are required.'),
});

const getPendingApplications = async (req, res, next) => {
  try {
    const { data, error } = await supabaseAdmin
      .from('applications')
      .select(`
        application_no,
        status,
        submitted_at,
        updated_at,
        businesses (
          business_name
        )
      `)
      .in('status', [STATUSES.PENDING, STATUSES.UNDER_REVIEW])
      .order('submitted_at', { ascending: true, nullsFirst: false });

    if (error) {
      console.error('[bplo.controller] Failed to fetch pending applications:', error.message);
      return next(createError(
        'Failed to load pending applications.',
        500,
        ERROR_CODES.INTERNAL_ERROR
      ));
    }

    return res.status(200).json(
      successResponse('Pending applications fetched successfully.', data || [])
    );
  } catch (err) {
    return next(err);
  }
};

/**
 * PUT /api/bplo/applications/start-review/:app_no
 * Transitions an application from Pending → Under Review when a BPLO officer opens it.
 * Idempotent: if already Under Review, does nothing.
 */
const startReview = async (req, res, next) => {
  try {
    const { app_no: applicationNo } = req.params;

    const { data: existing, error: existingError } = await supabaseAdmin
      .from('applications')
      .select('application_no, status')
      .eq('application_no', applicationNo)
      .single();

    if (existingError || !existing) {
      return next(createError('Application not found.', 404, ERROR_CODES.NOT_FOUND));
    }

    // Already Under Review — idempotent, just return success
    if (existing.status === STATUSES.UNDER_REVIEW) {
      return res.status(200).json(successResponse('Application is already under review.'));
    }

    // Only transition from Pending
    if (existing.status !== STATUSES.PENDING) {
      return next(createError(
        `Cannot start review from status "${existing.status}".`,
        409,
        ERROR_CODES.INVALID_TRANSITION
      ));
    }

    const { error: updateError } = await supabaseAdmin
      .from('applications')
      .update({
        status: STATUSES.UNDER_REVIEW,
        last_updated_by: req.user.userId,
      })
      .eq('application_no', applicationNo);

    if (updateError) {
      return next(createError('Failed to start review.', 500, ERROR_CODES.INTERNAL_ERROR));
    }

    // Phase 6: Insert in-app notification
    _resolveApplicantForEmail(applicationNo).then((applicant) => {
      if (applicant && applicant.userId) {
        dispatchEmail({
          triggerEvent: EMAIL_TRIGGERS.APPLICATION_UNDER_REVIEW,
          recipientEmail: applicant.email,
          applicationNo,
          payload: {
            name: applicant.name,
            applicationNo,
            businessName: applicant.businessName,
          },
        });

        supabaseAdmin.from('notifications').insert({
          user_id:        applicant.userId,
          application_no: applicationNo,
          type:           'APPLICATION_UNDER_REVIEW',
          title:          'Application Under Review',
          message:        'Your application is now being reviewed by the BPLO office.',
          action_url:     `/applicant/status?id=${applicationNo}`,
        }).then(({ error }) => {
          if (error) console.error('[bplo.controller] Failed to insert under review notification:', error.message);
        });
      }
    });

    return res.status(200).json(successResponse('Application is now under review.'));
  } catch (err) {
    return next(err);
  }
};

/**
 * PUT /api/bplo/applications/save-checklist/:app_no
 * Saves the current checklist progress without approving.
 * Allows BPLO officer to save work and come back later.
 */
const saveChecklistSchema = z.object({
  checklist: z.array(
    z.object({
      requirementId: z.coerce.number().int().positive(),
      status: z.enum([
        DOC_VERIFICATION_STATUS.PENDING,
        DOC_VERIFICATION_STATUS.VERIFIED,
        DOC_VERIFICATION_STATUS.YES,
        DOC_VERIFICATION_STATUS.NO,
        DOC_VERIFICATION_STATUS.RETURNED,
        DOC_VERIFICATION_STATUS.NOT_NEEDED,
        DOC_VERIFICATION_STATUS.AWAITING_ISSUANCE,
      ]),
      remarks: z.string().trim().optional().nullable(),
    })
  ).min(1, 'Checklist is required.'),
});

const saveChecklist = async (req, res, next) => {
  try {
    const { app_no: applicationNo } = req.params;
    const input = saveChecklistSchema.parse(req.body);

    for (const item of input.checklist) {
      // Skip Awaiting Issuance items — they're system-managed
      if (item.status === DOC_VERIFICATION_STATUS.AWAITING_ISSUANCE) continue;

      const { error: updateError } = await supabaseAdmin
        .from('doc_verifications')
        .update({
          status: item.status,
          remarks: item.remarks || null,
          verified_by: req.user.userId,
        })
        .eq('application_no', applicationNo)
        .eq('requirement_id', item.requirementId);

      if (updateError) {
        if (updateError.code === '42501') throw createError('Agency documents are reviewed by their assigned office.', 403);
        console.error('[bplo.controller] Failed to save checklist item:', updateError.message);
        return next(createError('Failed to save checklist progress.', 500, ERROR_CODES.INTERNAL_ERROR));
      }
    }

    return res.status(200).json(successResponse('Checklist progress saved.'));
  } catch (err) {
    return next(err);
  }
};

const reviewSchema = z.array(
  z.object({
    section: z.string(),
    status: z.enum(['Verified', 'Discrepancy']),
    remarks: z.string().trim().optional(),
  })
).min(1, 'Review sections are required.');

const reviewApplication = async (req, res, next) => {
  try {
    const { app_no: applicationNo } = req.params;
    const input = reviewSchema.parse(req.body);

    for (const item of input) {
      if (item.status === 'Discrepancy' && !item.remarks?.trim()) {
        return next(createError(
          `Remarks are required when section ${item.section} has a Discrepancy.`,
          400,
          ERROR_CODES.VALIDATION_ERROR
        ));
      }

      const { error: reviewError } = await supabaseAdmin
        .from('application_data_reviews')
        .upsert({
          application_no: applicationNo,
          section: item.section,
          status: item.status,
          remarks: item.status === 'Discrepancy' ? item.remarks.trim() : null,
          reviewed_by_user_id: req.user.userId,
        }, { onConflict: 'application_no, section' });

      if (reviewError) {
        console.error('[bplo.controller] Failed data review update:', reviewError.message);
        return next(createError(
          'Failed to update data review.',
          500,
          ERROR_CODES.INTERNAL_ERROR
        ));
      }
    }

    return res.status(200).json(
      successResponse('Data review updated successfully.')
    );
  } catch (err) {
    return next(err);
  }
};

const getApplicationDetails = async (req, res, next) => {
  try {
    const { app_no: applicationNo } = req.params;

    // 1. Fetch application basic details with full business info
    const { data: application, error: appError } = await supabaseAdmin
      .from('applications')
      .select(`
        application_no,
        status,
        cancelled_at,
        cancellation_reason,
        submitted_at,
        type_id,
        location_mismatch,
        application_types ( name ),
        businesses (
          business_name,
          trade_name,
          org_type_id,
          organization_types ( name ),
          bin,
          dti_sec_cda_reg_no,
          is_franchise,
          franchisor_name,
          address_line1,
          barangay,
          city,
          province,
          latitude,
          longitude,
          tenancy_type,
          stall_unit_numbers,
          monthly_rental, lessor_name, lessor_address, lessor_contact, lessor_email,
          applicant_gender, male_employees, female_employees, lgu_male_employees, lgu_female_employees,
          taxpayers ( first_name, middle_name, last_name, suffix, contact_no, tin_no, users ( email ) )
        )
      `)
      .eq('application_no', applicationNo)
      .single();

    if (appError || !application) {
      return next(createError('Application not found', 404, ERROR_CODES.NOT_FOUND));
    }

    let relocation = null;
    if (application.application_types?.name === 'Amendment') {
      const { data, error } = await supabaseAdmin.from('business_amendments')
        .select('old_data, new_data, status')
        .eq('application_no', applicationNo)
        .maybeSingle();
      if (error) throw error;
      relocation = data;
    }

    // 1b. Fetch application activities (Lines of Business)
    const { data: activities, error: activitiesError } = await supabaseAdmin
      .from('application_activities')
      .select(`
        activity_id,
        psic_code,
        capitalization,
        gross_sales_prev_year,
        business_activities ( name, psic_code ),
        business_branches ( branch_id, branch_name, address_line1, barangay, tenancy_type, stall_unit_numbers, is_main,
          monthly_rental, lessor_name, lessor_address, lessor_contact, lessor_email, location_zones ( name ) )
      `)
      .eq('application_no', applicationNo);

    if (activitiesError) {
      console.warn('[bplo.controller] Failed to fetch activities:', activitiesError.message);
    }

    // 2. Fetch doc_verifications (checklist) — include file_path for document viewer
    //    file_path column may not exist if migration 018 hasn't been applied yet.
    let checklist = null;
    let checklistError = null;

    const { data: checklistData, error: checklistErr1 } = await supabaseAdmin
      .from('doc_verifications')
      .select(`
        requirement_id,
        status,
        remarks,
        file_path,
        application_document_files ( file_path, unit_identifier, business_branches ( branch_name ) ),
        requirement_types (
          name,
          max_files,
          regulatory_agency_code,
          condition_description
        )
      `)
      .eq('application_no', applicationNo);

    if (checklistErr1) {
      // Fallback: query without file_path (column may not exist yet)
      const { data: fallbackData, error: fallbackErr } = await supabaseAdmin
        .from('doc_verifications')
        .select(`
          requirement_id,
          status,
          remarks,
          requirement_types (
            name,
            max_files,
            regulatory_agency_code,
            condition_description
          )
        `)
        .eq('application_no', applicationNo);

      if (fallbackErr) {
        return next(createError('Failed to fetch checklist', 500, ERROR_CODES.INTERNAL_ERROR));
      }
      checklist = (fallbackData || []).map((item) => ({ ...item, file_path: null }));
    } else {
      checklist = checklistData || [];
    }

    // 3. Fetch application_data_reviews
    const { data: dataReviews, error: reviewsError } = await supabaseAdmin
      .from('application_data_reviews')
      .select('section, status, remarks')
      .eq('application_no', applicationNo);

    if (reviewsError) {
      return next(createError('Failed to fetch data reviews', 500, ERROR_CODES.INTERNAL_ERROR));
    }

    // 4. Fetch barangay clearance status if any
    const { data: brgyClearance, error: brgyError } = await supabaseAdmin
      .from('barangay_clearances')
      .select('status')
      .eq('application_no', applicationNo)
      .maybeSingle();

    if (brgyError) {
      return next(createError('Failed to fetch barangay clearance status', 500, ERROR_CODES.INTERNAL_ERROR));
    }

    // 5. Generate signed download URLs for each document that has a file_path
    const formattedChecklist = await Promise.all(
      checklist.map(async (item) => {
        let signedUrl = null;
        let fileUrls = [];
        let fileBranchNames = [];
        const agencyCode = item.requirement_types?.regulatory_agency_code || null;
        if (!agencyCode && item.file_path) {
          try {
            const paths = item.file_path.split(',');
            for (const p of paths) {
              fileUrls.push(await generatePresignedDownloadUrl(p.trim()));
            }
            fileBranchNames = formatFileBranchNames(item.application_document_files || [], paths);
            if (fileUrls.length > 0) signedUrl = fileUrls[0];
          } catch (err) {
            // Non-fatal: log and continue without the URL
            console.warn(`[bplo.controller] Could not generate signed URL for ${item.file_path}:`, err.message);
          }
        }
        return {
          requirementId: item.requirement_id,
          label: item.requirement_types?.name || `Requirement ${item.requirement_id}`,
          status: item.status,
          remarks: item.remarks,
          filePath: agencyCode ? null : item.file_path || null,
          agencyCode,
          fileUrl: signedUrl, // First URL for backward compatibility
          fileUrls: fileUrls, // All generated URLs for multi-file viewer
          fileBranchNames,
          maxFiles: item.requirement_types?.max_files || 1,
          conditionDescription: item.requirement_types?.condition_description || null,
        };
      })
    );

    const businessData = Array.isArray(application.businesses) ? application.businesses[0] : application.businesses;
    let zoneData = null;
    if (businessData?.barangay) {
      const { data: brgy } = await supabaseAdmin
        .from('barangays')
        .select('zone_id, location_zones ( id, name, foot_traffic_level, min_capital_floor, fee_multiplier )')
        .eq('name', businessData.barangay)
        .maybeSingle();
      if (brgy?.location_zones) {
        zoneData = brgy.location_zones;
      }
    }

    return res.status(200).json(
      successResponse('Application details fetched successfully.', {
        ...application,
        relocation,
        zone: zoneData,
        activities: (activities || []).map((a) => ({
          activity_id: a.activity_id,
          name: a.business_activities?.name || `Activity ${a.activity_id}`,
          psic_code: a.psic_code || a.business_activities?.psic_code || null,
          capitalization: a.capitalization,
          gross_sales_prev_year: a.gross_sales_prev_year,
          branch: a.business_branches || null,
        })),
        checklist: formattedChecklist,
        data_reviews: dataReviews || [],
        brgy_clearance: brgyClearance || null,
      })
    );
  } catch (err) {
    return next(err);
  }
};

const getRegulatoryStatus = async (req, res, next) => {
  try {
    res.json(successResponse('Regulatory status loaded.', await getClearanceStatuses(req.params.app_no)));
  } catch (error) { next(error); }
};

const verifyApplication = async (req, res, next) => {
  try {
    const { app_no: applicationNo } = req.params;
    const input = verifySchema.parse(req.body);
    if (!clearancesComplete(await getClearanceStatuses(applicationNo))) {
      throw createError('All inter-agency regulatory clearances must be verified or not needed before BPLO approval.', 400, ERROR_CODES.INVALID_TRANSITION);
    }

    // Update checklist items first.
    for (const item of input.checklist) {
      if (item.status === 'Returned' && !item.remarks?.trim()) {
        return next(createError(
          `Remarks are required when requirement ${item.requirementId} is marked Returned.`,
          400,
          ERROR_CODES.VALIDATION_ERROR
        ));
      }

      const { error: checklistError } = await supabaseAdmin
        .from('doc_verifications')
        .update({
          status: item.status,
          remarks: item.status === 'Returned' ? item.remarks.trim() : null,
          verified_by: req.user.userId,
        })
        .eq('application_no', applicationNo)
        .eq('requirement_id', item.requirementId);

      if (checklistError) {
        if (checklistError.code === '42501') throw createError('Agency documents are reviewed by their assigned office.', 403);
        console.error('[bplo.controller] Failed checklist update:', checklistError.message);
        return next(createError(
          'Failed to update verification checklist.',
          500,
          ERROR_CODES.INTERNAL_ERROR
        ));
      }
    }

    // Validate all checklist items are resolved (Verified or Not Needed).
    const { data: checklistRows, error: checklistFetchError } = await supabaseAdmin
      .from('doc_verifications')
      .select('status')
      .eq('application_no', applicationNo);

    if (checklistFetchError) {
      console.error('[bplo.controller] Failed to load checklist rows:', checklistFetchError.message);
      return next(createError(
        'Failed to validate verification checklist.',
        500,
        ERROR_CODES.INTERNAL_ERROR
      ));
    }

    if (!checklistRows || checklistRows.length === 0) {
      return next(createError(
        'Cannot verify application without checklist records.',
        400,
        ERROR_CODES.INVALID_TRANSITION
      ));
    }

    // Guard: All doc_verifications rows must be in a terminal-pass state.
    // Terminal-pass states: 'Verified', 'Yes', 'Not Needed'.
    // 'Awaiting Issuance' blocks verification — BPLO must wait for Barangay action.
    // 'Pending', 'Returned', 'No' also block — BPLO must resolve them first.
    const PASS_STATUSES = [
      DOC_VERIFICATION_STATUS.VERIFIED,
      DOC_VERIFICATION_STATUS.YES,
      DOC_VERIFICATION_STATUS.NOT_NEEDED,
    ];

    const hasUnresolvedItems = checklistRows.some(
      (row) => !PASS_STATUSES.includes(row.status)
    );

    if (hasUnresolvedItems) {
      return next(createError(
        'All checklist items must be Verified or Not Needed before final verification.',
        400,
        ERROR_CODES.INVALID_TRANSITION
      ));
    }

    const { data: application, error: applicationError } = await supabaseAdmin.from('applications')
      .select('application_types(name)')
      .eq('application_no', applicationNo)
      .single();
    if (applicationError) throw applicationError;
    if (application?.application_types?.name === 'Amendment') return approveAmendment(req, res, next);

    // Guard: All application_data_reviews rows must be 'Verified'
    const { data: reviewRows, error: reviewFetchError } = await supabaseAdmin
      .from('application_data_reviews')
      .select('status')
      .eq('application_no', applicationNo);

    if (reviewFetchError) {
      console.error('[bplo.controller] Failed to load data review rows:', reviewFetchError.message);
      return next(createError(
        'Failed to validate data review.',
        500,
        ERROR_CODES.INTERNAL_ERROR
      ));
    }
    
    // We expect exactly 4 sections
    if (!reviewRows || reviewRows.length < 4) {
      return next(createError(
        'All data review sections must be completed before final verification.',
        400,
        ERROR_CODES.INVALID_TRANSITION
      ));
    }

    const hasUnresolvedReviews = reviewRows.some(
      (row) => row.status !== 'Verified'
    );

    if (hasUnresolvedReviews) {
       return next(createError(
        'All data review sections must be Verified before final verification.',
        400,
        ERROR_CODES.INVALID_TRANSITION
      ));
    }
    
    const calculatedData = await assessmentService.calculateFees(applicationNo);
    const updated = await assessmentService.createAssessment(applicationNo, req.user.userId, calculatedData, getClientIp(req));
    res.status(200).json(successResponse('Application approved and assessed automatically.', updated));
    if (updated.already_assessed) return;

    // Phase 9: Wire APPLICATION_VERIFIED email trigger.
    const applicant = await _resolveApplicantForEmail(applicationNo);
    if (applicant) {
      dispatchEmail({
        triggerEvent:   EMAIL_TRIGGERS.APPLICATION_VERIFIED,
        recipientEmail: applicant.email,
        applicationNo,
        payload: {
          name:         applicant.name,
          applicationNo,
          businessName: applicant.businessName,
        },
      });

      // Phase 6: Insert in-app notification
      if (applicant.userId) {
        supabaseAdmin.from('notifications').insert({
          user_id:        applicant.userId,
          application_no: applicationNo,
          type:           'APPLICATION_VERIFIED',
          title:          'Application Verified',
          message:        'Your documents have been approved and fees assessed automatically. Treasury will review the bill.',
          action_url:     `/applicant/status?id=${applicationNo}`,
        }).then(({ error }) => {
          if (error) console.error('[bplo.controller] Failed to insert verified notification:', error.message);
        });
      }
    }
  } catch (err) {
    return next(err);
  }
};

const returnApplication = async (req, res, next) => {
  try {
    const { app_no: applicationNo } = req.params;
    const input = returnSchema.parse(req.body);

    const { data: existing, error: existingError } = await supabaseAdmin
      .from('applications')
      .select('application_no, status, return_remarks, application_types(name)')
      .eq('application_no', applicationNo)
      .single();

    if (existingError || !existing) {
      return next(createError(
        'Application not found.',
        404,
        ERROR_CODES.NOT_FOUND
      ));
    }

    if (![STATUSES.PENDING, STATUSES.UNDER_REVIEW].includes(existing.status)) {
      return next(createError(
        `Application cannot be returned from status "${existing.status}".`,
        409,
        ERROR_CODES.INVALID_TRANSITION
      ));
    }

    if (existing.application_types?.name === 'Amendment') return rejectAmendment(req, res, next);

    const { data: updated, error: updateError } = await supabaseAdmin
      .from('applications')
      .update({
        status: STATUSES.RETURNED,
        return_remarks: input.remarks,
        last_updated_by: req.user.userId,
      })
      .eq('application_no', applicationNo)
      .eq('status', existing.status)
      .select('application_no, status, return_remarks, updated_at')
      .single();

    if (updateError) {
      if (updateError.code === 'PGRST116') throw createError('This application changed while you were reviewing it. Refresh and try again.', 409);
      console.error('[bplo.controller] Failed to return application:', updateError.message);
      return next(createError(
        'Failed to return application.',
        500,
        ERROR_CODES.INTERNAL_ERROR
      ));
    }

    logAction({
      userId: req.user.userId,
      action: AUDIT_ACTIONS.APPLICATION_RETURNED,
      entityType: 'applications',
      entityId: applicationNo,
      oldValue: { status: existing.status, returnRemarks: existing.return_remarks },
      newValue: { status: STATUSES.RETURNED, returnRemarks: input.remarks },
      ipAddress: getClientIp(req),
    });

    // Return response immediately — email is fire-and-forget below.
    res.status(200).json(
      successResponse('Application returned successfully.', updated)
    );

    // Phase 9: Wire APPLICATION_RETURNED email trigger.
    const applicant = await _resolveApplicantForEmail(applicationNo);
    if (applicant) {
      dispatchEmail({
        triggerEvent:   EMAIL_TRIGGERS.APPLICATION_RETURNED,
        recipientEmail: applicant.email,
        applicationNo,
        payload: {
          name:         applicant.name,
          applicationNo,
          businessName: applicant.businessName,
          remarks:      input.remarks,
        },
      });

      // Phase 3: Insert in-app notification
      if (applicant.userId) {
        supabaseAdmin.from('notifications').insert({
          user_id:        applicant.userId,
          application_no: applicationNo,
          type:           'APPLICATION_RETURNED',
          title:          'Application Returned',
          message:        input.remarks,
          action_url:     `/applicant/status?id=${applicationNo}`,
        }).then(({ error }) => {
          if (error) console.error('[bplo.controller] Failed to insert return notification:', error.message);
        });
      }
    }
  } catch (err) {
    return next(err);
  }
};

/**
 * GET /api/bplo/applications/:app_no/document/:requirement_id
 * Generates a fresh signed download URL for a specific document.
 * Used when the BPLO officer clicks a checklist item to view the document.
 */
const getDocumentUrl = async (req, res, next) => {
  try {
    const { app_no: applicationNo, requirement_id: requirementId } = req.params;

    // Try to select file_path — may not exist if migration 018 hasn't been applied
    let filePath = null;

    let docRow = null;
    let docError = null;
    const withFiles = await supabaseAdmin
      .from('doc_verifications')
      .select('file_path,requirement_types(regulatory_agency_code),application_document_files(file_path,unit_identifier,business_branches(branch_name))')
      .eq('application_no', applicationNo)
      .eq('requirement_id', parseInt(requirementId, 10))
      .single();

    if (withFiles.error) {
      const legacy = await supabaseAdmin
        .from('doc_verifications')
        .select('file_path,requirement_types(regulatory_agency_code)')
        .eq('application_no', applicationNo)
        .eq('requirement_id', parseInt(requirementId, 10))
        .single();
      docRow = legacy.data;
      docError = legacy.error;
    } else {
      docRow = withFiles.data;
    }

    if (docError) {
      // file_path column might not exist — try without it to confirm the row exists
      const { data: fallbackRow, error: fallbackErr } = await supabaseAdmin
        .from('doc_verifications')
        .select('requirement_id')
        .eq('application_no', applicationNo)
        .eq('requirement_id', parseInt(requirementId, 10))
        .single();

      if (fallbackErr || !fallbackRow) {
        return next(createError('Document record not found.', 404, ERROR_CODES.NOT_FOUND));
      }
      // Row exists but no file_path column
      return res.status(200).json(
        successResponse('No document uploaded for this requirement.', { fileUrl: null })
      );
    }

    if (docRow?.requirement_types?.regulatory_agency_code) {
      throw createError('Use the assigned agency portal to view this document.', 403);
    }
    if (!docRow || !docRow.file_path) {
      return res.status(200).json(
        successResponse('No document uploaded for this requirement.', { fileUrl: null })
      );
    }

    filePath = docRow.file_path;
    const paths = filePath.split(',');
    const fileUrls = [];
    for (const p of paths) {
      fileUrls.push(await generatePresignedDownloadUrl(p.trim()));
    }
    const fileBranchNames = formatFileBranchNames(docRow.application_document_files || [], paths);

    return res.status(200).json(
      successResponse('Document URL generated successfully.', { 
        fileUrl: fileUrls[0] || null,
        fileUrls: fileUrls,
        fileBranchNames,
      })
    );
  } catch (err) {
    return next(err);
  }
};

/**
 * GET /api/bplo/applications/completed
 * Fetch all Completed applications for the BPLO Completed Queue.
 */
const getCompletedApplications = async (req, res, next) => {
  try {
    const common = `application_no,status,submitted_at,cert_notified_at,cert_notes,application_types(name),
      businesses(business_name,bin,taxpayers(first_name,last_name))`;
    const completed = columns => supabaseAdmin.from('applications').select(columns)
      .eq('status', STATUSES.COMPLETED).order('cert_notified_at', { ascending: false, nullsFirst: false })
      .order('submitted_at', { ascending: false });
    let { data, error } = await completed(`${common},permits(permit_no,issued_at,expires_at)`);
    if (error) {
      const fallback = await completed(common);
      if (fallback.error) throw createError('Failed to fetch completed applications', 500, ERROR_CODES.INTERNAL_ERROR);
      data = fallback.data || [];
      if (data.length) {
        const { data: permits, error: permitError } = await supabaseAdmin.from('permits')
          .select('application_no,permit_no,issued_at,expires_at').in('application_no', data.map(row => row.application_no));
        if (permitError) console.warn('[bplo completed] Permit details could not be loaded:', permitError.message);
        const byApplication = new Map((permits || []).map(({ application_no, ...permit }) => [application_no, permit]));
        data = data.map(row => ({ ...row, permits: byApplication.get(row.application_no) || null }));
      }
    }

    return res.status(200).json(successResponse('Completed applications retrieved', data || []));
  } catch (err) {
    next(err);
  }
};

/**
 * POST /api/bplo/applications/:app_no/notify-ready
 * Send CERT_READY notification + email to applicant for a Completed application.
 */
const notifyApplicantReady = async (req, res, next) => {
  try {
    const { app_no } = req.params;
    const { notes } = req.body;
    const actorId = req.user.userId;

    // 1. Fetch application and verify it is Completed
    const { data: app, error: appError } = await supabaseAdmin
      .from('applications')
      .select('application_no, status, application_types(name)')
      .eq('application_no', app_no)
      .single();

    if (appError || !app) {
      return next(createError('Application not found.', 404, ERROR_CODES.NOT_FOUND));
    }
    if (app.status !== STATUSES.COMPLETED) {
      return next(createError(
        `Cannot notify: application status is "${app.status}". Only Completed applications can be notified.`,
        400, ERROR_CODES.VALIDATION_ERROR
      ));
    }
    if (app.application_types?.name === 'Amendment') {
      throw createError('A relocation does not issue a new permit.', 400);
    }

    // 2. Resolve applicant contact info
    const applicant = await _resolveApplicantForEmail(app_no);

    // 3. Insert CERT_READY in-app notification
    if (applicant?.userId) {
      const notifNotes = notes?.trim()
        ? notes.trim()
        : 'Your business permit is now ready for download in your eBPLS account.';

      await supabaseAdmin.from('notifications').insert({
        user_id: applicant.userId,
        application_no: app_no,
        type: 'CERT_READY',
        title: 'Your Business Permit is Ready!',
        message: notifNotes,
        action_url: `/applicant/status?id=${app_no}`,
      });
    }

    // 4. Dispatch email
    if (applicant?.email) {
      dispatchEmail({
        triggerEvent: EMAIL_TRIGGERS.CERT_READY_NOTIFICATION,
        recipientEmail: applicant.email,
        applicationNo: app_no,
        payload: {
          name: applicant.name,
          applicationNo: app_no,
          businessName: applicant.businessName,
          notes: notes?.trim() || null,
        }
      });
    }

    // 5. Update application record
    const updatePayload = {
      cert_notified_at: new Date().toISOString(),
      cert_notes: notes?.trim() || null,
    };

    const { error: updateError } = await supabaseAdmin
      .from('applications')
      .update(updatePayload)
      .eq('application_no', app_no);

    if (updateError) {
      console.error('[bplo.controller] cert_notified_at update failed:', updateError.message);
    }

    // 6. Audit log
    logAction({
      userId: actorId,
      action: AUDIT_ACTIONS.CERT_READY_NOTIFIED,
      entityType: 'applications',
      entityId: app_no,
      newValue: updatePayload,
      ipAddress: getClientIp(req),
    });

    return res.status(200).json(successResponse('Applicant notified successfully.', {
      applicationNo: app_no,
      notifiedAt: updatePayload.cert_notified_at,
    }));
  } catch (err) {
    next(err);
  }
};


/**
 * GET /api/bplo/amendments
 * Retrieves all pending address amendments for BPLO review.
 */
const getPendingAmendments = async (req, res, next) => {
  try {
    const { data: amendments, error } = await supabaseAdmin
      .from('business_amendments')
      .select(`
        amendment_id,
        application_no,
        amendment_type,
        old_data,
        new_data,
        status,
        submitted_at,
        businesses (
          business_id,
          bin,
          business_name,
          trade_name,
          taxpayers ( first_name, last_name, contact_no, users ( email ) )
        ),
        business_branches ( branch_id, branch_name, is_main ),
        applications!inner(status)
      `)
      .eq('status', 'Pending')
      .in('applications.status', [STATUSES.PENDING, STATUSES.UNDER_REVIEW])
      .order('submitted_at', { ascending: true });

    if (error) {
      console.error('[bplo.controller] getPendingAmendments error:', error.message);
      return next(createError('Failed to fetch pending amendments.', 500, ERROR_CODES.INTERNAL_ERROR));
    }

    return res.status(200).json(successResponse('Pending amendments retrieved.', amendments || []));
  } catch (err) {
    next(err);
  }
};

/**
 * GET /api/bplo/amendments/:app_no
 * Retrieves complete amendment details including clearances and uploaded premises documents.
 */
const getAmendmentDetails = async (req, res, next) => {
  try {
    const { app_no: applicationNo } = req.params;

    const { data: amendment, error } = await supabaseAdmin
      .from('business_amendments')
      .select(`
        amendment_id,
        application_no,
        amendment_type,
        old_data,
        new_data,
        status,
        review_remarks,
        submitted_at,
        approved_at,
        businesses (
          business_id,
          bin,
          business_name,
          trade_name,
          taxpayers ( first_name, last_name, contact_no, users ( email ) )
        ),
        business_branches ( branch_id, branch_name, is_main )
      `)
      .eq('application_no', applicationNo)
      .maybeSingle();

    if (error || !amendment) {
      return next(createError('Amendment record not found.', 404, ERROR_CODES.NOT_FOUND));
    }

    // Fetch uploaded premises documents
    const { data: docs } = await supabaseAdmin
      .from('doc_verifications')
      .select(`
        id,
        requirement_id,
        status,
        file_path,
        remarks,
        requirement_types ( id, name, description, regulatory_agency_code )
      `)
      .eq('application_no', applicationNo);

    // Generate presigned preview URLs
    const documentsWithUrls = await Promise.all(
      (docs || []).map(async (doc) => {
        let previewUrl = null;
        if (doc.file_path) {
          try {
            previewUrl = await generatePresignedDownloadUrl(doc.file_path.split(',')[0]);
          } catch (e) {
            console.warn('[bplo.controller] Failed to presign URL for', doc.file_path);
          }
        }
        return {
          ...doc,
          preview_url: previewUrl,
        };
      })
    );

    // Fetch regulatory clearances (MHO, BFB, AMILYAR)
    const { data: clearances } = await supabaseAdmin
      .from('regulatory_clearances')
      .select('agency_code, status, remarks, verified_at')
      .eq('application_no', applicationNo);

    return res.status(200).json(successResponse('Amendment details retrieved.', {
      ...amendment,
      documents: documentsWithUrls,
      clearances: clearances || [],
    }));
  } catch (err) {
    next(err);
  }
};

/**
 * PUT /api/bplo/amendments/:app_no/approve
 * Approves an address amendment and updates the branch's master record.
 */
const approveAmendment = async (req, res, next) => {
  try {
    const { app_no: applicationNo } = req.params;
    const { remarks } = req.body || {};

    const { data, error } = await supabaseAdmin.rpc('approve_address_amendment', {
      p_application_no: applicationNo,
      p_officer_id: req.user.userId,
      p_remarks: remarks?.trim() || null,
    });

    if (error) {
      if (error.code === 'P0002') return next(createError('Amendment record not found.', 404, ERROR_CODES.NOT_FOUND));
      if (error.code === '22023') return next(createError(error.message, 400, ERROR_CODES.VALIDATION_ERROR));
      console.error('[bplo.controller] approveAmendment error:', error.message);
      return next(createError('Failed to approve address amendment.', 500, ERROR_CODES.INTERNAL_ERROR));
    }

    _resolveApplicantForEmail(applicationNo).then((applicant) => {
      if (applicant && applicant.email) {
        dispatchEmail({
          triggerEvent: EMAIL_TRIGGERS.APPLICATION_APPROVED,
          recipientEmail: applicant.email,
          applicationNo,
          payload: {
            name: applicant.name,
            applicationNo,
            businessName: applicant.businessName,
            remarks: 'Your address relocation amendment has been approved. The updated branch premises have been recorded in the master business registry. You may now proceed with your annual renewal.',
          },
        });
      }
    });

    return res.status(200).json(successResponse('Address amendment approved and branch master record updated.', data));
  } catch (err) {
    next(err);
  }
};

/**
 * PUT /api/bplo/amendments/:app_no/reject
 * Rejects or returns an address amendment with required remarks.
 */
const rejectAmendment = async (req, res, next) => {
  try {
    const { app_no: applicationNo } = req.params;
    const { remarks } = req.body || {};

    if (!remarks || !remarks.trim()) {
      return next(createError('Rejection remarks are required.', 400, ERROR_CODES.VALIDATION_ERROR));
    }

    const { data, error } = await supabaseAdmin.rpc('reject_address_amendment', {
      p_application_no: applicationNo,
      p_officer_id: req.user.userId,
      p_remarks: remarks.trim(),
    });

    if (error) {
      if (error.code === 'P0002') return next(createError('Amendment record not found.', 404, ERROR_CODES.NOT_FOUND));
      if (error.code === '22023') return next(createError(error.message, 400, ERROR_CODES.VALIDATION_ERROR));
      console.error('[bplo.controller] rejectAmendment error:', error.message);
      return next(createError('Failed to reject address amendment.', 500, ERROR_CODES.INTERNAL_ERROR));
    }

    _resolveApplicantForEmail(applicationNo).then((applicant) => {
      if (applicant && applicant.email) {
        dispatchEmail({
          triggerEvent: EMAIL_TRIGGERS.APPLICATION_RETURNED,
          recipientEmail: applicant.email,
          applicationNo,
          payload: {
            name: applicant.name,
            applicationNo,
            businessName: applicant.businessName,
            remarks: remarks.trim(),
          },
        });
      }
    });

    return res.status(200).json(successResponse('Address amendment rejected.', data));
  } catch (err) {
    next(err);
  }
};

module.exports = {
  getPendingApplications,
  startReview,
  saveChecklist,
  getApplicationDetails,
  getRegulatoryStatus,
  getDocumentUrl,
  reviewApplication,
  verifyApplication,
  returnApplication,
  getCompletedApplications,
  notifyApplicantReady,
  getPendingAmendments,
  getAmendmentDetails,
  approveAmendment,
  rejectAmendment,
};
