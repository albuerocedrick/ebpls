const { z } = require('zod');

const rate = z.number().min(0).max(1);
const schemas = {
  business_tax_schedules: z.object({
    effective_from: z.iso.date(),
    renewal_rate: rate,
    new_business_basis: z.enum(['Capital', 'Gross_Sales', 'Exempt']),
    new_business_rate: rate,
    is_active: z.boolean().optional(),
  }).strict(),
  barangay_door_rates: z.object({
    barangay_id: z.number().int().positive(),
    effective_from: z.iso.date(),
    rate_per_door: z.number().min(0).max(9999999999.99),
    collect_with_permit: z.boolean().optional(),
    is_active: z.boolean().optional(),
  }).strict(),
};

function parseAssessmentConfig(table, body, partial = false) {
  const schema = schemas[table];
  if (!schema) return body;
  const parsed = (partial ? schema.partial() : schema).parse(body);
  if (table === 'business_tax_schedules' && parsed.new_business_basis === 'Exempt'
    && parsed.new_business_rate !== undefined && parsed.new_business_rate !== 0) {
    throw new z.ZodError([{
      code: 'custom',
      path: ['new_business_rate'],
      message: 'Exempt new businesses must use a rate of zero.',
    }]);
  }
  return parsed;
}

module.exports = { parseAssessmentConfig };
