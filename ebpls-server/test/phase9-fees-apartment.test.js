const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { PGlite } = require('@electric-sql/pglite');
const { computeAssessment } = require('../src/utils/assessment-engine');
const { BranchRequirementsSchema, RenewalSubmissionPayloadSchema } = require('../src/utils/validators');

const applicant = '11111111-1111-4111-8111-111111111111';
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
  '058_super_admin_and_permit_layout.sql',
  '059_apartment_clearances_and_fee_schedules.sql', '060_application_cancellation.sql',
  '061_allow_refiling_after_cancellation.sql', '062_admin_search_and_relocation_retry.sql',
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
    CREATE TABLE taxpayers (taxpayer_id UUID PRIMARY KEY, user_id UUID UNIQUE REFERENCES users(user_id), first_name TEXT, last_name TEXT, middle_name TEXT);
    CREATE FUNCTION public.set_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.updated_at=now(); RETURN NEW; END $$;
    CREATE FUNCTION public.is_admin() RETURNS boolean LANGUAGE sql AS $$ SELECT false $$;
    CREATE FUNCTION public.auth_taxpayer_id() RETURNS uuid LANGUAGE sql AS $$ SELECT NULL::uuid $$;
    CREATE FUNCTION public.auth_user_role() RETURNS text LANGUAGE sql AS $$ SELECT 'Admin'::text $$;
  `);
  for (const name of migrations) await db.exec(readFileSync(join(__dirname, '../supabase/migrations', name), 'utf8'));
  await db.query(`INSERT INTO users(user_id, role_id, email)
    SELECT $1,role_id,'applicant@example.test' FROM roles WHERE role_name='Applicant'`, [applicant]);
  await db.query("INSERT INTO taxpayers VALUES ($1,$1,'Apartment','Owner','Sample')", [applicant]);
});

after(async () => { await db?.close(); });

test('door slots use an independent file per identifier, including selective renewals', async () => {
  const data = { type_id: 2, org_type_id: 1, branches: [
    { branch_key: '99999999-9999-4999-8999-999999999999', tenancy_type: 'Owned Commercial', activity_names: ['Apartment'], apartment_units: ['1A', '1B'] },
  ] };
  assert.ok(BranchRequirementsSchema.safeParse(data).success);
  assert.equal(BranchRequirementsSchema.safeParse({ ...data, branches: [{ ...data.branches[0], apartment_units: ['1A', ' 1a '] }] }).success, false);

  const { documentFiles, normalizeDraftFormData } = await import('../../ebpls-frontend/src/utils/uafForm.js');
  const draft = normalizeDraftFormData({ step4: { documents: ['1A', '1B'].map(unit => ({
    requirement_id: 1, branch_key: 'annex', unit_identifier: unit, file_path: `owner/${unit}.pdf`,
  })) } });
  assert.equal(documentFiles(draft.step4.documents, { id: 1, branch_key: 'annex', unit_identifier: '1A' })[0].file_path, 'owner/1A.pdf');
  assert.equal(documentFiles(draft.step4.documents, { id: 1, branch_key: 'annex', unit_identifier: '1B' })[0].file_path, 'owner/1B.pdf');
  assert.deepEqual(documentFiles(draft.step4.documents, { id: 1, branch_key: 'annex' }), []);
});

test('submission stores door ownership and snapshots only effective and approved fees', async () => {
  const { rows: [{ id: activityId }] } = await db.query("SELECT id FROM business_activities WHERE name='Apartment'");
  const { rows: [{ id: requirementId }] } = await db.query("SELECT id FROM requirement_types WHERE name='Barangay Business Clearance'");
  const branch = { tenancy_type: 'Owned Commercial', address_line1: '100 Sample Street',
    activities: [{ activity_id: activityId, capitalization: 50000, gross_sales_prev_year: 0 }] };
  const branches = [
    { ...branch, branch_key: 'main', branch_name: 'Main branch', barangay: 'Bayate', apartment_units: ['1A', '1B'] },
    { ...branch, branch_key: 'annex', branch_name: 'Annex', barangay: 'Dita', apartment_units: ['1A'] },
  ];
  const documents = branches.flatMap(branch => branch.apartment_units.map(unit => ({
    requirement_id: requirementId, branch_key: branch.branch_key, unit_identifier: unit, file_path: `${applicant}/${branch.branch_key}-${unit}.pdf`,
  })));
  const payload = { business_name: 'Sample Apartments', type_id: 1, org_type_id: 1, privacy_agreed: true, branches, documents };
  const { rows: [{ app_no: appNo }] } = await db.query('SELECT submit_applicant_application($1,$2::jsonb) AS app_no', [applicant, JSON.stringify(payload)]);
  const { rows: files } = await db.query(`SELECT br.branch_key, f.unit_identifier FROM application_document_files f
    JOIN business_branches br USING (branch_id) WHERE f.application_no=$1 ORDER BY f.position`, [appNo]);
  assert.deepEqual(files, documents.map(({ branch_key, unit_identifier }) => ({ branch_key, unit_identifier })));

  const assessmentInputs = async applicationNo => (await db.query('SELECT get_assessment_inputs($1) AS inputs', [applicationNo])).rows[0].inputs;
  const fee = (assessment, name) => assessment.lineItems.find(item => item.name === name);
  const inactive = computeAssessment(await assessmentInputs(appNo));
  assert.equal(inactive.lineItems.length, 8);
  assert.equal(fee(inactive, 'Business Tax').amount, 2000);
  assert.equal(inactive.context.apartment_clearances[0].subtotal, null);

  await db.exec(`INSERT INTO business_tax_schedules(effective_from,renewal_rate,new_business_basis,new_business_rate,is_active) VALUES
    (CURRENT_DATE - 1, .01, 'Capital', .005, true), (CURRENT_DATE + 2, .03, 'Capital', .03, true);
    INSERT INTO barangay_door_rates(barangay_id,effective_from,rate_per_door,collect_with_permit,is_active)
    SELECT id,CURRENT_DATE-1,CASE name WHEN 'Bayate' THEN 25 ELSE 50 END,name='Bayate',true FROM barangays WHERE name IN ('Bayate','Dita');
    INSERT INTO barangay_door_rates(barangay_id,effective_from,rate_per_door,collect_with_permit,is_active)
    SELECT id,CURRENT_DATE,900,true,false FROM barangays WHERE name='Bayate';`);
  const inputs = await assessmentInputs(appNo);
  const configured = computeAssessment(inputs);
  assert.equal(fee(configured, 'Business Tax').amount, 500);
  assert.equal(fee(configured, 'Barangay Clearance (Apartment Doors)').amount, 50);
  assert.match(fee(configured, 'Barangay Clearance (Apartment Doors)').computation, /Main branch: 2 door/);
  assert.equal(configured.context.apartment_clearances.find(branch => branch.barangay === 'Dita').subtotal, 50);

  await db.query("UPDATE applications SET status='Returned' WHERE application_no=$1", [appNo]);
  const correctedDocuments = documents.map((document, index) => index === 1 ? {
    ...document, unit_identifier: '1C', file_path: `${applicant}/main-1C.pdf`,
  } : document);
  const correctedBranches = [{ ...branches[0], apartment_units: ['1A', '1C'] }, branches[1]];
  const corrected = { ...payload, application_no: appNo, branches: correctedBranches, documents: correctedDocuments };
  assert.equal((await db.query('SELECT submit_applicant_application($1,$2::jsonb) AS app_no', [applicant, JSON.stringify(corrected)])).rows[0].app_no, appNo);
  const stored = await db.query(`SELECT unit_identifier FROM application_document_files WHERE application_no=$1 ORDER BY position`, [appNo]);
  assert.deepEqual(stored.rows.map(row => row.unit_identifier), ['1A', '1C', '1A']);

  await db.query(`INSERT INTO permits(application_no,permit_no,issued_at,expires_at,issued_by)
    VALUES ($1,'PHASE9-VALID',now(),now()+interval '1 year',$2)`, [appNo, applicant]);
  const { rows: [annex] } = await db.query(`SELECT br.business_id, br.branch_id FROM business_branches br
    JOIN applications a USING (business_id) WHERE a.application_no=$1 AND br.branch_key='annex'`, [appNo]);
  const renewalPayload = RenewalSubmissionPayloadSchema.parse({ business_id: annex.business_id, privacy_agreed: true,
    branches: [{ ...branches[1], branch_id: annex.branch_id }], documents: [documents[2]] });
  const { rows: [{ app_no: renewalNo }] } = await db.query('SELECT submit_renewal_application($1,$2::jsonb) AS app_no', [applicant, JSON.stringify(renewalPayload)]);
  const renewal = await assessmentInputs(renewalNo);
  assert.equal(renewal.apartment_clearances.length, 1);
  assert.equal(renewal.apartment_clearances[0].branch_id, annex.branch_id);
  assert.equal(renewal.activities[0].gross_sales_declared, true);
  assert.equal(fee(computeAssessment(renewal), 'Business Tax').amount, 0);
  await db.query('UPDATE application_activities SET gross_sales_declared=false WHERE application_no=$1', [renewalNo]);
  const undeclared = await assessmentInputs(renewalNo);
  assert.throws(() => computeAssessment(undeclared), /requires a gross sales declaration/);

  assert.equal((await db.query('SELECT get_taxpayer_approved_businesses($1) AS businesses', [applicant])).rows[0].businesses[0].pending_renewal_app_no, renewalNo);
  await assert.rejects(db.query('SELECT submit_renewal_application($1,$2::jsonb)', [applicant, JSON.stringify(renewalPayload)]), /already in progress/);
  assert.equal((await db.query('SELECT cancel_application($1,$2,$3,$4) AS outcome',
    [renewalNo, applicant, 'Plans changed', 'cancel'])).rows[0].outcome, 'Cancelled');
  const { rows: [{ businesses: [approved] }] } = await db.query('SELECT get_taxpayer_approved_businesses($1) AS businesses', [applicant]);
  assert.equal(approved.permit_no, 'PHASE9-VALID');
  assert.equal(approved.has_pending_renewal, false);
  assert.equal(approved.pending_renewal_app_no, null);
  const { rows: [{ app_no: nextRenewal }] } = await db.query('SELECT submit_renewal_application($1,$2::jsonb) AS app_no', [applicant, JSON.stringify(renewalPayload)]);
  assert.notEqual(nextRenewal, renewalNo);

  const search = async (name, status, page = 1) => (await db.query(
    'SELECT search_admin_applications($1,$2,$3,1) AS result', [name, status, page],
  )).rows[0].result;
  const byName = await search('aPaRtMeNt OwNeR', null);
  assert.equal(byName.total, 3);
  assert.equal(byName.data.length, 1);
  assert.equal(byName.data[0].taxpayer_name, 'Apartment Owner');
  assert.notEqual((await search('Apartment Sample Owner', null, 2)).data[0].application_no, byName.data[0].application_no);
  assert.equal((await search('Sample Apartments', 'Cancelled')).data[0].application_no, renewalNo);
  assert.equal((await search('%', null)).total, 0);
  assert.equal((await db.query(`SELECT has_function_privilege('authenticated',
    'search_admin_applications(text,text,integer,integer)', 'EXECUTE') AS allowed`)).rows[0].allowed, false);

  const relocation = {
    business_id: annex.business_id, branch_id: annex.branch_id,
    new_address_line1: '101 Relocation Street', new_barangay: 'Bayate',
    new_tenancy_type: 'Owned Commercial', documents: [documents[2]],
  };
  const fileRelocation = async () => (await db.query('SELECT submit_address_amendment($1,$2::jsonb) AS app_no',
    [applicant, JSON.stringify(relocation)])).rows[0].app_no;
  const approve = app => db.query('SELECT approve_address_amendment($1,$2,NULL)', [app, applicant]);
  const firstRelocation = await fileRelocation();
  await assert.rejects(fileRelocation(), /already pending review/);
  await assert.rejects(approve(firstRelocation), /documents must be verified/);
  await db.query('SELECT cancel_application($1,$2,$3,$4)', [firstRelocation, applicant, 'Plans changed', 'cancel']);
  await assert.rejects(approve(firstRelocation), /no longer awaiting review/);
  const newRelocation = await fileRelocation();
  assert.notEqual(newRelocation, firstRelocation);
  await db.query("UPDATE doc_verifications SET status='Verified' WHERE application_no=$1", [newRelocation]);
  await db.query("UPDATE regulatory_clearances SET status='Verified' WHERE application_no=$1", [newRelocation]);
  await approve(newRelocation);
  const { rows: [updatedBranch] } = await db.query('SELECT address_line1, barangay FROM business_branches WHERE branch_id=$1', [annex.branch_id]);
  assert.deepEqual(updatedBranch, { address_line1: relocation.new_address_line1, barangay: relocation.new_barangay });
});
