const { supabaseAdmin } = require('../config/supabase');
const env = require('../config/env');
const { EMAIL_TRIGGERS } = require('../utils/constants');
const { dispatchEmail, permitExpiryTemplate } = require('./email.service');

const eventsByTier = {
  30: EMAIL_TRIGGERS.PERMIT_EXPIRY_WARNING_30,
  15: EMAIL_TRIGGERS.PERMIT_EXPIRY_WARNING_15,
  7: EMAIL_TRIGGERS.PERMIT_EXPIRY_WARNING_7,
  0: EMAIL_TRIGGERS.PERMIT_EXPIRED_UNRENEWED,
};
const expiryDateFormat = new Intl.DateTimeFormat('en-PH', { dateStyle: 'long', timeZone: 'Asia/Manila' });

async function scanAndDispatchExpiryAlerts(simulatedNow = null) {
  const refDate = new Date(simulatedNow ?? Date.now()).toISOString();
  const dryRun = simulatedNow !== null;
  const { data, error } = await supabaseAdmin.rpc('get_expiring_permits', { p_reference_date: refDate });
  if (error) throw new Error(`Failed to query expiring permits: ${error.message}`);

  const results = {
    reference_date: refDate,
    dry_run: dryRun,
    total_evaluated: data?.length ?? 0,
    tier_60: 0,
    tier_30: 0,
    tier_15: 0,
    tier_7: 0,
    tier_0: 0,
    failed: 0,
    details: [],
  };
  for (const item of data || []) {
    const { permit_no, business_id, business_name, expires_at, days_remaining, warning_tier, taxpayer_name } = item;
    const triggerEvent = eventsByTier[warning_tier];
    if (!triggerEvent) continue;

    if (!dryRun) {
      const actionPath = `/applicant/renew/${business_id}`;
      const payload = {
        name: taxpayer_name,
        businessName: business_name,
        permitNo: permit_no,
        expiryDate: expiryDateFormat.format(new Date(expires_at)),
        daysRemaining: days_remaining,
        actionUrl: new URL(actionPath, env.FRONTEND_URL).href,
      };
      const { title, message, subject } = permitExpiryTemplate(payload, warning_tier);
      const { data: alert, error: queueError } = await supabaseAdmin.rpc('queue_permit_expiry_alert', {
        p_permit_no: permit_no, p_reference_date: refDate, p_tier: warning_tier,
        p_title: title, p_message: message, p_action_url: actionPath, p_subject: subject, p_payload: payload,
      });
      if (queueError) {
        results.failed += 1;
        console.error('[expiry-monitor] Failed to queue an expiry alert:', queueError.message);
        continue;
      }
      if (!alert) continue;
      if (alert.email_id) dispatchEmail({ triggerEvent, recipientEmail: alert.recipient_email, payload, queuedId: alert.email_id });
    }
    results[`tier_${warning_tier}`] += 1;
    results.details.push({ permit_no, business_name, warning_tier, days_remaining });
  }
  return results;
}

let cronIntervalId = null;
function startDailyExpiryCron() {
  if (cronIntervalId) return;
  const run = () => scanAndDispatchExpiryAlerts().catch(error => {
    console.error('[expiry-monitor] Scheduled scan failed:', error.message);
  });
  cronIntervalId = setInterval(run, 24 * 60 * 60 * 1000);
  run();
}

function stopDailyExpiryCron() {
  clearInterval(cronIntervalId);
  cronIntervalId = null;
}

module.exports = { scanAndDispatchExpiryAlerts, startDailyExpiryCron, stopDailyExpiryCron };
