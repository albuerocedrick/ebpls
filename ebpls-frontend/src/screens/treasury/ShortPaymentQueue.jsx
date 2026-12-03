import PaginatedList from '../../components/shared/PaginatedList';
import { useEffect, useState } from 'react';
import Button from '../../components/ui/Button';
import apiClient from '../../utils/apiClient';

const endpoint = '/api/treasury/payments/short-payments';
const currency = amount => Number(amount).toLocaleString('en-PH', { style: 'currency', currency: 'PHP' });

export default function ShortPaymentQueue({ refreshKey }) {
  const [rows, setRows] = useState(null);
  const [selected, setSelected] = useState(null);
  const [note, setNote] = useState('');
  const [saving, setSaving] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    let timer;
    async function refresh() {
      try {
        const response = await apiClient.get(endpoint, { signal: controller.signal });
        if (!controller.signal.aborted) {
          setRows(response.data);
          setLoadError('');
        }
      } catch (failure) {
        if (!controller.signal.aborted) setLoadError(failure.message);
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(refresh, 15000);
      }
    }
    refresh();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [refreshKey, revision]);

  async function resolve(event) {
    event.preventDefault();
    if (saving || !selected) return;
    setSaving(true);
    setError('');
    setNotice('');
    try {
      await apiClient.put(`${endpoint}/${encodeURIComponent(selected.application_no)}/resolve`, {
        transaction_id: selected.transaction_id,
        proof_revision: selected.proof_revision,
        cancel: Boolean(selected.requested_at),
        note: note.trim(),
      });
      setNotice(selected.requested_at ? 'Payment reconciled and application cancelled.' : 'Payment reconciled and application reopened for payment.');
      setRows(items => items?.filter(item => item.application_no !== selected.application_no));
      setSelected(null);
    } catch (failure) {
      setError(failure.message);
      setSelected(null);
    } finally {
      setSaving(false);
      setRevision(value => value + 1);
    }
  }

  return <section className="space-y-3 rounded-lg border border-zinc-200 bg-white p-4" aria-labelledby="short-payments-heading">
    <h2 id="short-payments-heading" className="font-semibold text-zinc-900">Short payments and cancellation requests</h2>
    {loadError && <p role="alert" className="text-sm text-red-700">{loadError}</p>}
    {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
    {notice && <p role="status" className="text-sm text-zinc-700">{notice}</p>}
    {rows === null && !loadError && <p className="text-sm text-zinc-600">Loading short payments…</p>}
    {rows?.length === 0 && <p className="text-sm text-zinc-600">No payments awaiting reconciliation.</p>}
    {<PaginatedList items={rows}>{pageRows => pageRows.map(item => <div key={item.application_no} className="space-y-2 border-t border-zinc-200 pt-3 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div><strong>{item.business_name || 'Business'}</strong> <span className="text-zinc-600">{item.application_no}</span>
          <p className="text-zinc-600">Received {currency(item.amount_received)} of {currency(item.amount_due)}</p>
          {item.requested_at && <p className="text-zinc-700">Cancellation requested · {item.requested_reason}</p>}
        </div>
        <Button variant="secondary" disabled={saving} onClick={() => { setSelected(item); setNote(''); setError(''); }}>{item.requested_at ? 'Review cancellation' : 'Reconcile payment'}</Button>
      </div>
      {selected?.application_no === item.application_no && <form onSubmit={resolve} className="space-y-2 rounded-md bg-zinc-50 p-3">
        <p>Complete the refund or other authorized disposition in Treasury before saving. Record how the funds were handled.</p>
        <label className="block font-medium">Reconciliation note
          <textarea required minLength={3} maxLength={500} rows={2} value={note} onChange={event => setNote(event.target.value)} className="mt-1 block w-full rounded-md border border-zinc-300 p-2" />
        </label>
        <div className="flex flex-wrap gap-2">
          <Button type="submit" isLoading={saving} disabled={Boolean(loadError) || note.trim().length < 3}>{selected.requested_at ? 'Reconcile and cancel application' : 'Reconcile and reopen for payment'}</Button>
          <Button type="button" variant="secondary" disabled={saving} onClick={() => setSelected(null)}>Back</Button>
        </div>
      </form>}
    </div>)}</PaginatedList>}
  </section>;
}
