const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { pathToFileURL } = require('node:url');
const express = require('express');
const { PGlite } = require('@electric-sql/pglite');

const applicant = '11111111-1111-4111-8111-111111111111';
const otherApplicant = '22222222-2222-4222-8222-222222222222';
const bploOfficer = '33333333-3333-4333-8333-333333333333';
const treasuryOfficer = '44444444-4444-4444-8444-444444444444';
const adminUser = '55555555-5555-4555-8555-555555555555';

const migrations = [
  '001_roles.sql', '004_businesses.sql', '005_applications.sql', '006_verifications.sql',
  '008_treasury.sql', '010_permits.sql', '011_audit_logs.sql', '012_email_notifications.sql',
  '015_design_gaps_fix.sql', '018_doc_verifications_file_path.sql', '021_make_or_nullable.sql',
  '022_fix_paid_at_nullable.sql', '030_barangays_lookup.sql', '040_notifications.sql',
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
let appSeq = 0;

function nextAppNo(prefix = 'APP-C13') {
  appSeq += 1;
  return `${prefix}-${String(appSeq).padStart(4, '0')}`;
}

async function seedApplication({
  appNo = nextAppNo(),
  status = 'For Payment',
  totalAmount = 1500,
  withAssessment = true,
  withTransaction = null,
  withPermit = false,
  owner = applicant,
} = {}) {
  const { rows: [{ business_id: businessId }] } = await db.query(
    `INSERT INTO businesses (taxpayer_id, business_name, org_type_id, address_line1, barangay)
     VALUES ($1, $2, 1, '123 Rizal St', 'Bagong Anyo (Poblacion)')
     RETURNING business_id`,
    [owner, `Business ${appNo}`]
  );

  await db.query(
    `INSERT INTO applications (application_no, business_id, type_id, payment_mode_id, status)
     VALUES ($1, $2, 1, 1, $3::public.application_status)`,
    [appNo, businessId, status]
  );

  let assessmentId = null;
  if (withAssessment) {
    const { rows } = await db.query(
      `INSERT INTO assessments (application_no, total_amount, assessed_by)
       VALUES ($1, $2, $3)
       RETURNING id`,
      [appNo, totalAmount, treasuryOfficer]
    );
    assessmentId = rows[0].id;

    await db.query(
      `INSERT INTO assessment_line_items (assessment_id, fee_type_id, amount, base_amount)
       SELECT $1, id, $2, $2 FROM fee_types ORDER BY id LIMIT 1`,
      [assessmentId, totalAmount]
    );
  }

  let transactionId = null;
  if (withTransaction && assessmentId) {
    const { rows } = await db.query(
      `INSERT INTO transactions (
         assessment_id, or_number, amount_due, amount_tendered, change_amount,
         tendered_type, cashier_id, paid_at, verification_status, payment_reference_no, proof_file_path
       ) VALUES ($1, $2, $3, $4, 0, $5, $6, $7, $8, $9, $10)
       RETURNING transaction_id`,
      [
        assessmentId,
        withTransaction.or_number ?? null,
        totalAmount,
        withTransaction.amount_tendered ?? totalAmount,
        withTransaction.tendered_type ?? 'GCash',
        withTransaction.cashier_id ?? treasuryOfficer,
        withTransaction.paid_at ?? null,
        withTransaction.verification_status ?? 'Pending',
        withTransaction.payment_reference_no ?? 'REF-TEST-1',
        withTransaction.proof_file_path ?? `${owner}/proof.png`,
      ]
    );
    transactionId = rows[0].transaction_id;
  }

  if (withPermit) {
    await db.query(
      `INSERT INTO permits (application_no, permit_no, expires_at, issued_by)
       VALUES ($1, $2, NOW() + INTERVAL '1 year', $3)`,
      [appNo, `BP-${appNo}`, bploOfficer]
    );
  }

  return { appNo, businessId, assessmentId, transactionId };
}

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
  await db.exec("ALTER TYPE public.application_status ADD VALUE IF NOT EXISTS 'PaymentProcessing';");

  await db.query(
    `INSERT INTO users(user_id, role_id, email)
     SELECT $1, role_id, 'applicant@example.test' FROM roles WHERE role_name='Applicant'`,
    [applicant]
  );
  await db.query(
    `INSERT INTO users(user_id, role_id, email)
     SELECT $1, role_id, 'other@example.test' FROM roles WHERE role_name='Applicant'`,
    [otherApplicant]
  );
  await db.query(
    `INSERT INTO users(user_id, role_id, email)
     SELECT $1, role_id, 'bplo@example.test' FROM roles WHERE role_name='BPLO_Officer'`,
    [bploOfficer]
  );
  await db.query(
    `INSERT INTO users(user_id, role_id, email)
     SELECT $1, role_id, 'treasury@example.test' FROM roles WHERE role_name='Treasury_Officer'`,
    [treasuryOfficer]
  );
  await db.query(
    `INSERT INTO users(user_id, role_id, email)
     SELECT $1, role_id, 'admin@example.test' FROM roles WHERE role_name='Admin'`,
    [adminUser]
  );

  await db.query("INSERT INTO taxpayers VALUES ($1, $1, 'Ana', 'Cruz')", [applicant]);
  await db.query("INSERT INTO taxpayers VALUES ($1, $1, 'Ben', 'Santos')", [otherApplicant]);
});

after(async () => {
  await db?.close();
});

test('frontend cancellation helpers extract state cleanly without reopening noise', async () => {
  const { STATUSES } = await import(
    pathToFileURL(join(__dirname, '../../ebpls-frontend/src/utils/constants.js'))
  );
  const { extractCancellationState, formatCancellationTimestamp } = await import(
    pathToFileURL(join(__dirname, '../../ebpls-frontend/src/utils/cancellation.js'))
  );

  assert.equal(STATUSES.CANCELLED, 'Cancelled');

  const unresolved = extractCancellationState({
    status: STATUSES.FOR_PAYMENT,
    application_short_payments: [
      { amount_received: 900, requested_at: '2026-12-01T08:00:00Z', requested_reason: 'Sent short amount', resolved_at: null },
    ],
  });
  assert.equal(unresolved.isCancelled, false);
  assert.equal(unresolved.unresolvedShortPayment.amount_received, 900);
  assert.equal(unresolved.resolvedShortNote, null);

  const reopened = extractCancellationState({
    status: STATUSES.FOR_PAYMENT,
    application_short_payments: [
      { amount_received: 900, resolved_at: '2026-12-01T09:00:00Z', resolution_note: 'Paid balance OTC' },
    ],
  });
  assert.equal(reopened.isCancelled, false);
  assert.equal(reopened.unresolvedShortPayment, null);
  assert.equal(reopened.resolvedShortNote, null);

  const cancelledAfterShort = extractCancellationState({
    status: STATUSES.CANCELLED,
    cancelled_at: '2026-12-01T10:00:00Z',
    cancellation_reason: 'Closing stall',
    application_short_payments: [
      { amount_received: 900, resolved_at: '2026-12-01T09:00:00Z', resolution_note: 'Prior note' },
      { amount_received: 900, resolved_at: '2026-12-01T10:00:00Z', resolution_note: 'Refund voucher #RV-9' },
    ],
  });
  assert.equal(cancelledAfterShort.isCancelled, true);
  assert.equal(cancelledAfterShort.resolvedShortNote, 'Refund voucher #RV-9');
  assert.ok(formatCancellationTimestamp('2026-12-01T10:00:00Z').length > 0);
});

test('immediate cancellation supports all 7 pre-payment statuses, retains history, is idempotent, and rejects paid/issued/active states', async () => {
  const cancellableStatuses = [
    'Pending', 'Under Review', 'Returned', 'Verified', 'For Assessment', 'Assessed', 'For Payment',
  ];

  for (const status of cancellableStatuses) {
    const { appNo, assessmentId } = await seedApplication({
      status,
      withAssessment: true,
      withTransaction: status === 'For Payment' ? { verification_status: 'Rejected', or_number: null, paid_at: null } : null,
    });

    const first = (await db.query(
      'SELECT cancel_application($1, $2, $3, $4) AS outcome',
      [appNo, applicant, `Cancel during ${status}`, 'cancel']
    )).rows[0].outcome;
    assert.equal(first, 'Cancelled');

    const { rows: [appRow] } = await db.query(
      'SELECT status, cancelled_by, cancelled_at, cancellation_reason FROM applications WHERE application_no = $1',
      [appNo]
    );
    assert.equal(appRow.status, 'Cancelled');
    assert.equal(appRow.cancelled_by, applicant);
    assert.ok(appRow.cancelled_at);
    assert.equal(appRow.cancellation_reason, `Cancel during ${status}`);

    // Assessment, line items, and prior rejected transaction rows must be retained intact
    const { rows: [assRow] } = await db.query('SELECT id, total_amount FROM assessments WHERE id = $1', [assessmentId]);
    assert.equal(Number(assRow.total_amount), 1500);
    const { rows: items } = await db.query('SELECT amount FROM assessment_line_items WHERE assessment_id = $1', [assessmentId]);
    assert.equal(items.length, 1);
    if (status === 'For Payment') {
      const { rows: txs } = await db.query('SELECT verification_status FROM transactions WHERE assessment_id = $1', [assessmentId]);
      assert.equal(txs.length, 1);
      assert.equal(txs[0].verification_status, 'Rejected');
    }

    // Repeated cancellation call is idempotent and preserves first timestamp and reason
    const second = (await db.query(
      'SELECT cancel_application($1, $2, $3, $4) AS outcome',
      [appNo, applicant, 'Second click retry', 'cancel']
    )).rows[0].outcome;
    assert.equal(second, 'Cancelled');
    const { rows: [afterRetry] } = await db.query(
      'SELECT cancelled_at, cancellation_reason FROM applications WHERE application_no = $1',
      [appNo]
    );
    assert.equal(afterRetry.cancelled_at.getTime(), appRow.cancelled_at.getTime());
    assert.equal(afterRetry.cancellation_reason, `Cancel during ${status}`);

    // Trigger blocks illegal mutation out of Cancelled
    await assert.rejects(
      db.query("UPDATE applications SET status = 'For Payment' WHERE application_no = $1", [appNo]),
      { code: '22023' }
    );
  }

  for (const blockedStatus of ['Draft', 'PaymentVerificationPending', 'PaymentProcessing', 'Paid', 'Completed']) {
    const { appNo } = await seedApplication({ status: blockedStatus, withAssessment: blockedStatus !== 'Draft' });
    await assert.rejects(
      db.query('SELECT cancel_application($1, $2, $3, $4)', [appNo, applicant, 'Should be blocked', 'cancel']),
      { code: '22023' }
    );
    const { rows: [row] } = await db.query('SELECT status FROM applications WHERE application_no = $1', [appNo]);
    assert.equal(row.status, blockedStatus);
  }

  // Active proof review, verified/paid tx, or issued permit block immediate cancellation
  const { appNo: pendingTxApp } = await seedApplication({
    status: 'For Payment',
    withTransaction: { verification_status: 'Pending', or_number: null, paid_at: null },
  });
  await assert.rejects(
    db.query('SELECT cancel_application($1, $2, $3, $4)', [pendingTxApp, applicant, 'Active proof exists', 'cancel']),
    { code: '22023' }
  );

  const { appNo: paidTxApp } = await seedApplication({
    status: 'For Payment',
    withTransaction: { verification_status: 'Verified', or_number: 'OR-2026-99001', paid_at: new Date().toISOString() },
  });
  await assert.rejects(
    db.query('SELECT cancel_application($1, $2, $3, $4)', [paidTxApp, applicant, 'Paid tx exists', 'cancel']),
    { code: '22023' }
  );

  const { appNo: permitApp } = await seedApplication({ status: 'For Payment', withPermit: true });
  await assert.rejects(
    db.query('SELECT cancel_application($1, $2, $3, $4)', [permitApp, applicant, 'Permit already issued', 'cancel']),
    { code: '22023' }
  );
});

test('confirmed short payment requires request & Treasury reconciliation before cancel or reopen', async () => {
  // Scenario A: Short payment -> applicant request (idempotent) -> Treasury cancels with disposition note
  const { appNo: cancelAppNo, assessmentId } = await seedApplication({ status: 'For Payment', totalAmount: 1500 });
  const { rows: [{ submitted }] } = await db.query(
    "SELECT submit_online_payment_proof($1, $2, 'GCash', 'REF-SP-100', '2026-12-01', $3) AS submitted",
    [cancelAppNo, applicant, `${applicant}/slip-sp-1.png`]
  );
  const txId = submitted.transaction_id;

  // Non-Treasury user cannot record short payment
  await assert.rejects(
    db.query('SELECT record_short_payment($1, $2, 1, 900.00)', [txId, applicant]),
    { code: '42501' }
  );

  // Treasury confirms PHP 900 short payment against PHP 1500 due
  await db.query('SELECT record_short_payment($1, $2, 1, 900.00)', [txId, treasuryOfficer]);
  const { rows: [afterShort] } = await db.query(
    'SELECT status FROM applications WHERE application_no = $1',
    [cancelAppNo]
  );
  assert.equal(afterShort.status, 'For Payment');

  // Immediate cancel is rejected once funds were received; must request cancellation
  await assert.rejects(
    db.query('SELECT cancel_application($1, $2, $3, $4)', [cancelAppNo, applicant, 'Skip request', 'cancel']),
    { code: '22023' }
  );

  const reqOutcome = (await db.query(
    'SELECT cancel_application($1, $2, $3, $4) AS outcome',
    [cancelAppNo, applicant, 'Cannot remit remaining PHP 600', 'request']
  )).rows[0].outcome;
  assert.equal(reqOutcome, 'Requested');

  const { rows: [spRow1] } = await db.query(
    'SELECT amount_received, requested_at, requested_reason, resolved_at FROM application_short_payments WHERE application_no = $1',
    [cancelAppNo]
  );
  assert.equal(Number(spRow1.amount_received), 900);
  assert.ok(spRow1.requested_at);
  assert.equal(spRow1.requested_reason, 'Cannot remit remaining PHP 600');
  assert.equal(spRow1.resolved_at, null);

  // Repeated request is idempotent and preserves first requested_at
  const reqRetry = (await db.query(
    'SELECT cancel_application($1, $2, $3, $4) AS outcome',
    [cancelAppNo, applicant, 'Duplicate button click', 'request']
  )).rows[0].outcome;
  assert.equal(reqRetry, 'Requested');
  const { rows: [spRowRetry] } = await db.query(
    'SELECT requested_at, requested_reason FROM application_short_payments WHERE application_no = $1',
    [cancelAppNo]
  );
  assert.equal(spRowRetry.requested_at.getTime(), spRow1.requested_at.getTime());
  assert.equal(spRowRetry.requested_reason, 'Cannot remit remaining PHP 600');

  // Non-Treasury user cannot resolve short payment
  await assert.rejects(
    db.query('SELECT resolve_short_payment($1, $2, $3, 1, true, $4)', [cancelAppNo, bploOfficer, txId, 'Unauthorized']),
    { code: '42501' }
  );

  // Treasury reconciles and records disposition -> closes application as Cancelled
  await db.query(
    'SELECT resolve_short_payment($1, $2, $3, 1, true, $4)',
    [cancelAppNo, treasuryOfficer, txId, 'Refunded PHP 900 via voucher RV-2026-08']
  );

  const { rows: [cancelledApp] } = await db.query(
    'SELECT status, cancelled_by, cancelled_at, cancellation_reason FROM applications WHERE application_no = $1',
    [cancelAppNo]
  );
  assert.equal(cancelledApp.status, 'Cancelled');
  assert.equal(cancelledApp.cancelled_by, treasuryOfficer);
  assert.ok(cancelledApp.cancelled_at);
  assert.equal(cancelledApp.cancellation_reason, 'Cannot remit remaining PHP 600');

  const { rows: [resolvedSp] } = await db.query(
    'SELECT resolved_at, resolution_note FROM application_short_payments WHERE application_no = $1',
    [cancelAppNo]
  );
  assert.ok(resolvedSp.resolved_at);
  assert.equal(resolvedSp.resolution_note, 'Refunded PHP 900 via voucher RV-2026-08');

  // Repeating resolve_short_payment is idempotent and preserves first disposition and timestamp
  await db.query(
    'SELECT resolve_short_payment($1, $2, $3, 1, true, $4)',
    [cancelAppNo, treasuryOfficer, txId, 'Second resolve attempt']
  );
  const { rows: [resolvedAfterRetry] } = await db.query(
    'SELECT resolved_at, resolution_note FROM application_short_payments WHERE application_no = $1',
    [cancelAppNo]
  );
  assert.equal(resolvedAfterRetry.resolved_at.getTime(), resolvedSp.resolved_at.getTime());
  assert.equal(resolvedAfterRetry.resolution_note, 'Refunded PHP 900 via voucher RV-2026-08');

  // Assessment and transaction history remain intact after short-payment closure
  const { rows: [keptAssessment] } = await db.query('SELECT id FROM assessments WHERE id = $1', [assessmentId]);
  assert.ok(keptAssessment);
  const { rows: [keptTx] } = await db.query('SELECT verification_status FROM transactions WHERE transaction_id = $1', [txId]);
  assert.equal(keptTx.verification_status, 'Rejected');

  // Conflicting resolution on an already-cancelled short payment is rejected
  await assert.rejects(
    db.query(
      'SELECT resolve_short_payment($1, $2, $3, 1, false, $4)',
      [cancelAppNo, treasuryOfficer, txId, 'Conflicting reopen attempt']
    ),
    { code: '22023' }
  );

  // Scenario B: Short payment (no cancellation requested) -> Treasury resolves without closing -> OTC settles
  const { appNo: reopenAppNo } = await seedApplication({ status: 'For Payment', totalAmount: 1500 });
  const { rows: [{ submitted: reopenTx }] } = await db.query(
    "SELECT submit_online_payment_proof($1, $2, 'Bank Transfer', 'REF-SP-200', '2026-12-01', $3) AS submitted",
    [reopenAppNo, applicant, `${applicant}/slip-sp-2.png`]
  );
  await db.query('SELECT record_short_payment($1, $2, 1, 700.00)', [reopenTx.transaction_id, treasuryOfficer]);

  await db.query(
    'SELECT resolve_short_payment($1, $2, $3, 1, false, $4)',
    [reopenAppNo, treasuryOfficer, reopenTx.transaction_id, 'Applicant agreed to settle full amount OTC']
  );

  const { rows: [reopenedApp] } = await db.query(
    'SELECT status, cancelled_at FROM applications WHERE application_no = $1',
    [reopenAppNo]
  );
  assert.equal(reopenedApp.status, 'For Payment');
  assert.equal(reopenedApp.cancelled_at, null);

  await db.query('SELECT record_otc_payment($1, $2, 1500.00, $3)', [reopenAppNo, treasuryOfficer, 'Cash']);
  const { rows: [paidApp] } = await db.query('SELECT status FROM applications WHERE application_no = $1', [reopenAppNo]);
  assert.equal(paidApp.status, 'Completed');

  // Trying resolve_short_payment with mismatched expectation (p_cancel=false after request exists) rejects
  const { appNo: mismatchAppNo } = await seedApplication({ status: 'For Payment', totalAmount: 1500 });
  const { rows: [{ submitted: mismatchTx }] } = await db.query(
    "SELECT submit_online_payment_proof($1, $2, 'GCash', 'REF-SP-300', '2026-12-01', $3) AS submitted",
    [mismatchAppNo, applicant, `${applicant}/slip-sp-3.png`]
  );
  await db.query('SELECT record_short_payment($1, $2, 1, 500.00)', [mismatchTx.transaction_id, treasuryOfficer]);
  await db.query('SELECT cancel_application($1, $2, $3, $4)', [mismatchAppNo, applicant, 'Need refund', 'request']);
  await assert.rejects(
    db.query('SELECT resolve_short_payment($1, $2, $3, 1, false, $4)', [mismatchAppNo, treasuryOfficer, mismatchTx.transaction_id, 'Reopen']),
    { code: '22023' }
  );
});

test('cancellation and payment operations share the application lock and serialize cleanly when raced simultaneously', async () => {
  // Verify lock usage in Postgres function definitions
  for (const fn of [
    'cancel_application', 'record_short_payment', 'resolve_short_payment',
    'record_otc_payment', 'submit_online_payment_proof', 'decide_online_payment_proof',
  ]) {
    const { rows: [{ def }] } = await db.query('SELECT pg_get_functiondef($1::regproc) AS def', [fn]);
    assert.match(def, /FROM public\.applications[\s\S]*FOR UPDATE/i, `${fn} must lock applications FOR UPDATE`);
  }

  // Race 1: cancel_application vs record_otc_payment (cancel first)
  const { appNo: appCancelFirst, assessmentId: ass1 } = await seedApplication({ status: 'For Payment', totalAmount: 1500 });
  const [c1, p1] = await Promise.allSettled([
    db.query('SELECT cancel_application($1, $2, $3, $4) AS outcome', [appCancelFirst, applicant, 'Simultaneous cancel', 'cancel']),
    db.query("SELECT record_otc_payment($1, $2, 1500.00, 'Cash') AS receipt", [appCancelFirst, treasuryOfficer]),
  ]);
  assert.equal(c1.status, 'fulfilled', c1.reason?.message);
  assert.equal(p1.status, 'rejected');
  assert.equal((await db.query('SELECT status FROM applications WHERE application_no = $1', [appCancelFirst])).rows[0].status, 'Cancelled');
  assert.equal((await db.query('SELECT COUNT(*)::int AS c FROM transactions WHERE assessment_id = $1', [ass1])).rows[0].c, 0);

  // Race 2: record_otc_payment vs cancel_application (payment first)
  const { appNo: appPayFirst, assessmentId: ass2 } = await seedApplication({ status: 'For Payment', totalAmount: 1500 });
  const [p2, c2] = await Promise.allSettled([
    db.query("SELECT record_otc_payment($1, $2, 1500.00, 'Cash') AS receipt", [appPayFirst, treasuryOfficer]),
    db.query('SELECT cancel_application($1, $2, $3, $4) AS outcome', [appPayFirst, applicant, 'Simultaneous late cancel', 'cancel']),
  ]);
  assert.equal(p2.status, 'fulfilled', p2.reason?.message);
  assert.equal(c2.status, 'rejected');
  assert.equal(c2.reason.code, '22023');
  assert.equal((await db.query('SELECT status FROM applications WHERE application_no = $1', [appPayFirst])).rows[0].status, 'Completed');
  assert.equal((await db.query('SELECT COUNT(*)::int AS c FROM transactions WHERE assessment_id = $1 AND or_number IS NOT NULL', [ass2])).rows[0].c, 1);

  // Race 3: submit_online_payment_proof vs cancel_application
  const { appNo: appProofFirst } = await seedApplication({ status: 'For Payment', totalAmount: 1500 });
  const [s3, c3] = await Promise.allSettled([
    db.query("SELECT submit_online_payment_proof($1, $2, 'GCash', 'REF-RACE-1', '2026-12-01', $3)", [appProofFirst, applicant, `${applicant}/race1.png`]),
    db.query('SELECT cancel_application($1, $2, $3, $4)', [appProofFirst, applicant, 'Simultaneous cancel vs proof', 'cancel']),
  ]);
  assert.equal(s3.status, 'fulfilled', s3.reason?.message);
  assert.equal(c3.status, 'rejected');
  assert.equal(c3.reason.code, '22023');
  assert.equal((await db.query('SELECT status FROM applications WHERE application_no = $1', [appProofFirst])).rows[0].status, 'PaymentVerificationPending');

  // Race 4: decide_online_payment_proof ('Verified') vs cancel_application
  const { appNo: appVerifyRace } = await seedApplication({ status: 'For Payment', totalAmount: 1500 });
  const { rows: [{ submitted: verifyTx }] } = await db.query(
    "SELECT submit_online_payment_proof($1, $2, 'GCash', 'REF-RACE-2', '2026-12-01', $3) AS submitted",
    [appVerifyRace, applicant, `${applicant}/race2.png`]
  );
  const [v4, c4] = await Promise.allSettled([
    db.query("SELECT decide_online_payment_proof($1, $2, 'Verified', 'Matched bank slip', 1)", [verifyTx.transaction_id, treasuryOfficer]),
    db.query('SELECT cancel_application($1, $2, $3, $4)', [appVerifyRace, applicant, 'Cancel during verify', 'cancel']),
  ]);
  assert.equal(v4.status, 'fulfilled', v4.reason?.message);
  assert.equal(c4.status, 'rejected');
  assert.equal((await db.query('SELECT status FROM applications WHERE application_no = $1', [appVerifyRace])).rows[0].status, 'Completed');
});

test('API routes enforce RBAC, validation, error mapping, short-payment queue, and applicant/staff outcome surfacing', async () => {
  const pendingQueries = [];
  const rpcCalls = [];
  let rpcImpl = async () => ({ data: 'cancelled', error: null });

  const mockSupabase = {
    from(table) {
      const builder = {
        select() { return this; },
        eq() { return this; },
        is() { return this; },
        in() { return this; },
        order() { return this; },
        limit() { return this; },
        single() { return this; },
        maybeSingle() { return this; },
        then(resolve, reject) {
          const next = pendingQueries.shift();
          assert.ok(next, `Unexpected query on table ${table}`);
          assert.equal(table, next.table);
          return Promise.resolve({ data: next.data ?? null, error: next.error ?? null }).then(resolve, reject);
        },
      };
      return builder;
    },
    rpc(name, params) {
      rpcCalls.push({ name, params });
      return rpcImpl(name, params);
    },
  };

  function stub(modulePath, exports) {
    const id = require.resolve(modulePath);
    require.cache[id] = { id, filename: id, loaded: true, exports };
  }

  for (const file of [
    '../src/config/supabase',
    '../src/middlewares/auth.middleware',
    '../src/controllers/application.controller',
    '../src/controllers/cancellation.controller',
    '../src/controllers/bplo.controller',
    '../src/controllers/treasury.controller',
    '../src/routes/application.routes',
    '../src/routes/bplo.routes',
    '../src/routes/treasury.routes',
  ]) {
    delete require.cache[require.resolve(file)];
  }

  stub('../src/config/supabase', { supabaseAdmin: mockSupabase });
  stub('../src/services/audit.service', {
    AUDIT_ACTIONS: require('../src/utils/constants').AUDIT_ACTIONS,
    logAction: async () => {},
  });
  stub('../src/services/storage.service', {
    generatePresignedDownloadUrl: async path => `https://storage.test/${path}`,
    generatePresignedUploadUrl: async () => ({ signedUrl: 'https://storage.test/upload', path: 'x' }),
  });
  stub('../src/services/email.service', { dispatchEmail() {}, EMAIL_TRIGGERS: {} });
  stub('../src/middlewares/auth.middleware', {
    authenticate(req, res, next) {
      const role = req.headers['x-test-role'];
      if (!role) return res.status(401).json({ success: false, message: 'Unauthorized' });
      req.user = { userId: role === 'Applicant' ? applicant : treasuryOfficer, taxpayerId: applicant, roleName: role };
      next();
    },
  });

  const { authenticate } = require('../src/middlewares/auth.middleware');
  const { authorize } = require('../src/middlewares/rbac.middleware');
  const { errorHandler } = require('../src/middlewares/error.middleware');

  const app = express();
  app.use(express.json());
  app.use('/api/applications', require('../src/routes/application.routes'));
  app.use('/api/bplo', authenticate, authorize('BPLO_Officer', 'Admin'), require('../src/routes/bplo.routes'));
  app.use('/api/treasury', require('../src/routes/treasury.routes'));
  app.use(errorHandler);

  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;

  async function call(path, { method = 'GET', body, role = 'Applicant' } = {}) {
    const res = await fetch(base + path, {
      method,
      headers: { 'Content-Type': 'application/json', ...(role ? { 'x-test-role': role } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  }

  try {
    // 1. Auth & RBAC & validation on /cancel
    assert.equal((await call('/api/applications/APP-1/cancel', { method: 'POST', role: null, body: { reason: 'Closing', action: 'cancel' } })).status, 401);
    assert.equal((await call('/api/applications/APP-1/cancel', { method: 'POST', role: 'Treasury_Officer', body: { reason: 'Closing', action: 'cancel' } })).status, 403);
    assert.equal((await call('/api/applications/APP-1/cancel', { method: 'POST', role: 'Applicant', body: { reason: 'no', action: 'cancel' } })).status, 400);
    assert.equal((await call('/api/applications/APP-1/cancel', { method: 'POST', role: 'Applicant', body: { reason: 'Closing', action: 'invalid' } })).status, 400);

    // 2. Successful cancel & error mapping
    rpcImpl = async () => ({ data: 'cancelled', error: null });
    const cancelOk = await call('/api/applications/APP-1/cancel', {
      method: 'POST',
      role: 'Applicant',
      body: { reason: '  Relocating business  ', action: 'cancel' },
    });
    assert.equal(cancelOk.status, 200);
    assert.equal(cancelOk.body.data.outcome, 'cancelled');
    assert.deepEqual(rpcCalls.at(-1), {
      name: 'cancel_application',
      params: { p_application_no: 'APP-1', p_actor: applicant, p_reason: 'Relocating business', p_expected_action: 'cancel' },
    });

    rpcImpl = async () => ({ data: null, error: { code: '22023', message: 'Cannot cancel paid application.' } });
    assert.equal((await call('/api/applications/APP-1/cancel', { method: 'POST', body: { reason: 'Late cancel', action: 'cancel' } })).status, 409);

    rpcImpl = async () => ({ data: null, error: { code: 'P0002', message: 'Application not found.' } });
    assert.equal((await call('/api/applications/APP-MISSING/cancel', { method: 'POST', body: { reason: 'Missing', action: 'cancel' } })).status, 404);

    // 3. Applicant status surfacing across cancel, confirmed short payment, requested, cancelled, and reopened states
    pendingQueries.push({
      table: 'applications',
      data: {
        status: 'Assessed', updated_at: '2026-12-01T08:00:00Z', return_remarks: null,
        cancelled_at: null, cancellation_reason: null, application_short_payments: [], permits: [],
        assessments: [{ total_amount: 1500, transactions: [] }],
        businesses: { business_name: 'Cafe', taxpayer_id: applicant },
      },
    });
    const statusCancelable = await call('/api/applications/APP-1/status');
    assert.equal(statusCancelable.body.data.cancellation.action, 'cancel');

    pendingQueries.push({
      table: 'applications',
      data: {
        status: 'For Payment', updated_at: '2026-12-01T09:00:00Z', return_remarks: null,
        cancelled_at: null, cancellation_reason: null,
        application_short_payments: [{ amount_received: 900, requested_at: null, resolved_at: null, resolution_note: null }],
        permits: [],
        assessments: [{ total_amount: 1500, transactions: [{ verification_status: 'Rejected' }] }],
        businesses: { business_name: 'Cafe', taxpayer_id: applicant },
      },
    });
    const statusShort = await call('/api/applications/APP-1/status');
    assert.equal(statusShort.body.data.cancellation.action, 'request');
    assert.equal(statusShort.body.data.cancellation.amount_received, 900);

    pendingQueries.push({
      table: 'applications',
      data: {
        status: 'Cancelled', updated_at: '2026-12-01T11:00:00Z', return_remarks: null,
        cancelled_at: '2026-12-01T11:00:00Z', cancellation_reason: 'Sent short amount',
        application_short_payments: [{
          amount_received: 900, requested_at: '2026-12-01T10:00:00Z',
          resolved_at: '2026-12-01T11:00:00Z', resolution_note: 'Refunded via voucher #RV-9',
        }],
        permits: [],
        assessments: [{ total_amount: 1500, transactions: [{ verification_status: 'Rejected' }] }],
        businesses: { business_name: 'Cafe', taxpayer_id: applicant },
      },
    });
    const statusCancelled = await call('/api/applications/APP-1/status');
    assert.equal(statusCancelled.body.data.cancellation.action, null);
    assert.equal(statusCancelled.body.data.cancellation.cancelled_at, '2026-12-01T11:00:00Z');
    assert.equal(statusCancelled.body.data.cancellation.reason, 'Sent short amount');
    assert.equal(statusCancelled.body.data.cancellation.resolution_note, 'Refunded via voucher #RV-9');

    // 4. Treasury short-payment endpoints (RBAC, list, short-proof, resolve)
    assert.equal((await call('/api/treasury/payments/short-payments', { role: 'Applicant' })).status, 403);

    pendingQueries.push({
      table: 'application_short_payments',
      data: [{
        application_no: 'APP-1',
        transaction_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        proof_revision: 1,
        amount_received: 900,
        recorded_at: '2026-12-01T09:00:00Z',
        requested_at: '2026-12-01T10:00:00Z',
        requested_reason: 'Sent short amount',
        applications: { businesses: { business_name: 'Cafe' }, assessments: [{ total_amount: 1500 }] },
      }],
    });
    const shortList = await call('/api/treasury/payments/short-payments', { role: 'Treasury_Officer' });
    assert.equal(shortList.status, 200);
    assert.equal(shortList.body.data[0].business_name, 'Cafe');
    assert.equal(shortList.body.data[0].amount_due, 1500);

    assert.equal((await call('/api/treasury/payments/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/short-proof', {
      method: 'PUT', role: 'Treasury_Officer', body: { proof_revision: 1, amount_received: 'abc' },
    })).status, 400);

    rpcImpl = async () => ({ data: null, error: null });
    const recordShortRes = await call('/api/treasury/payments/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/short-proof', {
      method: 'PUT', role: 'Treasury_Officer', body: { proof_revision: 1, amount_received: '900.00' },
    });
    assert.equal(recordShortRes.status, 200);

    const resolveRes = await call('/api/treasury/payments/short-payments/APP-1/resolve', {
      method: 'PUT', role: 'Treasury_Officer',
      body: {
        transaction_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        proof_revision: 1,
        cancel: true,
        note: 'Refunded via voucher #RV-9',
      },
    });
    assert.equal(resolveRes.status, 200);
    assert.equal(rpcCalls.at(-1).name, 'resolve_short_payment');
    assert.equal(rpcCalls.at(-1).params.p_cancel, true);

    // 5. Staff outcome surfacing in BPLO details and Treasury assessment
    pendingQueries.push(
      {
        table: 'applications',
        data: {
          application_no: 'APP-1', status: 'Cancelled',
          cancelled_at: '2026-12-01T11:00:00Z', cancellation_reason: 'Sent short amount',
          businesses: { barangay: 'Bayate' }, application_types: { name: 'New' },
        },
      },
      { table: 'application_activities', data: [] },
      { table: 'doc_verifications', data: [] },
      { table: 'application_data_reviews', data: [] },
      { table: 'barangay_clearances', data: null },
      { table: 'barangays', data: null },
    );
    const bploDetails = await call('/api/bplo/applications/APP-1', { role: 'BPLO_Officer' });
    assert.equal(bploDetails.status, 200);
    assert.equal(bploDetails.body.data.status, 'Cancelled');
    assert.equal(bploDetails.body.data.cancelled_at, '2026-12-01T11:00:00Z');
    assert.equal(bploDetails.body.data.cancellation_reason, 'Sent short amount');

    pendingQueries.push({
      table: 'assessments',
      data: {
        id: 'ass-1',
        application_no: 'APP-1',
        total_amount: 1500,
        applications: {
          status: 'Cancelled',
          cancelled_at: '2026-12-01T11:00:00Z',
          cancellation_reason: 'Sent short amount',
          application_short_payments: [{
            amount_received: 900,
            requested_at: '2026-12-01T10:00:00Z',
            requested_reason: 'Sent short amount',
            resolved_at: '2026-12-01T11:00:00Z',
            resolution_note: 'Refunded via voucher #RV-9',
          }],
        },
        assessment_line_items: [],
      },
    });
    const treasuryAss = await call('/api/treasury/assess/APP-1', { role: 'Treasury_Officer' });
    assert.equal(treasuryAss.status, 200);
    assert.equal(treasuryAss.body.data.applications.status, 'Cancelled');
    assert.equal(treasuryAss.body.data.applications.cancellation_reason, 'Sent short amount');
    assert.equal(treasuryAss.body.data.applications.application_short_payments[0].resolution_note, 'Refunded via voucher #RV-9');

    assert.equal(pendingQueries.length, 0);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});
