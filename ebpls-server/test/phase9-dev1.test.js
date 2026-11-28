const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { PGlite } = require('@electric-sql/pglite');
const { PDFDocument } = require('pdf-lib');
const { generatePermitPDF } = require('../src/services/pdf.service');

const admin = '11111111-1111-4111-8111-111111111111';
const initialSuperAdmin = '22222222-2222-4222-8222-222222222222';
const anotherUser = '33333333-3333-4333-8333-333333333333';

test('Super Admin role changes are restricted, audited, and preserve an active Super Admin', async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      CREATE ROLE anon;
      CREATE ROLE authenticated;
      CREATE ROLE service_role BYPASSRLS;
      CREATE TABLE roles(role_id serial PRIMARY KEY, role_name text UNIQUE NOT NULL);
      INSERT INTO roles(role_name) VALUES ('Applicant'), ('Admin');
      CREATE TABLE users(user_id uuid PRIMARY KEY, email text NOT NULL, role_id integer REFERENCES roles(role_id), is_active boolean DEFAULT true);
      ALTER TABLE users ENABLE ROW LEVEL SECURITY;
      CREATE POLICY "Admin full access to users" ON users TO authenticated USING (true) WITH CHECK (true);
      CREATE TABLE audit_logs(user_id uuid, action text, entity_type text, entity_id text, old_value jsonb, new_value jsonb);
      CREATE TABLE email_notifications(id serial PRIMARY KEY, payload jsonb);
      ALTER TABLE email_notifications ENABLE ROW LEVEL SECURITY;
      CREATE POLICY "Only Admin can read email notifications" ON email_notifications FOR SELECT TO authenticated USING (true);
      CREATE TABLE permits(permit_no text PRIMARY KEY);
      INSERT INTO permits(permit_no) VALUES ('LEGACY');
    `);
    const migration = readFileSync(join(__dirname, '../supabase/migrations/058_super_admin_and_permit_layout.sql'), 'utf8');
    await db.exec(migration);
    await db.exec("INSERT INTO permits(permit_no) VALUES ('CURRENT')");
    const { rows: permits } = await db.query('SELECT permit_no,layout_version FROM permits ORDER BY layout_version');
    assert.deepEqual(permits, [{ permit_no: 'LEGACY', layout_version: 1 }, { permit_no: 'CURRENT', layout_version: 2 }]);
    const { rows: [role] } = await db.query("SELECT role_id FROM roles WHERE role_name='Super_Admin'");
    await db.query(`INSERT INTO users(user_id, email, role_id) VALUES
      ($1,'admin@example.test',2),($2,'owner@example.test',$4),($3,'staff@example.test',1)`,
    [admin, initialSuperAdmin, anotherUser, role.role_id]);
    const change = (actor, target, roleId, active) => db.query('SELECT update_managed_user($1,$2,$3,$4)', [actor, target, roleId, active]);

    await assert.rejects(change(admin, anotherUser, role.role_id, null), { code: '42501' });
    await assert.rejects(change(admin, initialSuperAdmin, 1, null), { code: '42501' });
    await assert.rejects(change(admin, initialSuperAdmin, null, false), { code: '42501' });
    await assert.rejects(change(initialSuperAdmin, initialSuperAdmin, null, false), { code: '22023' });
    await change(initialSuperAdmin, anotherUser, role.role_id, null);
    await change(anotherUser, initialSuperAdmin, 2, null);
    await assert.rejects(change(initialSuperAdmin, anotherUser, null, false), { code: '42501' });

    const { rows: actions } = await db.query('SELECT action, old_value, new_value FROM audit_logs');
    assert.equal(actions.length, 2);
    assert.equal(actions[0].action, 'USER_ROLE_CHANGED');
    assert.equal(actions[1].old_value.role_name, 'Super_Admin');
    assert.equal(actions[1].new_value.role_name, 'Admin');
    const { rows: [security] } = await db.query(`SELECT
      has_function_privilege('authenticated', 'update_managed_user(uuid,uuid,integer,boolean)', 'EXECUTE') AS public_management,
      (SELECT count(*)::int FROM pg_policies WHERE tablename IN ('users', 'email_notifications')) AS removed_policies`);
    assert.deepEqual(security, { public_management: false, removed_policies: 0 });
  } finally {
    await db.close();
  }
});

test('Applicant previews sign a private document only within the caller’s file namespace', async () => {
  const signed = [];
  const database = require.resolve('../src/config/supabase');
  require.cache[database] = {
    id: database, filename: database, loaded: true,
    exports: {
      supabaseAdmin: {
        storage: { from(bucket) {
          return { async createSignedUrl(path, lifetime) {
            signed.push({ bucket, path, lifetime });
            return { data: { signedUrl: 'https://storage.example.test/signed-document' } };
          } };
        } },
      },
    },
  };
  const { getApplicationDocumentPreview } = require('../src/controllers/document.controller');
  const invoke = filePath => new Promise((resolve, reject) => {
    getApplicationDocumentPreview({ body: { filePath }, user: { taxpayerId: admin } }, {
      setHeader() {},
      json: resolve,
    }, reject);
  });
  for (const path of [`${anotherUser}/123_private.pdf`, `${admin}/../123_private.pdf`, `${admin}/private.svg`]) {
    await assert.rejects(invoke(path), { statusCode: 403 });
  }
  const path = `${admin}/123_clearance.pdf`;
  const result = await invoke(path);
  assert.equal(result.data.url, 'https://storage.example.test/signed-document');
  assert.deepEqual(signed, [{ bucket: 'documents', path, lifetime: 300 }]);
});

test('New permit layout creates a Letter continuation page and legacy layout remains available', async () => {
  const fixture = {
    permitNo: 'SAMPLE-2026-1', applicationNo: 'SAMPLE-1', businessName: 'Liliw Sample Footwear',
    ownerName: 'Juana de la Cruz', address: 'Sample address', issuedAt: '2026-11-28T01:00:00Z',
    expiresAt: '2026-12-31T15:59:59Z', issuedBy: 'Authorized Municipal Signatory',
    activities: Array.from({ length: 45 }, (_, index) => `Example activity ${index + 1}`),
  };
  const legacy = await PDFDocument.load(await generatePermitPDF({ ...fixture, layoutVersion: 1 }));
  const current = await PDFDocument.load(await generatePermitPDF({ ...fixture, layoutVersion: 2 }));
  assert.equal(legacy.getPageCount(), 1);
  assert.equal(current.getPageCount(), 2);
  for (const page of current.getPages()) assert.deepEqual(page.getSize(), { width: 612, height: 792 });
});
