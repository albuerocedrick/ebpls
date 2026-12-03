const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { PDFDocument } = require('pdf-lib');

const officer = '11111111-1111-4111-8111-111111111111';
let rpcCalls = [];
let dbTables = {};
let auditCalls = [];
let auditFilters = [];
let templateUploads = [];
let createdUsers = [];
let setupEmails = [];
const createdUserId = '88888888-8888-4888-8888-888888888888';

const mockDatabase = {
  auth: { admin: {
    async createUser(payload) {
      createdUsers.push(payload);
      return { data: { user: { id: createdUserId } }, error: null };
    },
    async generateLink() {
      return { data: { properties: { action_link: 'https://auth.example.test/verify?token=test-only' } }, error: null };
    },
  } },
  from(table) {
    let updating = false;
    let updatePayload = null;
    let selectedEq = {};
    const builder = {
      select() { return this; },
      insert() { return this; },
      update(payload) { updating = true; updatePayload = payload; return this; },
      eq(col, val) { selectedEq[col] = val; if (table === 'audit_logs') auditFilters.push(['eq', col, val]); return this; },
      gte(col, val) { if (table === 'audit_logs') auditFilters.push(['gte', col, val]); return this; },
      lt(col, val) { if (table === 'audit_logs') auditFilters.push(['lt', col, val]); return this; },
      neq() { return this; },
      order() { return this; },
      in() { return this; },
      range() { return this; },
      single() { return this; },
      maybeSingle() { return this; },
      then(resolve, reject) {
        if (updating) {
          if (table === 'applications') {
            dbTables.applications = { ...dbTables.applications, ...updatePayload };
            return Promise.resolve({ data: dbTables.applications, error: null }).then(resolve, reject);
          }
          return Promise.resolve({ data: null, error: null }).then(resolve, reject);
        }
        if (table === 'applications') {
          return Promise.resolve({ data: dbTables.applications, error: null }).then(resolve, reject);
        }
        if (table === 'barangays') {
          return Promise.resolve({ data: dbTables.barangays, error: null }).then(resolve, reject);
        }
        if (table === 'application_activities') {
          return Promise.resolve({ data: dbTables.activities || [], error: null }).then(resolve, reject);
        }
        if (table === 'doc_verifications') {
          const documents = (dbTables.doc_verifications || []).filter(row => !selectedEq['requirement_types.regulatory_agency_code'] ||
            row.requirement_types?.regulatory_agency_code === selectedEq['requirement_types.regulatory_agency_code']);
          return Promise.resolve({ data: documents, error: null }).then(resolve, reject);
        }
        if (table === 'regulatory_clearances') {
          const data = selectedEq.agency_code ? dbTables.regulatory_clearances.find(row => row.agency_code === selectedEq.agency_code) : dbTables.regulatory_clearances;
          return Promise.resolve({ data, error: null }).then(resolve, reject);
        }
        if (table === 'application_data_reviews') {
          return Promise.resolve({ data: dbTables.data_reviews || [], error: null }).then(resolve, reject);
        }
        if (table === 'roles') {
          const roles = selectedEq.role_id ? dbTables.roles.find(role => role.role_id === selectedEq.role_id) : dbTables.roles;
          return Promise.resolve({ data: roles, error: null }).then(resolve, reject);
        }
        if (table === 'audit_logs') {
          return Promise.resolve({ data: [], count: 0, error: null }).then(resolve, reject);
        }
        return Promise.resolve({ data: null, error: null }).then(resolve, reject);
      },
    };
    return builder;
  },
  storage: { from(bucket) { return {
    async info() { return { data: { size: 1024, contentType: 'application/pdf' }, error: null }; },
    async upload(path, buffer, options) {
      templateUploads.push({ bucket, path, buffer, options });
      return { data: { path }, error: null };
    },
  }; } },
  async rpc(name, payload) {
    rpcCalls.push({ name, payload });
    if (name === 'get_assessment_inputs') {
      return {
        data: {
          application: { application_no: 'APP-BPLO-1' },
          barangay_active: true,
          zone: { is_active: true, fee_multiplier: 1.25, min_capital_floor: 50000 },
          activities: [{ name: 'Retail', capitalization: 50000, gross_sales_prev_year: 0 }],
          fee_types: [{ id: 1, name: 'Mayor Permit Fee', computation_basis: 'Fixed', fixed_amount: 1000 }],
          fee_schedule: [],
          rules: [],
        },
        error: null,
      };
    }
    if (name === 'approve_and_assess_application') {
      return {
        data: {
          assessment_id: 'assess-123',
          application_no: 'APP-BPLO-1',
          status: 'Assessed',
          total_amount: 1250,
          already_assessed: false,
        },
        error: null,
      };
    }
    return { data: null, error: null };
  },
};

function stub(name, exports) {
  const id = require.resolve(name);
  require.cache[id] = { id, filename: id, loaded: true, exports };
}

stub('../src/config/supabase', { supabaseAdmin: mockDatabase });
stub('../src/services/pdf.service', {});
stub('../src/services/email.service', { dispatchEmail(payload) { setupEmails.push(payload); }, EMAIL_TRIGGERS: require('../src/utils/constants').EMAIL_TRIGGERS });
stub('../src/services/audit.service', { logAction: async event => { auditCalls.push(event); }, AUDIT_ACTIONS: require('../src/utils/constants').AUDIT_ACTIONS });
stub('../src/services/storage.service', {
  generatePresignedDownloadUrl: async (p) => `https://example.test/download/${p}`,
  generatePresignedUploadUrl: async () => ({ signedUrl: 'https://example.test/upload', path: 'upload.pdf' }),
});
stub('../src/controllers/correction.controller', new Proxy({}, {
  get: () => (req, res, next) => (next ? next() : res.status(200).json({ success: true }))
}));
stub('../src/middlewares/auth.middleware', {
  authenticate(req, res, next) {
    const role = req.headers['x-test-role'];
    if (!role) return res.status(401).json({ success: false, message: 'Unauthenticated' });
    req.user = { userId: officer, roleName: role };
    next();
  },
});

const mainApp = require('../src/app');

let server, base;
before(async () => {
  server = mainApp.listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  rpcCalls = [];
  auditCalls = [];
  auditFilters = [];
  templateUploads = [];
  createdUsers = [];
  setupEmails = [];
  dbTables = {
    roles: [{ role_id: 1, role_name: 'Applicant' }, { role_id: 2, role_name: 'Admin' }, { role_id: 9, role_name: 'Super_Admin' }],
    applications: {
      application_no: 'APP-BPLO-1',
      status: 'Under Review',
      submitted_at: '2026-11-08T00:00:00Z',
      type_id: 1,
      application_types: { name: 'New' },
      businesses: {
        taxpayer_id: officer,
        business_name: 'Liliw Footwear Craft',
        trade_name: 'Liliw Shoes',
        org_type_id: 1,
        organization_types: { name: 'Sole Proprietorship' },
        dti_sec_cda_reg_no: 'DTI-1234567',
        is_franchise: false,
        address_line1: '123 Gat Tayaw St',
        barangay: 'Bagong Anyo (Poblacion)',
        city: 'Liliw',
        province: 'Laguna',
        latitude: 14.1302736,
        longitude: 121.4370584,
        tenancy_type: 'Rented',
        stall_unit_numbers: ['Stall 1', 'Stall 2'],
      },
    },
    barangays: {
      zone_id: 1,
      location_zones: {
        id: 1,
        name: 'Zone 1 (Prime Commercial)',
        foot_traffic_level: 'High',
        min_capital_floor: 50000,
        fee_multiplier: 1.25,
      },
    },
    activities: [
      {
        activity_id: 1,
        capitalization: 50000,
        gross_sales_prev_year: 0,
        business_activities: { name: 'Retail Trade' },
      },
    ],
    doc_verifications: [
      { requirement_id: 1, status: 'Verified', remarks: null, file_path: 'taxpayer/dti.pdf', requirement_types: { name: 'DTI Registration', max_files: 1 } },
      { requirement_id: 2, status: 'Verified', remarks: null, file_path: 'taxpayer/clearance.pdf', requirement_types: { name: 'Barangay Business Clearance', max_files: 1 } },
    ],
    data_reviews: [
      { section: 'business_details', status: 'Verified', remarks: null },
      { section: 'location', status: 'Verified', remarks: null },
      { section: 'business_activities', status: 'Verified', remarks: null },
      { section: 'financial_declaration', status: 'Verified', remarks: null },
    ],
    regulatory_clearances: [
      { agency_code: 'MHO', status: 'Verified' },
      { agency_code: 'BFB', status: 'Not Needed' },
      { agency_code: 'AMILYAR', status: 'Verified' },
    ],
  };
});

test('BPLO approval waits for all three regulatory clearances and reports their statuses', async () => {
  dbTables.regulatory_clearances[0].status = 'Pending';
  const tracker = await request('/api/bplo/applications/APP-BPLO-1/regulatory-clearances');
  assert.equal(tracker.status, 200);
  assert.equal(tracker.body.data.find(row => row.agency_code === 'MHO').status, 'Pending');
  const approval = await request('/api/bplo/applications/verify/APP-BPLO-1', 'PUT', { checklist: [] });
  assert.equal(approval.status, 400);
  assert.match(approval.body.message, /inter-agency regulatory clearances/i);
  assert.deepEqual(rpcCalls, []);
});

test('agency viewers get only assigned documents, and Admin access is read-only', async () => {
  dbTables.regulatory_clearances[0].status = 'Pending';
  dbTables.doc_verifications.push(
    { requirement_id: 4, file_path: 'owner/health.pdf', requirement_types: { name: 'Sanitary Permit', regulatory_agency_code: 'MHO' } },
    { requirement_id: 3, file_path: 'owner/fire.pdf', requirement_types: { name: 'Fire Safety Inspection Certificate', regulatory_agency_code: 'BFB' } },
  );
  const path = '/api/regulatory/APP-BPLO-1/documents?agency=MHO';
  for (const role of ['MHO_Officer', 'Admin']) {
    const res = await request(path, 'GET', undefined, role);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.data.map(doc => doc.name), ['Sanitary Permit']);
    assert.equal(res.body.data[0].files[0].url, 'https://example.test/download/owner/health.pdf');
  }
  for (const role of ['BFB_Officer', 'BPLO_Officer', 'Applicant']) {
    assert.equal((await request(path, 'GET', undefined, role)).status, 403);
  }
  assert.equal((await request('/api/regulatory/APP-BPLO-1/verify?agency=MHO', 'PUT', {}, 'Admin')).status, 403);
  assert.deepEqual(rpcCalls, []);
});

async function request(url, method = 'GET', body, role = 'BPLO_Officer') {
  const res = await fetch(base + url, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(role ? { 'x-test-role': role } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let parsedBody;
  try {
    parsedBody = JSON.parse(text);
  } catch {
    parsedBody = text;
  }
  return { status: res.status, body: parsedBody, headers: res.headers };
}

test('the existing Admin role can view applicant records and documents with mandatory audit events', async () => {
  const path = '/api/admin/applications/APP-BPLO-1/applicant';
  dbTables.applications.businesses.taxpayers = { users: { email: 'applicant@example.test' } };
  dbTables.applications.doc_verifications = [{ file_path: 'applicant/clearance.pdf', requirement_types: { name: 'Barangay Business Clearance' } }];
  assert.equal((await request(path, 'GET', null, null)).status, 401);
  assert.equal((await request(path, 'GET', null, 'Applicant')).status, 403);
  assert.equal((await request(path, 'GET', null, 'BPLO_Officer')).status, 403);
  assert.equal((await request(path, 'GET', null, 'Super_Admin')).status, 403);
  const result = await request(path, 'GET', null, 'Admin');
  assert.equal(result.status, 200);
  assert.equal(result.headers.get('cache-control'), 'no-store');
  assert.equal(result.body.data.application_no, 'APP-BPLO-1');
  assert.equal(result.body.data.businesses.taxpayers.users.email, 'applicant@example.test');
  const [document] = result.body.data.documents;
  assert.equal(document.path, undefined);
  const documentPath = `${path}/documents/${document.id}`;
  assert.equal((await request(documentPath, 'GET', null, 'BPLO_Officer')).status, 403);
  const preview = await request(documentPath, 'GET', null, 'Admin');
  assert.equal(preview.status, 200);
  assert.equal(preview.headers.get('cache-control'), 'no-store');
  assert.deepEqual(auditCalls.map(event => [event.action, event.required]), [
    ['APPLICANT_RECORD_VIEWED', true], ['APPLICANT_DOCUMENT_VIEWED', true],
  ]);
});

test('user management lists assignable roles for Admins', async () => {
  const result = await request('/api/admin/roles', 'GET', null, 'Admin');
  assert.equal(result.status, 200);
  assert.deepEqual(result.body.data.map(role => role.role_name), ['Applicant', 'Admin']);
  assert.equal((await request('/api/admin/roles', 'GET', null, 'BPLO_Officer')).status, 403);
});

test('audit filters combine Manila calendar dates with exact record and action values', async () => {
  const path = '/api/admin/audit-logs';
  const query = '?from_date=2026-11-29&to_date=2026-11-29&entity_type=applications&entity_id=APP-TEST-001&action=APPLICANT_RECORD_VIEWED';
  assert.equal((await request(path + query, 'GET', null, 'BPLO_Officer')).status, 403);
  const invalid = await request(path + '?from_date=2026-11-30&to_date=2026-11-29', 'GET', null, 'Admin');
  assert.equal(invalid.status, 400);
  assert.deepEqual(auditFilters, []);
  const result = await request(path + query, 'GET', null, 'Admin');
  assert.equal(result.status, 200);
  assert.deepEqual(auditFilters, [
    ['eq', 'action', 'APPLICANT_RECORD_VIEWED'], ['eq', 'entity_type', 'applications'], ['eq', 'entity_id', 'APP-TEST-001'],
    ['gte', 'created_at', '2026-11-28T16:00:00.000Z'], ['lt', 'created_at', '2026-11-29T16:00:00.000Z'],
  ]);
});

test('Document Builder validates fillable PDFs before replacing private templates', async () => {
  const path = '/api/admin/document-templates';
  assert.equal((await request(path, 'GET', null, 'BPLO_Officer')).status, 403);
  const { body } = await request(path, 'GET', null, 'Admin');
  const required = body.data.top.required;
  assert.ok(required.includes('FEES_LIST'));

  const document = await PDFDocument.create();
  const page = document.addPage();
  const form = document.getForm();
  const upload = async () => {
    const formData = new FormData();
    formData.append('template', new Blob([await document.save()], { type: 'application/pdf' }), 'top.pdf');
    return fetch(base + path + '/top', { method: 'POST', headers: { 'x-test-role': 'Admin' }, body: formData });
  };
  assert.equal((await upload()).status, 400);
  assert.equal(templateUploads.length, 0);
  for (const name of required) form.createTextField(name).addToPage(page);
  assert.equal((await upload()).status, 200);
  assert.equal(templateUploads[0].bucket, 'document-templates');
  assert.equal(templateUploads[0].path, 'top.pdf');
  assert.equal(templateUploads[0].options.upsert, true);
  assert.equal(auditCalls.at(-1).action, 'DOCUMENT_TEMPLATE_UPLOADED');
});

test('GET /api/bplo/applications/:app_no returns tenancy, stalls, and location zone', async () => {
  const res = await request('/api/bplo/applications/APP-BPLO-1', 'GET');
  assert.equal(res.status, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.data.application_no, 'APP-BPLO-1');
  assert.equal(res.body.data.businesses.tenancy_type, 'Rented');
  assert.deepEqual(res.body.data.businesses.stall_unit_numbers, ['Stall 1', 'Stall 2']);
  assert.equal(res.body.data.zone.name, 'Zone 1 (Prime Commercial)');
  assert.equal(res.body.data.zone.fee_multiplier, 1.25);
  assert.equal(res.body.data.checklist.length, 2);
});

test('PUT /api/bplo/applications/verify/:app_no approves and assesses without requiring barangay_clearances row', async () => {
  const payload = {
    checklist: [
      { requirementId: 1, status: 'Verified' },
      { requirementId: 2, status: 'Verified' },
    ],
  };

  const res = await request('/api/bplo/applications/verify/APP-BPLO-1', 'PUT', payload);
  assert.equal(res.status, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.data.status, 'Assessed');
  assert.equal(res.body.data.total_amount, 1250);

  // Verifies that fee calculation and atomic assessment RPCs were executed
  assert.deepEqual(rpcCalls.map(c => c.name), ['get_assessment_inputs', 'approve_and_assess_application']);
});

test('BPLO review approves relocations through the address update RPC', async () => {
  dbTables.applications.application_types.name = 'Amendment';
  dbTables.data_reviews = [];
  const result = await request('/api/bplo/applications/verify/APP-BPLO-1', 'PUT', {
    checklist: [{ requirementId: 1, status: 'Verified' }, { requirementId: 2, status: 'Verified' }],
  });
  assert.equal(result.status, 200);
  assert.deepEqual(rpcCalls.map(call => call.name), ['approve_address_amendment']);
});

test('only Admin can create an account and send password setup for an assignable role', async () => {
  const path = '/api/admin/users';
  const user = { email: 'new.user@example.test', firstName: 'New', lastName: 'User', roleId: 1 };
  assert.equal((await request(path, 'POST', user, 'BPLO_Officer')).status, 403);
  assert.equal((await request(path, 'POST', { ...user, roleId: 9 }, 'Admin')).status, 400);
  assert.equal(createdUsers.length, 0);
  const result = await request(path, 'POST', user, 'Admin');
  assert.equal(result.status, 201);
  assert.equal(result.body.data.setup_queued, true);
  assert.equal(result.body.data.user_id, createdUserId);
  assert.equal(createdUsers[0].email_confirm, true);
  assert.ok(createdUsers[0].password.length >= 32);
  assert.equal(result.body.data.password, undefined);
  assert.equal(setupEmails[0].recipientEmail, user.email);
  assert.deepEqual(rpcCalls.find(call => call.name === 'update_managed_user').payload, {
    p_actor: officer, p_target: createdUserId, p_role_id: 1, p_is_active: null,
  });
});

test('PUT /api/bplo/applications/return/:app_no requires remarks and transitions status to Returned', async () => {
  // Reject without remarks
  const emptyRes = await request('/api/bplo/applications/return/APP-BPLO-1', 'PUT', { remarks: '' });
  assert.equal(emptyRes.status, 400);

  // Accept with valid remarks
  const validRes = await request('/api/bplo/applications/return/APP-BPLO-1', 'PUT', { remarks: 'Illegible DTI registration document' });
  assert.equal(validRes.status, 200);
  assert.equal(validRes.body.data.status, 'Returned');
  assert.equal(validRes.body.data.return_remarks, 'Illegible DTI registration document');
  assert.equal(dbTables.applications.status, 'Returned');
});

test('Barangay module is completely unmounted (/api/barangay returns 404)', async () => {
  const res = await request('/api/barangay/clearances', 'GET', undefined, 'Admin');
  assert.equal(res.status, 404);
});

test('Barangay_Officer role cannot access BPLO verification routes', async () => {
  const res = await request('/api/bplo/applications/APP-BPLO-1', 'GET', undefined, 'Barangay_Officer');
  assert.equal(res.status, 403);
});
