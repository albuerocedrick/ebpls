const { test, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const express = require('express');
const { PGlite } = require('@electric-sql/pglite');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');

// Replace only external boundaries; exercise the real routes, controllers,
// request schemas, error handler, and role guard without touching Supabase.
const pending = [];
const queries = [];
const audit = [];
const supabaseAdmin = {
  from(table) {
    const query = { table, steps: [] };
    queries.push(query);
    const builder = {};
    for (const method of ['select', 'insert', 'update', 'delete', 'eq', 'neq', 'in', 'not', 'order', 'limit', 'single', 'maybeSingle']) {
      builder[method] = (...args) => { query.steps.push([method, ...args]); return builder; };
    }
    builder.then = (resolve, reject) => {
      const result = pending.shift();
      if (!result) return Promise.reject(new Error(`Unexpected database access: ${table}`)).then(resolve, reject);
      assert.equal(table, result.table);
      return Promise.resolve({ data: result.data ?? null, error: result.error ?? null }).then(resolve, reject);
    };
    return builder;
  },
};
function stub(modulePath, exports) {
  const id = require.resolve(modulePath);
  require.cache[id] = { id, filename: id, loaded: true, exports };
}
stub('../src/config/supabase', { supabaseAdmin });
stub('../src/services/audit.service', {
  AUDIT_ACTIONS: { MASTER_DATA_UPDATED: 'MASTER_DATA_UPDATED' },
  logAction: async entry => { audit.push(entry); },
});
for (const service of ['application', 'storage', 'email']) stub(`../src/services/${service}.service`, {});
stub('../src/middlewares/auth.middleware', {
  authenticate(req, res, next) {
    if (!req.headers['x-test-role']) return res.status(401).json({ success: false });
    req.user = { userId: 'admin-id', taxpayerId: 'applicant-id', roleName: req.headers['x-test-role'] };
    next();
  },
});

const { authenticate } = require('../src/middlewares/auth.middleware');
const { authorize } = require('../src/middlewares/rbac.middleware');
const { errorHandler } = require('../src/middlewares/error.middleware');
const app = express();
app.use(express.json());
app.use('/api/admin', authenticate, authorize('Admin'), require('../src/routes/admin.routes'));
app.use('/api/applications', require('../src/routes/application.routes'));
app.use(errorHandler);
let server, base;
before(async () => {
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { await new Promise(resolve => server.close(resolve)); });
afterEach(() => {
  assert.equal(pending.length, 0, 'all expected database requests were made');
  queries.length = 0;
  audit.length = 0;
});
async function request(url, { method = 'GET', body, role = 'Admin' } = {}) {
  const res = await fetch(base + url, {
    method,
    headers: { 'Content-Type': 'application/json', ...(role ? { 'x-test-role': role } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json(), headers: res.headers };
}
const zone = { id: 1, name: 'Zone 1 (Prime Commercial)', foot_traffic_level: 'High', min_capital_floor: 50000, fee_multiplier: 1.25, is_active: true };
const trackingCode = '3c60cba6-2e9a-4f4a-8dae-1859f80e1371';

test('tracking migration gives existing and new applications distinct random codes without changing their timestamps', async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      CREATE TABLE applications (application_no TEXT PRIMARY KEY, updated_at DATE NOT NULL DEFAULT '2026-11-01');
      INSERT INTO applications (application_no) VALUES ('APP-EXISTING');
    `);
    const migration = readFileSync(join(__dirname, '../supabase/migrations/063_public_application_tracking.sql'), 'utf8');
    await db.exec(migration);
    await db.exec("INSERT INTO applications (application_no) VALUES ('APP-NEW')");
    const { rows } = await db.query('SELECT public_tracking_code, updated_at::text AS updated_at FROM applications');
    assert.equal(new Set(rows.map(row => row.public_tracking_code)).size, 2);
    for (const row of rows) {
      assert.match(row.public_tracking_code, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      assert.equal(row.updated_at, '2026-11-01');
    }
  } finally {
    await db.close();
  }
});

test('public tracking accepts a random code, an exact APP number, or a BIN and returns only the status summary', async () => {
  const route = '/api/applications/track';
  const lookup = code => request(route, { method: 'POST', role: null, body: { code } });
  const appNumber = 'APP-2026-00123';
  const bin = 'BIN-2026-00052';
  assert.equal((await lookup('APP-bad')).status, 400);
  assert.equal(queries.length, 0);
  const record = {
    status: 'Under Review',
    updated_at: '2026-12-02T17:00:00Z',
    regulatory_clearances: [
      { agency_code: 'BFB', status: 'Pending', remarks: 'Private notes' },
      { agency_code: 'MHO', status: 'Verified' },
    ],
    application_no: appNumber,
    business_name: 'Private Shop',
  };
  const summary = {
    stage: 'Awaiting regulatory clearance',
    offices: ['Bureau of Fire Protection'],
    last_updated: 'December 3, 2026',
  };
  for (const code of [` ${trackingCode.toUpperCase()} `, appNumber.toLowerCase(), bin.toLowerCase()]) {
    pending.push({ table: 'applications', data: record });
    const response = await lookup(code);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    assert.deepEqual(response.body.data, summary);
  }
  assert.deepEqual(queries[0].steps, [
    ['select', 'status,updated_at,regulatory_clearances(agency_code,status)'],
    ['neq', 'status', 'Draft'],
    ['eq', 'public_tracking_code', trackingCode],
    ['maybeSingle'],
  ]);
  assert.deepEqual(queries[1].steps, [
    ['select', 'status,updated_at,regulatory_clearances(agency_code,status)'],
    ['neq', 'status', 'Draft'],
    ['eq', 'application_no', appNumber],
    ['maybeSingle'],
  ]);
  assert.deepEqual(queries[2].steps, [
    ['select', 'status,updated_at,regulatory_clearances(agency_code,status),businesses!inner(bin)'],
    ['neq', 'status', 'Draft'],
    ['eq', 'businesses.bin', bin],
    ['order', 'submitted_at', { ascending: false, nullsFirst: false }],
    ['order', 'created_at', { ascending: false }],
    ['order', 'application_no', { ascending: false }],
    ['limit', 1],
    ['maybeSingle'],
  ]);
  pending.push({ table: 'applications' });
  assert.equal((await lookup('BIN-2026-00053')).status, 404);
});

test('resolving a code to full details requires the applicant role and ownership', async () => {
  const route = '/api/applications/track/resolve';
  const lookup = role => request(route, { method: 'POST', role, body: { code: trackingCode } });
  assert.equal((await lookup(null)).status, 401);
  assert.equal((await lookup('Treasury_Officer')).status, 403);
  assert.equal(queries.length, 0);
  pending.push({ table: 'applications', data: {
    application_no: 'APP-001', status: 'Completed', updated_at: '2026-12-02T17:00:00Z',
  } }, { table: 'applications' });
  assert.equal((await lookup('Applicant')).body.data.application_no, 'APP-001');
  assert.ok(queries[0].steps.some(([method, column, value]) =>
    method === 'eq' && column === 'businesses.taxpayer_id' && value === 'applicant-id'));
  assert.equal((await lookup('Applicant')).status, 404);
});

test('applicants can track an exact APP number or the latest submitted application for their BIN', async () => {
  const route = '/api/applications/track/resolve';
  const lookup = (code, role = 'Applicant') => request(route, { method: 'POST', role, body: { code } });
  const appNumber = 'APP-2026-00123';
  const bin = 'BIN-2026-00052';
  assert.equal((await lookup(bin, null)).status, 401);
  assert.equal((await lookup(appNumber, 'Treasury_Officer')).status, 403);
  assert.equal((await lookup('APP-bad')).status, 400);
  assert.equal(queries.length, 0);

  const record = { application_no: appNumber, status: 'Assessed', updated_at: '2026-12-02T17:00:00Z' };
  pending.push({ table: 'applications', data: record }, { table: 'applications', data: record }, { table: 'applications' });
  const exact = await lookup(` ${appNumber.toLowerCase()} `);
  const latest = await lookup(bin.toLowerCase());
  assert.equal(exact.status, 200);
  assert.equal(latest.status, 200);
  assert.equal(latest.headers.get('Cache-Control'), 'no-store');
  assert.deepEqual(latest.body.data, exact.body.data);
  assert.deepEqual(exact.body.data, {
    application_no: appNumber,
    stage: 'Fees assessed',
    offices: ['Municipal Treasury Office'],
    last_updated: 'December 3, 2026',
  });
  assert.deepEqual(queries[0].steps.slice(1), [
    ['neq', 'status', 'Draft'],
    ['eq', 'businesses.taxpayer_id', 'applicant-id'],
    ['eq', 'application_no', appNumber],
    ['maybeSingle'],
  ]);
  assert.deepEqual(queries[1].steps.slice(1), [
    ['neq', 'status', 'Draft'],
    ['eq', 'businesses.taxpayer_id', 'applicant-id'],
    ['eq', 'businesses.bin', bin],
    ['order', 'submitted_at', { ascending: false, nullsFirst: false }],
    ['order', 'created_at', { ascending: false }],
    ['order', 'application_no', { ascending: false }],
    ['limit', 1],
    ['maybeSingle'],
  ]);
  assert.equal((await lookup('BIN-2026-00053')).status, 404);
});

test('an applicant can open the relocation form for their own business', async () => {
  const business = { business_id: 'sample-business', business_name: 'Sample Shop', is_retired: false };
  const branches = [{ branch_id: 'sample-branch', branch_name: 'Main branch', is_active: true }];
  const barangays = [{ id: 1, name: 'Bayate', zone_id: zone.id }];
  const requirements = [{ id: 1, name: 'Contract of Lease', max_files: 1 }];
  pending.push(
    { table: 'businesses', data: business },
    { table: 'business_branches', data: branches },
    { table: 'business_amendments', data: [] },
    { table: 'barangays', data: barangays },
    { table: 'requirement_types', data: requirements },
  );

  const response = await request('/api/applications/business/sample-business/amendment-data', { role: 'Applicant' });

  assert.equal(response.status, 200);
  assert.deepEqual(response.body.data, { business, branches, pending_amendments: [], barangays, requirements });
  assert.deepEqual(queries[0].steps.filter(step => step[0] === 'eq'), [
    ['eq', 'business_id', business.business_id],
    ['eq', 'taxpayer_id', 'applicant-id'],
  ]);
});

test('master-data routes require authentication and Admin access', async () => {
  assert.equal((await request('/api/admin/master-data/location_zones', { role: null })).status, 401);
  for (const role of ['Applicant', 'BPLO_Officer', 'Treasury_Officer']) {
    assert.equal((await request('/api/admin/master-data/location_zones', { role })).status, 403);
  }
  assert.equal(queries.length, 0);
});

test('Admin can list and create zones and creation is audited', async () => {
  pending.push({ table: 'location_zones', data: [zone] });
  assert.deepEqual((await request('/api/admin/master-data/location_zones')).body.data, [zone]);
  pending.push({ table: 'location_zones', data: zone });
  const { id, ...payload } = zone;
  const res = await request('/api/admin/master-data/location_zones', { method: 'POST', body: payload });
  assert.equal(res.status, 201);
  assert.equal(audit[0].entityId, String(id));
  assert.deepEqual(audit[0].newValue, payload);
});

test('updating a zone records its previous values and never injects is_active', async () => {
  pending.push({ table: 'location_zones', data: zone }, { table: 'location_zones', data: { ...zone, min_capital_floor: 60000 } });
  const res = await request('/api/admin/master-data/location_zones/1', { method: 'PUT', body: { min_capital_floor: 60000 } });
  assert.equal(res.status, 200);
  assert.deepEqual(audit[0].oldValue, zone);
  assert.deepEqual(queries[1].steps.find(step => step[0] === 'update')[1], { min_capital_floor: 60000 });
});

test('invalid rates and unknown fields return 400 before writing', async () => {
  for (const body of [{ fee_multiplier: -2 }, { name: '' }, { id: 10 }, { latitude: 91 }]) {
    const table = body.latitude ? 'barangays' : 'location_zones';
    assert.equal((await request(`/api/admin/master-data/${table}/1`, { method: 'PUT', body })).status, 400);
  }
  assert.equal(queries.length, 0);
  assert.equal(audit.length, 0);
});

test('barangay reassignment rejects inactive or missing zones', async () => {
  for (const data of [{ id: 2, is_active: false }, null]) {
    pending.push({ table: 'barangays', data: { id: 1, name: 'Bayate', zone_id: 1 } }, { table: 'location_zones', data });
    const res = await request('/api/admin/master-data/barangays/1', { method: 'PUT', body: { zone_id: 2 } });
    assert.equal(res.status, 400);
  }
  assert.equal(audit.length, 0);
});

test('barangay reassignment to an active zone saves and audits', async () => {
  const old = { id: 1, name: 'Bayate', zone_id: 1, latitude: 14.1, longitude: 121.4, is_active: true };
  pending.push({ table: 'barangays', data: old }, { table: 'location_zones', data: { id: 2, is_active: true } }, { table: 'barangays', data: { ...old, zone_id: 2 } });
  const res = await request('/api/admin/master-data/barangays/1', { method: 'PUT', body: { zone_id: 2 } });
  assert.equal(res.status, 200);
  assert.equal(res.body.data.zone_id, 2);
  assert.deepEqual(audit[0].oldValue, old);
  assert.deepEqual(audit[0].newValue, { zone_id: 2 });
});

test('barangay renames are rejected before any write, including combined zoning changes', async () => {
  for (const body of [{ name: 'Bayate renamed' }, { name: 'Bayate renamed', zone_id: 2 }]) {
    pending.push({ table: 'barangays', data: { id: 1, name: 'Bayate', zone_id: 1 } });
    const res = await request('/api/admin/master-data/barangays/1', { method: 'PUT', body });
    assert.equal(res.status, 400);
    assert.match(res.body.message, /Barangay names cannot be changed/);
  }
  assert.ok(queries.every(query => !query.steps.some(([method]) => method === 'update')));
  assert.equal(audit.length, 0);
});

test('saving an unchanged barangay name still permits coordinate and zone edits', async () => {
  const old = { id: 1, name: 'Bayate', zone_id: 1, latitude: 14.1, longitude: 121.4, is_active: true };
  const body = { name: 'Bayate', zone_id: 2, latitude: 14.2, longitude: 121.5, is_active: true };
  pending.push({ table: 'barangays', data: old }, { table: 'location_zones', data: { id: 2, is_active: true } }, { table: 'barangays', data: { ...old, ...body } });
  const res = await request('/api/admin/master-data/barangays/1', { method: 'PUT', body });
  assert.equal(res.status, 200);
  assert.equal(res.body.data.name, 'Bayate');
  assert.deepEqual(audit[0].newValue, body);
});

test('returned-app edit response preserves gross sales through the wizard and tax calculation', async () => {
  const { pathToFileURL } = require('node:url');
  const path = require('node:path');
  const { normalizeDraftFormData, buildSubmissionPayload } = await import(pathToFileURL(path.join(__dirname, '../../ebpls-frontend/src/utils/uafForm.js')));
  const { computeAssessment } = require('../src/utils/assessment-engine');
  for (const grossSales of [500000, 0]) {
    pending.push(
      { table: 'applications', data: { application_no: 'APP-RETURNED', status: 'Returned', type_id: 2, businesses: { business_name: 'Returned business', org_type_id: 1, tenancy_type: 'Owned Commercial', stall_unit_numbers: ['12'] } } },
      { table: 'application_activities', data: [{ capitalization: 20000, gross_sales_prev_year: grossSales, metric_count: 12, business_activities: { name: 'Retail' } }] },
      { table: 'application_data_reviews', data: [] },
      { table: 'doc_verifications', data: [] },
    );
    const res = await request('/api/applications/APP-RETURNED/edit', { role: 'Applicant' });
    assert.equal(res.status, 200);
    const payload = buildSubmissionPayload(normalizeDraftFormData(res.body.data), [], 'APP-RETURNED');
    assert.equal(payload.activities[0].gross_sales_prev_year, grossSales);
    assert.equal(payload.activities[0].capitalization, 20000);
    assert.deepEqual(payload.stall_unit_numbers, ['12']);
    const result = computeAssessment({ application: { type_id: 2 }, barangay_active: true,
      zone: { is_active: true, fee_multiplier: 0.8, min_capital_floor: 10000 }, activities: payload.activities,
      fee_types: [{ id: 1, name: 'Business Tax', computation_basis: 'Gross_Sales', percentage_value: 0.02 }],
    });
    assert.equal(result.totalAmount, grossSales ? 10000 : 400);
  }
  assert.ok(queries[0].steps.some(step => step[0] === 'eq' && step[1] === 'businesses.taxpayer_id' && step[2] === 'applicant-id'));
});

test('failed activity loading cannot return an incomplete edit form', async () => {
  pending.push(
    { table: 'applications', data: { application_no: 'APP-RETURNED', status: 'Returned', businesses: {} } },
    { table: 'application_activities', error: { message: 'Database unavailable' } },
  );
  assert.equal((await request('/api/applications/APP-RETURNED/edit', { role: 'Applicant' })).status, 500);
});

test('duplicate names, missing records, and referenced-zone deletion return useful errors', async () => {
  pending.push({ table: 'location_zones', error: { code: '23505' } });
  const { id, ...payload } = zone;
  assert.equal((await request('/api/admin/master-data/location_zones', { method: 'POST', body: payload })).status, 409);
  pending.push({ table: 'location_zones', data: null });
  assert.equal((await request(`/api/admin/master-data/location_zones/${id}`, { method: 'PUT', body: { is_active: false } })).status, 404);
  pending.push({ table: 'location_zones', data: zone }, { table: 'location_zones', error: { code: '23503' } });
  assert.equal((await request('/api/admin/master-data/location_zones/1', { method: 'DELETE' })).status, 400);
  assert.equal(audit.length, 0);
});

test('applicant lookup returns coordinates and zone metadata, filtered to active barangays', async () => {
  const data = [{ id: 1, name: 'Bayate', latitude: 14.1, longitude: 121.4, zone_id: 1, zone }];
  pending.push({ table: 'barangays', data });
  const res = await request('/api/applications/barangays', { role: 'Applicant' });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.data, data);
  assert.ok(queries[0].steps.some(step => step[0] === 'eq' && step[1] === 'is_active' && step[2] === true));
  const selection = queries[0].steps.find(step => step[0] === 'select')[1];
  for (const field of ['latitude', 'longitude', 'zone_id', 'fee_multiplier', 'min_capital_floor']) assert.ok(selection.includes(field));
});
