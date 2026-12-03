// =================================================================
// File: src/services/pdf.service.js
// Purpose: PDF generation engine using pdf-lib.
//          Generates Business Permit, E-Resibo, TOP, and Barangay
//          Clearance documents as downloadable PDF buffers.
// Policy:  All PDFs follow the Municipality of Liliw branding.
//          No external fonts required — uses pdf-lib standard fonts.
// =================================================================

const { PDFDocument, StandardFonts, rgb } = require('pdf-lib');
const { renderUploadedTemplate } = require('./document-template.service');

// -----------------------------------------------------------------
// SHARED HELPERS
// -----------------------------------------------------------------

const COLORS = {
  black: rgb(0, 0, 0),
  darkGray: rgb(0.2, 0.2, 0.2),
  gray: rgb(0.4, 0.4, 0.4),
  lightGray: rgb(0.7, 0.7, 0.7),
  white: rgb(1, 1, 1),
  accent: rgb(0.1, 0.4, 0.2), // Dark green for government docs
  red: rgb(0.7, 0.1, 0.1),
};

const formatCurrency = (amount) => {
  return `PHP ${Number(amount || 0).toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
};

const ONES = ['', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten', 'Eleven', 'Twelve', 'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen'];
const TENS = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];
const SCALES = ['', 'Thousand', 'Million', 'Billion'];

function threeDigitsToWords(n) {
  const parts = [];
  const hundreds = Math.floor(n / 100);
  const rem = n % 100;
  if (hundreds > 0) parts.push(`${ONES[hundreds]} Hundred`);
  if (rem >= 20) {
    const t = TENS[Math.floor(rem / 10)];
    const o = ONES[rem % 10];
    parts.push(o ? `${t} ${o}` : t);
  } else if (rem > 0) {
    parts.push(ONES[rem]);
  }
  return parts.join(' ');
}

const amountToWords = (amount) => {
  const totalCentavos = Math.round(Math.max(0, Number(amount || 0)) * 100);
  const pesos = Math.floor(totalCentavos / 100);
  const centavos = totalCentavos % 100;
  if (pesos === 0 && centavos === 0) return 'Zero Pesos Only';

  let pesoWords = 'Zero';
  if (pesos > 0) {
    const groups = [];
    let remaining = pesos;
    let scaleIdx = 0;
    while (remaining > 0) {
      const chunk = remaining % 1000;
      if (chunk > 0) {
        const chunkWords = threeDigitsToWords(chunk);
        groups.unshift(SCALES[scaleIdx] ? `${chunkWords} ${SCALES[scaleIdx]}` : chunkWords);
      }
      remaining = Math.floor(remaining / 1000);
      scaleIdx += 1;
    }
    pesoWords = groups.join(' ');
  }

  const pesoUnit = pesos === 1 ? 'Peso' : 'Pesos';
  if (centavos > 0) {
    return `${pesoWords} ${pesoUnit} and ${String(centavos).padStart(2, '0')}/100 Only`;
  }
  return `${pesoWords} ${pesoUnit} Only`;
};

const wrapText = (text, maxChars = 72) => {
  const words = String(text || '').split(/\s+/).filter(Boolean);
  if (!words.length) return [''];
  const lines = [];
  let current = words[0];
  for (let i = 1; i < words.length; i += 1) {
    if (`${current} ${words[i]}`.length <= maxChars) {
      current = `${current} ${words[i]}`;
    } else {
      lines.push(current);
      current = words[i];
    }
  }
  lines.push(current);
  return lines;
};

const formatDate = (dateStr, timeZone) => {
  if (!dateStr) return '—';
  return new Date(dateStr).toLocaleDateString('en-PH', {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    timeZone,
  });
};

/**
 * Draws a centered header block for municipality documents.
 */
const drawMunicipalityHeader = (page, font, boldFont, yStart) => {
  const width = page.getWidth();
  const lineSpacing = 14;
  const lines = [
    { text: 'Republic of the Philippines', font, size: 9, color: COLORS.gray },
    { text: 'Province of Laguna', font, size: 9, color: COLORS.gray },
    { text: 'MUNICIPALITY OF LILIW', font: boldFont, size: 12, color: COLORS.black },
    { text: 'Office of the Municipal Mayor', font, size: 9, color: COLORS.gray },
  ];

  lines.forEach(({ text, font, size, color }, index) => {
    const x = (width - font.widthOfTextAtSize(text, size)) / 2;
    page.drawText(text, { x, y: yStart - index * lineSpacing, size, font, color });
  });

  return yStart - (lines.length - 1) * lineSpacing - 30;
};

/**
 * Draws a labeled field row.
 */
const drawField = (page, font, boldFont, label, value, x, y, labelWidth = 140) => {
  page.drawText(label, { x, y, size: 9, font: boldFont, color: COLORS.darkGray });
  page.drawText(value || '—', { x: x + labelWidth, y, size: 9, font, color: COLORS.black });
  return y - 16;
};

// -----------------------------------------------------------------
// BUSINESS PERMIT PDF
// -----------------------------------------------------------------

/**
 * Generates a Business Permit PDF.
 * @param {object} data - { permitNo, applicationNo, businessName, tradeName, ownerName, address, activities, issuedAt, expiresAt, issuedBy }
 * @returns {Promise<Buffer>}
 */
const generateLegacyPermitPDF = async (data) => {
  const pdfDoc = await PDFDocument.create();
  const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const boldFont = await pdfDoc.embedFont(StandardFonts.HelveticaBold);

  const page = pdfDoc.addPage([612, 792]); // Letter size
  const { width } = page.getSize();
  let y = 750;

  // Header
  y = drawMunicipalityHeader(page, font, boldFont, y);

  // Title
  page.drawText('BUSINESS PERMIT', { x: width / 2 - 65, y, size: 16, font: boldFont, color: COLORS.accent });
  y -= 30;

  // Permit Number
  page.drawText(`Permit No: ${data.permitNo}`, { x: width / 2 - 55, y, size: 10, font: boldFont, color: COLORS.darkGray });
  y -= 30;

  // Details
  const leftMargin = 60;
  y = drawField(page, font, boldFont, 'Application No:', data.applicationNo, leftMargin, y);
  y = drawField(page, font, boldFont, 'Business Name:', data.businessName, leftMargin, y);
  if (data.tradeName) {
    y = drawField(page, font, boldFont, 'Trade Name:', data.tradeName, leftMargin, y);
  }
  y = drawField(page, font, boldFont, 'Owner:', data.ownerName, leftMargin, y);
  y = drawField(page, font, boldFont, 'Address:', data.address, leftMargin, y);
  y -= 10;

  // Lines of Business
  page.drawText('Line(s) of Business:', { x: leftMargin, y, size: 9, font: boldFont, color: COLORS.darkGray });
  y -= 16;

  if (data.activities && data.activities.length > 0) {
    for (const activity of data.activities) {
      page.drawText(`•  ${activity}`, { x: leftMargin + 15, y, size: 9, font, color: COLORS.black });
      y -= 14;
    }
  } else {
    page.drawText('•  General Business', { x: leftMargin + 15, y, size: 9, font, color: COLORS.black });
    y -= 14;
  }

  y -= 20;

  // Validity
  y = drawField(page, font, boldFont, 'Date Issued:', formatDate(data.issuedAt), leftMargin, y);
  y = drawField(page, font, boldFont, 'Valid Until:', formatDate(data.expiresAt), leftMargin, y);
  y -= 30;

  // Issued By
  page.drawText('Issued by:', { x: leftMargin, y, size: 9, font, color: COLORS.gray });
  y -= 20;
  page.drawText(data.issuedBy || 'Municipal Mayor', { x: leftMargin, y, size: 11, font: boldFont, color: COLORS.black });
  y -= 14;
  page.drawText('Municipal Mayor', { x: leftMargin, y, size: 9, font, color: COLORS.gray });

  // Footer
  page.drawText('This permit is non-transferable and must be displayed conspicuously at the place of business.', {
    x: leftMargin, y: 50, size: 7, font, color: COLORS.lightGray,
  });

  const pdfBytes = await pdfDoc.save();
  return Buffer.from(pdfBytes);
};

function permitLines(value, font, size, maxWidth) {
  const supported = new Set(font.getCharacterSet());
  const text = Array.from(String(value || '—').normalize('NFC'), character =>
    /\s/.test(character) ? ' ' : supported.has(character.codePointAt(0)) ? character : '?'
  ).join('');
  const lines = [];
  let line = '';
  for (const word of text.split(/ +/).filter(Boolean)) {
    const candidate = line ? `${line} ${word}` : word;
    if (font.widthOfTextAtSize(candidate, size) <= maxWidth) {
      line = candidate;
      continue;
    }
    if (line) lines.push(line);
    line = '';
    for (const character of word) {
      if (font.widthOfTextAtSize(line + character, size) > maxWidth) {
        lines.push(line);
        line = '';
      }
      line += character;
    }
  }
  if (line) lines.push(line);
  return lines;
}

async function permitTemplateValues(data, fields) {
  const values = {
    PERMIT_NO: data.permitNo, APPLICATION_NO: data.applicationNo, BUSINESS_NAME: data.businessName,
    TRADE_NAME: data.tradeName, OWNER_NAME: data.ownerName, BUSINESS_ADDRESS: data.address,
    DATE_ISSUED: formatDate(data.issuedAt, 'Asia/Manila'), EXPIRY_DATE: formatDate(data.expiresAt, 'Asia/Manila'),
    LINES_OF_BUSINESS: data.activities?.join('\n') || 'General Business',
    MAYOR_NAME: data.issuedBy,
  };
  const { supabaseAdmin } = require('../config/supabase');
  const signatoryKeys = ['MAYOR_NAME', 'BPLO_CHIEF_NAME'].filter(name => fields.has(name));
  if (signatoryKeys.length) {
    const { data: settings, error } = await supabaseAdmin.from('system_settings').select('key,value').in('key', signatoryKeys);
    if (error) throw error;
    for (const setting of settings || []) {
      if (setting.value?.trim()) values[setting.key] = setting.value;
    }
  }
  if (fields.has('OR_NUMBER') || fields.has('AMOUNT_PAID')) {
    const { data: payment, error } = await supabaseAdmin.from('assessments')
      .select('transactions(or_number,amount_due,verification_status)')
      .eq('application_no', data.applicationNo).maybeSingle();
    if (error) throw error;
    const receipt = [payment?.transactions].flat().find(transaction => transaction?.verification_status === 'Verified' && transaction.or_number);
    if (receipt) {
      values.OR_NUMBER = receipt.or_number;
      values.AMOUNT_PAID = formatCurrency(receipt.amount_due);
    }
  }
  return values;
}

async function generatePermitPDF(data, { useUploadedTemplate = false } = {}) {
  if (data.layoutVersion === 1) return generateLegacyPermitPDF(data);
  if (useUploadedTemplate) {
    const uploaded = await renderUploadedTemplate('business-permit', fields => permitTemplateValues(data, fields));
    if (uploaded) return uploaded;
  }

  const pdf = await PDFDocument.create();
  const regular = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const navy = rgb(0.08, 0.16, 0.27);
  const paperWidth = 612;
  const paperHeight = 792;
  const left = 51;
  const contentWidth = paperWidth - left * 2;
  const displayNotice = 'This permit is non-transferable and must be displayed conspicuously at the place of business.';
  let page;
  let y;

  function draw(text, x, at, size, font = regular, color = COLORS.black) {
    page.drawText(text, { x, y: at, size, font, color });
  }

  function centered(text, at, size, font = regular, color = COLORS.black) {
    draw(text, (paperWidth - font.widthOfTextAtSize(text, size)) / 2, at, size, font, color);
  }

  function divider(at, x = left, width = contentWidth) {
    page.drawLine({ start: { x, y: at }, end: { x: x + width, y: at }, color: COLORS.lightGray, thickness: 0.6 });
  }

  function addPage(continued = false) {
    page = pdf.addPage([paperWidth, paperHeight]);
    page.drawRectangle({ x: 37, y: 33, width: 538, height: 726, borderWidth: 0.75, borderColor: navy });
    drawMunicipalityHeader(page, regular, bold, 735);
    centered(continued ? 'BUSINESS PERMIT CONTINUED' : 'BUSINESS PERMIT', 660, continued ? 17 : 26, bold, navy);
    divider(644);
    y = 626;
  }

  function writeLines(value, size = 11, font = regular, x = left, color = COLORS.black) {
    for (const line of permitLines(value, font, size, paperWidth - left - x)) {
      if (y < 140) addPage(true);
      draw(line, x, y, size, font, color);
      y -= size + 5;
    }
  }

  function field(label, value) {
    if (y < 158) addPage(true);
    draw(label, left, y, 8, bold, COLORS.gray);
    y -= 15;
    writeLines(value);
    y -= 7;
  }

  addPage();
  page.drawRectangle({ x: left, y: 567, width: contentWidth, height: 66, color: rgb(0.94, 0.96, 0.98) });
  for (const [label, value, x, size] of [
    ['PERMIT NUMBER', data.permitNo, left + 14, 15],
    ['DATE ISSUED', formatDate(data.issuedAt, 'Asia/Manila'), 330, 11],
    ['VALID UNTIL', formatDate(data.expiresAt, 'Asia/Manila'), 455, 11],
  ]) {
    draw(label, x, 613, 8, bold, navy);
    const width = label === 'PERMIT NUMBER' ? 249 : 112;
    for (const [index, line] of permitLines(value, bold, size, width).entries()) {
      draw(line, x, 593 - index * (size + 3), size, bold, navy);
    }
  }

  y = 543;
  draw('REGISTERED BUSINESS', left, y, 8, bold, COLORS.gray);
  y -= 24;
  writeLines(data.businessName, 21, bold, left, navy);
  if (data.tradeName) {
    y -= 4;
    field('TRADE NAME', data.tradeName);
  }
  y -= 8;
  field('OWNER', data.ownerName);
  field('BUSINESS ADDRESS', data.address);
  if (y < 174) addPage(true);
  divider(y);
  y -= 22;
  draw('AUTHORIZED LINES OF BUSINESS', left, y, 9, bold, navy);
  y -= 19;
  const activities = data.activities?.length ? data.activities : ['General Business'];
  for (const activity of activities) writeLines(`•  ${activity}`, 10, regular, left + 7);

  const pages = pdf.getPages();
  pages.forEach((permitPage, index) => {
    page = permitPage;
    divider(111);
    for (const [lineIndex, line] of permitLines(data.issuedBy || 'Municipal Mayor', bold, 10, 280).entries()) {
      draw(line, left, 92 - lineIndex * 12, 10, bold, navy);
    }
    draw('Authorized signatory · Municipal Mayor', left, 70, 8, regular, COLORS.gray);
    const reference = permitLines(data.applicationNo, regular, 8, 212).join(' ');
    const footerReference = `Application ${reference}`;
    draw(footerReference, paperWidth - left - regular.widthOfTextAtSize(footerReference, 8), 91, 8, regular, COLORS.gray);
    if (pages.length > 1) {
      const pageNumber = `Page ${index + 1} of ${pages.length}`;
      draw(pageNumber, paperWidth - left - regular.widthOfTextAtSize(pageNumber, 8), 72, 8, regular, COLORS.gray);
    }
    draw(displayNotice, left, 48, 7, regular, COLORS.gray);
  });

  return Buffer.from(await pdf.save());
}

// -----------------------------------------------------------------
// E-RESIBO (OFFICIAL RECEIPT) PDF
// -----------------------------------------------------------------

/**
 * Generates an E-Resibo (Official Receipt) PDF.
 * @param {object} data - { orNumber, businessName, ownerName, applicationNo, paidAt, lineItems, totalAmount, tenderedType, amountTendered, changeAmount, cashierName }
 * @returns {Promise<Buffer>}
 */
const appendPenaltyLine = (data) => {
  const existing = Array.isArray(data.lineItems) ? data.lineItems : [];
  const hasPenalty = existing.some((item) => String(item.name || '').trim().toLowerCase() === 'penalty');
  return hasPenalty ? existing : [...existing, { name: 'Penalty', amount: Number(data.penaltyAmount || 0) }];
};

function templateFeeList(items, includeComputation = false) {
  return items.map(item => {
    const line = `${item.name || `Fee #${item.fee_type_id}`} - ${formatCurrency(item.amount)}`;
    return includeComputation && item.computation ? `${line}\n${item.computation}` : line;
  }).join('\n');
}

const drawAmountInWords = (page, font, boldFont, leftMargin, y, totalAmount) => {
  y -= 16;
  page.drawText('AMOUNT IN WORDS:', { x: leftMargin, y, size: 8, font: boldFont, color: COLORS.gray });
  y -= 13;
  for (const line of wrapText(amountToWords(totalAmount), 72)) {
    page.drawText(line, { x: leftMargin, y, size: 9, font: boldFont, color: COLORS.black });
    y -= 13;
  }
  return y + 14;
};

const generateEResiboPDF = async (data, { useUploadedTemplate = false } = {}) => {
  data = { ...data, lineItems: appendPenaltyLine(data) };
  if (useUploadedTemplate) {
    const uploaded = await renderUploadedTemplate('e-resibo', () => ({
      OR_NUMBER: data.orNumber, APPLICATION_NO: data.applicationNo, BUSINESS_NAME: data.businessName,
      PAYOR_NAME: data.ownerName, DATE: formatDate(data.paidAt, 'Asia/Manila'),
      TOTAL_AMOUNT: formatCurrency(data.totalAmount), AMOUNT_IN_WORDS: amountToWords(data.totalAmount),
      FEES_LIST: templateFeeList(data.lineItems), CASHIER_NAME: data.cashierName,
      PAYMENT_METHOD: data.tenderedType, AMOUNT_TENDERED: formatCurrency(data.amountTendered),
      CHANGE_AMOUNT: formatCurrency(data.changeAmount),
    }));
    if (uploaded) return uploaded;
  }
  const pdfDoc = await PDFDocument.create();
  const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const boldFont = await pdfDoc.embedFont(StandardFonts.HelveticaBold);

  const page = pdfDoc.addPage([612, 792]);
  const { width } = page.getSize();
  let y = 750;

  // Header
  y = drawMunicipalityHeader(page, font, boldFont, y);

  // Title
  page.drawText('OFFICIAL RECEIPT (E-Resibo)', { x: width / 2 - 95, y, size: 14, font: boldFont, color: COLORS.accent });
  y -= 30;

  // OR Number
  page.drawText(`OR No: ${data.orNumber}`, { x: width / 2 - 45, y, size: 11, font: boldFont, color: COLORS.red });
  y -= 30;

  // Details
  const leftMargin = 60;
  y = drawField(page, font, boldFont, 'Business Name:', data.businessName, leftMargin, y);
  y = drawField(page, font, boldFont, 'Owner:', data.ownerName, leftMargin, y);
  y = drawField(page, font, boldFont, 'Application No:', data.applicationNo, leftMargin, y);
  y = drawField(page, font, boldFont, 'Date Paid:', formatDate(data.paidAt), leftMargin, y);
  y = drawField(page, font, boldFont, 'Payment Mode:', data.tenderedType || 'Cash', leftMargin, y);
  y -= 15;

  // Fee Breakdown Table Header
  page.drawText('PARTICULARS', { x: leftMargin, y, size: 8, font: boldFont, color: COLORS.gray });
  page.drawText('AMOUNT', { x: 420, y, size: 8, font: boldFont, color: COLORS.gray });
  y -= 4;
  page.drawLine({ start: { x: leftMargin, y }, end: { x: 530, y }, thickness: 0.5, color: COLORS.lightGray });
  y -= 14;

  // Line Items
  if (data.lineItems && data.lineItems.length > 0) {
    for (const item of data.lineItems) {
      page.drawText(item.name || `Fee Type #${item.fee_type_id}`, { x: leftMargin, y, size: 9, font, color: COLORS.black });
      page.drawText(formatCurrency(item.amount), { x: 420, y, size: 9, font, color: COLORS.black });
      y -= 14;
    }
  }

  // Total
  y -= 4;
  page.drawLine({ start: { x: leftMargin, y }, end: { x: 530, y }, thickness: 0.5, color: COLORS.lightGray });
  y -= 16;
  page.drawText('TOTAL:', { x: leftMargin, y, size: 10, font: boldFont, color: COLORS.black });
  page.drawText(formatCurrency(data.totalAmount), { x: 420, y, size: 10, font: boldFont, color: COLORS.black });
  y = drawAmountInWords(page, font, boldFont, leftMargin, y, data.totalAmount);
  y -= 20;

  // Payment details
  y = drawField(page, font, boldFont, 'Amount Tendered:', formatCurrency(data.amountTendered), leftMargin, y);
  y = drawField(page, font, boldFont, 'Change:', formatCurrency(data.changeAmount), leftMargin, y);
  y -= 30;

  // Cashier
  page.drawText('Received by:', { x: leftMargin, y, size: 9, font, color: COLORS.gray });
  y -= 18;
  page.drawText(data.cashierName || 'Treasury Officer', { x: leftMargin, y, size: 10, font: boldFont, color: COLORS.black });
  y -= 14;
  page.drawText('Municipal Treasurer\'s Office', { x: leftMargin, y, size: 9, font, color: COLORS.gray });

  // Footer
  page.drawText('This receipt is system-generated and is valid without signature.', {
    x: leftMargin, y: 50, size: 7, font, color: COLORS.lightGray,
  });

  const pdfBytes = await pdfDoc.save();
  return Buffer.from(pdfBytes);
};

// -----------------------------------------------------------------
// TAX ORDER OF PAYMENT (TOP) PDF
// -----------------------------------------------------------------

/**
 * Generates a Tax Order of Payment (TOP) PDF.
 * @param {object} data - { applicationNo, businessName, ownerName, assessedAt, lineItems, totalAmount }
 * @returns {Promise<Buffer>}
 */
const generateTOPPDF = async (data, { useUploadedTemplate = false } = {}) => {
  data = { ...data, lineItems: appendPenaltyLine(data) };
  if (useUploadedTemplate) {
    const uploaded = await renderUploadedTemplate('top', () => ({
      APPLICATION_NO: data.applicationNo, BUSINESS_NAME: data.businessName,
      OWNER_NAME: data.ownerName, DATE_ASSESSED: formatDate(data.assessedAt, 'Asia/Manila'),
      TOTAL_FEE: formatCurrency(data.totalAmount), AMOUNT_IN_WORDS: amountToWords(data.totalAmount),
      FEES_LIST: templateFeeList(data.lineItems, true), ASSESSOR_NAME: data.assessorName,
    }));
    if (uploaded) return uploaded;
  }
  const pdfDoc = await PDFDocument.create();
  const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const boldFont = await pdfDoc.embedFont(StandardFonts.HelveticaBold);

  const page = pdfDoc.addPage([612, 792]);
  const { width } = page.getSize();
  let y = 750;

  // Header
  y = drawMunicipalityHeader(page, font, boldFont, y);

  // Title
  page.drawText('TAX ORDER OF PAYMENT', { x: width / 2 - 80, y, size: 14, font: boldFont, color: COLORS.accent });
  y -= 30;

  // Details
  const leftMargin = 60;
  y = drawField(page, font, boldFont, 'Application No:', data.applicationNo, leftMargin, y);
  y = drawField(page, font, boldFont, 'Business Name:', data.businessName, leftMargin, y);
  y = drawField(page, font, boldFont, 'Owner:', data.ownerName, leftMargin, y);
  y = drawField(page, font, boldFont, 'Date Assessed:', formatDate(data.assessedAt), leftMargin, y);
  y -= 15;

  // Fee Table Header
  page.drawText('FEE TYPE', { x: leftMargin, y, size: 8, font: boldFont, color: COLORS.gray });
  page.drawText('AMOUNT', { x: 420, y, size: 8, font: boldFont, color: COLORS.gray });
  y -= 4;
  page.drawLine({ start: { x: leftMargin, y }, end: { x: 530, y }, thickness: 0.5, color: COLORS.lightGray });
  y -= 14;

  // Line Items
  if (data.lineItems && data.lineItems.length > 0) {
    for (const item of data.lineItems) {
      page.drawText(item.name || `Fee #${item.fee_type_id}`, { x: leftMargin, y, size: 9, font, color: COLORS.black });
      page.drawText(formatCurrency(item.amount), { x: 420, y, size: 9, font, color: COLORS.black });
      y -= 14;
      let computation = item.name === 'Business Tax' ? item.computation : '';
      if (item.name === 'Barangay Clearance (Apartment Doors)') {
        const countsByRate = new Map();
        for (const { door_count, rate_per_door, collect_with_permit } of data.apartmentClearances || []) {
          if (collect_with_permit) countsByRate.set(rate_per_door, (countsByRate.get(rate_per_door) || 0) + door_count);
        }
        computation = [...countsByRate].map(([rate, count]) => `${count} door(s) × ${formatCurrency(rate)}`).join(' + ') || item.computation || '';
      }
      if (computation) {
        if (font.widthOfTextAtSize(computation, 7) > 350) computation = 'See the application fee breakdown for the full computation.';
        page.drawText(computation, { x: leftMargin + 8, y, size: 7, font, color: COLORS.darkGray });
        y -= 11;
      }
    }
  }

  // Total
  y -= 4;
  page.drawLine({ start: { x: leftMargin, y }, end: { x: 530, y }, thickness: 0.5, color: COLORS.lightGray });
  y -= 16;
  page.drawText('TOTAL AMOUNT DUE:', { x: leftMargin, y, size: 11, font: boldFont, color: COLORS.black });
  page.drawText(formatCurrency(data.totalAmount), { x: 420, y, size: 11, font: boldFont, color: COLORS.red });
  y = drawAmountInWords(page, font, boldFont, leftMargin, y, data.totalAmount);
  y -= 40;

  // Instructions
  page.drawText('INSTRUCTIONS:', { x: leftMargin, y, size: 9, font: boldFont, color: COLORS.darkGray });
  y -= 16;
  page.drawText('1. Present this Tax Order of Payment to the Municipal Treasurer\'s Office for over-the-counter payment.', { x: leftMargin + 10, y, size: 9, font, color: COLORS.black });
  y -= 14;
  page.drawText('2. Over-the-counter payments may be made in Cash or Manager\'s Check only.', { x: leftMargin + 10, y, size: 9, font, color: COLORS.black });
  y -= 14;
  page.drawText('3. Alternatively, if you do not want to pay over-the-counter, you can pay online via your Applicant Portal.', { x: leftMargin + 10, y, size: 9, font, color: COLORS.black });
  y -= 14;
  page.drawText('4. An Official Receipt (E-Resibo) will be issued upon payment.', { x: leftMargin + 10, y, size: 9, font, color: COLORS.black });

  // Footer
  page.drawText('This document is system-generated. Valid for the current assessment period only.', {
    x: leftMargin, y: 50, size: 7, font, color: COLORS.lightGray,
  });

  const pdfBytes = await pdfDoc.save();
  return Buffer.from(pdfBytes);
};

// -----------------------------------------------------------------
// BARANGAY CLEARANCE PDF
// -----------------------------------------------------------------

/**
 * Generates a Barangay Clearance PDF.
 * @param {object} data - { clearanceId, businessName, ownerName, barangay, address, issuedAt, processedBy }
 * @returns {Promise<Buffer>}
 */
const generateBarangayClearancePDF = async (data, { useUploadedTemplate = false } = {}) => {
  if (useUploadedTemplate) {
    const uploaded = await renderUploadedTemplate('barangay-clearance', () => ({
      CLEARANCE_NO: data.clearanceNo ?? data.clearanceId, APPLICATION_NO: data.applicationNo,
      BUSINESS_NAME: data.businessName, OWNER_NAME: data.ownerName, BUSINESS_ADDRESS: data.address,
      BARANGAY_NAME: data.barangay, BARANGAY_CAPTAIN: data.processedBy,
      DATE_ISSUED: formatDate(data.issuedAt, 'Asia/Manila'),
      EXPIRY_DATE: data.expiresAt ? formatDate(data.expiresAt, 'Asia/Manila') : undefined,
    }));
    if (uploaded) return uploaded;
  }
  const pdfDoc = await PDFDocument.create();
  const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const boldFont = await pdfDoc.embedFont(StandardFonts.HelveticaBold);

  const page = pdfDoc.addPage([612, 792]);
  const { width } = page.getSize();
  let y = 750;

  // Header
  page.drawText('Republic of the Philippines', { x: width / 2 - 80, y, size: 9, font, color: COLORS.gray });
  y -= 14;
  page.drawText('Province of Laguna', { x: width / 2 - 55, y, size: 9, font, color: COLORS.gray });
  y -= 14;
  page.drawText('Municipality of Liliw', { x: width / 2 - 58, y, size: 9, font, color: COLORS.gray });
  y -= 14;
  page.drawText(`BARANGAY ${(data.barangay || 'POBLACION').toUpperCase()}`, { x: width / 2 - 60, y, size: 12, font: boldFont, color: COLORS.black });
  y -= 30;

  // Title
  page.drawText('BARANGAY BUSINESS CLEARANCE', { x: width / 2 - 105, y, size: 14, font: boldFont, color: COLORS.accent });
  y -= 40;

  // Body
  const leftMargin = 60;

  page.drawText('TO WHOM IT MAY CONCERN:', { x: leftMargin, y, size: 10, font: boldFont, color: COLORS.black });
  y -= 25;

  page.drawText('This is to certify that the business described below has been granted', { x: leftMargin, y, size: 10, font, color: COLORS.black });
  y -= 14;
  page.drawText('clearance to operate within the jurisdiction of this Barangay.', { x: leftMargin, y, size: 10, font, color: COLORS.black });
  y -= 30;

  y = drawField(page, font, boldFont, 'Business Name:', data.businessName, leftMargin, y);
  y = drawField(page, font, boldFont, 'Owner/Operator:', data.ownerName, leftMargin, y);
  y = drawField(page, font, boldFont, 'Business Address:', data.address || `${data.barangay}, Liliw, Laguna`, leftMargin, y);
  y -= 20;

  y = drawField(page, font, boldFont, 'Date Issued:', formatDate(data.issuedAt), leftMargin, y);
  y -= 40;

  // Signature
  page.drawText('Certified by:', { x: leftMargin, y, size: 9, font, color: COLORS.gray });
  y -= 25;
  page.drawText(data.processedBy || 'Barangay Captain', { x: leftMargin, y, size: 11, font: boldFont, color: COLORS.black });
  y -= 14;
  page.drawText('Punong Barangay', { x: leftMargin, y, size: 9, font, color: COLORS.gray });

  // Footer
  page.drawText('This clearance is valid for the current permit application period only.', {
    x: leftMargin, y: 50, size: 7, font, color: COLORS.lightGray,
  });

  const pdfBytes = await pdfDoc.save();
  return Buffer.from(pdfBytes);
};


/**
 * Generates the Joint Inspection List (JIL) PDF report for MHO and BFP.
 * @param {object} data - { dateGenerated, establishments, generatedBy }
 * @returns {Promise<Buffer>}
 */
const generateJointInspectionListPDF = async (data) => {
  const pdfDoc = await PDFDocument.create();
  const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const boldFont = await pdfDoc.embedFont(StandardFonts.HelveticaBold);

  const pageWidth = 792;
  const pageHeight = 612;
  const margin = 35;
  let page = pdfDoc.addPage([pageWidth, pageHeight]);

  let y = pageHeight - 35;

  page.drawText('Republic of the Philippines • Province of Laguna', {
    x: margin,
    y,
    size: 8,
    font,
    color: COLORS.gray,
  });
  y -= 12;

  page.drawText('MUNICIPALITY OF LILIW — JOINT INSPECTION TEAM', {
    x: margin,
    y,
    size: 14,
    font: boldFont,
    color: COLORS.black,
  });
  y -= 14;

  page.drawText('WEEKLY JOINT INSPECTION LIST (JIL) — BPLO • MHO (SANITARY) • BFP (FIRE SAFETY)', {
    x: margin,
    y,
    size: 9,
    font: boldFont,
    color: COLORS.accent,
  });
  y -= 14;

  const dateStr = formatDate(data.dateGenerated || new Date());
  page.drawText(`Generated on: ${dateStr} | Total Establishments: ${(data.establishments || []).length}`, {
    x: margin,
    y,
    size: 8,
    font,
    color: COLORS.darkGray,
  });
  y -= 20;

  const colDef = [
    { label: '#', width: 25, x: margin },
    { label: 'App No', width: 95, x: margin + 25 },
    { label: 'Business Name', width: 165, x: margin + 120 },
    { label: 'Address / Barangay', width: 145, x: margin + 285 },
    { label: 'Contact / Owner', width: 110, x: margin + 430 },
    { label: 'MHO Sanitary', width: 75, x: margin + 540 },
    { label: 'BFP Fire', width: 75, x: margin + 615 },
    { label: 'Status', width: 35, x: margin + 690 },
  ];

  page.drawRectangle({
    x: margin,
    y: y - 5,
    width: pageWidth - (margin * 2),
    height: 18,
    color: rgb(0.92, 0.94, 0.92),
  });

  colDef.forEach((col) => {
    page.drawText(col.label, {
      x: col.x + 3,
      y,
      size: 8,
      font: boldFont,
      color: COLORS.black,
    });
  });
  y -= 20;

  const establishments = data.establishments || [];

  if (establishments.length === 0) {
    page.drawText('No establishments scheduled for inspection this week.', {
      x: margin + 10,
      y,
      size: 9,
      font,
      color: COLORS.gray,
    });
    y -= 25;
  } else {
    establishments.forEach((est, index) => {
      if (y < 85) {
        page = pdfDoc.addPage([pageWidth, pageHeight]);
        y = pageHeight - 40;

        page.drawRectangle({
          x: margin,
          y: y - 5,
          width: pageWidth - (margin * 2),
          height: 18,
          color: rgb(0.92, 0.94, 0.92),
        });

        colDef.forEach((col) => {
          page.drawText(col.label, {
            x: col.x + 3,
            y,
            size: 8,
            font: boldFont,
            color: COLORS.black,
          });
        });
        y -= 20;
      }

      if (index % 2 === 1) {
        page.drawRectangle({
          x: margin,
          y: y - 4,
          width: pageWidth - (margin * 2),
          height: 16,
          color: rgb(0.97, 0.97, 0.97),
        });
      }

      const rowY = y;
      page.drawText(String(index + 1), { x: colDef[0].x + 3, y: rowY, size: 7.5, font, color: COLORS.darkGray });
      const drawCell = (value, column, cellFont, size, color) => {
        const { x, width } = colDef[column];
        const lines = permitLines(value, cellFont, size, width - 6);
        let text = lines[0] || '—';
        if (lines.length > 1) {
          while (cellFont.widthOfTextAtSize(text + '…', size) > width - 6) text = text.slice(0, -1);
          text += '…';
        }
        page.drawText(text, { x: x + 3, y: rowY, size, font: cellFont, color });
      };
      drawCell(est.application_no, 1, boldFont, 7.5, COLORS.black);
      drawCell(est.business_name, 2, boldFont, 7.5, COLORS.black);
      drawCell(est.address || est.barangay, 3, font, 7.5, COLORS.darkGray);
      drawCell([est.owner_name, est.contact_no].filter(Boolean).join(' • '), 4, font, 7, COLORS.darkGray);

      const mhoText = est.sanitary_verified ? '[X] Passed' : '[  ] Pending';
      const bfpText = est.fire_verified ? '[X] Passed' : '[  ] Pending';
      page.drawText(mhoText, { x: colDef[5].x + 3, y: rowY, size: 7.5, font, color: est.sanitary_verified ? COLORS.accent : COLORS.gray });
      page.drawText(bfpText, { x: colDef[6].x + 3, y: rowY, size: 7.5, font, color: est.fire_verified ? COLORS.accent : COLORS.gray });
      drawCell(est.status, 7, boldFont, 7, COLORS.darkGray);

      y -= 17;
    });
  }

  y = Math.min(y - 15, 65);
  const sigColWidth = (pageWidth - (margin * 2)) / 3;

  page.drawText('Prepared by:', { x: margin, y: y + 25, size: 7, font, color: COLORS.gray });
  page.drawText('BPLO INSPECTION OFFICER', { x: margin, y: y + 12, size: 8, font: boldFont, color: COLORS.black });
  page.drawText('Business Permit & Licensing Office', { x: margin, y: y + 2, size: 7, font, color: COLORS.gray });

  page.drawText('Inspected by:', { x: margin + sigColWidth, y: y + 25, size: 7, font, color: COLORS.gray });
  page.drawText('SANITARY INSPECTOR', { x: margin + sigColWidth, y: y + 12, size: 8, font: boldFont, color: COLORS.black });
  page.drawText('Municipal Health Office (MHO)', { x: margin + sigColWidth, y: y + 2, size: 7, font, color: COLORS.gray });

  page.drawText('Inspected by:', { x: margin + (sigColWidth * 2), y: y + 25, size: 7, font, color: COLORS.gray });
  page.drawText('FIRE SAFETY INSPECTOR', { x: margin + (sigColWidth * 2), y: y + 12, size: 8, font: boldFont, color: COLORS.black });
  page.drawText('Bureau of Fire Protection (BFP)', { x: margin + (sigColWidth * 2), y: y + 2, size: 7, font, color: COLORS.gray });

  const pdfBytes = await pdfDoc.save();
  return Buffer.from(pdfBytes);
};

async function generateApplicationFormPDF(application = null) {
  const pdf = await PDFDocument.create();
  pdf.setTitle('Liliw Business Permit Application Form');
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const supported = new Set(font.getCharacterSet());
  const printable = value => Array.from(String(value ?? '').replace(/\s+/g, ' ').trim(), character =>
    supported.has(character.codePointAt(0)) ? character : '?').join('');
  const margin = 48;
  const right = 564;
  let page;
  let y;

  function addPage() {
    page = pdf.addPage([612, 792]);
    if (pdf.getPageCount() === 1) {
      y = drawMunicipalityHeader(page, font, bold, 752);
      const title = 'BUSINESS PERMIT APPLICATION FORM';
      page.drawText(title, { x: (612 - bold.widthOfTextAtSize(title, 15)) / 2, y, size: 15, font: bold, color: COLORS.accent });
      y -= 24;
    } else {
      y = 748;
      page.drawText('BUSINESS PERMIT APPLICATION FORM', { x: margin, y, size: 11, font: bold, color: COLORS.accent });
      y -= 24;
    }
  }

  function reserve(height) {
    if (y - height < 53) addPage();
  }

  function heading(label) {
    reserve(40);
    page.drawRectangle({ x: margin, y: y - 5, width: right - margin, height: 19, color: COLORS.accent });
    page.drawText(label, { x: margin + 7, y, size: 10, font: bold, color: COLORS.white });
    y -= 22;
  }

  function field(label, value) {
    let remaining = Array.from(printable(value));
    const valueX = margin + 156;
    reserve(16);
    page.drawText(label, { x: margin, y, size: 9, font: bold, color: COLORS.black });
    if (!remaining.length) {
      page.drawLine({ start: { x: valueX, y: y - 3 }, end: { x: right, y: y - 3 }, thickness: 0.45, color: COLORS.lightGray });
      y -= 16;
      return;
    }
    while (remaining.length) {
      const available = right - valueX;
      let length = 1;
      while (length < remaining.length && font.widthOfTextAtSize(remaining.slice(0, length + 1).join(''), 9) <= available) length++;
      if (length < remaining.length) {
        const lastSpace = remaining.slice(0, length).lastIndexOf(' ');
        if (lastSpace > 0) length = lastSpace;
      }
      reserve(12);
      page.drawText(remaining.slice(0, length).join(''), { x: valueX, y, size: 9, font, color: COLORS.black });
      remaining = Array.from(remaining.slice(length).join('').trimStart());
      y -= 12;
    }
    y -= 4;
  }

  const business = application?.businesses || {};
  const owner = business.taxpayers || {};
  const ownerName = [owner.first_name, owner.middle_name, owner.last_name, owner.suffix].filter(Boolean).join(' ');
  const address = [business.address_line1, business.barangay, business.city, business.province].filter(Boolean).join(', ');
  const amount = value => value == null ? '' : formatCurrency(value);
  addPage();
  field('Application number', application?.application_no);
  field('Application type', application?.application_types?.name ?? 'New / Renewal / Additional Line of Business (circle one)');
  heading('Applicant or Authorized Representative');
  field('Owner name', ownerName);
  field('Tax identification number', owner.tin_no);
  field('Contact number', owner.contact_no);
  field('Email address', owner.users?.email);
  field('Applicant gender', business.applicant_gender);
  heading('Business Information');
  field('Business name', business.business_name);
  field('Trade name', business.trade_name);
  field('BIN', business.bin);
  field('Organization type', business.organization_types?.name);
  field('DTI / SEC / CDA registration', business.dti_sec_cda_reg_no);
  field('Business address', address);
  field('Property tenancy', business.tenancy_type);
  field('Monthly rental', amount(business.monthly_rental));
  field('Lessor name', business.lessor_name);
  field('Lessor address', business.lessor_address);
  field('Lessor contact / email', [business.lessor_contact, business.lessor_email].filter(Boolean).join(' / '));
  heading('Employees');
  field('Male / Female employees', application ? `${business.male_employees ?? 0} / ${business.female_employees ?? 0}` : null);
  field('LGU residents (Male / Female)', application ? `${business.lgu_male_employees ?? 0} / ${business.lgu_female_employees ?? 0}` : null);
  reserve(102);
  heading('Lines of Business');
  const activities = application?.application_activities || [];
  const lines = activities.length ? activities : [{}];
  for (const [index, activity] of lines.entries()) {
    const space = index === lines.length - 1 ? 160 : 80;
    if (index > 0 && y - space < 53) {
      addPage();
      heading('Lines of Business (continued)');
    }
    field('Line of business', activity.business_activities?.name);
    field('PSIC code', activity.psic_code || activity.business_activities?.psic_code);
    field('Branch', activity.business_branches?.branch_name);
    field('Capitalization', amount(activity.capitalization));
    field('Prior-year gross sales', amount(activity.gross_sales_prev_year));
  }
  reserve(82);
  if (y < 725) y -= 6;
  heading('Applicant Attestation');
  page.drawText('I certify that the information provided on this form is accurate.', { x: margin, y, size: 9, font });
  y -= 19;
  field('Applicant signature', null);
  field('Date', null);
  const pages = pdf.getPages();
  pages.forEach((current, index) => current.drawText(`Page ${index + 1} of ${pages.length}`, {
    x: margin, y: 30, size: 8, font, color: COLORS.gray,
  }));
  return Buffer.from(await pdf.save());
}

module.exports = {
  generatePermitPDF,
  generateEResiboPDF,
  generateTOPPDF,
  generateBarangayClearancePDF,
  generateJointInspectionListPDF,
  generateApplicationFormPDF,
};

