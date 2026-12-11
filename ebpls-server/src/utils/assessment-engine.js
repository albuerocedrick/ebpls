const { createError } = require('../middlewares/error.middleware');
const money = value => Math.round((value + value * 1e-12) * 100) / 100;
const normalized = value => String(value || '').trim().toLowerCase();
const APARTMENT_CLEARANCE_FEE = 'Barangay Clearance (Apartment Doors)';

function number(value, label, minimum = 0) {
  const result = Number(value);
  if (value === null || value === undefined || !Number.isFinite(result) || result < minimum) throw createError(`Invalid ${label} configuration.`, 422);
  return result;
}

function scheduleFee(activity, items, rules) {
  const name = normalized(activity.name);
  let matches = items.filter(item => normalized(item.activity_match) === name);
  if (!matches.length) matches = items.filter(item => item.activity_match && normalized(item.activity_match).includes(name));
  if (!matches.length) {
    const fallback = rules.find(rule => rule.rule_code === 'DEFAULT_FEE');
    if (!fallback) throw createError('Configure the Revenue Code default permit fee.', 422);
    return { amount: number(fallback.value, 'default permit fee'), explanation: `${activity.name}: Revenue Code DEFAULT_FEE` };
  }
  const tiered = matches.some(item => item.tier_min !== null || item.tier_max !== null || item.tier_unit);
  let selected;
  if (tiered) {
    const count = number(activity.metric_count, `${activity.name} metric count`, 1);
    if (!Number.isInteger(count)) throw createError(`${activity.name} requires a whole-number metric count.`, 422);
    selected = matches.find(item => (item.tier_min === null || count >= Number(item.tier_min)) && (item.tier_max === null || count <= Number(item.tier_max)));
    if (!selected) throw createError(`No configured fee tier matches ${activity.name} (${count}).`, 422);
  } else selected = matches[0];
  return { amount: selected.is_exempt ? 0 : number(selected.amount, 'scheduled fee'), explanation: `${activity.name}: ${selected.business_type}${selected.tier_label ? ` / ${selected.tier_label}` : ''}` };
}

function calculateBusinessTax(source, schedule, totalGrossSales, totalCapital) {
  const renewal = Number(source.application.type_id) === 2;
  const basisType = renewal ? 'Gross_Sales' : schedule.new_business_basis;
  if (basisType === 'Exempt') return { amount: 0, computation: 'New business is exempt under the configured Business Tax schedule' };
  if (basisType === 'Gross_Sales' && source.activities.some(activity => activity.gross_sales_declared === false)) {
    throw createError('Each line of business requires a gross sales declaration. Enter zero where there were no sales.', 422);
  }
  const basis = basisType === 'Capital' ? totalCapital : totalGrossSales;
  const rate = number(renewal ? schedule.renewal_rate : schedule.new_business_rate, 'Business Tax rate');
  const percentage = (rate * 100).toLocaleString('en-PH', { maximumFractionDigits: 4 });
  return {
    amount: money(basis * rate),
    computation: `PHP ${basis.toFixed(2)} ${basisType === 'Capital' ? 'capital' : 'preceding-year gross sales'} × ${percentage}%`,
  };
}

function calculateApartmentClearances(clearances) {
  return clearances.map(({ rate, ...branch }) => {
    if (!rate) return { ...branch, rate_per_door: null, subtotal: null, collect_with_permit: false };
    const ratePerDoor = number(rate.rate_per_door, 'barangay door rate');
    return { ...branch, rate_per_door: ratePerDoor, subtotal: money(branch.door_count * ratePerDoor),
      collect_with_permit: rate.collect_with_permit, effective_from: rate.effective_from };
  });
}

/** Pure calculation; all inputs come from one database snapshot. */
function computeAssessment(source) {
  if (!source?.application) throw createError('Application not found.', 404);
  const zone = source.zone;
  if (!zone || !zone.is_active || !source.barangay_active) throw createError('Assign the business to an active barangay and location zone before approval.', 422);
  const multiplier = number(zone.fee_multiplier, 'zone multiplier', 0.0001);
  const capitalFloor = number(zone.min_capital_floor, 'zone capital floor');
  if (!source.activities?.length) throw createError('Declare at least one business activity before assessment.', 422);
  const totalCapital = money(source.activities.reduce((sum, a) => sum + number(a.capitalization, 'declared capital'), 0));
  const totalGrossSales = money(source.activities.reduce((sum, a) => sum + number(a.gross_sales_prev_year, 'declared gross sales'), 0));
  const warnings = [];
  const branches = new Map((source.branches || []).map(branch => [branch.branch_id, branch]));
  const branchTotals = new Map();
  for (const activity of source.activities) {
    if (!activity.branch_id) continue;
    const branch = branches.get(activity.branch_id);
    if (!branch?.is_active || !branch.barangay_active || !branch.zone?.is_active) {
      throw createError('Assign every branch to an active barangay and location zone before approval.', 422);
    }
    branchTotals.set(activity.branch_id, (branchTotals.get(activity.branch_id) || 0) + Number(activity.capitalization));
  }
  const branchContext = [...branches.values()].map(branch => {
    const declaredCapital = money(branchTotals.get(branch.branch_id) || 0);
    const floor = number(branch.zone.min_capital_floor, 'branch capital floor');
    if (declaredCapital < floor) warnings.push(`${branch.name}: Declared capital is below the recommended floor of PHP ${floor.toFixed(2)}.`);
    return { ...branch, total_capital: declaredCapital, capital_below_floor: declaredCapital < floor };
  });
  const belowFloor = branchContext.length ? branchContext.some(branch => branch.capital_below_floor) : totalCapital < capitalFloor;
  if (!branchContext.length && belowFloor) warnings.push(`Declared capital is below the zone's recommended floor of PHP ${capitalFloor.toFixed(2)}. The declaration has not been changed.`);
  const feeTypes = source.fee_types || [];
  if (!feeTypes.length) throw createError('Configure active fee types before assessment.', 422);
  const items = new Map();
  const visiting = new Set();
  function calculate(fee) {
    if (items.has(fee.id)) return items.get(fee.id);
    if (visiting.has(fee.id)) throw createError('Circular percentage fee dependencies. Update the fee configuration.', 422);
    visiting.add(fee.id);
    let base, amount, computation;
    const isTax = fee.name === 'Business Tax';
    if (isTax && source.business_tax_schedule && [1, 2].includes(Number(source.application.type_id))) {
      ({ amount, computation } = calculateBusinessTax(source, source.business_tax_schedule, totalGrossSales, totalCapital));
      base = amount;
    } else if (fee.computation_basis === 'Percentage') {
      const reference = feeTypes.find(item => item.id === fee.percentage_of_id);
      if (!reference) throw createError(`Configure the reference fee for ${fee.name}.`, 422);
      const referenceItem = calculate(reference);
      const rate = number(fee.percentage_value, `${fee.name} rate`);
      base = amount = money(referenceItem.amount * rate);
      computation = `${rate * 100}% of ${reference.name}; no second zone multiplier`;
    } else if (fee.name === "Mayor's Permit Fee") {
      const scheduled = source.activities.map(activity => {
        const item = scheduleFee(activity, source.fee_schedule || [], source.rules || []);
        const branch = branches.get(activity.branch_id);
        return { ...item, branch, multiplier: branch ? number(branch.zone.fee_multiplier, 'branch zone multiplier', 0.0001) : multiplier };
      });
      if (source.mayors_fee_override !== null && source.mayors_fee_override !== undefined) {
        base = number(source.mayors_fee_override, "Mayor's Permit Fee", 0);
        amount = money(scheduled.reduce((sum, item) => sum + base * item.multiplier, 0));
        computation = `Scheduled Mayor's Permit Fee: PHP ${base.toFixed(2)} per line of business × applicable zone multiplier`;
      } else {
        base = money(scheduled.reduce((sum, item) => sum + item.amount, 0));
        amount = money(scheduled.reduce((sum, item) => sum + item.amount * item.multiplier, 0));
        computation = scheduled.map(item => `${item.branch ? `${item.branch.name}: ` : ''}${item.explanation}, PHP ${item.amount.toFixed(2)} × ${item.multiplier}`).join('; ');
      }
    } else if (fee.computation_basis === 'Fixed') {
      base = number(fee.fixed_amount, `${fee.name} fixed amount`);
      amount = money(base * (isTax ? 1 : multiplier));
      computation = isTax ? 'Configured fixed business tax' : `Configured PHP ${base.toFixed(2)} × ${branchContext.length ? 'main branch ' : ''}zone ${multiplier}`;
    } else if (fee.computation_basis === 'Gross_Sales') {
      const basis = totalGrossSales > 0 ? totalGrossSales : totalCapital;
      const rate = fee.percentage_value == null ? 0.02 : number(fee.percentage_value, `${fee.name} rate`);
      if (fee.percentage_value == null) warnings.push(`${fee.name} uses the existing 2% fallback; confirm the rate against the approved Revenue Code.`);
      base = money(basis * rate);
      amount = money(base * (isTax ? 1 : multiplier));
      const percentage = (rate * 100).toLocaleString('en-PH', { maximumFractionDigits: 4 });
      computation = `PHP ${basis.toFixed(2)} ${totalGrossSales > 0 ? 'gross sales' : 'capital'} × ${percentage}%${isTax ? '; no zone multiplier on business tax' : ` × zone ${multiplier}`}`;
    } else throw createError(`Unsupported computation basis for ${fee.name}.`, 422);
    visiting.delete(fee.id);
    const item = { fee_type_id: fee.id, name: fee.name, amount: money(amount), base_amount: money(amount), unzoned_amount: money(base), is_business_tax: isTax, computation };
    items.set(fee.id, item);
    return item;
  }
  const lineItems = feeTypes.map(calculate);
  const apartmentClearances = calculateApartmentClearances(source.apartment_clearances || []);
  const billedClearances = apartmentClearances.filter(clearance => clearance.collect_with_permit);
  if (billedClearances.length) {
    if (!source.apartment_clearance_fee_type_id) throw createError('Configure the apartment clearance fee category.', 422);
    const amount = money(billedClearances.reduce((sum, clearance) => sum + clearance.subtotal, 0));
    lineItems.push({
      fee_type_id: source.apartment_clearance_fee_type_id,
      name: APARTMENT_CLEARANCE_FEE,
      amount, base_amount: amount, unzoned_amount: amount, is_business_tax: false,
      computation: billedClearances.map(clearance => `${clearance.branch_name}: ${clearance.door_count} door(s) × PHP ${clearance.rate_per_door.toFixed(2)}`).join(' + '),
    });
  }
  return { lineItems, totalAmount: money(lineItems.reduce((sum, item) => sum + item.amount, 0)),
    context: { zone, branches: branchContext, total_capital: totalCapital, total_gross_sales: totalGrossSales,
      capital_below_floor: belowFloor, warnings, version: 4, business_tax_schedule: source.business_tax_schedule || null,
      apartment_clearances: apartmentClearances }, source };
}

module.exports = { computeAssessment, money };
