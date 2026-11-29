const {
  PDFDict, PDFDocument, PDFName, PDFTextField, StandardFonts, TextAlignment, layoutMultilineText,
} = require('pdf-lib');

const MAX_TEMPLATE_BYTES = 5 * 1024 * 1024;
const TEMPLATE_BUCKET = 'document-templates';

const TEMPLATE_FIELDS = {
  'business-permit': {
    required: ['PERMIT_NO', 'BUSINESS_NAME', 'OWNER_NAME', 'BUSINESS_ADDRESS', 'DATE_ISSUED', 'EXPIRY_DATE', 'LINES_OF_BUSINESS'],
    optional: ['APPLICATION_NO', 'TRADE_NAME', 'MAYOR_NAME', 'BPLO_CHIEF_NAME', 'OR_NUMBER', 'AMOUNT_PAID'],
  },
  'e-resibo': {
    required: ['OR_NUMBER', 'PAYOR_NAME', 'BUSINESS_NAME', 'DATE', 'TOTAL_AMOUNT', 'AMOUNT_IN_WORDS', 'FEES_LIST'],
    optional: ['APPLICATION_NO', 'CASHIER_NAME', 'PAYMENT_METHOD', 'AMOUNT_TENDERED', 'CHANGE_AMOUNT'],
  },
  top: {
    required: ['APPLICATION_NO', 'BUSINESS_NAME', 'OWNER_NAME', 'DATE_ASSESSED', 'TOTAL_FEE', 'AMOUNT_IN_WORDS', 'FEES_LIST'],
    optional: ['ASSESSOR_NAME'],
  },
  'barangay-clearance': {
    required: ['CLEARANCE_NO', 'BUSINESS_NAME', 'OWNER_NAME', 'BUSINESS_ADDRESS', 'BARANGAY_NAME', 'DATE_ISSUED'],
    optional: ['APPLICATION_NO', 'BARANGAY_CAPTAIN', 'EXPIRY_DATE'],
  },
};

async function loadPdf(bytes) {
  if (!bytes.length || bytes.length > MAX_TEMPLATE_BYTES) throw new Error('Upload a PDF up to 5 MB.');
  try {
    return await PDFDocument.load(bytes, { updateMetadata: false });
  } catch {
    throw new Error('Upload a valid, unencrypted PDF.');
  }
}

async function openTemplate(type, bytes) {
  if (!Object.hasOwn(TEMPLATE_FIELDS, type)) throw new Error('Unknown document template type.');
  const document = await loadPdf(bytes);
  const acroForm = document.catalog.lookupMaybe(PDFName.of('AcroForm'), PDFDict);
  if (!acroForm || acroForm.has(PDFName.of('XFA'))) throw new Error('Upload a PDF with fillable AcroForm text fields.');
  const form = document.getForm();
  const fields = form.getFields();
  const { required, optional } = TEMPLATE_FIELDS[type];
  const accepted = new Set([...required, ...optional]);
  const names = new Set();
  for (const field of fields) {
    const name = field.getName();
    if (!accepted.has(name)) throw new Error(`Unsupported field ${name}. Use the field names listed for this template.`);
    if (names.has(name) || !(field instanceof PDFTextField) || !field.acroField.getWidgets().length) {
      throw new Error(`Use a fillable text field for ${name}.`);
    }
    names.add(name);
  }
  const missing = required.filter(name => !names.has(name));
  if (missing.length) throw new Error(`Missing required fields: ${missing.join(', ')}.`);
  return { document, form, fields, names };
}

async function validateDocumentTemplate(type, bytes) {
  if (type === 'application-form') {
    await loadPdf(bytes);
    return;
  }
  await openTemplate(type, bytes);
}

function textFits(field, text, font, fontSize) {
  return field.acroField.getWidgets().every(widget => {
    const rectangle = widget.getRectangle();
    const rotation = Math.abs(widget.getAppearanceCharacteristics()?.getRotation() ?? 0) % 180;
    const dimensions = rotation === 90 ? { width: rectangle.height, height: rectangle.width } : rectangle;
    const padding = Math.max(3, (widget.getBorderStyle()?.getWidth() ?? 0) + 2);
    const width = dimensions.width - 2 * padding;
    const height = dimensions.height - 2 * padding;
    if (width <= 0 || height < font.heightAtSize(fontSize)) return false;
    if (!field.isMultiline()) return font.widthOfTextAtSize(text, fontSize) <= width;

    const layout = layoutMultilineText(text, {
      alignment: TextAlignment.Left, font, fontSize, bounds: { x: 0, y: 0, width, height },
    });
    return layout.bounds.y >= -0.01 && layout.bounds.width <= width + 0.01;
  });
}

async function fillDocumentTemplate(type, bytes, getValues) {
  const { document, form, fields, names } = await openTemplate(type, bytes);
  const values = await getValues(names);
  const font = await document.embedFont(StandardFonts.Helvetica);
  const required = new Set(TEMPLATE_FIELDS[type].required);
  for (const field of fields) {
    const name = field.getName();
    const text = String(values[name] ?? '').replace(/\r\n?/g, '\n');
    if (required.has(name) && !text.trim()) throw new Error(`Missing value for ${name}.`);
    const maxLength = field.getMaxLength();
    if (maxLength != null && text.length > maxLength) throw new Error(`Value exceeds the length of ${name}.`);
    field.disableCombing();
    if (text.includes('\n')) field.enableMultiline();
    field.setText(text);
    if (!text) continue;

    let size = 12;
    while (size >= 8 && !textFits(field, text, font, size)) size -= 1;
    if (size < 8) throw new Error(`Value does not fit the ${name} field.`);
    field.acroField.setDefaultAppearance(`/Helvetica ${size} Tf 0 g`);
    for (const widget of field.acroField.getWidgets()) widget.dict.delete(PDFName.of('DA'));
  }
  form.updateFieldAppearances(font);
  form.flatten({ updateFieldAppearances: false });

  // Keep the painted form and page artwork in the official output. Copying pages
  // into a fresh document also discards the template's document-level actions.
  for (const page of document.getPages()) {
    for (const entry of ['Annots', 'AA', 'AF']) page.node.delete(PDFName.of(entry));
  }
  const output = await PDFDocument.create();
  const pages = await output.copyPages(document, document.getPageIndices());
  pages.forEach(page => output.addPage(page));
  return Buffer.from(await output.save());
}

async function renderUploadedTemplate(type, getValues) {
  try {
    const { supabaseAdmin } = require('../config/supabase');
    const bucket = supabaseAdmin.storage?.from(TEMPLATE_BUCKET);
    if (!bucket?.download) return null;
    const { data, error } = await bucket.download(`${type}.pdf`);
    if (error || !data) return null;
    if (data.size > MAX_TEMPLATE_BYTES) throw new Error('Stored template is too large.');
    return await fillDocumentTemplate(type, new Uint8Array(await data.arrayBuffer()), getValues);
  } catch {
    console.warn(`[document templates] ${type} could not be filled. Using the built-in layout.`);
    return null;
  }
}

module.exports = { MAX_TEMPLATE_BYTES, TEMPLATE_BUCKET, TEMPLATE_FIELDS, validateDocumentTemplate, renderUploadedTemplate };
