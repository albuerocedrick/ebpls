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
  return (partial ? schema.partial() : schema).parse(body);
}

module.exports = { parseAssessmentConfig };
