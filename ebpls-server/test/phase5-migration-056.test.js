const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { PGlite } = require('@electric-sql/pglite');
const { UAFSubmissionPayloadSchema, RenewalSubmissionPayloadSchema } = require('../src/utils/validators');
const { AUDIT_ACTIONS, EMAIL_TRIGGERS } = require('../src/utils/constants');

const applicant = '11111111-1111-4111-8111-111111111111';
const officer = '22222222-2222-4222-8222-222222222222';
const otherApplicant = '33333333-3333-4333-8333-333333333333';
const migration = name => readFileSync(join(__dirname, '../supabase/migrations', name), 'utf8');
const activity = { activity_id: 1, name: 'Sample activity', capitalization: 40000, gross_sales_prev_year: 70000 };
const branch = {
  branch_key: 'main', branch_name: 'Main branch', address_line1: '100 Sample Street',
  barangay: 'Bayate', tenancy_type: 'Owned Commercial', activities: [activity],
};
const form = { business_name: 'Sample Shop', type_id: 1, org_type_id: 1, attestation_agreed: true, branches: [branch] };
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
  for (const name of [
    '001_roles.sql', '004_businesses.sql', '005_applications.sql', '006_verifications.sql',
    '008_treasury.sql', '010_permits.sql', '011_audit_logs.sql', '012_email_notifications.sql',
    '015_design_gaps_fix.sql', '018_doc_verifications_file_path.sql', '030_barangays_lookup.sql',
    '032_add_fixed_amount_to_fees.sql', '034_requirements_revision.sql', '035_requirements_revision_updates.sql',
    '036_fee_schedule.sql', '037_fix_tiered_activity_match.sql', '038_activity_metric_count.sql',
    '039_fix_activity_matches.sql', '043_location_mismatch.sql', '044_location_zones_and_centroids.sql',
    '045_applicant_fields_and_tenancy.sql', '047_automatic_assessment.sql', '048_payment_proof_schema.sql',
    '049_multi_branch_and_bin_schema.sql', '050_regulatory_roles_and_clearances.sql', '051_atomic_payment_verification.sql',
    '052_renewal_hub_and_selective_renewal.sql', '053_business_amendments.sql', '054_expiry_notifications_and_audit.sql',
    '055_psic_rental_gender_penalty.sql',
  ]) await db.exec(migration(name));
  for (const [userId, role, email] of [
    [applicant, 'Applicant', 'applicant@example.test'],
    [officer, 'BPLO_Officer', 'officer@example.test'],
    [otherApplicant, 'Applicant', 'another@example.test'],
  ]) {
    await db.query('INSERT INTO users(user_id, role_id, email) SELECT $1, role_id, $2 FROM roles WHERE role_name=$3', [userId, email, role]);
  }
  await db.query("INSERT INTO taxpayers VALUES ($1,$1,'Sample','Owner'),($2,$2,'Another','Owner')", [applicant, otherApplicant]);
  const { id } = await business('Legacy Business');
  await permit(id, 'LEGACY', '2025-12-31T23:59:59+08:00', { issuedAt: '2025-01-01T00:00:00+08:00' });
  await db.query("SELECT log_permit_expiry_notification('BP-LEGACY',$1,60)", [id]);
  await db.exec(migration('056_privacy_expiry_and_approved.sql'));
});

after(async () => { await db?.close(); });

async function business(name, owner = applicant) {
  const { rows: [row] } = await db.query(`INSERT INTO businesses(taxpayer_id,business_name,org_type_id,barangay,tenancy_type)
    VALUES ($1,$2,1,'Bayate','Owned Commercial') RETURNING business_id AS id`, [owner, name]);
  return row;
}

async function permit(businessId, suffix, expiresAt, {
  issuedAt = '2026-01-01T00:00:00+08:00', typeId = 1, applicationNo = `APP-056-${suffix}`,
} = {}) {
  if (applicationNo.startsWith('APP-056-')) {
    await db.query("INSERT INTO applications(application_no,business_id,type_id,status) VALUES ($1,$2,$3,'Completed')", [applicationNo, businessId, typeId]);
  } else {
    await db.query("UPDATE applications SET status='Completed' WHERE application_no=$1", [applicationNo]);
  }
  await db.query(`INSERT INTO permits(application_no,permit_no,issued_at,expires_at,issued_by)
    VALUES ($1,$2,$3,$4,$5)`, [applicationNo, `BP-${suffix}`, issuedAt, expiresAt, officer]);
}

async function submit(payload, renewal = false) {
  const rpc = renewal ? 'submit_renewal_application' : 'submit_applicant_application';
  const { rows: [{ app_no }] } = await db.query(`SELECT ${rpc}($1,$2::jsonb) AS app_no`, [applicant, JSON.stringify(payload)]);
  return app_no;
}

async function consent(appNo) {
  const { rows: [row] } = await db.query(`SELECT privacy_agreed, privacy_agreed_at::text
    FROM applications WHERE application_no=$1`, [appNo]);
  return row;
}

test('056 preserves legacy applications and stores only explicit, server-timestamped consent', async () => {
  const legacy = { privacy_agreed: true, privacy_agreed_at: null };
  assert.deepEqual(await consent('APP-056-LEGACY'), legacy);
  const olderClientAppNo = await submit(form);
  assert.deepEqual(await consent(olderClientAppNo), legacy);
  const { branches, ...header } = form;
  const { branch_key, branch_name, ...mainBranch } = branches[0];
  const single = await submit({ ...header, ...mainBranch, privacy_agreed: true });
  assert.ok((await consent(single)).privacy_agreed_at);
  for (const value of [false, 'true', null]) {
    await assert.rejects(submit({ ...form, privacy_agreed: value }), { code: '22023' });
  }
  await db.query("UPDATE applications SET status='Returned' WHERE application_no=$1", [olderClientAppNo]);
  assert.equal(await submit({ ...form, application_no: olderClientAppNo, privacy_agreed: true, privacy_agreed_at: '1980-01-01' }), olderClientAppNo);
  const accepted = await consent(olderClientAppNo);
  assert.equal(accepted.privacy_agreed, true);
  assert.ok(accepted.privacy_agreed_at);
  assert.doesNotMatch(accepted.privacy_agreed_at, /^1980/);
  await db.query("UPDATE applications SET status='Returned' WHERE application_no=$1", [olderClientAppNo]);
  await submit({ ...form, application_no: olderClientAppNo });
  assert.deepEqual(await consent(olderClientAppNo), accepted);
});

test('renewal consent and approved-business details use the 055 fields without exposing other owners', async () => {
  const approvedNo = await submit({
    ...form, business_name: 'Rented Sample Shop', privacy_agreed: true,
    applicant_gender: 'Female', male_employees: 2, female_employees: 4, lgu_male_employees: 1, lgu_female_employees: 3,
    branches: [{ ...branch, tenancy_type: 'Rented', monthly_rental: 4500,
      activities: [{ ...activity, psic_code: '4719-01' }, { ...activity, activity_id: 2 }] }],
  });
  const { rows: [{ business_id, branch_id }] } = await db.query(`
    SELECT a.business_id, bb.branch_id FROM applications a JOIN business_branches bb USING (business_id)
    WHERE a.application_no=$1 AND bb.is_main`, [approvedNo]);
  await permit(business_id, 'APPROVED', '2026-12-31T23:59:59+08:00', { applicationNo: approvedNo });
  // An older application may still have a null activity-level PSIC value.
  await db.query('UPDATE application_activities SET psic_code=NULL WHERE application_no=$1 AND activity_id=2', [approvedNo]);
  const { rows: [{ psic_code: catalogCode }] } = await db.query('SELECT psic_code FROM business_activities WHERE id=2');
  const { rows: [{ list }] } = await db.query('SELECT get_taxpayer_approved_businesses($1) AS list', [applicant]);
  const approved = list.find(item => item.business_id === business_id);
  assert.equal(approved.permit_no, 'BP-APPROVED');
  assert.deepEqual([
    approved.applicant_gender, approved.male_employees, approved.female_employees,
    approved.lgu_male_employees, approved.lgu_female_employees, approved.monthly_rental,
  ], ['Female', 2, 4, 1, 3, 4500]);
  assert.equal(approved.branches[0].monthly_rental, 4500);
  assert.deepEqual(Object.fromEntries(approved.branches[0].activities.map(item => [item.activity_id, item.psic_code])),
    { 1: '4719-01', 2: catalogCode });
  assert.deepEqual((await db.query('SELECT get_taxpayer_approved_businesses($1) AS list', [otherApplicant])).rows[0].list, []);

  const renewal = { business_id, branches: [{ ...branch, branch_id, is_main: true }] };
  await assert.rejects(submit({ ...renewal, privacy_agreed: false }, true), { code: '22023' });
  const renewalNo = await submit({ ...renewal, privacy_agreed: true }, true);
  assert.ok((await consent(renewalNo)).privacy_agreed_at);
});

test('the single-location, multi-branch, and renewal API contracts require explicit boolean privacy consent', () => {
  const { branches, ...header } = form;
  const singleLocation = { ...header, ...branches[0] };
  const renewal = { business_id: applicant, branches: [{ ...branch, branch_id: officer, is_main: true }] };
  for (const [schema, payload] of [
    [UAFSubmissionPayloadSchema, singleLocation],
    [UAFSubmissionPayloadSchema, form],
    [RenewalSubmissionPayloadSchema, renewal],
  ]) {
    assert.equal(schema.parse({ ...payload, privacy_agreed: true }).privacy_agreed, true);
    for (const value of [undefined, false, 'true', null]) {
      const rejected = schema.safeParse({ ...payload, privacy_agreed: value });
      assert.equal(rejected.success, false);
      assert.ok(rejected.error.issues.some(({ path }) => path[0] === 'privacy_agreed'));
    }
  }
});

test('expiry uses Manila dates, retains old logs, and ignores permits replaced by renewals', async () => {
  const at = '2026-12-01T12:00:00+08:00';
  for (const [suffix, expiresAt] of [
    ['D30', '2026-12-31T23:59:59+08:00'], ['D15', '2026-12-16T23:59:59+08:00'],
    ['D7', '2026-12-08T00:00:00+08:00'], ['D0', '2026-12-01T10:00:00+08:00'],
    ['D31', '2027-01-01T00:00:00+08:00'],
  ]) {
    const { id } = await business(suffix);
    await permit(id, suffix, expiresAt);
  }
  const { id: renewalId } = await business('Renewed store');
  await permit(renewalId, 'OLD', '2026-11-01T23:59:59+08:00');
  // A pending renewal is not an issued replacement.
  await db.query("INSERT INTO applications(application_no,business_id,type_id,status) VALUES ('APP-056-PENDING',$1,2,'Pending')", [renewalId]);
  const expiry = async reference => (await db.query('SELECT permit_no,warning_tier,days_remaining FROM get_expiring_permits($1)', [reference])).rows;
  assert.ok((await expiry(at)).some(row => row.permit_no === 'BP-OLD' && row.warning_tier === 0));
  await permit(renewalId, 'NEW', '2027-12-31T23:59:59+08:00', { typeId: 2, issuedAt: '2026-11-27T12:00:00+08:00' });
  const rows = await expiry(at);
  assert.deepEqual(Object.fromEntries(rows.filter(row => /^BP-D\d/.test(row.permit_no)).map(row => [row.permit_no, [row.warning_tier, row.days_remaining]])),
    { 'BP-D30': [30, 30], 'BP-D15': [15, 15], 'BP-D7': [7, 7], 'BP-D0': [0, 0] });
  assert.ok(!rows.some(row => ['BP-OLD', 'BP-NEW'].includes(row.permit_no)));
  await db.query("SELECT log_permit_expiry_notification('BP-D7',(SELECT business_id FROM businesses WHERE business_name='D7'),7)");
  await db.query("SELECT log_permit_expiry_notification('BP-D0',(SELECT business_id FROM businesses WHERE business_name='D0'),0)");
  assert.ok(!(await expiry(at)).some(row => ['BP-D7', 'BP-D0'].includes(row.permit_no)));
  assert.deepEqual((await db.query("SELECT warning_tier FROM permit_expiry_logs WHERE permit_no='BP-LEGACY'")).rows, [{ warning_tier: 60 }]);
});

test('new expiry event names are registered and contact-bearing RPCs are server-only', async () => {
  const { rows } = await db.query('SELECT unnest(enum_range(NULL::email_trigger_event))::text AS name');
  const names = new Set(rows.map(row => row.name));
  for (const event of ['PERMIT_EXPIRY_WARNING_60', 'PERMIT_EXPIRY_WARNING_30', 'PERMIT_EXPIRY_WARNING_15', 'PERMIT_EXPIRY_WARNING_7', 'PERMIT_EXPIRED_UNRENEWED']) {
    assert.ok(names.has(event));
    assert.equal(AUDIT_ACTIONS[event], event);
    assert.equal(EMAIL_TRIGGERS[event], event);
  }
  const { rows: [privileges] } = await db.query(`SELECT
    has_function_privilege('authenticated','get_expiring_permits(timestamptz)','EXECUTE') AS client_read,
    has_function_privilege('authenticated','log_permit_expiry_notification(varchar,uuid,integer,text)','EXECUTE') AS client_log,
    has_function_privilege('authenticated','get_taxpayer_approved_businesses(uuid)','EXECUTE') AS client_businesses,
    has_function_privilege('service_role','get_expiring_permits(timestamptz)','EXECUTE') AS server_read,
    has_function_privilege('service_role','log_permit_expiry_notification(varchar,uuid,integer,text)','EXECUTE') AS server_log`);
  assert.deepEqual(privileges, { client_read: false, client_log: false, client_businesses: false, server_read: true, server_log: true });
});

describe('057 atomic OTC payments and expiry notifications', () => {
  const cashier = '44444444-4444-4444-8444-444444444444';
  before(async () => {
    for (const name of ['021_make_or_nullable.sql', '022_fix_paid_at_nullable.sql', '023_email_notifications_payload.sql',
      '040_notifications.sql', '057_atomic_otc_and_expiry_delivery.sql']) await db.exec(migration(name));
    await db.query("INSERT INTO users(user_id,role_id,email) SELECT $1,role_id,'cashier@example.test' FROM roles WHERE role_name='Treasury_Officer'", [cashier]);
  });

  async function unpaidBill(name) {
    const appNo = await submit({ ...form, business_name: name });
    await db.query("UPDATE applications SET status='For Payment' WHERE application_no=$1", [appNo]);
    await db.query('INSERT INTO assessments(application_no,total_amount,assessed_by) VALUES ($1,1250,$2)', [appNo, cashier]);
    return appNo;
  }
  async function pay(appNo, amount, actor = cashier) {
    return (await db.query("SELECT record_otc_payment($1,$2,$3,'Cash') AS result", [appNo, actor, amount])).rows[0].result;
  }

  test('OTC uses the current locked bill, issues the permit, and returns the same receipt on retry', async () => {
    const appNo = await unpaidBill('Current fee test');
    await assert.rejects(pay(appNo, 1250, applicant), { code: '42501' });
    await db.query('UPDATE assessments SET total_amount=1375,penalty_amount=125 WHERE application_no=$1', [appNo]);
    await assert.rejects(pay(appNo, 1250), { code: '22023' });
    const paid = await pay(appNo, 1500);
    assert.match(paid.transaction.or_number, /^OTC-\d{8}-\d{6}$/);
    assert.equal(paid.transaction.amount_due, 1375);
    assert.equal(paid.transaction.change_amount, 125);
    assert.equal(paid.permit.application_no, appNo);
    assert.equal((await pay(appNo, 1500)).already_recorded, true);
    assert.equal((await pay(appNo, 1500)).transaction.or_number, paid.transaction.or_number);
    const { rows: [persisted] } = await db.query(`SELECT a.status,
      (SELECT count(*)::int FROM notifications n WHERE n.application_no=a.application_no) AS notifications,
      (SELECT count(*)::int FROM permits p WHERE p.application_no=a.application_no) AS permits
      FROM applications a WHERE application_no=$1`, [appNo]);
    assert.deepEqual(persisted, { status: 'Completed', notifications: 1, permits: 1 });
  });

  test('an OTC write failure rolls back the receipt, permit, and status', async () => {
    const appNo = await unpaidBill('Rollback test');
    await db.exec("ALTER TABLE audit_logs ADD CONSTRAINT block_test_otc CHECK (action <> 'OTC_PAYMENT_RECORDED') NOT VALID");
    try {
      await assert.rejects(pay(appNo, 1250), { code: '23514' });
      const { rows: [result] } = await db.query(`SELECT a.status,t.transaction_id,p.permit_no
        FROM applications a JOIN assessments s USING(application_no)
        LEFT JOIN transactions t ON t.assessment_id=s.id LEFT JOIN permits p USING(application_no)
        WHERE a.application_no=$1`, [appNo]);
      assert.deepEqual(result, { status: 'For Payment', transaction_id: null, permit_no: null });
    } finally {
      await db.exec('ALTER TABLE audit_logs DROP CONSTRAINT block_test_otc');
    }
  });

  test('an expiry alert queues the bell and email once, and skips superseded permits', async () => {
    const { id } = await business('Expiry delivery test');
    await permit(id, 'ALERT', '2026-12-01T10:00:00+08:00');
    const reference = '2026-12-01T12:00:00+08:00';
    const queue = async (permitNo, tier) => (await db.query(`SELECT queue_permit_expiry_alert(
      $1,$2,$3,'Permit expired','Check renewal','/applicant/dashboard','Permit expired',$4::jsonb
    ) AS result`, [permitNo, reference, tier, JSON.stringify({ permitNo })])).rows[0].result;
    assert.equal(await queue('BP-OLD', 0), null);
    const queued = await queue('BP-ALERT', 0);
    assert.ok(queued.email_id);
    assert.equal(await queue('BP-ALERT', 0), null);
    const { rows: [email] } = await db.query('SELECT status,trigger_event,payload FROM email_notifications WHERE id=$1', [queued.email_id]);
    assert.deepEqual(email, { status: 'Pending', trigger_event: 'PERMIT_EXPIRED_UNRENEWED', payload: { permitNo: 'BP-ALERT' } });
    assert.equal((await db.query("SELECT 1 FROM notifications WHERE type='PERMIT_EXPIRED_UNRENEWED'")).rows.length, 1);
  });
});
