const { test } = require('node:test');
const assert = require('node:assert/strict');
const { PDFDocument, PDFArray, decodePDFRawStream } = require('pdf-lib');
const { ROLES, EMAIL_TRIGGERS } = require('../src/utils/constants');

const db = {};
function stub(modulePath, exports) {
  const filename = require.resolve(modulePath);
  require.cache[filename] = { id: filename, filename, loaded: true, exports };
}
stub('../src/config/supabase', { supabaseAdmin: db });
stub('../src/config/env', { FRONTEND_URL: 'https://ebpls.example.test' });
stub('../src/config/mailer', { sendEmail: () => { throw new Error('Tests must never send email'); } });
const emails = [];
const emailService = require('../src/services/email.service');
stub('../src/services/email.service', { ...emailService, dispatchEmail: email => emails.push(email) });

const { getMyApprovedBusinesses } = require('../src/controllers/application.controller');
const { getCompletedApplications } = require('../src/controllers/bplo.controller');
const { recordOTCPayment } = require('../src/controllers/treasury.controller');
const { getApplicationFormPDF } = require('../src/controllers/document.controller');
const { generateApplicationFormPDF } = require('../src/services/pdf.service');
const { scanAndDispatchExpiryAlerts } = require('../src/services/expiry-monitor.service');

function invoke(handler, req) {
  return new Promise((resolve, reject) => {
    let status = 200;
    let headers = {};
    const response = {
      status(code) { status = code; return this; },
      json(data) { resolve({ status, data }); },
      set(values) { headers = values; return this; },
      send(data) { resolve({ status, headers, data }); },
    };
    handler(req, response, reject);
  });
}

test('Approved Businesses returns an empty list for Admin and falls back within the applicant account', async () => {
  db.rpc = async () => { throw new Error('Admin should not query approved businesses'); };
  assert.deepEqual((await invoke(getMyApprovedBusinesses, { user: { roleName: ROLES.ADMIN } })).data, { success: true, data: [] });

  db.rpc = async (rpc, params) => {
    assert.equal(rpc, 'get_taxpayer_approved_businesses');
    assert.equal(params.p_taxpayer_id, 'owner-one');
    return { error: { message: 'Function is unavailable' } };
  };
  const where = [];
  db.from = table => {
    assert.equal(table, 'businesses');
    return {
      select() { return this; },
      eq(key, value) { where.push([key, value]); return this; },
      async order() {
        return { data: [
          { business_id: 'business-one', business_name: 'Sample Shop', applicant_gender: 'Female', monthly_rental: 6000,
            organization_types: { name: 'Sole Proprietorship' }, business_branches: [{ branch_id: 'main', branch_name: 'Main', is_main: true }],
            applications: [
              { application_no: 'APP-OLD', status: 'Completed', type_id: 1,
                permits: { permit_no: 'BP-OLD', expires_at: '2026-12-31', created_at: '2026-03-01' } },
              { application_no: 'APP-CURRENT', status: 'Completed', type_id: 2,
                permits: [{ permit_no: 'BP-CURRENT', expires_at: '2027-12-31', created_at: '2027-01-01' }],
                application_activities: [{ id: 1, activity_id: 6, branch_id: null, business_activities: { name: 'Sample activity', psic_code: '4719' } }] },
              { application_no: 'APP-PENDING', status: 'Pending', type_id: 2, created_at: '2027-03-01' },
            ] },
          { business_id: 'no-permit', applications: [] },
        ] };
      },
    };
  };
  const result = await invoke(getMyApprovedBusinesses, { user: { roleName: ROLES.APPLICANT, taxpayerId: 'owner-one' } });
  assert.deepEqual(where, [['taxpayer_id', 'owner-one'], ['is_retired', false]]);
  assert.equal(result.data.data.length, 1);
  const [approved] = result.data.data;
  assert.equal(approved.permit_no, 'BP-CURRENT');
  assert.equal(approved.applicant_gender, 'Female');
  assert.equal(approved.pending_renewal_app_no, 'APP-PENDING');
  assert.equal(approved.branches[0].activities[0].psic_code, '4719');
});

test('Approved Businesses treats an empty RPC result as successful without a fallback read', async () => {
  db.rpc = async () => ({ data: [] });
  db.from = () => assert.fail('A successful empty RPC result must be returned directly');
  const result = await invoke(getMyApprovedBusinesses, { user: { roleName: ROLES.APPLICANT, taxpayerId: 'owner-one' } });
  assert.deepEqual(result.data, { success: true, data: [] });
});

test('BPLO Completed returns joined validity dates and propagates a failed queue read', async () => {
  const rows = [{ application_no: 'APP-ONE', businesses: { bin: 'BIN-ONE' },
    permits: [{ permit_no: 'BP-ONE', issued_at: '2027-01-01', expires_at: '2027-06-30' }] }];
  let unavailable = false;
  db.from = table => {
    assert.equal(table, 'applications');
    return {
      select(columns) {
        if (!unavailable) assert.ok(columns.includes('permits(permit_no,issued_at,expires_at)'));
        return this;
      },
      eq() { return this; },
      order() { return this; },
      then(resolve) { return resolve(unavailable ? { error: { message: 'Database is unavailable' } } : { data: rows }); },
    };
  };
  assert.deepEqual((await invoke(getCompletedApplications, {})).data.data, rows);
  unavailable = true;
  await assert.rejects(invoke(getCompletedApplications, {}), /Failed to fetch completed applications/);
});

test('BPLO Completed retains legacy rows and can reload permit details independently', async () => {
  db.from = table => {
    if (table === 'permits') return {
      select() { return this; },
      async in(_column, ids) {
        assert.deepEqual(ids, ['APP-ONE', 'APP-TWO']);
        return { data: [{ application_no: 'APP-ONE', permit_no: 'BP-ONE', expires_at: '2027-12-31' }] };
      },
    };
    assert.equal(table, 'applications');
    return {
      select(columns) { this.columns = columns; return this; },
      eq(key, value) { assert.deepEqual([key, value], ['status', 'Completed']); return this; },
      order() { return this; },
      then(resolve) { return resolve(this.columns.includes('permits(')
        ? { error: { message: 'Relationship is not available' } }
        : { data: [{ application_no: 'APP-ONE', businesses: { bin: 'BIN-ONE' } }, { application_no: 'APP-TWO' }] }); },
    };
  };
  const result = await invoke(getCompletedApplications, {});
  assert.equal(result.data.data[0].businesses.bin, 'BIN-ONE');
  assert.equal(result.data.data[0].permits.permit_no, 'BP-ONE');
  assert.equal(result.data.data[1].permits, null);
});

test('OTC endpoint uses the atomic RPC and suppresses duplicate email on retry', async () => {
  emails.length = 0;
  let replay = false;
  const transaction = { or_number: 'OTC-20261127-000001', amount_due: 1250, tendered_type: 'Cash' };
  db.rpc = async (rpc, params) => {
    assert.equal(rpc, 'record_otc_payment');
    assert.equal(params.p_cashier, 'cashier-one');
    assert.equal(params.p_amount, 1500);
    return { data: { transaction, already_recorded: replay, permit: { permit_no: 'BP-ONE' },
      recipient: { email: 'sample@example.test', business_name: 'Sample Shop' } } };
  };
  const req = { body: { application_no: 'APP-ONE', amount_tendered: '1500.00', tendered_type: 'Cash' },
    user: { userId: 'cashier-one' } };
  assert.deepEqual((await invoke(recordOTCPayment, req)).data.data, transaction);
  replay = true;
  await invoke(recordOTCPayment, req);
  assert.deepEqual(emails.map(email => email.triggerEvent), [EMAIL_TRIGGERS.PAYMENT_RECORDED, EMAIL_TRIGGERS.PERMIT_READY]);
});

test('expiry preview is read-only and delivery dispatches queued email for the four current tiers', async () => {
  emails.length = 0;
  const tiers = [30, 15, 7, 0, 60];
  const queued = [];
  db.rpc = async (rpc, args) => {
    if (rpc === 'get_expiring_permits') return { data: tiers.map(tier => ({
      permit_no: `BP-${tier}`, business_id: 'business-one', business_name: 'Sample Shop',
      taxpayer_name: 'Sample Owner', expires_at: '2026-12-31T23:59:59+08:00', warning_tier: tier, days_remaining: tier,
    })) };
    assert.equal(rpc, 'queue_permit_expiry_alert');
    queued.push(args);
    return { data: { email_id: `email-${args.p_tier}`, recipient_email: 'sample@example.test' } };
  };
  const preview = await scanAndDispatchExpiryAlerts('2026-12-01T12:00:00+08:00');
  assert.equal(preview.dry_run, true);
  assert.equal(queued.length, 0);
  assert.equal(emails.length, 0);
  const dispatch = await scanAndDispatchExpiryAlerts();
  assert.deepEqual(queued.map(row => row.p_tier), [30, 15, 7, 0]);
  assert.deepEqual(emails.map(email => email.queuedId), ['email-30', 'email-15', 'email-7', 'email-0']);
  assert.equal(emails[3].triggerEvent, EMAIL_TRIGGERS.PERMIT_EXPIRED_UNRENEWED);
  assert.equal(dispatch.tier_0, 1);
  assert.match(queued[3].p_message, /expired on/);
  assert.equal(queued[0].p_payload.actionUrl, 'https://ebpls.example.test/applicant/renew/business-one');
});

test('blank application form uses the uploaded template when available and prefill is owner-scoped', async () => {
  let template = null;
  db.storage = { from(bucket) {
    assert.equal(bucket, 'document-templates');
    return { async download(path) { assert.equal(path, 'application-form.pdf'); return { data: template }; } };
  } };
  const blank = await invoke(getApplicationFormPDF, { params: {} });
  assert.equal(blank.headers['Content-Type'], 'application/pdf');
  assert.equal((await PDFDocument.load(blank.data)).getPageCount(), 1);
  template = new Blob(['This is not a PDF']);
  assert.equal((await PDFDocument.load((await invoke(getApplicationFormPDF, { params: {} })).data)).getPageCount(), 1);
  template = new Blob([blank.data]);
  assert.deepEqual((await invoke(getApplicationFormPDF, { params: {} })).data, blank.data);

  let filters;
  db.from = table => {
    assert.equal(table, 'applications');
    filters = {};
    return {
      select() { return this; },
      eq(key, value) { filters[key] = value; return this; },
      async maybeSingle() {
        return { data: filters['businesses.taxpayer_id'] === 'owner-one' ? {
          application_no: 'APP-ONE', businesses: { business_name: 'Sample Shop' },
        } : null };
      },
    };
  };
  await assert.rejects(invoke(getApplicationFormPDF, {
    params: { app_no: 'APP-ONE' }, user: { roleName: ROLES.APPLICANT, taxpayerId: 'someone-else' },
  }), /Application not found/);
  assert.deepEqual(filters, { application_no: 'APP-ONE', 'businesses.taxpayer_id': 'someone-else' });
  const filled = await invoke(getApplicationFormPDF, {
    params: { app_no: 'APP-ONE' }, user: { roleName: ROLES.APPLICANT, taxpayerId: 'owner-one' },
  });
  assert.equal(filled.headers['Cache-Control'], 'private, no-store');
  assert.ok((await PDFDocument.load(filled.data)).getPageCount() > 0);
});

test('generated application forms contain the submitted fields and retain later activities across pages', async () => {
  const pdf = await PDFDocument.load(await generateApplicationFormPDF({
    application_no: 'APP-PHASE8-SAMPLE',
    businesses: {
      business_name: 'Sample Shop', tenancy_type: 'Rented', monthly_rental: 4500,
      lessor_name: 'Sample Landlord', applicant_gender: 'Female', male_employees: 1, female_employees: 3,
      taxpayers: { first_name: 'Sample', last_name: 'Owner' },
    },
    application_activities: Array.from({ length: 10 }, (_, index) => ({
      psic_code: '4711',
      business_activities: { name: `Sample Activity ${index + 1}`, psic_code: '9999' },
      business_branches: { branch_name: 'Sample Branch' },
    })),
  }));
  const pages = pdf.getPages().map(page => {
    const contents = page.node.Contents();
    const streams = contents instanceof PDFArray ? contents.asArray().map(ref => pdf.context.lookup(ref)) : [contents];
    return streams.flatMap(stream => [...Buffer.from(decodePDFRawStream(stream).decode()).toString('latin1')
      .matchAll(/<([0-9A-Fa-f]+)>\s*Tj/g)].map(match => Buffer.from(match[1], 'hex').toString('latin1')));
  });
  assert.ok(pages.length > 1);
  for (const value of ['APP-PHASE8-SAMPLE', 'Sample Shop', 'Sample Owner', 'Sample Landlord', 'Female', '1 / 3', '4,500.00']) {
    assert.ok(pages[0].some(line => line.includes(value)), `First page is missing ${value}`);
  }
  assert.equal(pages.flat().filter(line => line === '4711').length, 10);
  assert.ok(!pages.flat().includes('9999'));
  assert.ok(pages.at(-1).includes('Sample Activity 10'));
  assert.ok(pages.at(-1).includes('Applicant Attestation'));
});
