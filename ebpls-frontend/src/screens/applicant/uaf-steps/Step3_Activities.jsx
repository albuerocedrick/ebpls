import { useEffect, useState } from 'react';
import { Plus, Search, Trash2 } from 'lucide-react';
import apiClient from '../../../utils/apiClient';
import { API_ENDPOINTS } from '../../../utils/constants';
import useApplicationStore from '../../../store/applicationStore';
import { getFormBranches, isApartmentActivity } from '../../../utils/uafForm';
import ApartmentUnitsInput from '../../../components/applicant/ApartmentUnitsInput';

const control = 'mt-1 block w-full rounded-md border border-zinc-300 bg-white px-3 py-2 text-sm';
const emptyActivity = () => ({ name: '', psic_code: '', capital_investment: '', gross_sales_prev_year: '', units: 1, metric_count: '' });

export default function Step3_Activities() {
  const form = useApplicationStore(state => state.formData);
  const update = useApplicationStore(state => state.setFormField);
  const barangays = useApplicationStore(state => state.barangays);
  const metrics = useApplicationStore(state => state.activityMetrics);
  const setMetrics = useApplicationStore(state => state.setActivityMetrics);
  const [catalog, setCatalog] = useState([]);
  const [psicFilter, setPsicFilter] = useState('');
  const [error, setError] = useState('');
  const branches = getFormBranches(form);

  useEffect(() => {
    let cancelled = false;
    apiClient.get(API_ENDPOINTS.APPLICATIONS_LOOKUPS).then(response => {
      if (!cancelled) {
        const items = response.data?.business_activity_catalog?.length
          ? response.data.business_activity_catalog
          : (response.data?.business_activities || []).map(name => ({ name, psic_code: null }));
        setCatalog(items.filter(item => item.name?.trim().toLowerCase() !== 'other services'));
        setMetrics(response.data?.business_activity_metrics || {});
      }
    }).catch(() => {
      if (!cancelled) setError('Unable to load the business activity catalog. Reload the form to try again.');
    });
    return () => { cancelled = true; };
  }, [setMetrics]);

  function changeBranch(key, patch) {
    update('step2', 'branches', branches.map(branch => branch.branch_key === key ? { ...branch, ...patch } : branch));
  }

  const normalizedFilter = psicFilter.trim().toLowerCase();
  const filteredCatalog = normalizedFilter
    ? catalog.filter(item =>
      item.name.toLowerCase().includes(normalizedFilter)
      || (item.psic_code || '').toLowerCase().includes(normalizedFilter)
    )
    : catalog;

  return <div className="space-y-4">
    {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
    {catalog.length > 0 && (
      <div className="relative">
        <Search size={15} className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-zinc-400" />
        <input
          type="text"
          value={psicFilter}
          onChange={e => setPsicFilter(e.target.value)}
          placeholder="Filter business activities by line name or PSIC code (e.g., 4711)…"
          className="w-full rounded-md border border-zinc-300 bg-white py-2 pr-3 pl-9 text-sm text-zinc-900 placeholder:text-zinc-400 focus:border-zinc-900 focus:outline-none"
        />
      </div>
    )}
    {branches.map(branch => {
      const { branch_key, branch_name } = branch;
      const activities = branch.lineOfBusinesses?.length ? branch.lineOfBusinesses : [emptyActivity()];
      const stalls = branch.stall_unit_numbers || [];
      const zone = barangays.find(b => b.name === branch.barangay)?.zone;
      return <fieldset key={branch_key} className="space-y-4 rounded-lg border border-zinc-200 p-4">
        <legend className="px-2 text-sm font-semibold">{branch_name || 'Branch'}</legend>
        {zone && <p className="text-sm text-zinc-600">{branch.barangay} · {zone.name} · Recommended minimum capital ₱{Number(zone.min_capital_floor).toLocaleString('en-PH')}</p>}
        {activities.map((activity, index) => {
          const change = patch => changeBranch(branch_key, { lineOfBusinesses: activities.map((item, i) => i === index ? { ...item, ...patch } : item) });
          const metric = metrics[activity.name];
          const selectedCatalog = catalog.find(item => item.name === activity.name);
          const options = selectedCatalog && !filteredCatalog.some(item => item.name === selectedCatalog.name)
            ? [selectedCatalog, ...filteredCatalog]
            : filteredCatalog;
          return <div key={index} className="grid gap-3 rounded-md bg-zinc-50 p-3 sm:grid-cols-2">
            <label className="text-sm">Business activity {index + 1}
              <select
                className={control}
                value={activity.name}
                disabled={!catalog.length}
                onChange={e => {
                  const chosen = catalog.find(item => item.name === e.target.value);
                  change({ name: e.target.value, psic_code: chosen?.psic_code || '', metric_count: '' });
                }}
              >
                <option value="">Select a business activity</option>
                {activity.name && !selectedCatalog && <option value={activity.name} disabled>{activity.name} (select a replacement)</option>}
                {options.map(item => (
                  <option key={item.name} value={item.name}>
                    {item.psic_code ? `[${item.psic_code}] ${item.name}` : item.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="text-sm">PSIC code (auto-filled, optional sub-code)
              <input
                type="text"
                maxLength={20}
                placeholder={selectedCatalog?.psic_code || 'e.g., 4711'}
                className={`${control} font-mono`}
                value={activity.psic_code ?? selectedCatalog?.psic_code ?? ''}
                onChange={e => change({ psic_code: e.target.value })}
              />
            </label>
            <label className="text-sm">Capital investment (₱)
              <input type="number" min="0.01" step="0.01" className={control} value={activity.capital_investment ?? ''} onChange={e => change({ capital_investment: e.target.value })} />
            </label>
            <label className="text-sm">Previous year gross sales (₱)
              <input type="number" min="0" step="0.01" className={control} value={activity.gross_sales_prev_year ?? ''} onChange={e => change({ gross_sales_prev_year: e.target.value })} />
            </label>
            <label className="text-sm">Units
              <input type="number" min="1" step="1" className={control} value={activity.units ?? 1} onChange={e => change({ units: e.target.value })} />
            </label>
            {metric && <label className="text-sm">{metric.metric}
              <input type="number" step="1" min={metric.min} className={control} value={activity.metric_count ?? ''} onChange={e => change({ metric_count: e.target.value })} />
            </label>}
            {activities.length > 1 && <button type="button" className="inline-flex items-center gap-1 text-sm text-red-700" onClick={() => changeBranch(branch_key, { lineOfBusinesses: activities.filter((_, i) => i !== index) })}>
              <Trash2 size={14} /> Remove activity {index + 1}
            </button>}
          </div>;
        })}
        <button type="button" disabled={activities.length >= 50} className="inline-flex items-center gap-2 rounded-md border border-zinc-300 px-3 py-2 text-sm disabled:opacity-50" onClick={() => changeBranch(branch_key, { lineOfBusinesses: [...activities, emptyActivity()] })}>
          <Plus size={15} /> Add line of business
        </button>
        {activities.some(activity => isApartmentActivity(activity.name)) && (
          <ApartmentUnitsInput units={branch.apartment_units || []} onChange={apartment_units => changeBranch(branch_key, { apartment_units })} />
        )}
        <div className="space-y-2 border-t border-zinc-200 pt-3">
          <p className="text-sm font-medium">Covered units / stalls</p>
          {stalls.map((stall, index) => <div key={index} className="flex items-center gap-2">
            <input aria-label={`Unit / stall number ${index + 1}`} className={control} maxLength={64} value={stall} onChange={e => changeBranch(branch_key, { stall_unit_numbers: stalls.map((value, i) => i === index ? e.target.value : value) })} />
            <button type="button" aria-label={`Remove unit / stall ${index + 1}`} className="p-2" onClick={() => changeBranch(branch_key, { stall_unit_numbers: stalls.filter((_, i) => i !== index) })}><Trash2 size={15} /></button>
          </div>)}
          <button type="button" disabled={stalls.length >= 50} className="inline-flex items-center gap-2 rounded-md border border-zinc-300 px-3 py-2 text-sm disabled:opacity-50" onClick={() => changeBranch(branch_key, { stall_unit_numbers: [...stalls, ''] })}>
            <Plus size={15} /> Add unit / stall number
          </button>
        </div>
      </fieldset>;
    })}
  </div>;
}
