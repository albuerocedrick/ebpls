export const TENANCY_TYPES = ['Rented', 'Owned Commercial', 'Owned Residential'];
export const MAX_BRANCHES = 10;
export const MAX_APARTMENT_UNITS = 50;

export const isApartmentActivity = name => name?.trim().toLowerCase() === 'apartment';

export function validApartmentUnits(units) {
  const identifiers = units.map(unit => unit.trim().toLowerCase());
  return identifiers.length > 0 && identifiers.length <= MAX_APARTMENT_UNITS
    && identifiers.every(unit => unit && unit.length <= 64)
    && new Set(identifiers).size === identifiers.length;
}

export function getFormBranches(form) {
  return form.step2.branches?.length ? form.step2.branches : [{
    ...form.step2,
    branch_key: 'main',
    branch_name: 'Main branch',
    ...form.step3,
  }];
}

export function documentFiles(documents, requirement) {
  const doc = documents.find(doc => doc.branch_key === requirement.branch_key && matchesRequirement(doc, requirement))
    ?? documents.find(doc => matchesRequirement(doc, requirement));
  return (doc?.files ?? (doc ? [doc] : [])).filter(file => file?.file_path);
}

export function matchesRequirement(document, requirement) {
  if (Number(document.requirement_id) !== requirement.id || document.unit_identifier?.toLowerCase() !== requirement.unit_identifier?.toLowerCase()) return false;
  return document.branch_key === requirement.branch_key
    || (document.branch_key == null && requirement.branch_key == null)
    || (document.branch_key === undefined && requirement.branch_key === 'main' && !requirement.unit_identifier);
}

export const requirementKey = requirement => `${requirement.branch_key ?? ''}:${requirement.id}:${requirement.unit_identifier?.toLowerCase() ?? ''}`;

export const GENDERS = ['Male', 'Female'];

export const initialFormState = {
  step1: {
    type_id: '', business_name: '', trade_name: '', org_type_id: '', dti_sec_cda_reg_no: '', is_franchise: false, franchisor_name: '',
    applicant_gender: '', male_employees: 0, female_employees: 0, lgu_male_employees: 0, lgu_female_employees: 0,
  },
  step2: {
    address_line1: '', barangay: '', city: 'Liliw', province: 'Laguna', latitude: null, longitude: null, tenancy_type: 'Owned Commercial', is_renting: false, location_mismatch: false,
    monthly_rental: '', lessor_name: '', lessor_address: '', lessor_contact: '', lessor_email: '',
  },
  step3: { lineOfBusinesses: [], stall_unit_numbers: [], apartment_units: [] },
  step4: { request_barangay_clearance: false, documents: [] },
  step5: { attestation_agreed: false },
};

const toCount = (value) => {
  const num = Number(value);
  return Number.isInteger(num) && num >= 0 ? num : 0;
};

export function normalizeDraftFormData(saved = {}) {
  const form = Object.fromEntries(Object.entries(initialFormState).map(([step, defaults]) => [step, { ...structuredClone(defaults), ...saved[step] }]));
  form.step1.applicant_gender = GENDERS.includes(form.step1.applicant_gender) ? form.step1.applicant_gender : '';
  form.step1.male_employees = toCount(form.step1.male_employees);
  form.step1.female_employees = toCount(form.step1.female_employees);
  form.step1.lgu_male_employees = toCount(form.step1.lgu_male_employees);
  form.step1.lgu_female_employees = toCount(form.step1.lgu_female_employees);
  form.step2.tenancy_type = TENANCY_TYPES.includes(form.step2.tenancy_type) && saved.step2?.tenancy_type
    ? form.step2.tenancy_type : saved.step2?.is_renting ? 'Rented' : 'Owned Commercial';
  form.step2.is_renting = form.step2.tenancy_type === 'Rented';
  form.step2.city = 'Liliw';
  form.step2.province = 'Laguna';
  form.step2.location_mismatch = false;
  if (Array.isArray(form.step2.branches)) {
    form.step2.branches = form.step2.branches.map(branch => ({
      ...branch,
      monthly_rental: branch.monthly_rental ?? '',
      lessor_name: branch.lessor_name || '',
      lessor_address: branch.lessor_address || '',
      lessor_contact: branch.lessor_contact || '',
      lessor_email: branch.lessor_email || '',
    }));
  }
  form.step3.stall_unit_numbers = Array.isArray(form.step3.stall_unit_numbers) ? form.step3.stall_unit_numbers : [];
  form.step4.request_barangay_clearance = false;
  // Returned-app responses and older drafts may contain several rows per ID.
  const documents = new Map();
  for (const document of form.step4.documents || []) {
    const id = Number(document.requirement_id);
    const key = requirementKey({ ...document, id });
    const group = documents.get(key) || { requirement_id: id, branch_key: document.branch_key, unit_identifier: document.unit_identifier, files: [] };
    group.files.push(...(document.files || [document]).filter(file => file?.file_path).map(file => ({ ...file, url: undefined })));
    documents.set(key, group);
  }
  form.step4.documents = [...documents.values()];
  return form;
}

export function validateWizardStep(step, form, requirements = [], metrics = {}, barangays = []) {
  const errors = [];
  if (step === 1) {
    const s = form.step1;
    if (!s.type_id) errors.push('Application Type is required.');
    if (!s.org_type_id) errors.push('Organization Type is required.');
    if (!s.business_name?.trim()) errors.push('Business Name is required.');
    if (s.is_franchise && !s.franchisor_name?.trim()) errors.push('Franchisor Name is required.');
    if (!GENDERS.includes(s.applicant_gender)) errors.push('Applicant Gender is required.');
    for (const [field, label] of [
      ['male_employees', 'Male employees in establishment'],
      ['female_employees', 'Female employees in establishment'],
      ['lgu_male_employees', 'Male employees residing in LGU'],
      ['lgu_female_employees', 'Female employees residing in LGU'],
    ]) {
      const n = Number(s[field] ?? 0);
      if (!Number.isInteger(n) || n < 0) errors.push(`${label} must be zero or a positive whole number.`);
    }
  }
  if (step === 2) {
    const branches = getFormBranches(form);
    if (branches.length > MAX_BRANCHES) errors.push(`Declare at most ${MAX_BRANCHES} branches.`);
    branches.forEach((branch, index) => {
      const label = branch.branch_name?.trim() || `Branch ${index + 1}`;
      if (!branch.branch_name?.trim()) errors.push(`${label}: Enter a branch name.`);
      if (!branch.address_line1?.trim()) errors.push(`${label}: Enter the street address.`);
      const barangay = barangays.find(b => b.name === branch.barangay);
      if (!barangay || !barangay.zone?.is_active) errors.push(`${label}: Select a barangay with an active zone.`);
      if (!TENANCY_TYPES.includes(branch.tenancy_type)) errors.push(`${label}: Select the property tenancy.`);
      if (branch.tenancy_type === 'Rented' && !(Number(branch.monthly_rental) > 0)) {
        errors.push(`${label}: Enter the monthly rental amount (₱).`);
      }
    });
  }
  if (step === 3) {
    for (const branch of getFormBranches(form)) {
      const activities = branch.lineOfBusinesses || [];
      const label = branch.branch_name || 'Branch';
      if (!activities.length) errors.push(`${label}: Declare at least one line of business.`);
      if (activities.length > 50) errors.push(`${label}: Declare at most 50 activities.`);
      if (activities.some(activity => isApartmentActivity(activity.name)) && !validApartmentUnits(branch.apartment_units || [])) {
        errors.push(`${label}: Enter a unique door or unit identifier for each apartment (up to ${MAX_APARTMENT_UNITS}).`);
      }
      const names = new Set();
      activities.forEach((activity, i) => {
        if (!activity.name?.trim()) errors.push(`Line of Business #${i + 1}: select a business activity.`);
        if (activity.name?.trim().toLowerCase() === 'other services') errors.push(`${label}: Replace Other Services with a defined activity.`);
        if (names.has(activity.name)) errors.push(`${label}: Declare each business activity only once.`);
        names.add(activity.name);
        if (activity.psic_code && activity.psic_code.trim().length > 20) errors.push(`Line of Business #${i + 1}: PSIC code must be at most 20 characters.`);
        if (!(Number(activity.capital_investment) > 0)) errors.push(`Line of Business #${i + 1}: Capital Investment must be greater than zero.`);
        const grossSales = Number(activity.gross_sales_prev_year || 0);
        if (!Number.isFinite(grossSales) || grossSales < 0) errors.push(`Line of Business #${i + 1}: Previous year gross sales must be zero or greater.`);
        if (metrics[activity.name] && !(Number.isInteger(Number(activity.metric_count)) && Number(activity.metric_count) > 0)) errors.push(`Line of Business #${i + 1}: ${metrics[activity.name].metric} must be a positive whole number.`);
      });
      const stalls = branch.stall_unit_numbers || [];
      if (stalls.some(value => !value.trim() || value.trim().length > 64)) errors.push('Enter each unit / stall number (up to 64 characters), or remove the blank entry.');
      if (new Set(stalls.map(s => s.trim().toLowerCase())).size !== stalls.length) errors.push('Unit / stall numbers must be unique.');
      if (stalls.length > 50) errors.push('Declare no more than 50 units / stalls.');
    }
  }
  if (step === 4) {
    if (!requirements.length) errors.push('Wait for the document requirements to load.');
    for (const requirement of requirements) {
      const files = documentFiles(form.step4.documents, requirement);
      const min = requirement.name === 'Valid Government ID' ? 2 : 1;
      const branchName = getFormBranches(form).find(branch => branch.branch_key === requirement.branch_key)?.branch_name;
      const unitLabel = requirement.unit_identifier ? `, door ${requirement.unit_identifier}` : '';
      if (files.length < min) errors.push(`Please upload ${min === 2 ? 'both sides of ' : ''}${requirement.name}${branchName ? ` for ${branchName}` : ''}${unitLabel}.`);
      if (files.length > requirement.max_files) errors.push(`${requirement.name}: maximum ${requirement.max_files} files.`);
    }
  }
  return errors;
}

const branchRentalFields = (branch) => (
  branch.tenancy_type === 'Rented'
    ? {
        monthly_rental: branch.monthly_rental !== '' && branch.monthly_rental !== null && branch.monthly_rental !== undefined
          ? Number(branch.monthly_rental)
          : null,
        lessor_name: branch.lessor_name?.trim() || null,
        lessor_address: branch.lessor_address?.trim() || null,
        lessor_contact: branch.lessor_contact?.trim() || null,
        lessor_email: branch.lessor_email?.trim() || null,
      }
    : {
        monthly_rental: null,
        lessor_name: null,
        lessor_address: null,
        lessor_contact: null,
        lessor_email: null,
      }
);

export function buildSubmissionPayload(form, requirements, applicationNo) {
  const header = {
    ...form.step1, application_no: applicationNo || undefined,
    type_id: Number(form.step1.type_id), org_type_id: Number(form.step1.org_type_id),
    applicant_gender: form.step1.applicant_gender || null,
    male_employees: Number(form.step1.male_employees || 0),
    female_employees: Number(form.step1.female_employees || 0),
    lgu_male_employees: Number(form.step1.lgu_male_employees || 0),
    lgu_female_employees: Number(form.step1.lgu_female_employees || 0),
    request_barangay_clearance: false, attestation_agreed: form.step5.attestation_agreed,
    documents: requirements.flatMap(requirement => documentFiles(form.step4.documents, requirement).map(file => ({
      requirement_id: requirement.id, branch_key: requirement.branch_key, unit_identifier: requirement.unit_identifier,
      file_path: file.file_path, file_name: file.file_name || '',
    }))),
  };
  const activities = branch => (branch.lineOfBusinesses || []).map(a => ({
    name: a.name,
    psic_code: a.psic_code?.trim() || null,
    capitalization: Number(a.capital_investment),
    gross_sales_prev_year: a.gross_sales_prev_year === '' || a.gross_sales_prev_year == null ? undefined : Number(a.gross_sales_prev_year),
    units: Number(a.units || 1),
    metric_count: a.metric_count ? Number(a.metric_count) : null,
  }));
  if (form.step2.branches?.length || requirements.some(requirement => 'branch_key' in requirement)) {
    return { ...header, branches: getFormBranches(form).map(branch => ({
      branch_key: branch.branch_key, branch_name: branch.branch_name.trim(), address_line1: branch.address_line1, barangay: branch.barangay,
      tenancy_type: branch.tenancy_type, ...branchRentalFields(branch),
      stall_unit_numbers: (branch.stall_unit_numbers || []).map(s => s.trim()), activities: activities(branch),
      apartment_units: (branch.lineOfBusinesses || []).some(activity => isApartmentActivity(activity.name))
        ? (branch.apartment_units || []).map(unit => unit.trim()) : [],
    })) };
  }
  return {
    ...header, ...form.step2, ...branchRentalFields(form.step2), city: 'Liliw', province: 'Laguna', is_renting: form.step2.tenancy_type === 'Rented',
    stall_unit_numbers: form.step3.stall_unit_numbers.map(s => s.trim()),
    apartment_units: (form.step3.lineOfBusinesses || []).some(activity => isApartmentActivity(activity.name))
      ? (form.step3.apartment_units || []).map(unit => unit.trim()) : [],
    activities: activities(form.step3),
  };
}
