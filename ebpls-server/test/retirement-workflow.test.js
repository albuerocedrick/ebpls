const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { PGlite } = require('@electric-sql/pglite');

const migrations = join(__dirname, '../supabase/migrations');
const businessId = '00100000-0000-4000-8000-000000000001';
const ownerId = '00200000-0000-4000-8000-000000000001';
const officerId = '00200000-0000-4000-8000-000000000002';

test('retirement rejects duplicate requests and completes the request and business together', async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      CREATE ROLE anon;
      CREATE ROLE authenticated;
      CREATE ROLE service_role;
      CREATE TABLE users (user_id UUID PRIMARY KEY);
      CREATE TABLE taxpayers (taxpayer_id UUID PRIMARY KEY, user_id UUID NOT NULL REFERENCES users);
      CREATE TABLE businesses (business_id UUID PRIMARY KEY, taxpayer_id UUID NOT NULL REFERENCES taxpayers, is_retired BOOLEAN NOT NULL DEFAULT FALSE);
      CREATE TABLE assessments (id UUID PRIMARY KEY);
      CREATE TABLE applications (business_id UUID NOT NULL REFERENCES businesses, status TEXT NOT NULL);
      CREATE FUNCTION public.set_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END; $$;
    `);
    await db.exec(readFileSync(join(migrations, '009_retirements.sql'), 'utf8'));
    await db.exec(readFileSync(join(migrations, '066_retirement_workflow.sql'), 'utf8'));
    await db.query('INSERT INTO users VALUES ($1), ($2)', [ownerId, officerId]);
    await db.query('INSERT INTO taxpayers VALUES ($1, $1)', [ownerId]);
    await db.query('INSERT INTO businesses (business_id, taxpayer_id) VALUES ($1, $2)', [businessId, ownerId]);

    const submit = submitter => db.query(`
      INSERT INTO retirement_applications (business_id, submitted_by, reason, cessation_date, final_gross_sales)
      VALUES ($1, $2, 'Closed', CURRENT_DATE - 1, 2400) RETURNING id
    `, [businessId, submitter]);

    await assert.rejects(submit(ownerId), { code: '23514' });
    await db.query("INSERT INTO applications VALUES ($1, 'Completed')", [businessId]);
    await assert.rejects(submit(officerId), { code: '42501' });
    const { rows: [{ id }] } = await submit(ownerId);
    await assert.rejects(submit(ownerId), { code: '23505' });

    const complete = () => db.query('SELECT complete_business_retirement($1, $2) AS retirement', [id, officerId]);
    await assert.rejects(complete(), { code: '40001' });
    await db.query("UPDATE retirement_applications SET status = 'Paid', assessed_amount = 700 WHERE id = $1", [id]);

    await db.exec('ALTER TABLE businesses ADD CONSTRAINT reject_retirement CHECK (NOT is_retired)');
    await assert.rejects(complete(), { code: '23514' });
    const { rows: [beforeRetry] } = await db.query('SELECT status FROM retirement_applications WHERE id = $1', [id]);
    assert.equal(beforeRetry.status, 'Paid');
    await db.exec('ALTER TABLE businesses DROP CONSTRAINT reject_retirement');

    const { rows: [{ retirement }] } = await complete();
    assert.equal(retirement.status, 'Completed');
    assert.equal(retirement.final_gross_sales, 2400);
    assert.equal(retirement.assessed_amount, 700);
    const { rows: [business] } = await db.query('SELECT is_retired FROM businesses WHERE business_id = $1', [businessId]);
    assert.equal(business.is_retired, true);
    await assert.rejects(submit(ownerId), { code: '23505' });
  } finally {
    await db.close();
  }
});
