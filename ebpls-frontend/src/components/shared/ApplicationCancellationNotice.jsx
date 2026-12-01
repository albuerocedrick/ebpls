import { extractCancellationState, formatCancellationTimestamp } from '../../utils/cancellation';

const formatCurrency = (amount) => new Intl.NumberFormat('en-PH', {
  style: 'currency',
  currency: 'PHP',
}).format(Number(amount || 0));

/**
 * Renders a staff-facing banner when an application has been cancelled or has an
 * unresolved short-payment record awaiting Treasury reconciliation.
 */
const ApplicationCancellationNotice = ({ application }) => {
  const { isCancelled, unresolvedShortPayment, resolvedShortNote } = extractCancellationState(application);

  if (isCancelled) {
    return (
      <div role="alert" className="rounded-md border border-red-200 bg-red-50 p-4 text-sm text-red-800">
        <p className="font-semibold">Application cancelled</p>
        {application?.cancellation_reason && (
          <p className="mt-1">Reason: {application.cancellation_reason}</p>
        )}
        {resolvedShortNote && (
          <p className="mt-1 text-xs text-red-700">Treasury disposition: {resolvedShortNote}</p>
        )}
        {application?.cancelled_at && (
          <p className="mt-1 text-xs text-red-700">Cancelled on {formatCancellationTimestamp(application.cancelled_at)}</p>
        )}
      </div>
    );
  }

  if (unresolvedShortPayment) {
    return (
      <div role="alert" className="rounded-md border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900">
        <p className="font-semibold">
          {unresolvedShortPayment.requested_at
            ? 'Short-payment cancellation requested'
            : 'Confirmed short payment on file'}
        </p>
        <p className="mt-1">
          Amount received:{' '}
          <span className="font-mono font-semibold">{formatCurrency(unresolvedShortPayment.amount_received)}</span>.{' '}
          {unresolvedShortPayment.requested_at
            ? `Applicant requested cancellation${unresolvedShortPayment.requested_reason ? ` (${unresolvedShortPayment.requested_reason})` : ''}. Reconcile disposition in Online Payment Verification before proceeding.`
            : 'Reconcile the short payment before finalizing or collecting OTC payment.'}
        </p>
      </div>
    );
  }

  return null;
};

export default ApplicationCancellationNotice;
