const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { pathToFileURL } = require('node:url');
const express = require('express');
const { PGlite } = require('@electric-sql/pglite');
const { PDFDocument, PDFRawStream, decodePDFRawStream } = require('pdf-lib');

const { computeAssessment } = require('../src/utils/assessment-engine');
const { parseAssessmentConfig } = require('../src/utils/assessment-config.schemas');
const { generateTOPPDF } = require('../src/services/pdf.service');
const { BranchRequirementsSchema, UAFSubmissionPayloadSchema } = require('../src/utils/validators');

const applicant = '11111111-1111-4111-8111-111111111111';
const bploOfficer = '22222222-2222-4222-8222-222222222222';
const adminUser = '33333333-3333-4333-8333-333333333333';

const migrations = [
  '001_roles.sql', '004_businesses.sql', '005_applications.sql', '006_verifications.sql',
  '008_treasury.sql', '010_permits.sql', '011_audit_logs.sql', '012_email_notifications.sql',
  '015_design_gaps_fix.sql', '018_doc_verifications_file_path.sql', '030_barangays_lookup.sql',
  '032_add_fixed_amount_to_fees.sql', '034_requirements_revision.sql', '035_requirements_revision_updates.sql',
  '036_fee_schedule.sql', '037_fix_tiered_activity_match.sql', '038_activity_metric_count.sql',
  '039_fix_activity_matches.sql', '043_location_mismatch.sql', '044_location_zones_and_centroids.sql',
  '045_applicant_fields_and_tenancy.sql', '047_automatic_assessment.sql', '048_payment_proof_schema.sql',
  '049_multi_branch_and_bin_schema.sql', '050_regulatory_roles_and_clearances.sql', '051_atomic_payment_verification.sql',
  '052_renewal_hub_and_selective_renewal.sql', '053_business_amendments.sql', '054_expiry_notifications_and_audit.sql',
  '055_psic_rental_gender_penalty.sql', '056_privacy_expiry_and_approved.sql', '057_atomic_otc_and_expiry_delivery.sql',
  '058_super_admin_and_permit_layout.sql', '059_apartment_clearances_and_fee_schedules.sql',
  '060_application_cancellation.sql', '061_allow_refiling_after_cancellation.sql',
];

let db;

before(async () => {
  db = new PGlite();
  await db.exec(`
    CREATE ROLE anon;
    CREATE ROLE authenticated;
    CREATE ROLE service_role BYPASSRLS;
    CREATE SCHEMA auth;
    CREATE SCHEMA storage;
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT NULL::uuid $$;
    CREATE TABLE storage.buckets (id TEXT PRIMARY KEY, name TEXT, public BOOLEAN, file_size_limit INTEGER, allowed_mime_types TEXT[]);
    CREATE TABLE storage.objects (bucket_id TEXT);
    CREATE TABLE users (user_id UUID PRIMARY KEY, role_id INTEGER, email VARCHAR(255), is_active BOOLEAN DEFAULT true);
    CREATE TABLE taxpayers (taxpayer_id UUID PRIMARY KEY, user_id UUID UNIQUE REFERENCES users(user_id), first_name TEXT, last_name TEXT);
    CREATE FUNCTION public.set_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.updated_at=now(); RETURN NEW; END $$;
    CREATE FUNCTION public.is_admin() RETURNS boolean LANGUAGE sql AS $$ SELECT false $$;
    CREATE FUNCTION public.auth_taxpayer_id() RETURNS uuid LANGUAGE sql AS $$ SELECT NULL::uuid $$;
    CREATE FUNCTION public.auth_user_role() RETURNS text LANGUAGE sql AS $$ SELECT 'Admin'::text $$;
  `);
  for (const name of migrations) {
    await db.exec(readFileSync(join(__dirname, '../supabase/migrations', name), 'utf8'));
  }
  await db.query(`INSERT INTO users(user_id, role_id, email)
    SELECT $1, role_id, 'applicant@example.test' FROM roles WHERE role_name='Applicant'`, [applicant]);
  await db.query(`INSERT INTO users(user_id, role_id, email)
    SELECT $1, role_id, 'bplo@example.test' FROM roles WHERE role_name='BPLO_Officer'`, [bploOfficer]);
  await db.query(`INSERT INTO users(user_id, role_id, email)
    SELECT $1, role_id, 'admin@example.test' FROM roles WHERE role_name='Admin'`, [adminUser]);
  await db.query("INSERT INTO taxpayers VALUES ($1, $1, 'Marco', 'Villanueva')", [applicant]);
});

after(async () => {
  await db?.close();
});

async function assessmentInputs(appNo) {
  return (await db.query('SELECT get_assessment_inputs($1) AS source', [appNo])).rows[0].source;
}

function pdfContainsText(pdfDoc, text) {
  const hex = Buffer.from(text, 'latin1').toString('hex').toUpperCase();
  return pdfDoc.context.enumerateIndirectObjects().some(([, object]) => {
    if (!(object instanceof PDFRawStream)) return false;
    const content = Buffer.from(decodePDFRawStream(object).decode()).toString('latin1');
    return content.includes(text) || content.includes(hex);
  });
}

test('client validation and server requirements enforce one clearance per door and flag missing uploads', async () => {
  const { validateWizardStep, validApartmentUnits, buildSubmissionPayload } = await import(
    pathToFileURL(join(__dirname, '../../ebpls-frontend/src/utils/uafForm.js'))
  );

  // One-door and three-door validation vs empty/duplicate doors
  assert.equal(validApartmentUnits(['1A']), true);
  assert.equal(validApartmentUnits(['1A', '1B', '1C']), true);
  assert.equal(validApartmentUnits([]), false);
  assert.equal(validApartmentUnits(['1A', '']), false);
  assert.equal(validApartmentUnits(['1A', '1a']), false);

  const branch2 = '55555555-5555-4555-8555-555555555555';
  const form = {
    step1: {
      type_id: 1, org_type_id: 1, business_name: 'Three Door Suites',
      applicant_gender: 'Male', male_employees: 1, female_employees: 0, lgu_male_employees: 1, lgu_female_employees: 0,
    },
    step2: {
      branches: [
        {
          branch_key: 'main', branch_name: 'Main Building', address_line1: '10 Rizal St', barangay: 'Bayate',
          tenancy_type: 'Owned Commercial', apartment_units: ['101', '102', '103'],
          lineOfBusinesses: [{ name: 'Apartment', capital_investment: '100000', gross_sales_prev_year: '0' }],
        },
        {
          branch_key: branch2, branch_name: 'Convenience Annex', address_line1: '12 Mabini St', barangay: 'Dita',
          tenancy_type: 'Owned Commercial', apartment_units: ['ignored-when-not-apartment'],
          lineOfBusinesses: [{ name: 'Mini Mart', capital_investment: '50000', gross_sales_prev_year: '0' }],
        },
      ],
    },
    step3: {},
    step4: {
      documents: [
        { requirement_id: 1, branch_key: 'main', unit_identifier: '101', files: [{ file_path: `${applicant}/d101.pdf`, file_name: 'd101.pdf' }] },
        { requirement_id: 1, branch_key: 'main', unit_identifier: '102', files: [{ file_path: `${applicant}/d102.pdf`, file_name: 'd102.pdf' }] },
        // Missing door 103 intentionally
        { requirement_id: 1, branch_key: branch2, files: [{ file_path: `${applicant}/annex.pdf`, file_name: 'annex.pdf' }] },
      ],
    },
    step5: { attestation_agreed: true },
  };

  const requirements = [
    { id: 1, name: 'Barangay Business Clearance', branch_key: 'main', unit_identifier: '101', max_files: 1 },
    { id: 1, name: 'Barangay Business Clearance', branch_key: 'main', unit_identifier: '102', max_files: 1 },
    { id: 1, name: 'Barangay Business Clearance', branch_key: 'main', unit_identifier: '103', max_files: 1 },
    { id: 1, name: 'Barangay Business Clearance', branch_key: branch2, max_files: 1 },
  ];

  assert.deepEqual(validateWizardStep(3, form), []);
  const step4Errors = validateWizardStep(4, form, requirements);
  assert.equal(step4Errors.length, 1);
  assert.match(step4Errors[0], /door 103/);

  // Adding 3rd door clears Step 4 and strips apartment_units from non-apartment branch in submission payload
  form.step4.documents.push({
    requirement_id: 1, branch_key: 'main', unit_identifier: '103', files: [{ file_path: `${applicant}/d103.pdf`, file_name: 'd103.pdf' }],
  });
  assert.deepEqual(validateWizardStep(4, form, requirements), []);
  const payload = buildSubmissionPayload({ ...form, step5: { attestation_agreed: true } }, requirements);
  assert.deepEqual(payload.branches[0].apartment_units, ['101', '102', '103']);
  assert.deepEqual(payload.branches[1].apartment_units, []);
  const parsed = UAFSubmissionPayloadSchema.parse({ ...payload, privacy_agreed: true });
  assert.equal(parsed.branches.length, 2);

  // BranchRequirementsSchema rejects duplicate door identifiers and accepts multi-branch apartment/non-apartment mix
  assert.equal(BranchRequirementsSchema.safeParse({
    type_id: 1, org_type_id: 1,
    branches: [
      { branch_key: 'main', tenancy_type: 'Owned Commercial', activity_names: ['Apartment'], apartment_units: ['101', '102', '103'] },
      { branch_key: branch2, tenancy_type: 'Owned Commercial', activity_names: ['Mini Mart'] },
    ],
  }).success, true);
  assert.equal(BranchRequirementsSchema.safeParse({
    type_id: 1, org_type_id: 1,
    branches: [{ branch_key: 'main', tenancy_type: 'Owned Commercial', activity_names: ['Apartment'], apartment_units: ['101', '101'] }],
  }).success, false);
});

test('multi-door and mixed collect_with_permit rates compute exact per-door charges and ignore non-apartment branches', async () => {
  const { rows: [{ id: aptId }] } = await db.query("SELECT id FROM business_activities WHERE name='Apartment'");
  const { rows: [{ id: martId }] } = await db.query("SELECT id FROM business_activities WHERE name='Mini Mart'");
  const { rows: [{ id: reqId }] } = await db.query("SELECT id FROM requirement_types WHERE name='Barangay Business Clearance'");
  const branch2 = '66666666-6666-4666-8666-666666666666';
  const branch3 = '77777777-7777-4777-8777-777777777777';

  // Non-apartment case: produces zero apartment_clearances
  const nonAptPayload = {
    business_name: 'Plain Mart', type_id: 1, org_type_id: 1, privacy_agreed: true,
    tenancy_type: 'Owned Commercial', address_line1: '5 Rizal St', barangay: 'Bayate',
    activities: [{ activity_id: martId, capitalization: 20000, gross_sales_prev_year: 0 }],
    documents: [{ requirement_id: reqId, file_path: `${applicant}/mart.pdf` }],
  };
  const { rows: [{ app_no: nonAptApp }] } = await db.query(
    'SELECT submit_applicant_application($1, $2::jsonb) AS app_no',
    [applicant, JSON.stringify(nonAptPayload)]
  );
  const nonAptCalc = computeAssessment(await assessmentInputs(nonAptApp));
  assert.deepEqual(nonAptCalc.context.apartment_clearances, []);
  assert.equal(nonAptCalc.lineItems.find(i => i.name === 'Barangay Clearance (Apartment Doors)'), undefined);

  // Configure Bayate (3 doors, collect_with_permit=true, PHP 25/door) and Dita (1 door, collect_with_permit=false, PHP 40/door)
  await db.exec(`
    DELETE FROM barangay_door_rates;
    INSERT INTO barangay_door_rates(barangay_id, effective_from, rate_per_door, collect_with_permit, is_active)
    SELECT id, CURRENT_DATE - 2, CASE name WHEN 'Bayate' THEN 25.00 ELSE 40.00 END, name = 'Bayate', true
    FROM barangays WHERE name IN ('Bayate', 'Dita');
    INSERT INTO barangay_door_rates(barangay_id, effective_from, rate_per_door, collect_with_permit, is_active)
    SELECT id, CURRENT_DATE + 5, 999.00, true, true FROM barangays WHERE name = 'Bayate';
  `);

  // 3 doors in Bayate + 1 door in Dita (same '1A' allowed in a different branch) + 1 non-apartment branch in Bayate
  const multiPayload = {
    business_name: 'Liliw Three Door Suites',
    type_id: 1,
    org_type_id: 1,
    privacy_agreed: true,
    branches: [
      {
        branch_key: 'main', branch_name: 'Bayate Suites', address_line1: '10 Bayate Rd', barangay: 'Bayate',
        tenancy_type: 'Owned Commercial',
        activities: [{ activity_id: aptId, capitalization: 100000, gross_sales_prev_year: 0 }],
      },
      {
        branch_key: branch2, branch_name: 'Dita Suites', address_line1: '20 Dita Rd', barangay: 'Dita',
        tenancy_type: 'Owned Commercial',
        activities: [{ activity_id: aptId, capitalization: 50000, gross_sales_prev_year: 0 }],
      },
      {
        branch_key: branch3, branch_name: 'Bayate Mart', address_line1: '30 Bayate Rd', barangay: 'Bayate',
        tenancy_type: 'Owned Commercial',
        activities: [{ activity_id: martId, capitalization: 30000, gross_sales_prev_year: 0 }],
      },
    ],
    documents: [
      { requirement_id: reqId, branch_key: 'main', unit_identifier: '1A', file_path: `${applicant}/bayate-1A.pdf` },
      { requirement_id: reqId, branch_key: 'main', unit_identifier: '1B', file_path: `${applicant}/bayate-1B.pdf` },
      { requirement_id: reqId, branch_key: 'main', unit_identifier: '1C', file_path: `${applicant}/bayate-1C.pdf` },
      { requirement_id: reqId, branch_key: branch2, unit_identifier: '1A', file_path: `${applicant}/dita-1A.pdf` },
      { requirement_id: reqId, branch_key: branch3, file_path: `${applicant}/mart-branch.pdf` },
    ],
  };

  const { rows: [{ app_no: multiApp }] } = await db.query(
    'SELECT submit_applicant_application($1, $2::jsonb) AS app_no',
    [applicant, JSON.stringify(multiPayload)]
  );

  // Duplicate door unit identifier on same branch is rejected by DB unique index
  await assert.rejects(db.query(
    `INSERT INTO application_document_files(application_no, requirement_id, branch_id, file_path, position, unit_identifier)
     SELECT application_no, requirement_id, branch_id, $1, 99, '1a'
     FROM application_document_files WHERE application_no = $2 AND unit_identifier = '1A' LIMIT 1`,
    [`${applicant}/dup.pdf`, multiApp]
  ), { code: '23505' });

  const calc = computeAssessment(await assessmentInputs(multiApp));
  const doorFee = calc.lineItems.find(item => item.name === 'Barangay Clearance (Apartment Doors)');
  assert.equal(doorFee.amount, 75);
  assert.equal(doorFee.computation, 'Bayate Suites: 3 door(s) × PHP 25.00');
  assert.equal(calc.context.apartment_clearances.length, 2);
  const ditaSummary = calc.context.apartment_clearances.find(c => c.branch_name === 'Dita Suites');
  assert.equal(ditaSummary.door_count, 1);
  assert.equal(ditaSummary.rate_per_door, 40);
  assert.equal(ditaSummary.subtotal, 40);
  assert.equal(ditaSummary.collect_with_permit, false);
});

test('submission validation, BPLO door mapping, Returned/Renewal flows, Admin rate protection, and TOP PDF work end-to-end', async () => {
  // Validate door rate schema constraints
  assert.throws(() => parseAssessmentConfig('barangay_door_rates', {
    barangay_id: 1, effective_from: '2026-12-01', rate_per_door: -5,
  }));
  const validDoorRate = parseAssessmentConfig('barangay_door_rates', {
    barangay_id: 1, effective_from: '2026-12-01', rate_per_door: 25, collect_with_permit: true, is_active: true,
  });
  assert.equal(validDoorRate.rate_per_door, 25);

  const pendingQueries = [];
  const audits = [];
  const sampleRequirements = [
    { id: 1, name: 'Barangay Business Clearance', sort_order: 1, max_files: 1, is_conditional: false, requirement_conditions: [] },
  ];
  const sampleActivities = [{ id: 21, name: 'Apartment', is_active: true, psic_code: '6810' }];
  const sampleAppDetails = {
    application_no: 'APP-APT-001',
    status: 'Under Review',
    type_id: 1,
    businesses: {
      business_name: 'Three Door Suites',
      barangay: 'Bayate',
      taxpayers: { first_name: 'Marco', last_name: 'Villanueva', users: { email: 'marco@example.test' } },
    },
  };
  const sampleDocFiles = [
    { file_path: `${applicant}/1A.pdf`, position: 2, unit_identifier: '1B', business_branches: { branch_key: 'main', branch_name: 'Bayate Suites' } },
    { file_path: `${applicant}/1B.pdf`, position: 1, unit_identifier: '1A', business_branches: { branch_key: 'main', branch_name: 'Bayate Suites' } },
    { file_path: `${applicant}/1C.pdf`, position: 3, unit_identifier: '1C', business_branches: { branch_key: 'main', branch_name: 'Bayate Suites' } },
  ];

  const mockSupabase = {
    from(table) {
      const builder = {
        select() { return this; },
        insert() { return this; },
        update() { return this; },
        delete() { return this; },
        eq() { return this; },
        order() { return this; },
        limit() { return this; },
        single() { return this; },
        maybeSingle() { return this; },
        then(resolve, reject) {
          const next = pendingQueries.shift();
          assert.equal(table, next.table);
          return Promise.resolve({ data: next.data ?? null, error: next.error ?? null }).then(resolve, reject);
        },
      };
      return builder;
    },
    storage: {
      from(bucket) {
        return {
          async info(path) {
            if (bucket === 'documents' && path.includes('missing')) return { data: null, error: { message: 'Missing' } };
            return { data: { size: 2048, contentType: 'application/pdf' }, error: null };
          },
          async download() { return { data: null }; },
        };
      },
    },
    async rpc() {
      return { data: 'APP-APT-001', error: null };
    },
  };

  function stub(modulePath, exports) {
    const id = require.resolve(modulePath);
    require.cache[id] = { id, filename: id, loaded: true, exports };
  }
  stub('../src/config/supabase', { supabaseAdmin: mockSupabase });
  stub('../src/services/audit.service', {
    AUDIT_ACTIONS: require('../src/utils/constants').AUDIT_ACTIONS,
    logAction: async entry => { audits.push(entry); },
  });
  stub('../src/services/storage.service', {
    generatePresignedDownloadUrl: async path => `https://storage.test/${path}`,
    generatePresignedUploadUrl: async () => ({ signedUrl: 'https://storage.test/upload', path: 'x' }),
  });
  stub('../src/services/email.service', { dispatchEmail() {}, EMAIL_TRIGGERS: {} });

  for (const file of [
    '../src/services/requirement.service',
    '../src/services/applicant-submission.service',
    '../src/controllers/admin.controller',
    '../src/controllers/application.controller',
    '../src/controllers/bplo.controller',
    '../src/controllers/document.controller',
    '../src/routes/admin.routes',
    '../src/routes/application.routes',
    '../src/routes/bplo.routes',
    '../src/routes/document.routes',
  ]) {
    delete require.cache[require.resolve(file)];
  }

  stub('../src/middlewares/auth.middleware', {
    authenticate(req, res, next) {
      const role = req.headers['x-test-role'];
      if (!role) return res.status(401).json({ success: false });
      req.user = { userId: bploOfficer, taxpayerId: applicant, roleName: role };
      next();
    },
  });

  const { submitApplicantApplication } = require('../src/services/applicant-submission.service');
  const { authenticate } = require('../src/middlewares/auth.middleware');
  const { authorize } = require('../src/middlewares/rbac.middleware');
  const { errorHandler } = require('../src/middlewares/error.middleware');

  // Server submission rejects missing 3rd door and duplicate file reused across 2 doors
  const threeDoorSubmission = {
    type_id: 1, org_type_id: 1, business_name: 'Three Door Suites', privacy_agreed: true, attestation_agreed: true,
    branches: [{
      branch_key: 'main', branch_name: 'Bayate Suites', address_line1: '10 Bayate Rd', barangay: 'Bayate',
      tenancy_type: 'Owned Commercial', apartment_units: ['1A', '1B', '1C'],
      activities: [{ name: 'Apartment', capitalization: 100000 }],
    }],
    documents: [
      { requirement_id: 1, branch_key: 'main', unit_identifier: '1A', file_path: `${applicant}/1A.pdf` },
      { requirement_id: 1, branch_key: 'main', unit_identifier: '1B', file_path: `${applicant}/1B.pdf` },
    ],
  };
  pendingQueries.push(
    { table: 'businesses', data: null },
    { table: 'requirement_types', data: sampleRequirements },
    { table: 'organization_types', data: { name: 'Sole Proprietorship' } },
  );
  await assert.rejects(submitApplicantApplication(applicant, threeDoorSubmission), /door 1C/);

  pendingQueries.push(
    { table: 'businesses', data: null },
    { table: 'requirement_types', data: sampleRequirements },
    { table: 'organization_types', data: { name: 'Sole Proprietorship' } },
  );
  await assert.rejects(submitApplicantApplication(applicant, {
    ...threeDoorSubmission,
    documents: [
      ...threeDoorSubmission.documents,
      { requirement_id: 1, branch_key: 'main', unit_identifier: '1C', file_path: `${applicant}/1A.pdf` },
    ],
  }), /separate file/);

  pendingQueries.push(
    { table: 'businesses', data: null },
    { table: 'requirement_types', data: sampleRequirements },
    { table: 'organization_types', data: { name: 'Sole Proprietorship' } },
    { table: 'business_activities', data: sampleActivities[0] },
  );
  assert.equal(await submitApplicantApplication(applicant, {
    ...threeDoorSubmission,
    documents: [
      ...threeDoorSubmission.documents,
      { requirement_id: 1, branch_key: 'main', unit_identifier: '1C', file_path: `${applicant}/1C.pdf` },
    ],
  }), 'APP-APT-001');

  const app = express();
  app.use(express.json());
  app.use('/api/admin', authenticate, authorize('Admin'), require('../src/routes/admin.routes'));
  app.use('/api/applications', require('../src/routes/application.routes'));
  app.use('/api/bplo', authenticate, authorize('BPLO_Officer', 'Admin'), require('../src/routes/bplo.routes'));
  app.use('/api/documents', require('../src/routes/document.routes'));
  app.use(errorHandler);

  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    async function call(path, { method = 'GET', body, role = 'BPLO_Officer', binary = false } = {}) {
      const res = await fetch(base + path, {
        method,
        headers: { 'Content-Type': 'application/json', ...(role ? { 'x-test-role': role } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return {
        status: res.status,
        body: binary ? Buffer.from(await res.arrayBuffer()) : await res.json(),
      };
    }

    // BPLO details & document URL match each file to its branch and door
    pendingQueries.push(
      { table: 'applications', data: sampleAppDetails },
      { table: 'application_activities', data: [] },
      { table: 'doc_verifications', data: [{
        requirement_id: 1, status: 'Pending', remarks: null,
        file_path: `${applicant}/1A.pdf,${applicant}/1B.pdf,${applicant}/1C.pdf`,
        application_document_files: [
          { file_path: `${applicant}/1A.pdf`, unit_identifier: '1A', business_branches: { branch_name: 'Bayate Suites' } },
          { file_path: `${applicant}/1B.pdf`, unit_identifier: '1B', business_branches: { branch_name: 'Bayate Suites' } },
          { file_path: `${applicant}/1C.pdf`, unit_identifier: '1C', business_branches: { branch_name: 'Bayate Suites' } },
        ],
        requirement_types: { name: 'Barangay Business Clearance', max_files: 1 },
      }] },
      { table: 'application_data_reviews', data: [] },
      { table: 'barangay_clearances', data: null },
      { table: 'barangays', data: { zone_id: 3, location_zones: { id: 3, name: 'Zone 3', fee_multiplier: 0.8 } } },
    );
    const details = await call('/api/bplo/applications/APP-APT-001');
    assert.equal(details.status, 200);
    assert.deepEqual(details.body.data.checklist[0].fileBranchNames, [
      'Bayate Suites · Door 1A',
      'Bayate Suites · Door 1B',
      'Bayate Suites · Door 1C',
    ]);

    pendingQueries.push({
      table: 'doc_verifications',
      data: {
        file_path: `${applicant}/1A.pdf,${applicant}/1B.pdf`,
        requirement_types: { regulatory_agency_code: null },
        application_document_files: [
          { file_path: `${applicant}/1A.pdf`, unit_identifier: '1A', business_branches: { branch_name: 'Bayate Suites' } },
          { file_path: `${applicant}/1B.pdf`, unit_identifier: '1B', business_branches: { branch_name: 'Bayate Suites' } },
        ],
      },
    });
    const docUrl = await call('/api/bplo/applications/APP-APT-001/document/1');
    assert.equal(docUrl.status, 200);
    assert.deepEqual(docUrl.body.data.fileBranchNames, ['Bayate Suites · Door 1A', 'Bayate Suites · Door 1B']);

    // Returned edit form orders apartment_units by position
    pendingQueries.push(
      {
        table: 'applications',
        data: {
          application_no: 'APP-APT-001', status: 'Returned', type_id: 1,
          businesses: {
            business_name: 'Three Door Suites', org_type_id: 1, tenancy_type: 'Owned Commercial',
            business_branches: [{ branch_id: 'br-1', branch_key: 'main', branch_name: 'Bayate Suites', is_main: true }],
          },
        },
      },
      { table: 'application_activities', data: [{ branch_id: 'br-1', capitalization: 100000, gross_sales_prev_year: 0, business_activities: { name: 'Apartment' } }] },
      { table: 'application_data_reviews', data: [] },
      { table: 'doc_verifications', data: [{ requirement_id: 1, status: 'Returned', file_path: `${applicant}/1B.pdf`, application_document_files: sampleDocFiles, requirement_types: { name: 'Barangay Business Clearance' } }] },
    );
    const editRes = await call('/api/applications/APP-APT-001/edit', { role: 'Applicant' });
    assert.equal(editRes.status, 200);
    assert.deepEqual(editRes.body.data.step2.branches[0].apartment_units, ['1A', '1B', '1C']);

    // Renewal pre-fill returns apartment_units for the renewed branch
    pendingQueries.push(
      { table: 'businesses', data: { business_id: 'biz-apt', business_name: 'Three Door Suites', is_retired: false } },
      { table: 'permits', data: [{ permit_no: 'BP-APT-1', application_no: 'APP-APT-001' }] },
      { table: 'business_branches', data: [{ branch_id: 'br-1', branch_key: 'main', branch_name: 'Bayate Suites', is_main: true }] },
      { table: 'application_activities', data: [{ activity_id: 21, branch_id: 'br-1', business_activities: { id: 21, name: 'Apartment' } }] },
      { table: 'application_document_files', data: [{ branch_id: 'br-1', unit_identifier: '1A' }, { branch_id: 'br-1', unit_identifier: '1B' }, { branch_id: 'br-1', unit_identifier: '1C' }] },
    );
    const renewalData = await call('/api/applications/business/biz-apt/renewal-data', { role: 'Applicant' });
    assert.equal(renewalData.status, 200);
    assert.deepEqual(renewalData.body.data.branches[0].apartment_units, ['1A', '1B', '1C']);

    // Admin cannot activate 'Barangay Clearance (Apartment Doors)' directly in fee_types, and deleting door rates audits oldValue
    pendingQueries.push({
      table: 'fee_types',
      data: { id: 9, name: 'Barangay Clearance (Apartment Doors)', computation_basis: 'Fixed', is_active: false },
    });
    const blockedFee = await call('/api/admin/master-data/fee_types/9', {
      method: 'PUT', role: 'Admin', body: { is_active: true },
    });
    assert.equal(blockedFee.status, 400);
    assert.match(blockedFee.body.message, /Barangay Door Rates/);

    const doorRateRow = { id: 4, ...validDoorRate };
    pendingQueries.push({ table: 'barangay_door_rates', data: doorRateRow }, { table: 'barangay_door_rates', data: null });
    const deletedRate = await call('/api/admin/master-data/barangay_door_rates/4', { method: 'DELETE', role: 'Admin' });
    assert.equal(deletedRate.status, 200);
    assert.deepEqual(audits.at(-1).oldValue, doorRateRow);

    // Built-in TOP PDF displays per-door computation even when apartmentClearances falls back to line item computation
    const topDoc = await PDFDocument.load(await generateTOPPDF({
      applicationNo: 'APP-APT-001',
      businessName: 'Three Door Suites',
      ownerName: 'Marco Villanueva',
      assessedAt: '2026-12-01T08:00:00Z',
      lineItems: [{
        name: 'Barangay Clearance (Apartment Doors)',
        amount: 75,
        computation: 'Bayate Suites: 3 door(s) × PHP 25.00',
      }],
      totalAmount: 75,
    }));
    assert.ok(pdfContainsText(topDoc, 'Barangay Clearance (Apartment Doors)'));
    assert.ok(pdfContainsText(topDoc, 'PHP 75.00'));
    assert.ok(pdfContainsText(topDoc, 'Bayate Suites: 3 door(s)'));
    assert.equal(pendingQueries.length, 0);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});
