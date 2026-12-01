import { STATUSES } from './constants.js';

export const formatCancellationTimestamp = (value) => new Date(value).toLocaleString('en-PH', {
  timeZone: 'Asia/Manila',
  dateStyle: 'medium',
  timeStyle: 'short',
});

/**
 * Derives cancellation and unresolved short-payment flags from an application record.
 */
export const extractCancellationState = (application) => {
  const status = application?.status || null;
  const shortPayments = [application?.application_short_payments].flat().filter(Boolean);
  const unresolvedShortPayment = shortPayments.find((payment) => !payment.resolved_at) || null;
  const resolvedShortNote = status === STATUSES.CANCELLED
    ? shortPayments
      .filter((payment) => payment.resolved_at && payment.resolution_note)
      .sort((a, b) => new Date(b.resolved_at) - new Date(a.resolved_at))[0]?.resolution_note || null
    : null;

  return {
    status,
    isCancelled: status === STATUSES.CANCELLED,
    unresolvedShortPayment,
    resolvedShortNote,
  };
};
