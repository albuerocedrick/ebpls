import { useState } from 'react';
import Button from '../ui/Button';
import apiClient from '../../utils/apiClient';
import { formatCancellationTimestamp } from '../../utils/cancellation';

const formatAmount = amount => Number(amount).toLocaleString('en-PH', { style: 'currency', currency: 'PHP' });

export default function ApplicationCancellation({ applicationNo, details, amountDue, onChange }) {
  const [showForm, setShowForm] = useState(false);
  const [reason, setReason] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const hasShortPayment = details?.amount_received != null;
  const action = details?.action;
  const isRequest = action === 'request';

  async function submit(event) {
    event.preventDefault();
    if (saving || !action) return;
    setSaving(true);
    setError('');
    try {
      await apiClient.post(`/api/applications/${encodeURIComponent(applicationNo)}/cancel`, { reason: reason.trim(), action });
      setShowForm(false);
      setReason('');
      onChange();
    } catch (failure) {
      setError(failure.message);
      onChange();
    } finally { setSaving(false); }
  }

  if (details?.cancelled_at) return <section className="space-y-2 rounded-lg border border-zinc-200 bg-white p-5">
    <div className="flex flex-wrap items-baseline justify-between gap-2">
      <h2 className="font-semibold text-zinc-900">Application cancelled</h2>
      <span className="text-xs text-zinc-500">{formatCancellationTimestamp(details.cancelled_at)}</span>
    </div>
    <p className="text-sm text-zinc-600">{details.reason}</p>
    {details.resolution_note && (
      <p className="text-xs text-zinc-500">Treasury disposition: {details.resolution_note}</p>
    )}
  </section>;
  if (!action && !hasShortPayment && !error) return null;

  return <section className="space-y-3 rounded-lg border border-zinc-200 bg-white p-5" aria-label="Application cancellation">
    {hasShortPayment && <div className="space-y-1" role="status">
      <h2 className="font-semibold">{details.requested_at ? 'Cancellation requested' : 'Treasury confirmed a short payment'}</h2>
      <p className="text-sm text-zinc-600">Received {formatAmount(details.amount_received)} · Remaining balance {formatAmount(Math.max(0, amountDue - Number(details.amount_received)))}</p>
      <p className="text-sm text-zinc-600">{details.requested_at ? 'Treasury will reconcile your payment and update your application.' : 'Contact Municipal Treasury to resolve the short payment, or request cancellation below.'}</p>
    </div>}
    {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
    {action && (showForm ? <form onSubmit={submit} className="space-y-3">
      <p className="text-sm text-zinc-700">{isRequest ? 'Treasury will review the money received before cancelling your application.' : 'Confirm that you want to close this application.'}</p>
      <label className="block text-sm font-medium">Reason for cancellation
        <textarea autoFocus required minLength={3} maxLength={500} rows={3} value={reason} onChange={event => setReason(event.target.value)} className="mt-1 block w-full rounded-md border border-zinc-300 p-2" />
      </label>
      <div className="flex flex-wrap gap-2">
        <Button type="submit" variant={isRequest ? 'primary' : 'danger'} isLoading={saving} disabled={reason.trim().length < 3}>{isRequest ? 'Send request to Treasury' : 'Confirm cancellation'}</Button>
        <Button type="button" variant="secondary" disabled={saving} onClick={() => { setShowForm(false); setError(''); }}>Keep application</Button>
      </div>
    </form> : <Button type="button" variant="outline" onClick={() => setShowForm(true)}>{isRequest ? 'Request cancellation' : 'Cancel application'}</Button>)}
  </section>;
}
