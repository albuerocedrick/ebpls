const { test } = require('node:test');
const assert = require('node:assert/strict');
const { PDFDocument, PDFName, PDFRawStream, StandardFonts, decodePDFRawStream } = require('pdf-lib');

const stored = new Map();
const storageReads = [];
const config = require.resolve('../src/config/supabase');
require.cache[config] = { id: config, filename: config, loaded: true, exports: {
  supabaseAdmin: {
    storage: {
      from(bucket) {
        assert.equal(bucket, 'document-templates');
        return { async download(name) {
          storageReads.push(name);
          return { data: stored.has(name) ? new Blob([stored.get(name)]) : null };
        } };
      },
    },
  },
} };

const pdf = require('../src/services/pdf.service');
const { TEMPLATE_FIELDS, validateDocumentTemplate } = require('../src/services/document-template.service');

async function makeTemplate(type, { omit, width = 379, extraField } = {}) {
  const document = await PDFDocument.create();
  const page = document.addPage([510, 725]);
  const font = await document.embedFont(StandardFonts.Helvetica);
  page.drawText(`Custom ${type}`, { x: 38, y: 687, size: 17, font });
  const form = document.getForm();
  const names = TEMPLATE_FIELDS[type].required.filter(name => name !== omit);
  if (extraField) names.push(extraField);
  let y = 633;
  for (const name of names) {
    const tall = ['FEES_LIST', 'LINES_OF_BUSINESS'].includes(name);
    const height = tall ? 95 : 24;
    form.createTextField(name).addToPage(page, { x: 38, y: y - height, width, height, font });
    y -= height + 10;
  }
  return document.save();
}

function containsPaintedText(document, text) {
  const hex = Buffer.from(text, 'latin1').toString('hex').toUpperCase();
  return document.context.enumerateIndirectObjects().some(([, object]) => object instanceof PDFRawStream &&
    Buffer.from(decodePDFRawStream(object).decode()).toString('latin1').includes(hex));
}

const sample = {
  permitNo: 'BP-SAMPLE-009', applicationNo: 'APP-SAMPLE-009', businessName: 'Liliw Sample Shop',
  ownerName: 'Sofia Cruz', address: '12 Sample Lane, Liliw', activities: ['Footwear retail', 'Repair services'],
  issuedAt: '2026-11-28T17:30:00Z', expiresAt: '2026-12-31T15:59:59Z', layoutVersion: 2,
  orNumber: 'OR-SAMPLE-751', paidAt: '2026-11-28T17:30:00Z', assessedAt: '2026-11-28T17:30:00Z',
  totalAmount: 1250, lineItems: [{ name: 'Business Tax', amount: 1225, computation: 'Gross sales at 1%' }],
  penaltyAmount: 25, clearanceNo: 'BC-SAMPLE-009', barangay: 'Sample Barangay',
};

test('all four official templates paint record values and produce static PDFs', async () => {
  for (const [type, generate, expected] of [
    ['business-permit', pdf.generatePermitPDF, ['BP-SAMPLE-009', 'Repair services', 'November 29, 2026']],
    ['e-resibo', pdf.generateEResiboPDF, ['OR-SAMPLE-751', 'Penalty - PHP 25.00', 'One Thousand Two Hundred Fifty Pesos Only']],
    ['top', pdf.generateTOPPDF, ['APP-SAMPLE-009', 'Gross sales at 1%', 'PHP 1,250.00']],
    ['barangay-clearance', pdf.generateBarangayClearancePDF, ['BC-SAMPLE-009', 'Sample Barangay', 'Sofia Cruz']],
  ]) {
    const template = await makeTemplate(type);
    await validateDocumentTemplate(type, template);
    stored.set(`${type}.pdf`, template);
    const document = await PDFDocument.load(await generate(sample, { useUploadedTemplate: true }));
    assert.equal(document.getPage(0).getWidth(), 510, `uploaded layout for ${type}`);
    assert.equal(document.catalog.has(PDFName.of('AcroForm')), false);
    assert.equal(document.getPage(0).node.has(PDFName.of('Annots')), false);
    for (const value of expected) assert.ok(containsPaintedText(document, value), `${type} omitted ${value}`);
    assert.ok((await PDFDocument.load(template)).getForm().getFields().length, 'source template remains fillable');
    stored.delete(`${type}.pdf`);
  }
});

test('templates reject invalid inputs and built-in PDFs cover missing or narrow templates and legacy permits', async () => {
  await assert.rejects(validateDocumentTemplate('top', Buffer.from('not a PDF')), /valid, unencrypted PDF/);
  await assert.rejects(validateDocumentTemplate('top', await makeTemplate('top', { omit: 'TOTAL_FEE' })), /Missing required fields: TOTAL_FEE/);
  await assert.rejects(validateDocumentTemplate('top', await makeTemplate('top', { extraField: 'UNKNOWN' })), /Unsupported field UNKNOWN/);

  const builtIn = await PDFDocument.load(await pdf.generateTOPPDF(sample, { useUploadedTemplate: true }));
  assert.equal(builtIn.getPage(0).getWidth(), 612);
  stored.set('top.pdf', await makeTemplate('top', { width: 30 }));
  const narrow = await PDFDocument.load(await pdf.generateTOPPDF(sample, { useUploadedTemplate: true }));
  assert.equal(narrow.getPage(0).getWidth(), 612);
  stored.delete('top.pdf');

  stored.set('business-permit.pdf', await makeTemplate('business-permit'));
  const readCount = storageReads.length;
  const legacy = await PDFDocument.load(await pdf.generatePermitPDF({ ...sample, layoutVersion: 1 }, { useUploadedTemplate: true }));
  assert.equal(legacy.getPage(0).getWidth(), 612);
  assert.equal(storageReads.length, readCount);
  stored.delete('business-permit.pdf');
});
