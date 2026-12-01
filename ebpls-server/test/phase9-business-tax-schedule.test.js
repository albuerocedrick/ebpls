const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const express = require('express');
const { PGlite } = require('@electric-sql/pglite');
const { PDFDocument, PDFRawStream, decodePDFRawStream } = require('pdf-lib');

const { computeAssessment, money } = require('../src/utils/assessment-engine');
const { parseAssessmentConfig } = require('../src/utils/assessment-config.schemas');
const { generateTOPPDF } = require('../src/services/pdf.service');

const applicant = '11111111-1111-4111-8111-111111111111';
const bploOfficer = '22222222-2222-4222-8222-222222222222';
const treasuryOfficer = '33333333-3333-4333-8333-333333333333';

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
    SELECT $1, role_id, 'treasury@example.test' FROM roles WHERE role_name='Treasury_Officer'`, [treasuryOfficer]);
  await db.query("INSERT INTO taxpayers VALUES ($1, $1, 'Elena', 'Reyes')", [applicant]);
});

after(async () => {
  await db?.close();
});

async function inputs(appNo) {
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

test('money rounds half-cent floats accurately for gross-sales calculations', () => {
  assert.equal(money(100.50 * 0.01), 1.01);
  assert.equal(money(123456.785), 123456.79);
  assert.equal(money(179135.83 * 0.0125), 2239.20);
  assert.equal(money(0 * 0.015), 0);
});

test('new business schedule supports Capital, Exempt, and Gross_Sales bases and preserves fallback when inactive', async () => {
  const { rows: activities } = await db.query('SELECT id, name FROM business_activities WHERE is_active ORDER BY id LIMIT 2');
  const { rows: [{ id: reqId }] } = await db.query("SELECT id FROM requirement_types WHERE name='Barangay Business Clearance'");

  const basePayload = {
    business_name: 'Liliw New Store',
    type_id: 1,
    org_type_id: 1,
    privacy_agreed: true,
    tenancy_type: 'Owned Commercial',
    address_line1: '12 Mabini St',
    barangay: 'Bayate',
    activities: [{ activity_id: activities[0].id, capitalization: 80000 }],
    documents: [{ requirement_id: reqId, file_path: `${applicant}/new-clearance.pdf` }],
  };
  const { rows: [{ app_no: undeclaredApp }] } = await db.query(
    'SELECT submit_applicant_application($1, $2::jsonb) AS app_no',
    [applicant, JSON.stringify(basePayload)]
  );

  // Without active schedule: falls back to 2% of capital when gross sales are 0
  const fallback = computeAssessment(await inputs(undeclaredApp));
  const fallbackTax = fallback.lineItems.find(item => item.is_business_tax);
  assert.equal(fallbackTax.amount, 1600);
  assert.match(fallbackTax.computation, /2%/);
  assert.equal(fallback.context.business_tax_schedule, null);

  // Inactive schedule is ignored
  await db.exec(`
    INSERT INTO business_tax_schedules(effective_from, renewal_rate, new_business_basis, new_business_rate, is_active)
    VALUES (CURRENT_DATE - 10, 0.015, 'Exempt', 0, false);
  `);
  assert.equal(computeAssessment(await inputs(undeclaredApp)).lineItems.find(i => i.is_business_tax).amount, 1600);

  // Exempt new business schedule: PHP 0.00 even without gross sales declaration
  await db.exec(`
    INSERT INTO business_tax_schedules(effective_from, renewal_rate, new_business_basis, new_business_rate, is_active)
    VALUES (CURRENT_DATE - 5, 0.015, 'Exempt', 0, true);
  `);
  const exemptCalc = computeAssessment(await inputs(undeclaredApp));
  const exemptTax = exemptCalc.lineItems.find(item => item.is_business_tax);
  assert.equal(exemptTax.amount, 0);
  assert.match(exemptTax.computation, /exempt/i);

  // Gross_Sales basis on new business: rejects omitted declaration, accepts explicit zero and positive values
  await db.exec(`
    UPDATE business_tax_schedules SET new_business_basis='Gross_Sales', new_business_rate=0.0125 WHERE is_active=true;
  `);
  const undeclaredInputs = await inputs(undeclaredApp);
  assert.throws(() => computeAssessment(undeclaredInputs), /requires a gross sales declaration/);

  const zeroDeclaredPayload = {
    ...basePayload,
    business_name: 'Liliw Zero Sales New Store',
    activities: [{ activity_id: activities[0].id, capitalization: 80000, gross_sales_prev_year: 0 }],
  };
  const { rows: [{ app_no: zeroApp }] } = await db.query(
    'SELECT submit_applicant_application($1, $2::jsonb) AS app_no',
    [applicant, JSON.stringify(zeroDeclaredPayload)]
  );
  const zeroTax = computeAssessment(await inputs(zeroApp)).lineItems.find(item => item.is_business_tax);
  assert.equal(zeroTax.amount, 0);
  assert.match(zeroTax.computation, /PHP 0\.00 preceding-year gross sales × 1\.25%/);

  const positivePayload = {
    ...basePayload,
    business_name: 'Liliw Positive Sales New Store',
    activities: [
      { activity_id: activities[0].id, capitalization: 50000, gross_sales_prev_year: 100.50 },
      { activity_id: activities[1].id, capitalization: 50000, gross_sales_prev_year: 200.00 },
    ],
  };
  const { rows: [{ app_no: posApp }] } = await db.query(
    'SELECT submit_applicant_application($1, $2::jsonb) AS app_no',
    [applicant, JSON.stringify(positivePayload)]
  );
  const posCalc = computeAssessment(await inputs(posApp));
  const posTax = posCalc.lineItems.find(item => item.is_business_tax);
  assert.equal(posTax.amount, 3.76);
  assert.equal(posCalc.context.total_gross_sales, 300.50);
  assert.equal(posCalc.context.business_tax_schedule.new_business_basis, 'Gross_Sales');
});

test('multi-branch multi-activity renewal uses schedule rate, preserves finalized bills, and handles BMBE exemption', async () => {
  await db.exec('DELETE FROM business_tax_schedules');
  await db.exec(`
    INSERT INTO business_tax_schedules(effective_from, renewal_rate, new_business_basis, new_business_rate, is_active) VALUES
      (CURRENT_DATE - 30, 0.008, 'Capital', 0.005, true),
      (CURRENT_DATE - 1, 0.0125, 'Capital', 0.005, true),
      (CURRENT_DATE + 10, 0.05, 'Capital', 0.05, true);
  `);

  const { rows: activities } = await db.query('SELECT id FROM business_activities WHERE is_active ORDER BY id LIMIT 2');
  const { rows: [{ id: reqId }] } = await db.query("SELECT id FROM requirement_types WHERE name='Barangay Business Clearance'");
  const branch2Key = '44444444-4444-4444-8444-444444444444';

  const newAppPayload = {
    business_name: 'Multi Branch Footwear',
    type_id: 1,
    org_type_id: 1,
    privacy_agreed: true,
    branches: [
      {
        branch_key: 'main', branch_name: 'Poblacion Main', address_line1: '1 Gat Tayaw',
        barangay: 'Rizal (Poblacion)', tenancy_type: 'Owned Commercial',
        activities: [
          { activity_id: activities[0].id, capitalization: 60000, gross_sales_prev_year: 0 },
          { activity_id: activities[1].id, capitalization: 40000, gross_sales_prev_year: 0 },
        ],
      },
      {
        branch_key: branch2Key, branch_name: 'Bayate Annex', address_line1: '2 Bayate Rd',
        barangay: 'Bayate', tenancy_type: 'Owned Commercial',
        activities: [
          { activity_id: activities[0].id, capitalization: 30000, gross_sales_prev_year: 0 },
        ],
      },
    ],
    documents: [
      { requirement_id: reqId, branch_key: 'main', file_path: `${applicant}/mb-main.pdf` },
      { requirement_id: reqId, branch_key: branch2Key, file_path: `${applicant}/mb-annex.pdf` },
    ],
  };

  const { rows: [{ app_no: initialNo }] } = await db.query(
    'SELECT submit_applicant_application($1, $2::jsonb) AS app_no',
    [applicant, JSON.stringify(newAppPayload)]
  );
  await db.query(`INSERT INTO permits(application_no, permit_no, issued_at, expires_at, issued_by)
    VALUES ($1, 'BP-MULTI-1', now(), now() + interval '1 year', $2)`, [initialNo, bploOfficer]);

  const { rows: branches } = await db.query(`
    SELECT br.business_id, br.branch_id, br.branch_key, br.branch_name, br.address_line1, br.barangay, br.tenancy_type, br.is_main
    FROM business_branches br JOIN applications a USING (business_id)
    WHERE a.application_no = $1 ORDER BY br.is_main DESC
  `, [initialNo]);

  const renewalPayload = {
    business_id: branches[0].business_id,
    privacy_agreed: true,
    branches: [
      {
        ...branches[0],
        activities: [
          { activity_id: activities[0].id, capitalization: 60000, gross_sales_prev_year: 123456.78 },
          { activity_id: activities[1].id, capitalization: 40000, gross_sales_prev_year: 45678.90 },
        ],
      },
      {
        ...branches[1],
        activities: [
          { activity_id: activities[0].id, capitalization: 30000, gross_sales_prev_year: 10000.15 },
        ],
      },
    ],
    documents: [
      { requirement_id: reqId, branch_key: 'main', file_path: `${applicant}/ren-main.pdf` },
      { requirement_id: reqId, branch_key: branch2Key, file_path: `${applicant}/ren-annex.pdf` },
    ],
  };

  const { rows: [{ app_no: renewalNo }] } = await db.query(
    'SELECT submit_renewal_application($1, $2::jsonb) AS app_no',
    [applicant, JSON.stringify(renewalPayload)]
  );

  // Mark BPLO checks verified so atomic approval RPC can assess and freeze snapshot
  await db.query("UPDATE applications SET status='Under Review' WHERE application_no=$1", [renewalNo]);
  await db.query("UPDATE doc_verifications SET status='Verified' WHERE application_no=$1", [renewalNo]);
  for (const section of ['business_details', 'location', 'activities', 'financials']) {
    await db.query("INSERT INTO application_data_reviews(application_no, section, status) VALUES ($1, $2, 'Verified')", [renewalNo, section]);
  }

  const calc = computeAssessment(await inputs(renewalNo));
  const taxLine = calc.lineItems.find(item => item.is_business_tax);
  // Sum = 123456.78 + 45678.90 + 10000.15 = 179135.83; * 0.0125 = 2239.197875 -> 2239.20; no zone multiplier
  assert.equal(calc.context.total_gross_sales, 179135.83);
  assert.equal(calc.context.business_tax_schedule.renewal_rate, 0.0125);
  assert.equal(taxLine.amount, 2239.20);
  assert.equal(taxLine.computation, 'PHP 179135.83 preceding-year gross sales × 1.25%');

  const approved = (await db.query(
    'SELECT approve_and_assess_application($1, $2, $3::jsonb, $4) AS res',
    [renewalNo, bploOfficer, JSON.stringify(calc), '127.0.0.1']
  )).rows[0].res;
  assert.equal(approved.status, 'Assessed');

  // Verify BMBE exemption toggles Business Tax cleanly and preserves base_amount/computation
  const exemptRes = (await db.query(
    'SELECT set_assessment_bmbe_exemption($1, $2, true, $3, $4, $5) AS res',
    [renewalNo, treasuryOfficer, `${treasuryOfficer}/bmbe.pdf`, 'ORD-2026-09', 'Verified BMBE cert']
  )).rows[0].res;
  assert.equal(Number(exemptRes.total_amount), money(calc.totalAmount - 2239.20));

  const { rows: [exemptLine] } = await db.query(`
    SELECT i.amount, i.base_amount, i.computation FROM assessment_line_items i
    JOIN assessments a ON a.id = i.assessment_id
    WHERE a.application_no = $1 AND i.is_business_tax
  `, [renewalNo]);
  assert.equal(Number(exemptLine.amount), 0);
  assert.equal(Number(exemptLine.base_amount), 2239.20);
  assert.equal(exemptLine.computation, 'PHP 179135.83 preceding-year gross sales × 1.25%');

  // Restore before finalization, finalize, then mutate schedule and confirm finalized assessment stays preserved
  await db.query(
    'SELECT set_assessment_bmbe_exemption($1, $2, false, NULL, NULL, $3)',
    [renewalNo, treasuryOfficer, 'BMBE certificate expired']
  );
  await db.query('SELECT finalize_automatic_assessment($1, $2)', [renewalNo, treasuryOfficer]);
  await db.exec('UPDATE business_tax_schedules SET renewal_rate = 0.09 WHERE is_active = true');
  await assert.rejects(db.query(
    'SELECT set_assessment_bmbe_exemption($1, $2, true, $3, $4, $5)',
    [renewalNo, treasuryOfficer, `${treasuryOfficer}/bmbe.pdf`, 'ORD-2026-09', 'Too late']
  ), { code: '22023' });

  const { rows: [finalized] } = await db.query(`
    SELECT a.total_amount, a.calculation_context, i.amount AS tax_amount, i.computation
    FROM assessments a JOIN assessment_line_items i ON i.assessment_id = a.id
    WHERE a.application_no = $1 AND i.is_business_tax
  `, [renewalNo]);
  assert.equal(Number(finalized.total_amount), calc.totalAmount);
  assert.equal(Number(finalized.tax_amount), 2239.20);
  assert.equal(finalized.calculation_context.business_tax_schedule.renewal_rate, 0.0125);
});

test('Business Tax schedule validation, admin CRUD auditing, applicant breakdown, Treasury view, and TOP PDF match', async () => {
  // 1. Schema validation rejects Exempt basis with non-zero rate and out-of-range rates
  assert.throws(() => parseAssessmentConfig('business_tax_schedules', {
    effective_from: '2026-12-01', renewal_rate: 0.015, new_business_basis: 'Exempt', new_business_rate: 0.01,
  }), /Exempt new businesses/);
  assert.throws(() => parseAssessmentConfig('business_tax_schedules', {
    effective_from: '2026-12-01', renewal_rate: 1.2, new_business_basis: 'Capital', new_business_rate: 0.01,
  }));
  const validSchedule = parseAssessmentConfig('business_tax_schedules', {
    effective_from: '2026-12-01', renewal_rate: 0.0125, new_business_basis: 'Exempt', new_business_rate: 0, is_active: true,
  });
  assert.equal(validSchedule.renewal_rate, 0.0125);

  // 2. Consistent API responses & TOP PDF across Admin Master Data, Applicant, Treasury, and Document endpoints
  const pendingQueries = [];
  const audits = [];
  const sampleSchedule = { id: 7, ...validSchedule };
  const sampleAssessment = {
    id: 'ass-11',
    application_no: 'APP-2026-00011',
    total_amount: 2739.20,
    penalty_amount: 0,
    penalty_reason: null,
    bmbe_exempt: false,
    created_at: '2026-12-01T08:00:00Z',
    calculation_context: {
      version: 4,
      total_capital: 130000,
      total_gross_sales: 179135.83,
      zone: { name: 'Zone 1 (Prime Commercial)', fee_multiplier: 1.25, min_capital_floor: 50000 },
      business_tax_schedule: sampleSchedule,
      warnings: [],
    },
    applications: {
      application_no: 'APP-2026-00011',
      status: 'For Payment',
      businesses: {
        taxpayer_id: applicant,
        business_name: 'Multi Branch Footwear',
        taxpayers: { first_name: 'Elena', middle_name: null, last_name: 'Reyes' },
      },
    },
    users: { email: 'treasury@example.test' },
    assessment_line_items: [
      {
        id: 'li-1',
        fee_type_id: 2,
        amount: 2239.20,
        base_amount: 2239.20,
        is_business_tax: true,
        computation: 'PHP 179135.83 preceding-year gross sales × 1.25%',
        fee_types: { id: 2, name: 'Business Tax', computation_basis: 'Gross_Sales' },
      },
      {
        id: 'li-2',
        fee_type_id: 1,
        amount: 500.00,
        base_amount: 500.00,
        is_business_tax: false,
        computation: 'Fixed permit fee',
        fee_types: { id: 1, name: "Mayor's Permit Fee", computation_basis: 'Gross_Sales' },
      },
    ],
  };

  const mockSupabase = {
    from(table) {
      const builder = {
        select() { return this; },
        insert() { return this; },
        update() { return this; },
        delete() { return this; },
        eq() { return this; },
        order() { return this; },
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
      from() {
        return { async download() { return { data: null }; } };
      },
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
  for (const service of ['application', 'requirement', 'storage', 'email']) {
    stub(`../src/services/${service}.service`, { dispatchEmail() {}, EMAIL_TRIGGERS: {} });
  }
  stub('../src/middlewares/auth.middleware', {
    authenticate(req, res, next) {
      const role = req.headers['x-test-role'];
      if (!role) return res.status(401).json({ success: false });
      req.user = { userId: treasuryOfficer, taxpayerId: applicant, roleName: role };
      next();
    },
  });

  // Clear cached controllers so they bind to mockSupabase
  for (const file of [
    '../src/controllers/admin.controller',
    '../src/controllers/application.controller',
    '../src/controllers/treasury.controller',
    '../src/controllers/document.controller',
    '../src/routes/admin.routes',
    '../src/routes/application.routes',
    '../src/routes/treasury.routes',
    '../src/routes/document.routes',
  ]) {
    delete require.cache[require.resolve(file)];
  }

  const { authenticate } = require('../src/middlewares/auth.middleware');
  const { authorize } = require('../src/middlewares/rbac.middleware');
  const { errorHandler } = require('../src/middlewares/error.middleware');
  const app = express();
  app.use(express.json());
  app.use('/api/admin', authenticate, authorize('Admin'), require('../src/routes/admin.routes'));
  app.use('/api/applications', require('../src/routes/application.routes'));
  app.use('/api/treasury', require('../src/routes/treasury.routes'));
  app.use('/api/documents', require('../src/routes/document.routes'));
  app.use(errorHandler);

  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    async function call(path, { method = 'GET', body, role = 'Admin', binary = false } = {}) {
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

    // Admin create & delete schedule with full audit snapshot
    assert.equal((await call('/api/admin/master-data/business_tax_schedules', { method: 'POST', body: validSchedule, role: 'Treasury_Officer' })).status, 403);
    pendingQueries.push({ table: 'business_tax_schedules', data: sampleSchedule });
    const created = await call('/api/admin/master-data/business_tax_schedules', { method: 'POST', body: validSchedule });
    assert.equal(created.status, 201);

    pendingQueries.push({ table: 'business_tax_schedules', data: sampleSchedule }, { table: 'business_tax_schedules', data: null });
    const deleted = await call('/api/admin/master-data/business_tax_schedules/7', { method: 'DELETE' });
    assert.equal(deleted.status, 200);
    assert.deepEqual(audits.at(-1).oldValue, sampleSchedule);

    // Applicant breakdown endpoint shows exact amount + computation
    pendingQueries.push(
      { table: 'applications', data: { status: 'For Payment', businesses: { taxpayer_id: applicant } } },
      { table: 'assessments', data: sampleAssessment },
      { table: 'application_activities', data: [{ gross_sales_prev_year: 179135.83 }] },
    );
    const applicantRes = await call('/api/applications/APP-2026-00011/assessment', { role: 'Applicant' });
    assert.equal(applicantRes.status, 200);
    const appTax = applicantRes.body.data.line_items.find(item => item.name === 'Business Tax');
    assert.equal(appTax.amount, 2239.20);
    assert.equal(appTax.computation, 'PHP 179135.83 preceding-year gross sales × 1.25%');

    // Treasury view endpoint returns exact same amount, computation, and stored schedule context
    pendingQueries.push({ table: 'assessments', data: sampleAssessment });
    const treasuryRes = await call('/api/treasury/assess/APP-2026-00011', { role: 'Treasury_Officer' });
    assert.equal(treasuryRes.status, 200);
    const treasuryTax = treasuryRes.body.data.assessment_line_items.find(item => item.is_business_tax);
    assert.equal(treasuryTax.amount, 2239.20);
    assert.equal(treasuryTax.computation, appTax.computation);
    assert.equal(treasuryRes.body.data.calculation_context.business_tax_schedule.renewal_rate, 0.0125);

    // TOP PDF endpoint renders the exact Business Tax amount and computation
    pendingQueries.push(
      { table: 'applications', data: sampleAssessment.applications },
      { table: 'assessments', data: sampleAssessment },
    );
    const topRes = await call('/api/documents/top/APP-2026-00011', { role: 'Applicant', binary: true });
    assert.equal(topRes.status, 200);
    const pdfDoc = await PDFDocument.load(topRes.body);
    assert.ok(pdfContainsText(pdfDoc, 'Business Tax'));
    assert.ok(pdfContainsText(pdfDoc, 'PHP 2,239.20'));
    assert.ok(pdfContainsText(pdfDoc, 'PHP 179135.83 preceding-year gross sales'));

    // Built-in generateTOPPDF also preserves BMBE-exempt amount cleanly
    const exemptPdf = await PDFDocument.load(await generateTOPPDF({
      applicationNo: 'APP-2026-00011',
      businessName: 'Multi Branch Footwear',
      ownerName: 'Elena Reyes',
      assessedAt: '2026-12-01T08:00:00Z',
      lineItems: [{ name: 'Business Tax', amount: 0, computation: appTax.computation }],
      totalAmount: 0,
    }));
    assert.ok(pdfContainsText(exemptPdf, 'PHP 0.00'));
    assert.ok(pdfContainsText(exemptPdf, '1.25%'));
    assert.equal(pendingQueries.length, 0);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});
