const { supabaseAdmin } = require('../config/supabase');
const { createError } = require('../middlewares/error.middleware');

async function getPublicFeeNotice(_req, res, next) {
  try {
    res.set('Cache-Control', 'no-store');
    const { data, error } = await supabaseAdmin.from('system_settings').select('key,value')
      .in('key', ['MAYORS_FEE_AMOUNT', 'MAYORS_FEE_EFFECTIVE_DATE', 'MAYORS_FEE_NOTICE']);
    if (error) throw createError('Fee notice is temporarily unavailable.', 503);
    const settings = Object.fromEntries((data || []).map(item => [item.key, item.value]));
    const effectiveFrom = settings.MAYORS_FEE_EFFECTIVE_DATE;
    const amount = Number(settings.MAYORS_FEE_AMOUNT);
    if (!effectiveFrom || !Number.isFinite(amount) || amount <= 0) return res.json({ success: true, data: null });
    return res.json({ success: true, data: { amount, effective_from: effectiveFrom, notice: settings.MAYORS_FEE_NOTICE } });
  } catch (error) {
    next(error);
  }
}

module.exports = { getPublicFeeNotice };
