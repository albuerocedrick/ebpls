const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { PGlite } = require('@electric-sql/pglite');
const { computeAssessment } = require('../src/utils/assessment-engine');
const { UAFSubmissionPayloadSchema, RenewalSubmissionPayloadSchema } = require('../src/utils/validators');
const { AUDIT_ACTIONS } = require('../src/utils/constants');

const applicantUser = '11111111-1111-4111-8111-111111111111';
const bploUser = '22222222-2222-4222-8222-222222222222';
const treasuryUser = '33333333-3333-4333-8333-333333333333';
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
    CREATE TABLE users (user_id UUID PRIMARY KEY, role_id INTEGER, email TEXT, is_active BOOLEAN DEFAULT true);
    CREATE TABLE taxpayers (taxpayer_id UUID PRIMARY KEY, user_id UUID UNIQUE REFERENCES users(user_id), first_name TEXT, last_name TEXT);
    CREATE FUNCTION public.set_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.updated_at=now(); RETURN NEW; END $$;
    CREATE FUNCTION public.is_admin() RETURNS boolean LANGUAGE sql AS $$ SELECT false $$;
    CREATE FUNCTION public.auth_taxpayer_id() RETURNS uuid LANGUAGE sql AS $$ SELECT NULL::uuid $$;
    CREATE FUNCTION public.auth_user_role() RETURNS text LANGUAGE sql AS $$ SELECT 'Admin'::text $$;
  `);

  const migrations = [
    '001_roles.sql', '004_businesses.sql', '005_applications.sql', '006_verifications.sql',
    '008_treasury.sql', '010_permits.sql', '011_audit_logs.sql', '012_email_notifications.sql',
    '015_design_gaps_fix.sql', '018_doc_verifications_file_path.sql', '030_barangays_lookup.sql', '034_requirements_revision.sql',
    '035_requirements_revision_updates.sql', '038_activity_metric_count.sql', '043_location_mismatch.sql',
    '044_location_zones_and_centroids.sql', '045_applicant_fields_and_tenancy.sql', '032_add_fixed_amount_to_fees.sql',
    '036_fee_schedule.sql', '037_fix_tiered_activity_match.sql', '039_fix_activity_matches.sql', '047_automatic_assessment.sql', '048_payment_proof_schema.sql',
    '049_multi_branch_and_bin_schema.sql', '050_regulatory_roles_and_clearances.sql',
    '051_atomic_payment_verification.sql', '052_renewal_hub_and_selective_renewal.sql',
    '053_business_amendments.sql', '054_expiry_notifications_and_audit.sql',
    '055_psic_rental_gender_penalty.sql'
  ];

  for (const name of migrations) {
    await db.exec(readFileSync(join(__dirname, '../supabase/migrations', name), 'utf8'));
  }

  await db.query(`INSERT INTO users(user_id, role_id, email) SELECT $1, role_id, 'applicant@example.test' FROM roles WHERE role_name='Applicant'`, [applicantUser]);
  await db.query(`INSERT INTO users(user_id, role_id, email) SELECT $1, role_id, 'bplo@example.test' FROM roles WHERE role_name='BPLO_Officer'`, [bploUser]);
  await db.query(`INSERT INTO users(user_id, role_id, email) SELECT $1, role_id, 'treasury@example.test' FROM roles WHERE role_name='Treasury_Officer'`, [treasuryUser]);
  await db.query(`INSERT INTO taxpayers VALUES ($1, $1, 'Juan', 'Dela Cruz')`, [applicantUser]);
});

after(async () => {
  await db?.close();
});

test('055 backfills PSIC codes for seeded business activities', async () => {
  const { rows: missing } = await db.query(`SELECT name FROM business_activities WHERE psic_code IS NULL`);
  assert.equal(missing.length, 0, 'All seeded business_activities must have a PSIC code');

  const { rows: samples } = await db.query(`
    SELECT name, psic_code FROM business_activities WHERE name IN ('Mini Mart', 'General Merchandise / Retail Trade')
  `);
  const byName = Object.fromEntries(samples.map((r) => [r.name, r.psic_code]));
  assert.equal(byName['Mini Mart'], '4711');
  assert.equal(byName['General Merchandise / Retail Trade'], '4719');
});

test('submit_applicant_application persists PSIC, rental details, gender, and employees (and keeps legacy compatibility)', async () => {
  const payload = {
    type_id: 1,
    org_type_id: 1,
    business_name: 'Liliw Shoe Hub',
    applicant_gender: 'Female',
    male_employees: 3,
    female_employees: 5,
    lgu_male_employees: 2,
    lgu_female_employees: 4,
    branches: [
      {
        branch_key: 'main',
        branch_name: 'Main Store',
        address_line1: '15 Rizal St',
        barangay: 'Rizal (Poblacion)',
        tenancy_type: 'Rented',
        monthly_rental: 8500,
        lessor_name: 'Pedro Reyes',
        lessor_address: '10 Mabini St, Liliw',
        lessor_contact: '09171234567',
        lessor_email: 'pedro@example.test',
        stall_unit_numbers: [],
        activities: [
          { activity_id: 1, psic_code: '47711', capitalization: 50000, gross_sales_prev_year: 0 },
        ],
      },
    ],
    documents: [
      { requirement_id: 1, branch_key: 'main', file_path: `${applicantUser}/brgy.pdf` },
    ],
  };

  const { rows: [{ submit_applicant_application: appNo }] } = await db.query(
    `SELECT submit_applicant_application($1, $2::jsonb)`,
    [applicantUser, JSON.stringify(payload)]
  );
  assert.ok(appNo.startsWith('APP-'));

  const { rows: [biz] } = await db.query(`
    SELECT b.applicant_gender, b.male_employees, b.female_employees, b.lgu_male_employees, b.lgu_female_employees,
           b.monthly_rental, b.lessor_name, bb.monthly_rental AS branch_rental
    FROM applications a
    JOIN businesses b USING (business_id)
    JOIN business_branches bb ON bb.business_id = b.business_id AND bb.is_main = true
    WHERE a.application_no = $1
  `, [appNo]);

  assert.equal(biz.applicant_gender, 'Female');
  assert.equal(biz.male_employees, 3);
  assert.equal(biz.female_employees, 5);
  assert.equal(biz.lgu_male_employees, 2);
  assert.equal(biz.lgu_female_employees, 4);
  assert.equal(Number(biz.monthly_rental), 8500);
  assert.equal(biz.lessor_name, 'Pedro Reyes');
  assert.equal(Number(biz.branch_rental), 8500);

  const { rows: [act] } = await db.query(`
    SELECT psic_code FROM application_activities WHERE application_no = $1
  `, [appNo]);
  assert.equal(act.psic_code, '47711');

  // Legacy single-location payload without new fields must still succeed cleanly
  const legacyPayload = {
    type_id: 1,
    org_type_id: 1,
    business_name: 'Legacy Sari-Sari',
    address_line1: '100 Bayate Rd',
    barangay: 'Bayate',
    tenancy_type: 'Owned Commercial',
    stall_unit_numbers: [],
    activities: [{ activity_id: 1, capitalization: 20000 }],
    documents: [{ requirement_id: 1, file_path: `${applicantUser}/legacy.pdf` }],
  };
  const { rows: [{ submit_applicant_application: legacyAppNo }] } = await db.query(
    `SELECT submit_applicant_application($1, $2::jsonb)`,
    [applicantUser, JSON.stringify(legacyPayload)]
  );
  const { rows: [legacyAct] } = await db.query(`
    SELECT psic_code FROM application_activities WHERE application_no = $1
  `, [legacyAppNo]);
  assert.equal(legacyAct.psic_code, '4719', 'PSIC should fall back to business_activities.psic_code');
});

test('set_assessment_penalty updates total, audits changes, and works with BMBE + finalize', async () => {
  assert.equal(AUDIT_ACTIONS.PENALTY_UPDATED, 'PENALTY_UPDATED');

  const { rows: [app] } = await db.query(`SELECT application_no FROM applications WHERE application_no LIKE 'APP-%' LIMIT 1`);
  const appNo = app.application_no;

  // Complete checks and regulatory clearances so BPLO approval succeeds
  await db.query(`UPDATE doc_verifications SET status = 'Verified' WHERE application_no = $1`, [appNo]);
  await db.query(`UPDATE regulatory_clearances SET status = 'Verified' WHERE application_no = $1`, [appNo]);
  for (const section of ['business_details', 'location', 'business_activities', 'financial_declaration']) {
    await db.query(`INSERT INTO application_data_reviews(application_no, section, status) VALUES ($1, $2, 'Verified')`, [appNo, section]);
  }

  const { rows: [{ get_assessment_inputs: source }] } = await db.query(`SELECT get_assessment_inputs($1)`, [appNo]);
  const calc = computeAssessment(source);
  await db.query(
    `SELECT approve_and_assess_application($1, $2, $3::jsonb, '127.0.0.1')`,
    [appNo, bploUser, JSON.stringify(calc)]
  );

  // Unauthorized role rejected
  await assert.rejects(
    db.query(`SELECT set_assessment_penalty($1, $2, 250, 'Late renewal')`, [appNo, applicantUser]),
    { code: '42501' }
  );

  // Penalty > 0 requires reason
  await assert.rejects(
    db.query(`SELECT set_assessment_penalty($1, $2, 250, '')`, [appNo, treasuryUser]),
    { code: '22023' }
  );

  // Apply 250.50 penalty
  const { rows: [{ set_assessment_penalty: updated }] } = await db.query(
    `SELECT set_assessment_penalty($1, $2, 250.50, 'Late renewal surcharge')`,
    [appNo, treasuryUser]
  );
  assert.equal(Number(updated.penalty_amount), 250.5);
  assert.equal(Number(updated.total_amount), Number((calc.totalAmount + 250.5).toFixed(2)));

  // Apply BMBE exemption — must preserve penalty_amount in total_amount
  const btItem = calc.lineItems.find((i) => i.is_business_tax);
  const { rows: [{ set_assessment_bmbe_exemption: bmbe }] } = await db.query(
    `SELECT set_assessment_bmbe_exemption($1, $2, true, $3, 'LGU-BMBE-2026', 'Verified DTI BMBE')`,
    [appNo, treasuryUser, `${treasuryUser}/bmbe.pdf`]
  );
  assert.equal(Number(bmbe.total_amount), Number((calc.totalAmount - btItem.amount + 250.5).toFixed(2)));

  // Finalize TOP must pass balanced check (sum(line_items) + penalty_amount = total_amount)
  const { rows: [{ finalize_automatic_assessment: fin }] } = await db.query(
    `SELECT finalize_automatic_assessment($1, $2)`,
    [appNo, treasuryUser]
  );
  assert.equal(fin.already_finalized, false);

  // Reset penalty to 0 before payment
  const { rows: [{ set_assessment_penalty: cleared }] } = await db.query(
    `SELECT set_assessment_penalty($1, $2, 0, NULL)`,
    [appNo, treasuryUser]
  );
  assert.equal(Number(cleared.penalty_amount), 0);
  assert.equal(Number(cleared.total_amount), Number((calc.totalAmount - btItem.amount).toFixed(2)));

  // Client roles cannot execute set_assessment_penalty directly
  const { rows: [priv] } = await db.query(`
    SELECT has_function_privilege('authenticated', 'set_assessment_penalty(varchar,uuid,numeric,text)', 'EXECUTE') AS can_exec
  `);
  assert.equal(priv.can_exec, false);
});

test('Zod validators accept Phase 1 fields (and empty optional strings) as well as legacy payloads', () => {
  const validNew = UAFSubmissionPayloadSchema.parse({
    type_id: 1,
    org_type_id: 1,
    business_name: 'Test Biz',
    applicant_gender: 'Male',
    male_employees: 2,
    female_employees: 3,
    lgu_male_employees: '',
    attestation_agreed: true,
    privacy_agreed: true,
    branches: [{
      branch_key: 'main',
      branch_name: 'Main',
      address_line1: '123 St',
      barangay: 'Bayate',
      tenancy_type: 'Rented',
      monthly_rental: '5000',
      lessor_name: 'Maria',
      lessor_email: '',
      activities: [{ name: 'Mini Mart', psic_code: '4711', capitalization: 10000 }],
    }],
  });
  assert.equal(validNew.applicant_gender, 'Male');
  assert.equal(validNew.lgu_male_employees, 0);
  assert.equal(validNew.branches[0].monthly_rental, 5000);
  assert.equal(validNew.branches[0].lessor_email, null);
  assert.equal(validNew.branches[0].activities[0].psic_code, '4711');

  const validRenewal = RenewalSubmissionPayloadSchema.parse({
    business_id: '11111111-1111-4111-8111-111111111111',
    privacy_agreed: true,
    applicant_gender: '',
    male_employees: 1,
    female_employees: 2,
    branches: [{
      branch_name: 'Main',
      address_line1: '123 St',
      barangay: 'Bayate',
      tenancy_type: 'Owned Commercial',
      monthly_rental: '',
      activities: [{ activity_id: 1, psic_code: '4719', gross_sales_prev_year: 100000 }],
    }],
  });
  assert.equal(validRenewal.applicant_gender, null);
  assert.equal(validRenewal.branches[0].monthly_rental, null);
  assert.equal(validRenewal.branches[0].activities[0].psic_code, '4719');

  const legacy = {
    type_id: 1,
    org_type_id: 1,
    business_name: 'Legacy rental',
    address_line1: '1 St',
    barangay: 'Bayate',
    tenancy_type: 'Rented',
    monthly_rental: 100,
    activities: [{ name: 'Mini Mart', capitalization: 10000 }],
    attestation_agreed: true,
    privacy_agreed: true,
  };
  assert.equal(UAFSubmissionPayloadSchema.parse(legacy).monthly_rental, 100);
  assert.throws(() => UAFSubmissionPayloadSchema.parse({ ...legacy, monthly_rental: -100 }));
});

test('Phase 4 rental clearing, renewal persistence, and unchanged fee computation', async () => {
  // Owned Commercial ignores/clears rental fields even if supplied in payload
  const ownedPayload = {
    type_id: 1,
    org_type_id: 1,
    business_name: 'Owned Bakery',
    applicant_gender: 'Male',
    male_employees: 15,
    female_employees: 20,
    branches: [{
      branch_key: 'main',
      branch_name: 'Main Bakery',
      address_line1: '20 Rizal St',
      barangay: 'Bayate',
      tenancy_type: 'Owned Commercial',
      monthly_rental: 9999,
      lessor_name: 'Should Clear',
      activities: [{ activity_id: 1, psic_code: '4719', capitalization: 40000 }],
    }],
    documents: [{ requirement_id: 1, branch_key: 'main', file_path: `${applicantUser}/owned.pdf` }],
  };
  const { rows: [{ submit_applicant_application: ownedAppNo }] } = await db.query(
    `SELECT submit_applicant_application($1, $2::jsonb)`,
    [applicantUser, JSON.stringify(ownedPayload)]
  );

  const { rows: [ownedBiz] } = await db.query(`
    SELECT b.business_id, b.monthly_rental, b.lessor_name, b.male_employees, bb.branch_id
    FROM applications a
    JOIN businesses b USING (business_id)
    JOIN business_branches bb ON bb.business_id = b.business_id AND bb.is_main = true
    WHERE a.application_no = $1
  `, [ownedAppNo]);
  assert.equal(ownedBiz.monthly_rental, null);
  assert.equal(ownedBiz.lessor_name, null);
  assert.equal(ownedBiz.male_employees, 15);

  // Mark owned application completed with a permit so renewal can run
  await db.query(`UPDATE applications SET status = 'Completed' WHERE application_no = $1`, [ownedAppNo]);
  await db.query(`INSERT INTO permits (application_no, permit_no, expires_at, issued_by) VALUES ($1, 'BP-2026-PHASE4', '2026-12-31', $2)`, [ownedAppNo, treasuryUser]);

  // Renewal updates gender, employees, rental, and PSIC
  const renewalPayload = {
    business_id: ownedBiz.business_id,
    org_type_id: 1,
    applicant_gender: 'Female',
    male_employees: 4,
    female_employees: 6,
    lgu_male_employees: 3,
    lgu_female_employees: 5,
    branches: [{
      branch_id: ownedBiz.branch_id,
      branch_key: 'main',
      branch_name: 'Main Bakery',
      address_line1: '20 Rizal St',
      barangay: 'Bayate',
      tenancy_type: 'Rented',
      monthly_rental: 12500,
      lessor_name: 'Ana Cruz',
      stall_unit_numbers: [],
      is_main: true,
      activities: [{ activity_id: 1, psic_code: '1071-01', capitalization: 40000, gross_sales_prev_year: 150000 }],
    }],
    documents: [{ requirement_id: 1, branch_key: 'main', file_path: `${applicantUser}/ren.pdf` }],
  };
  const { rows: [{ submit_renewal_application: renAppNo }] } = await db.query(
    `SELECT submit_renewal_application($1, $2::jsonb)`,
    [applicantUser, JSON.stringify(renewalPayload)]
  );
  assert.ok(renAppNo.startsWith('APP-'));

  const { rows: [renewedBiz] } = await db.query(`
    SELECT b.applicant_gender, b.male_employees, b.female_employees, b.monthly_rental, b.lessor_name,
           bb.monthly_rental AS branch_rental, aa.psic_code
    FROM applications a
    JOIN businesses b USING (business_id)
    JOIN business_branches bb ON bb.business_id = b.business_id AND bb.is_main = true
    JOIN application_activities aa ON aa.application_no = a.application_no
    WHERE a.application_no = $1
  `, [renAppNo]);
  assert.equal(renewedBiz.applicant_gender, 'Female');
  assert.equal(renewedBiz.male_employees, 4);
  assert.equal(renewedBiz.female_employees, 6);
  assert.equal(Number(renewedBiz.monthly_rental), 12500);
  assert.equal(Number(renewedBiz.branch_rental), 12500);
  assert.equal(renewedBiz.lessor_name, 'Ana Cruz');
  assert.equal(renewedBiz.psic_code, '1071-01');

  // Verify assessment fee engine produces identical 8-item fees regardless of employee count
  await db.query(`UPDATE doc_verifications SET status = 'Verified' WHERE application_no = $1`, [renAppNo]);
  await db.query(`UPDATE regulatory_clearances SET status = 'Verified' WHERE application_no = $1`, [renAppNo]);
  for (const section of ['business_details', 'location', 'business_activities', 'financial_declaration']) {
    await db.query(`INSERT INTO application_data_reviews(application_no, section, status) VALUES ($1, $2, 'Verified')`, [renAppNo, section]);
  }
  const { rows: [{ get_assessment_inputs: srcLarge }] } = await db.query(`SELECT get_assessment_inputs($1)`, [renAppNo]);
  const calcLarge = computeAssessment(srcLarge);
  assert.equal(calcLarge.lineItems.length, 8);
  await db.query(`UPDATE businesses SET male_employees = 0, female_employees = 0 WHERE business_id = $1`, [ownedBiz.business_id]);
  const { rows: [{ get_assessment_inputs: srcZero }] } = await db.query(`SELECT get_assessment_inputs($1)`, [renAppNo]);
  const calcZero = computeAssessment(srcZero);
  assert.equal(calcLarge.totalAmount, calcZero.totalAmount);
});
