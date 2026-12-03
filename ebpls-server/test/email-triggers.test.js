const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { readdirSync, readFileSync } = require('node:fs');
const { join } = require('node:path');
const { PGlite } = require('@electric-sql/pglite');

const { EMAIL_TRIGGERS } = require('../src/utils/constants');

function collectJsFiles(dir) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...collectJsFiles(full));
    else if (entry.name.endsWith('.js')) files.push(full);
  }
  return files;
}

const SAMPLE_PAYLOADS = {
  ACCOUNT_CREATED: { name: 'Juan Dela Cruz', actionLink: 'https://ebpls.test/verify' },
  PASSWORD_RESET: { actionLink: 'https://ebpls.test/reset' },
  APPLICATION_SUBMITTED: { name: 'Juan Dela Cruz', applicationNo: 'APP-001', businessName: 'Liliw Bakery' },
  APPLICATION_UNDER_REVIEW: { name: 'Juan Dela Cruz', applicationNo: 'APP-001', businessName: 'Liliw Bakery' },
  APPLICATION_APPROVED: {
    name: 'Juan <Owner>',
    applicationNo: 'APP-001',
    businessName: 'Liliw & Sons',
    remarks: 'Approved <script>alert(1)</script>',
  },
  BARANGAY_CLEARANCE_REJECTED: { name: 'Juan Dela Cruz', applicationNo: 'APP-001', businessName: 'Liliw Bakery', remarks: 'Missing doc' },
  APPLICATION_RETURNED: { name: 'Juan Dela Cruz', applicationNo: 'APP-001', businessName: 'Liliw Bakery', remarks: 'Fix address' },
  APPLICATION_VERIFIED: { name: 'Juan Dela Cruz', applicationNo: 'APP-001', businessName: 'Liliw Bakery' },
  TOP_GENERATED: { name: 'Juan Dela Cruz', applicationNo: 'APP-001', businessName: 'Liliw Bakery', totalAmount: 1500 },
  PAYMENT_RECORDED: { name: 'Juan Dela Cruz', applicationNo: 'APP-001', businessName: 'Liliw Bakery', orNumber: 'OR-001', amount: 1500, paymentChannel: 'Cash' },
  PAYMENT_PROOF_REJECTED: { name: 'Juan Dela Cruz', applicationNo: 'APP-001', businessName: 'Liliw Bakery', reason: 'Blurry screenshot' },
  PERMIT_READY: { name: 'Juan Dela Cruz', applicationNo: 'APP-001', businessName: 'Liliw Bakery' },
  PERMIT_EXPIRY_WARNING_60: { name: 'Juan Dela Cruz', businessName: 'Liliw Bakery', permitNo: 'BP-001', bin: 'BIN-001', expiryDate: 'December 31, 2026', actionUrl: 'https://ebpls.test/renew' },
  PERMIT_EXPIRY_WARNING_30: { name: 'Juan Dela Cruz', businessName: 'Liliw Bakery', permitNo: 'BP-001', expiryDate: 'December 31, 2026', daysRemaining: 30, actionUrl: 'https://ebpls.test/renew' },
  PERMIT_EXPIRY_WARNING_15: { name: 'Juan Dela Cruz', businessName: 'Liliw Bakery', permitNo: 'BP-001', expiryDate: 'December 31, 2026', daysRemaining: 15, actionUrl: 'https://ebpls.test/renew' },
  PERMIT_EXPIRY_WARNING_7: { name: 'Juan Dela Cruz', businessName: 'Liliw Bakery', permitNo: 'BP-001', expiryDate: 'December 31, 2026', daysRemaining: 7, actionUrl: 'https://ebpls.test/renew' },
  PERMIT_EXPIRED_UNRENEWED: { name: 'Juan Dela Cruz', businessName: 'Liliw Bakery', permitNo: 'BP-001', expiryDate: 'December 31, 2026', daysRemaining: 0, actionUrl: 'https://ebpls.test/renew' },
  RETIREMENT_COMPLETE: { name: 'Juan Dela Cruz', businessName: 'Liliw Bakery', cessationDate: 'December 1, 2026' },
  CERT_READY_NOTIFICATION: { name: 'Juan Dela Cruz', applicationNo: 'APP-001', businessName: 'Liliw Bakery', notes: 'Ready for pickup' },
  CORRECTION_APPROVED: { name: 'Juan Dela Cruz', applicationNo: 'APP-001', fieldName: 'business name' },
  CORRECTION_REJECTED: { name: 'Juan Dela Cruz', applicationNo: 'APP-001', fieldName: 'business name', remarks: 'Invalid proof' },
};

let db;

before(async () => {
  db = new PGlite();
  await db.exec(`
    CREATE TABLE public.applications (application_no VARCHAR(20) PRIMARY KEY);
    CREATE TABLE public.transactions (
      transaction_id UUID PRIMARY KEY,
      verification_status TEXT,
      tendered_type TEXT,
      proof_file_path TEXT,
      payment_date TIMESTAMPTZ
    );
    CREATE TABLE public.permit_expiry_logs (
      id UUID PRIMARY KEY,
      warning_tier INTEGER CHECK (warning_tier IN (30, 15, 7, 0))
    );
  `);

  // Apply 012, 015 (enum line), 023, 051 (enum line), 056 (enum lines), and 064
  await db.exec(readFileSync(join(__dirname, '../supabase/migrations/012_email_notifications.sql'), 'utf8'));
  await db.exec(`ALTER TYPE public.email_trigger_event ADD VALUE IF NOT EXISTS 'BARANGAY_CLEARANCE_REJECTED';`);
  await db.exec(readFileSync(join(__dirname, '../supabase/migrations/023_email_notifications_payload.sql'), 'utf8'));
  await db.exec(`ALTER TYPE public.email_trigger_event ADD VALUE IF NOT EXISTS 'PAYMENT_PROOF_REJECTED';`);
  await db.exec(`
    ALTER TYPE public.email_trigger_event ADD VALUE IF NOT EXISTS 'PERMIT_EXPIRY_WARNING_60';
    ALTER TYPE public.email_trigger_event ADD VALUE IF NOT EXISTS 'PERMIT_EXPIRY_WARNING_30';
    ALTER TYPE public.email_trigger_event ADD VALUE IF NOT EXISTS 'PERMIT_EXPIRY_WARNING_15';
    ALTER TYPE public.email_trigger_event ADD VALUE IF NOT EXISTS 'PERMIT_EXPIRY_WARNING_7';
    ALTER TYPE public.email_trigger_event ADD VALUE IF NOT EXISTS 'PERMIT_EXPIRED_UNRENEWED';
  `);
  await db.exec(readFileSync(join(__dirname, '../supabase/migrations/064_email_trigger_enum_sync.sql'), 'utf8'));
});

after(async () => {
  await db?.close();
});

test('every EMAIL_TRIGGERS.<KEY> referenced in src/ is defined in constants.js', () => {
  const srcRoot = join(__dirname, '../src');
  const referenced = new Set();
  for (const file of collectJsFiles(srcRoot)) {
    const content = readFileSync(file, 'utf8');
    for (const match of content.matchAll(/EMAIL_TRIGGERS\.([A-Z0-9_]+)/g)) {
      referenced.add(match[1]);
    }
  }
  assert.ok(referenced.size > 0);
  for (const key of referenced) {
    assert.ok(EMAIL_TRIGGERS[key], `EMAIL_TRIGGERS.${key} is referenced in src/ but missing from constants.js`);
  }
});

test('every EMAIL_TRIGGERS value can be inserted into public.email_notifications after migration 064', async () => {
  const { rows } = await db.query(`
    SELECT enumlabel FROM pg_enum
    JOIN pg_type ON pg_type.oid = pg_enum.enumtypid
    WHERE pg_type.typname = 'email_trigger_event'
  `);
  const dbEnumValues = new Set(rows.map((r) => r.enumlabel));

  for (const trigger of Object.values(EMAIL_TRIGGERS)) {
    assert.ok(dbEnumValues.has(trigger), `Missing ${trigger} in Postgres public.email_trigger_event enum`);
    const { rows: [inserted] } = await db.query(
      `INSERT INTO public.email_notifications (trigger_event, recipient_email, subject, status, payload)
       VALUES ($1::public.email_trigger_event, 'applicant@example.test', 'Test subject', 'Pending', '{}'::jsonb)
       RETURNING trigger_event::text AS trigger_event, status::text AS status`,
      [trigger],
    );
    assert.deepEqual(inserted, { trigger_event: trigger, status: 'Pending' });
  }
});

test('every EMAIL_TRIGGERS constant renders a template, queues to outbox, and dispatches via sendEmail', async () => {
  const queued = [];
  const updated = [];
  const sent = [];

  const stub = (relPath, exports) => {
    const id = require.resolve(relPath);
    const previous = require.cache[id];
    require.cache[id] = { id, filename: id, loaded: true, exports };
    return () => {
      if (previous) require.cache[id] = previous;
      else delete require.cache[id];
    };
  };

  const restores = [
    stub('../src/config/supabase', {
      supabaseAdmin: {
        from(table) {
          assert.equal(table, 'email_notifications');
          return {
            insert(row) {
              queued.push(row);
              return {
                select() {
                  return {
                    async single() {
                      return { data: { id: `notif-${queued.length}` }, error: null };
                    },
                  };
                },
              };
            },
            update(patch) {
              return {
                async eq(_col, id) {
                  updated.push({ id, ...patch });
                  return { error: null };
                },
              };
            },
          };
        },
      },
    }),
    stub('../src/config/mailer', {
      async sendEmail(msg) {
        sent.push(msg);
        return { messageId: `msg-${sent.length}` };
      },
    }),
    stub('../src/services/permit.service', { async issueBusinessPermit() { return null; } }),
    stub('../src/services/pdf.service', {}),
  ];

  const emailServicePath = require.resolve('../src/services/email.service');
  delete require.cache[emailServicePath];

  try {
    const { dispatchEmail } = require('../src/services/email.service');

    for (const triggerEvent of Object.values(EMAIL_TRIGGERS)) {
      const payload = SAMPLE_PAYLOADS[triggerEvent];
      assert.ok(payload, `Missing sample payload for ${triggerEvent}`);
      dispatchEmail({
        triggerEvent,
        recipientEmail: 'applicant@example.test',
        applicationNo: null,
        payload,
      });
    }

    // Allow fire-and-forget microtasks to settle
    await new Promise((resolve) => setTimeout(resolve, 50));

    const triggerCount = Object.values(EMAIL_TRIGGERS).length;
    assert.equal(queued.length, triggerCount, 'Every trigger must queue an email_notifications row');
    assert.equal(sent.length, triggerCount, 'Every trigger must call sendEmail()');
    assert.equal(updated.length, triggerCount, 'Every trigger must update status to Sent');
    assert.ok(updated.every((u) => u.status === 'Sent'));

    const approvedEmail = sent[queued.findIndex((q) => q.trigger_event === EMAIL_TRIGGERS.APPLICATION_APPROVED)];
    assert.ok(approvedEmail);
    assert.match(approvedEmail.subject, /Application Approved \(APP-001\)/);
    assert.ok(!approvedEmail.html.includes('<script>'), 'APPLICATION_APPROVED template must escape HTML');
    assert.ok(approvedEmail.html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  } finally {
    delete require.cache[emailServicePath];
    for (const restore of restores.reverse()) restore();
  }
});
