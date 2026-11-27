const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { PGlite } = require('@electric-sql/pglite');

const taxpayerUser = '11111111-1111-4111-8111-111111111111';
const otherUser = '22222222-2222-4222-8222-222222222222';
const officerUser = '33333333-3333-4333-8333-333333333333';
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
  `);

  const migrations = [
    '001_roles.sql', '004_businesses.sql', '005_applications.sql', '006_verifications.sql',
    '008_treasury.sql', '010_permits.sql', '011_audit_logs.sql', '012_email_notifications.sql',
    '018_doc_verifications_file_path.sql', '030_barangays_lookup.sql', '034_requirements_revision.sql',
    '035_requirements_revision_updates.sql', '038_activity_metric_count.sql', '043_location_mismatch.sql',
    '044_location_zones_and_centroids.sql', '045_applicant_fields_and_tenancy.sql', '032_add_fixed_amount_to_fees.sql',
    '036_fee_schedule.sql', '047_automatic_assessment.sql', '048_payment_proof_schema.sql',
    '049_multi_branch_and_bin_schema.sql', '050_regulatory_roles_and_clearances.sql',
    '051_atomic_payment_verification.sql', '052_renewal_hub_and_selective_renewal.sql',
    '053_business_amendments.sql', '054_expiry_notifications_and_audit.sql',
    '055_psic_rental_gender_penalty.sql', '056_privacy_expiry_and_approved.sql',
    '021_make_or_nullable.sql', '022_fix_paid_at_nullable.sql', '023_email_notifications_payload.sql',
    '040_notifications.sql', '057_atomic_otc_and_expiry_delivery.sql',
  ];

  for (const name of migrations) {
    await db.exec(readFileSync(join(__dirname, '../supabase/migrations', name), 'utf8'));
  }

  await db.query(`INSERT INTO users(user_id, role_id, email) SELECT $1, role_id, 'taxpayer@example.test' FROM roles WHERE role_name='Applicant'`, [taxpayerUser]);
  await db.query(`INSERT INTO users(user_id, role_id, email) SELECT $1, role_id, 'other@example.test' FROM roles WHERE role_name='Applicant'`, [otherUser]);
  await db.query(`INSERT INTO users(user_id, role_id, email) SELECT $1, role_id, 'officer@example.test' FROM roles WHERE role_name='BPLO_Officer'`, [officerUser]);
  await db.query(`INSERT INTO taxpayers VALUES ($1, $1, 'Elena', 'Reyes')`, [taxpayerUser]);
  await db.query(`INSERT INTO taxpayers VALUES ($1, $1, 'Carlos', 'Tan')`, [otherUser]);
});

after(async () => {
  await db?.close();
});

async function createPermit(suffix, {
  businessId,
  issuedAt = '2026-01-15T00:00:00Z',
  expiresAt = '2026-12-31T23:59:59+08:00',
  typeId = 1,
} = {}) {
  if (!businessId) {
    const { rows: [business] } = await db.query(`
      INSERT INTO businesses (taxpayer_id, business_name, org_type_id, address_line1, barangay, tenancy_type)
      VALUES ($1, $2, 1, '12 Sample Street', 'Bayate', 'Owned Commercial') RETURNING business_id
    `, [taxpayerUser, `Expiry sample ${suffix}`]);
    businessId = business.business_id;
  }
  const appNo = `APP-EXPIRY-${suffix}`;
  const permitNo = `BP-EXPIRY-${suffix}`;
  await db.query(`
    INSERT INTO applications (application_no, business_id, type_id, status) VALUES ($1, $2, $3, 'Completed')
  `, [appNo, businessId, typeId]);
  await db.query(`
    INSERT INTO permits (permit_no, application_no, issued_at, expires_at, issued_by)
    VALUES ($1, $2, $3, $4, $5)
  `, [permitNo, appNo, issuedAt, expiresAt, officerUser]);
  return { businessId, permitNo };
}

async function scan(permitNo, reference) {
  const { rows } = await db.query(`
    SELECT warning_tier, days_remaining FROM public.get_expiring_permits($1) WHERE permit_no = $2
  `, [reference, permitNo]);
  return rows;
}

async function queue(permitNo, reference, tier) {
  const { rows: [result] } = await db.query(`
    SELECT public.queue_permit_expiry_alert(
      $1::varchar, $2, $3, 'Permit expiry sample', 'Sample reminder', '/applicant/dashboard',
      'Sample permit expiry', jsonb_build_object('permitNo', $1::text)
    ) AS queued
  `, [permitNo, reference, tier]);
  return result.queued;
}

test('expiry scan uses Manila dates at 30, 15, 7 and expired thresholds', async () => {
  const { permitNo } = await createPermit('BOUNDARY');
  for (const [reference, tier, days] of [
    ['2026-11-30T15:59:59Z', null],
    ['2026-11-30T16:00:00Z', 30, 30],
    ['2026-12-15T15:59:59Z', 30, 16],
    ['2026-12-15T16:00:00Z', 15, 15],
    ['2026-12-23T15:59:59Z', 15, 8],
    ['2026-12-23T16:00:00Z', 7, 7],
    ['2026-12-31T15:59:58Z', 7, 0],
    ['2026-12-31T16:00:00Z', 0, -1],
  ]) {
    assert.deepEqual(await scan(permitNo, reference), tier === null ? [] : [{ warning_tier: tier, days_remaining: days }], reference);
  }
});

test('each expiry tier queues one email and in-app alert, with retries deduplicated per tier', async () => {
  const { permitNo } = await createPermit('DELIVERY');
  const stages = [
    ['2026-12-01T08:00:00+08:00', 30, 'PERMIT_EXPIRY_WARNING_30', 'PERMIT_EXPIRY_WARNING'],
    ['2026-12-16T08:00:00+08:00', 15, 'PERMIT_EXPIRY_WARNING_15', 'PERMIT_EXPIRY_URGENT'],
    ['2026-12-24T08:00:00+08:00', 7, 'PERMIT_EXPIRY_WARNING_7', 'PERMIT_EXPIRY_URGENT'],
    ['2027-01-01T08:00:00+08:00', 0, 'PERMIT_EXPIRED_UNRENEWED', 'PERMIT_EXPIRED_UNRENEWED'],
  ];

  for (const [reference, tier, event, type] of stages) {
    assert.equal((await scan(permitNo, reference))[0].warning_tier, tier);
    const { rows: [before] } = await db.query('SELECT count(*)::int AS total FROM notifications WHERE type=$1', [type]);
    const alert = await queue(permitNo, reference, tier);
    assert.ok(alert.email_id);
    assert.equal(await queue(permitNo, reference, tier), null);
    assert.deepEqual(await scan(permitNo, reference), []);
    const { rows: [email] } = await db.query(`
      SELECT trigger_event, status, recipient_email FROM email_notifications WHERE id=$1
    `, [alert.email_id]);
    assert.deepEqual(email, { trigger_event: event, status: 'Pending', recipient_email: 'taxpayer@example.test' });
    const { rows: [after] } = await db.query('SELECT count(*)::int AS total FROM notifications WHERE type=$1', [type]);
    assert.equal(after.total, before.total + 1);
  }
  const { rows: logs } = await db.query(`
    SELECT warning_tier, notification_channel FROM permit_expiry_logs WHERE permit_no=$1 ORDER BY warning_tier
  `, [permitNo]);
  assert.deepEqual(logs, [0, 7, 15, 30].map(warning_tier => ({ warning_tier, notification_channel: 'both' })));
});

test('a pending renewal leaves the old permit eligible until a replacement permit is issued', async () => {
  const { businessId, permitNo } = await createPermit('ORIGINAL');
  const reference = '2027-01-05T12:00:00+08:00';
  await db.query(`
    INSERT INTO applications (application_no, business_id, type_id, status)
    VALUES ('APP-EXPIRY-PENDING', $1, 2, 'Pending')
  `, [businessId]);
  assert.deepEqual(await scan(permitNo, reference), [{ warning_tier: 0, days_remaining: -5 }]);

  const replacement = await createPermit('RENEWED', {
    businessId, typeId: 2, issuedAt: '2027-01-04T12:00:00+08:00', expiresAt: '2027-12-31T23:59:59+08:00',
  });
  assert.deepEqual(await scan(replacement.permitNo, reference), []);
  assert.deepEqual(await scan(permitNo, reference), []);
  assert.equal(await queue(permitNo, reference, 0), null);
});

test('retired businesses are excluded even when their permit would otherwise qualify', async () => {
  const { businessId, permitNo } = await createPermit('RETIRED');
  const reference = '2026-12-16T12:00:00+08:00';
  assert.deepEqual(await scan(permitNo, reference), [{ warning_tier: 15, days_remaining: 15 }]);
  await db.query('UPDATE businesses SET is_retired=true WHERE business_id=$1', [businessId]);
  assert.deepEqual(await scan(permitNo, reference), []);
});
