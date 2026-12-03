const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const express = require('express');

const officerUserId = '33333333-3333-4333-8333-333333333333';
const taxpayerId = '22222222-2222-4222-8222-222222222222';
const appNo = 'APP-TEST-VERIFY-001';
const txId = '44444444-4444-4444-8444-444444444444';

let rpcCalls = [];
let sentEmails = [];
let alreadyDecided = false;
let inspectionOwnerFilter;

const mockTxRecord = {
  transaction_id: txId,
  assessment_id: 'ass-001',
  amount_due: 2500.00,
  amount_tendered: 2500.00,
  change_amount: 0.00,
  tendered_type: 'GCash',
  payment_reference_no: 'GCASH-REF-888999',
  payment_date: '2026-11-08',
  proof_file_path: `${taxpayerId}/proof.jpg`,
  proof_revision: 1,
  verification_status: 'Pending',
  rejection_reason: null,
  or_number: null,
  assessments: {
    id: 'ass-001',
    application_no: appNo,
    total_amount: 2500.00,
    assessment_line_items: [{ amount: 2500, fee_types: { name: 'Business Tax' } }],
    applications: {
      application_no: appNo,
      status: 'PaymentVerificationPending',
      submitted_at: '2026-11-08T08:00:00Z',
      businesses: {
        business_name: 'Liliw Footwear Craft 👞',
        trade_name: 'Liliw Shoes',
        address_line1: '123 Gat Tayaw St',
        barangay: 'Poblacion',
        contact_no: '09170001111',
        taxpayers: {
          first_name: 'Juan',
          last_name: 'Dela Cruz',
          users: {
            email: 'juan@example.test',
            user_id: 'user-001'
          }
        }
      }
    }
  }
};

const mockDatabase = {
  from(table) {
    const builder = {
      _select: null,
      _eq: {},
      select(fields) { this._select = fields; return this; },
      eq(col, val) { this._eq[col] = val; return this; },
      not() { return this; },
      is() { return this; },
      order() { return this; },
      limit() { return this; },
      in() { return this; },
      like() { return this; },
      maybeSingle() { return this.single(); },
      single() {
        let data = null;
        if (table === 'transactions') {
          data = mockTxRecord;
        }
        if (table === 'applications') {
          data = mockTxRecord.assessments.applications;
        }
        return Promise.resolve({ data, error: null });
      },
      then(resolve, reject) {
        let data = [];
        if (table === 'transactions') {
          data = [mockTxRecord];
        }
        if (table === 'applications') {
          inspectionOwnerFilter = this._eq['businesses.taxpayer_id'];
          data = [mockTxRecord.assessments.applications];
        }
        return Promise.resolve({ data, count: data.length, error: null }).then(resolve, reject);
      }
    };
    return builder;
  },
  async rpc(name, payload) {
    rpcCalls.push({ name, payload });
    if (name === 'cancel_application') return { data: 'Requested', error: null };
    const orNumber = payload.p_decision === 'Verified' ? 'OR-2026-000001' : null;
    return { data: {
      application_no: appNo, or_number: orNumber,
      transaction: { ...mockTxRecord, verification_status: payload.p_decision, rejection_reason: payload.p_reason, or_number: orNumber },
      recipient: { email: 'juan@example.test', first_name: 'Juan', last_name: 'Dela Cruz', business_name: 'Test store' },
      already_decided: alreadyDecided,
    }, error: null };
  },
  storage: {
    from(bucket) {
      return {
        createSignedUrl(path, expiry) {
          return Promise.resolve({
            data: { signedUrl: `https://storage.test/${bucket}/${path}?expiry=${expiry}` },
            error: null
          });
        }
      };
    }
  }
};

function stub(name, exports) {
  const id = require.resolve(name);
  require.cache[id] = { id, filename: id, loaded: true, exports };
}

stub('../src/config/supabase', { supabaseAdmin: mockDatabase });
stub('../src/services/application.service', {});
stub('../src/services/email.service', { dispatchEmail: email => sentEmails.push(email), EMAIL_TRIGGERS: require('../src/utils/constants').EMAIL_TRIGGERS });
stub('../src/middlewares/auth.middleware', {
  authenticate(req, res, next) {
    if (!req.headers['x-test-role']) return res.status(401).json({ success: false });
    req.user = {
      userId: officerUserId,
      roleName: req.headers['x-test-role'],
      taxpayerId: req.headers['x-test-role'] === 'Applicant' ? taxpayerId : null,
    };
    next();
  }
});

const { errorHandler } = require('../src/middlewares/error.middleware');
const treasuryRoutes = require('../src/routes/treasury.routes');
const applicationRoutes = require('../src/routes/application.routes');
const adminRoutes = require('../src/routes/admin.routes');
const bploRoutes = require('../src/routes/bplo.routes');

const { authenticate } = require('../src/middlewares/auth.middleware');

const app = express();
app.use(express.json());
app.use('/api/treasury', treasuryRoutes);
app.use('/api/applications', applicationRoutes);
app.use('/api/admin', authenticate, adminRoutes);
app.use('/api/bplo', authenticate, bploRoutes);
app.use(errorHandler);

let server, base;

before(async () => {
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  rpcCalls = [];
  sentEmails = [];
  alreadyDecided = false;
  inspectionOwnerFilter = undefined;
});

async function request(url, method = 'GET', body, role = 'Treasury_Officer') {
  const res = await fetch(base + url, {
    method,
    headers: {
      'Content-Type': 'application/json',
      'x-test-role': role
    },
    body: body ? JSON.stringify(body) : undefined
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

test('Cashier can fetch pending deposit slips with signed preview URLs', async () => {
  const res = await request('/api/treasury/payments/pending-proofs', 'GET', null, 'Treasury_Officer');
  assert.equal(res.status, 200);
  assert.equal(res.body.success, true);
  assert.ok(Array.isArray(res.body.data));
  assert.equal(res.body.data.length, 1);
  assert.equal(res.body.data[0].payment_reference_no, 'GCASH-REF-888999');
  assert.ok(res.body.data[0].proof_url.includes('proof-of-payments'));
  assert.deepEqual(res.body.data[0].line_items,[{ name:'Business Tax', amount:2500 }]);
  assert.equal((await request('/api/treasury/payments/pending-proofs/count')).body.data.count,1);
});

test('only Treasury records a short payment and only the applicant requests cancellation', async () => {
  const shortPath = `/api/treasury/payments/${txId}/short-proof`;
  const cancelPath = `/api/applications/${appNo}/cancel`;
  const proof = { proof_revision: 1, amount_received: '700.25' };
  const cancellation = { action: 'request', reason: 'Business plans changed' };
  assert.equal((await request(shortPath, 'PUT', proof, 'Applicant')).status, 403);
  assert.equal((await request(shortPath, 'PUT', { ...proof, amount_received: '1.111' })).status, 400);
  assert.equal((await request(cancelPath, 'POST', cancellation)).status, 403);
  assert.equal(rpcCalls.length, 0);
  assert.equal((await request(shortPath, 'PUT', proof)).status, 200);
  assert.equal((await request(cancelPath, 'POST', cancellation, 'Applicant')).body.data.outcome, 'Requested');
  assert.deepEqual(rpcCalls, [
    { name: 'record_short_payment', payload: { p_transaction_id: txId, p_actor: officerUserId, p_revision: 1, p_amount: '700.25' } },
    { name: 'cancel_application', payload: { p_application_no: appNo, p_actor: officerUserId, p_reason: cancellation.reason, p_expected_action: 'request' } },
  ]);
  assert.equal(sentEmails.length, 0);
});

test('Treasury verification sends one guarded decision and retry suppresses duplicate emails', async () => {
  const path = `/api/treasury/payments/${txId}/verify-proof`;
  assert.equal((await request(path, 'PUT', { proof_revision: 1 }, 'Applicant')).status, 403);
  const result = await request(path, 'PUT', { proof_revision: 1 });
  assert.equal(result.status, 200);
  assert.match(result.body.data.or_number, /^OR-\d{4}-\d{6}$/);
  assert.equal(result.body.data.recipient, undefined);
  assert.deepEqual(rpcCalls, [{ name: 'decide_online_payment_proof', payload: {
    p_transaction_id: txId, p_actor: officerUserId, p_decision: 'Verified', p_reason: null, p_revision: 1,
  } }]);
  assert.deepEqual(sentEmails.map(email => email.triggerEvent), ['PAYMENT_RECORDED','PERMIT_READY']);
  alreadyDecided = true;
  assert.equal((await request(path, 'PUT', { proof_revision: 1 })).status, 200);
  assert.equal(sentEmails.length, 2);
});

test('the separate rejection route requires remarks and dispatches the rejection email', async () => {
  const path = `/api/treasury/payments/${txId}/reject-proof`;
  assert.equal((await request(path, 'PUT', {})).status, 400);
  assert.deepEqual(rpcCalls, []);
  const reason = 'Please upload a clearer image.';
  const result = await request(path, 'PUT', { proof_revision: 2, rejection_reason: reason });
  assert.equal(result.status, 200);
  assert.equal(result.body.data.transaction.verification_status, 'Rejected');
  assert.equal(rpcCalls[0].payload.p_reason, reason);
  assert.equal(rpcCalls[0].payload.p_revision, 2);
  assert.equal(sentEmails[0].triggerEvent, 'PAYMENT_PROOF_REJECTED');
  assert.equal(sentEmails[0].payload.reason, reason);
});

test('Joint Inspection List (JIL) PDF report generates valid PDF document', async () => {
  // Admin download
  const adminRes = await request('/api/admin/reports/joint-inspection-list', 'GET', null, 'Admin');
  assert.equal(adminRes.status, 200);
  assert.equal(adminRes.headers.get('content-type'), 'application/pdf');
  assert.ok(adminRes.body.startsWith('%PDF-'));

  // BPLO download
  const bploRes = await request('/api/bplo/reports/joint-inspection-list', 'GET', null, 'BPLO_Officer');
  assert.equal(bploRes.status, 200);
  assert.equal(bploRes.headers.get('content-type'), 'application/pdf');
  assert.ok(bploRes.body.startsWith('%PDF-'));
});

test('applicant JIL download filters records by taxpayer and requires the Applicant role', async () => {
  const url = '/api/applications/reports/joint-inspection-list';
  assert.equal((await request(url, 'GET', null, 'BPLO_Officer')).status, 403);
  const result = await request(url, 'GET', null, 'Applicant');
  assert.equal(result.status, 200);
  assert.equal(result.headers.get('content-type'), 'application/pdf');
  assert.ok(result.body.startsWith('%PDF-'));
  assert.equal(inspectionOwnerFilter, taxpayerId);
});
