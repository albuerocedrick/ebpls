const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('node:zlib');

const owner = '11111111-1111-4111-8111-111111111111';
const officer = '22222222-2222-4222-8222-222222222222';

function extractPdfText(pdfBuffer) {
  const raw = pdfBuffer.toString('latin1');
  const chunks = [raw];
  const streamRegex = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
  let match;
  while ((match = streamRegex.exec(raw)) !== null) {
    const streamBytes = Buffer.from(match[1], 'latin1');
    try {
      chunks.push(zlib.inflateSync(streamBytes).toString('latin1'));
    } catch {
      chunks.push(match[1]);
    }
  }
  const combined = chunks.join('\n');
  // Extract literal PDF text strings and hex strings or return combined operator stream
  const literals = [];
  const tjRegex = /\(([^()\\]*(?:\\.[^()\\]*)*)\)\s*Tj/g;
  while ((match = tjRegex.exec(combined)) !== null) {
    literals.push(match[1].replace(/\\([()\\])/g, '$1'));
  }
  const hexTjRegex = /<([0-9A-Fa-f]+)>\s*Tj/g;
  while ((match = hexTjRegex.exec(combined)) !== null) {
    literals.push(Buffer.from(match[1], 'hex').toString('latin1'));
  }
  return literals.join('\n');
}

function mockRes() {
  const out = { statusCode: 200, body: null };
  return {
    status(code) { out.statusCode = code; return this; },
    json(payload) { out.body = payload; return this; },
    out,
  };
}

let rpcCalls = [];
let mockHandlers = {};

const mockSupabase = {
  from(table) {
    const state = { table, filters: {}, inFilters: {}, singleMode: null };
    const builder = {
      select(cols) { state.select = cols; return this; },
      eq(col, val) { state.filters[col] = val; return this; },
      in(col, vals) { state.inFilters[col] = vals; return this; },
      not() { return this; },
      ilike() { return this; },
      order() { return this; },
      limit() { return this; },
      range() { return this; },
      single() { state.singleMode = 'single'; return this; },
      maybeSingle() { state.singleMode = 'maybeSingle'; return this; },
      then(resolve, reject) {
        const handler = mockHandlers[table];
        const result = handler ? handler(state) : { data: [], error: null, count: 0 };
        return Promise.resolve(result).then(resolve, reject);
      },
    };
    return builder;
  },
  storage: {
    from() {
      return {
        async info(filePath) {
          return { data: { size: 2048, contentType: 'application/pdf' }, error: null, filePath };
        },
        async createSignedUrl(filePath) {
          return { data: { signedUrl: `https://example.test/${filePath}` }, error: null };
        },
      };
    },
  },
  async rpc(name, payload) {
    rpcCalls.push({ name, payload });
    if (mockHandlers[`rpc:${name}`]) return mockHandlers[`rpc:${name}`](payload);
    return { data: 'APP-2026-00099', error: null };
  },
};

const supabaseConfigPath = require.resolve('../src/config/supabase');
require.cache[supabaseConfigPath] = {
  id: supabaseConfigPath,
  filename: supabaseConfigPath,
  loaded: true,
  exports: { supabaseAdmin: mockSupabase },
};

const { submitApplicantApplication } = require('../src/services/applicant-submission.service');
const pdfService = require('../src/services/pdf.service');
const assessmentService = require('../src/services/assessment.service');
const treasuryController = require('../src/controllers/treasury.controller');
const applicationController = require('../src/controllers/application.controller');
const regulatoryController = require('../src/controllers/regulatory.controller');

beforeEach(() => {
  rpcCalls = [];
  mockHandlers = {
    barangays: (s) => {
      const row = { id: 1, name: 'Bayate', latitude: 14.18, longitude: 121.41, is_active: true };
      return { data: s.singleMode ? row : [row], error: null };
    },
    requirement_types: () => ({
      data: [{
        id: 1, name: 'Barangay Business Clearance', max_files: 1, sort_order: 1,
        is_conditional: false, is_active: true, applies_to_new: true, applies_to_renewal: true,
        requirement_conditions: [],
      }],
      error: null,
    }),
    organization_types: () => ({
      data: [{ id: 1, name: 'Sole Proprietorship' }],
      error: null,
    }),
    businesses: () => ({ data: null, error: null }),
    business_activities: (s) => {
      const catalog = [
        { id: 1, name: 'Mini Mart', psic_code: '4711', description: 'Grocery', is_active: true },
        { id: 2, name: 'Bakery', psic_code: '1071', description: 'Baked goods', is_active: true },
        { id: 9, name: 'Other Services', psic_code: null, description: 'Retired', is_active: true },
      ];
      const filtered = catalog.filter((r) => (!s.filters.name || r.name === s.filters.name) && (!s.filters.id || r.id === s.filters.id));
      return { data: s.singleMode ? (filtered[0] || null) : filtered, error: null };
    },
  };
});

test('Phase 2 resolveActivities auto-fills default PSIC code and preserves manual refinement', async () => {
  const payload = {
    type_id: 1,
    org_type_id: 1,
    business_name: 'PSIC Auto Store',
    address_line1: '10 Rizal St',
    barangay: 'Bayate',
    tenancy_type: 'Owned Commercial',
    activities: [
      { name: 'Mini Mart', capitalization: 50000 },
      { name: 'Bakery', psic_code: '1071-01', capitalization: 25000 },
    ],
    documents: [{ requirement_id: 1, file_path: `${owner}/clearance.pdf` }],
  };

  await submitApplicantApplication(owner, payload);
  const sent = rpcCalls.at(-1).payload.p_payload;
  assert.equal(sent.activities[0].psic_code, '4711');
  assert.equal(sent.activities[1].psic_code, '1071-01');
});

test('Phase 2 PDFs always display Penalty (PHP 0.00 when zero) and AMOUNT IN WORDS on E-Resibo and TOP', async () => {
  const baseItems = [
    { name: "Mayor's Permit Fee", amount: 500 },
    { name: 'Business Tax', amount: 4020 },
  ];

  const zeroReceipt = await pdfService.generateEResiboPDF({
    orNumber: 'OR-2026-0001',
    businessName: 'Footwear Store',
    ownerName: 'Nephtali Moneda',
    applicationNo: 'APP-2026-0001',
    paidAt: '2026-01-30T00:00:00Z',
    lineItems: baseItems,
    penaltyAmount: 0,
    totalAmount: 4520,
    tenderedType: 'Cash',
    amountTendered: 5000,
    changeAmount: 480,
    cashierName: 'treasury@liliw.gov.ph',
  });
  const zeroReceiptText = extractPdfText(zeroReceipt);
  assert.match(zeroReceiptText, /Penalty/);
  assert.match(zeroReceiptText, /PHP 0\.00/);
  assert.match(zeroReceiptText, /AMOUNT IN WORDS:/);
  assert.match(zeroReceiptText, /Four Thousand Five Hundred Twenty Pesos Only/);

  const penaltyReceipt = await pdfService.generateEResiboPDF({
    orNumber: 'OR-2026-0002',
    businessName: 'Footwear Store',
    ownerName: 'Nephtali Moneda',
    applicationNo: 'APP-2026-0002',
    paidAt: '2026-01-30T00:00:00Z',
    lineItems: baseItems,
    penaltyAmount: 250.5,
    totalAmount: 4770.5,
    tenderedType: 'Cash',
    amountTendered: 5000,
    changeAmount: 229.5,
    cashierName: 'treasury@liliw.gov.ph',
  });
  const penaltyReceiptText = extractPdfText(penaltyReceipt);
  assert.match(penaltyReceiptText, /PHP 250\.50/);
  assert.match(penaltyReceiptText, /Four Thousand Seven Hundred Seventy Pesos and 50\/100 Only/);

  const topBuffer = await pdfService.generateTOPPDF({
    applicationNo: 'APP-2026-0003',
    businessName: 'Footwear Store',
    ownerName: 'Nephtali Moneda',
    assessedAt: '2026-01-30T00:00:00Z',
    lineItems: baseItems,
    penaltyAmount: 0,
    totalAmount: 4520,
  });
  const topText = extractPdfText(topBuffer);
  assert.match(topText, /Penalty/);
  assert.match(topText, /PHP 0\.00/);
  assert.match(topText, /AMOUNT IN WORDS:/);
  assert.match(topText, /Four Thousand Five Hundred Twenty Pesos Only/);
});

test('Phase 2 Treasury penalty endpoint & service validate payload and call set_assessment_penalty RPC', async () => {
  const res = mockRes();
  let nextErr = null;
  await treasuryController.updatePenalty(
    { params: { app_no: 'APP-2026-0001' }, body: { penalty_amount: 150, reason: 'Late renewal surcharge' }, user: { userId: officer } },
    res,
    (err) => { nextErr = err; }
  );
  assert.equal(nextErr, null);
  assert.equal(res.out.statusCode, 200);
  assert.equal(rpcCalls[0].name, 'set_assessment_penalty');
  assert.deepEqual(rpcCalls[0].payload, {
    p_application_no: 'APP-2026-0001',
    p_officer_id: officer,
    p_penalty_amount: 150,
    p_reason: 'Late renewal surcharge',
  });

  // Clearing penalty to 0 without reason succeeds
  await assessmentService.updatePenalty('APP-2026-0001', officer, { penalty_amount: 0, reason: '' });
  assert.equal(rpcCalls[1].payload.p_penalty_amount, 0);
  assert.equal(rpcCalls[1].payload.p_reason, null);

  // Positive penalty without reason triggers validation error via next(err)
  let validationErr = null;
  await treasuryController.updatePenalty(
    { params: { app_no: 'APP-2026-0001' }, body: { penalty_amount: 100, reason: '' }, user: { userId: officer } },
    mockRes(),
    (err) => { validationErr = err; }
  );
  assert.ok(validationErr);
});

test('Phase 2 UAF lookups, assessment breakdown, edit payload, and MHO documents return new fields cleanly', async () => {
  mockHandlers.fee_schedule_items = () => ({ data: [], error: null });
  mockHandlers.applications = () => ({
    data: {
      application_no: 'APP-2026-0001',
      status: 'Returned',
      type_id: 1,
      return_remarks: 'Fix PSIC',
      businesses: {
        taxpayer_id: owner,
        bin: 'BIN-2026-0001',
        business_name: 'Mini Store',
        org_type_id: 1,
        tenancy_type: 'Rented',
        is_renting: true,
        monthly_rental: 8500,
        lessor_name: 'Maria Santos',
        lessor_address: 'Liliw',
        lessor_contact: '09171234567',
        lessor_email: 'maria@example.test',
        applicant_gender: 'Female',
        male_employees: 2,
        female_employees: 3,
        lgu_male_employees: 1,
        lgu_female_employees: 2,
        stall_unit_numbers: [],
        business_branches: [],
      },
    },
    error: null,
  });
  mockHandlers.application_activities = () => ({
    data: [{
      activity_id: 1, capitalization: 50000, gross_sales_prev_year: 0, metric_count: null, psic_code: '4711-02',
      business_activities: { name: 'Mini Mart', psic_code: '4711' },
    }],
    error: null,
  });
  mockHandlers.application_data_reviews = () => ({ data: [], error: null });
  mockHandlers.doc_verifications = (s) => {
    if (s.select?.includes('regulatory_agency_code')) {
      return {
        data: [{
          requirement_id: 4, file_path: `${owner}/sanitary.pdf`,
          requirement_types: { name: 'Sanitary Permit', regulatory_agency_code: 'MHO' },
          application_document_files: [],
        }],
        error: null,
      };
    }
    return { data: [], error: null };
  };
  mockHandlers.assessments = () => ({
    data: {
      id: 'ass-1',
      total_amount: 650,
      penalty_amount: 150,
      penalty_reason: 'Late payment',
      created_at: '2026-01-30T00:00:00Z',
      assessment_line_items: [{ amount: 500, fee_types: { name: "Mayor's Permit Fee", computation_basis: 'Fixed' } }],
    },
    error: null,
  });
  mockHandlers.regulatory_clearances = () => ({
    data: {
      status: 'Pending',
      applications: {
        status: 'Under Review',
        businesses: {
          business_name: 'Mini Store',
          bin: 'BIN-2026-0001',
          applicant_gender: 'Female',
          male_employees: 2,
          female_employees: 3,
          lgu_male_employees: 1,
          lgu_female_employees: 2,
        },
      },
    },
    error: null,
  });

  // 1. UAF Lookups
  const lookupsRes = mockRes();
  await applicationController.getUafLookups({}, lookupsRes, (e) => { throw e; });
  assert.deepEqual(lookupsRes.out.body.data.business_activities, ['Mini Mart', 'Bakery']);
  assert.equal(lookupsRes.out.body.data.business_activity_catalog.length, 2);
  assert.equal(lookupsRes.out.body.data.business_activity_catalog[0].psic_code, '4711');

  // 1b. Renewal pre-fill returns PSIC, rental, and gender/employees
  mockHandlers.businesses = () => ({
    data: {
      business_id: 'biz-1',
      bin: 'BIN-2026-0001',
      business_name: 'Mini Store',
      org_type_id: 1,
      tenancy_type: 'Rented',
      monthly_rental: 8500,
      lessor_name: 'Maria Santos',
      applicant_gender: 'Female',
      male_employees: 2,
      female_employees: 3,
      is_retired: false,
    },
    error: null,
  });
  mockHandlers.permits = () => ({
    data: [{ permit_no: 'BP-2026-0001', issued_at: '2026-01-01', expires_at: '2026-12-31', application_no: 'APP-2026-0001' }],
    error: null,
  });
  mockHandlers.business_branches = () => ({
    data: [{
      branch_id: 'br-1', branch_key: 'main', branch_name: 'Main Branch',
      tenancy_type: 'Rented', monthly_rental: 8500, lessor_name: 'Maria Santos', is_main: true, is_active: true,
    }],
    error: null,
  });
  const renewalRes = mockRes();
  await applicationController.getBusinessRenewalData(
    { params: { businessId: 'biz-1' }, user: { taxpayerId: owner } },
    renewalRes,
    (e) => { throw e; }
  );
  assert.equal(renewalRes.out.body.data.business.applicant_gender, 'Female');
  assert.equal(renewalRes.out.body.data.business.monthly_rental, 8500);
  assert.equal(renewalRes.out.body.data.branches[0].monthly_rental, 8500);
  assert.equal(renewalRes.out.body.data.branches[0].activities[0].psic_code, '4711-02');

  // 2. Edit payload
  const editRes = mockRes();
  await applicationController.getApplicationForEdit({ params: { app_no: 'APP-2026-0001' }, user: { taxpayerId: owner } }, editRes, (e) => { throw e; });
  assert.equal(editRes.out.body.data.step1.applicant_gender, 'Female');
  assert.equal(editRes.out.body.data.step1.male_employees, 2);
  assert.equal(editRes.out.body.data.step2.monthly_rental, 8500);
  assert.equal(editRes.out.body.data.step2.lessor_name, 'Maria Santos');
  assert.equal(editRes.out.body.data.step3.lineOfBusinesses[0].psic_code, '4711-02');

  // 3. Assessment for applicant includes Penalty
  const assRes = mockRes();
  await applicationController.getAssessmentForApplicant(
    { params: { app_no: 'APP-2026-0001' }, user: { roleName: 'Applicant', taxpayerId: owner } },
    assRes,
    (e) => { throw e; }
  );
  assert.equal(assRes.out.body.data.penalty_amount, 150);
  assert.equal(assRes.out.body.data.penalty_reason, 'Late payment');
  const penaltyRow = assRes.out.body.data.line_items.find(i => i.name === 'Penalty');
  assert.equal(penaltyRow.amount, 150);

  // 4. MHO documents keeps data as array & exposes gender/employee meta
  const mhoRes = mockRes();
  await regulatoryController.getApplicationDocuments(
    { params: { applicationNo: 'APP-2026-0001' }, query: { agency: 'MHO' }, user: { roleName: 'MHO_Officer' } },
    mhoRes,
    (e) => { throw e; }
  );
  assert.ok(Array.isArray(mhoRes.out.body.data));
  assert.equal(mhoRes.out.body.meta.applicant_gender, 'Female');
  assert.equal(mhoRes.out.body.meta.male_employees, 2);
  assert.equal(mhoRes.out.body.meta.female_employees, 3);
  assert.equal(mhoRes.out.body.meta.total_employees, 5);
});
