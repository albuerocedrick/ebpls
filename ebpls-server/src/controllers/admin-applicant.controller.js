const { createHash } = require('node:crypto');
const { supabaseAdmin } = require('../config/supabase');
const { createError } = require('../middlewares/error.middleware');
const { logAction, AUDIT_ACTIONS } = require('../services/audit.service');
const { generatePresignedDownloadUrl } = require('../services/storage.service');

const documentFields = `
  doc_verifications(requirement_id,status,remarks,file_path,requirement_types(name),
    application_document_files(file_path,position,unit_identifier,business_branches(branch_name)))
`;

const firstRecord = value => Array.isArray(value) ? value[0] : value;

function collectDocuments(application) {
  const documents = (application.doc_verifications || []).flatMap(requirement => {
    const stored = [...(requirement.application_document_files || [])]
      .sort((left, right) => left.position - right.position);
    const entries = stored.length ? stored : (requirement.file_path || '').split(',')
      .map(path => path.trim()).filter(Boolean).map(file_path => ({ file_path }));
    return entries.map(file => ({
      path: file.file_path,
      bucket: 'documents',
      label: requirement.requirement_types?.name || 'Supporting document',
      status: requirement.status,
      remarks: requirement.remarks,
      branch: file.business_branches?.branch_name,
      unit: file.unit_identifier,
    }));
  });

  const assessment = firstRecord(application.assessments);
  const proof = firstRecord(assessment?.transactions)?.proof_file_path;
  if (proof) documents.push({ path: proof, bucket: 'proof-of-payments', label: 'Payment proof' });

  return documents.map(({ path, bucket, ...document }) => ({
    path,
    bucket,
    document: {
      ...document,
      id: createHash('sha256').update(bucket + '/' + path).digest('hex'),
      fileName: path.split('/').at(-1)?.replace(/^\d+_/, '') || document.label,
    },
  }));
}

async function getApplication(appNo, fields) {
  const { data, error } = await supabaseAdmin.from('applications').select(fields)
    .eq('application_no', appNo).maybeSingle();
  if (error) throw createError('Unable to load the applicant record.', 500);
  if (!data) throw createError('Application not found.', 404);
  return data;
}

function auditAccess(req, action, data) {
  return logAction({
    userId: req.user.userId,
    action,
    entityType: 'applications',
    entityId: req.params.app_no,
    newValue: data,
    ipAddress: req.ip || null,
    required: true,
  });
}

async function getApplicationApplicant(req, res, next) {
  try {
    const application = await getApplication(req.params.app_no, `
      application_no,status,submitted_at,created_at,updated_at,return_remarks,
      privacy_agreed,privacy_agreed_at,cancelled_at,cancellation_reason,
      application_short_payments(amount_received,recorded_at,requested_at,requested_reason,resolved_at,resolution_note),
      application_types(name),
      businesses(
        business_id,taxpayer_id,bin,business_name,trade_name,dti_sec_cda_reg_no,
        is_franchise,franchisor_name,address_line1,barangay,city,province,latitude,longitude,
        is_retired,applicant_gender,male_employees,female_employees,lgu_male_employees,lgu_female_employees,
        organization_types(name),
        taxpayers(first_name,middle_name,last_name,suffix,tin_no,contact_no,address_line1,barangay,city,province,
          users(email,is_active,created_at)),
        business_branches(branch_name,branch_key,barangay,address_line1,latitude,longitude,tenancy_type,stall_unit_numbers,
          monthly_rental,lessor_name,lessor_contact,lessor_address,lessor_email,is_active)
      ),
      application_activities(id,psic_code,capitalization,gross_sales_prev_year,metric_count,
        business_activities(name),business_branches(branch_name)),
      ${documentFields},
      assessments(total_amount,penalty_amount,penalty_reason,bmbe_exempt,created_at,
        assessment_line_items(id,amount,computation,fee_types(name)),
        transactions(transaction_id,tendered_type,amount_due,amount_tendered,change_amount,or_number,paid_at,
          verification_status,rejection_reason,payment_reference_no,payment_date,proof_file_path)),
      permits(permit_no,issued_at,expires_at)
    `);
    const applicantDocuments = collectDocuments(application).map(item => item.document);
    const { data: history, error } = await supabaseAdmin.from('applications')
      .select('application_no,status,submitted_at,application_types(name),businesses!inner(business_name)')
      .eq('businesses.taxpayer_id', application.businesses.taxpayer_id)
      .neq('application_no', application.application_no).order('created_at', { ascending: false });
    if (error) throw createError('Unable to load the applicant’s application history.', 500);
    await auditAccess(req, AUDIT_ACTIONS.APPLICANT_RECORD_VIEWED);

    // Return file references only; access to the underlying object is audited separately.
    const {
      doc_verifications: documentReviews,
      assessments: assessmentResult, ...record
    } = application;
    const assessment = firstRecord(assessmentResult);
    if (assessment) {
      const transaction = firstRecord(assessment.transactions);
      const { proof_file_path: proofPath, ...payment } = transaction || {};
      assessment.transactions = transaction ? payment : null;
    }
    res.setHeader('Cache-Control', 'no-store');
    return res.json({ success: true, data: { ...record, assessment, documents: applicantDocuments, history } });
  } catch (error) { return next(error); }
}

async function getApplicantDocument(req, res, next) {
  try {
    const application = await getApplication(req.params.app_no, `${documentFields},assessments(transactions(proof_file_path))`);
    const file = collectDocuments(application).find(item => item.document.id === req.params.document);
    if (!file) throw createError('Applicant document not found.', 404);
    const url = await generatePresignedDownloadUrl(file.path, 300, file.bucket);
    await auditAccess(req, AUDIT_ACTIONS.APPLICANT_DOCUMENT_VIEWED, { document_id: file.document.id });
    res.setHeader('Cache-Control', 'no-store');
    return res.json({ success: true, data: { url } });
  } catch (error) { return next(error); }
}

module.exports = { getApplicationApplicant, getApplicantDocument };
