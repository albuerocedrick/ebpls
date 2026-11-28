import { Plus, Trash2 } from 'lucide-react';
import { MAX_APARTMENT_UNITS } from '../../utils/uafForm';

export default function ApartmentUnitsInput({ units, onChange }) {
  return (
    <fieldset className="space-y-2 rounded-md border border-zinc-200 p-3">
      <legend className="px-1 text-sm font-medium text-zinc-900">Apartment doors ({units.length})</legend>
      <p className="text-xs text-zinc-600">Enter a unique door or unit number for each apartment. You will upload a separate barangay clearance for each door.</p>
      {units.map((unit, index) => (
        <div key={index} className="flex items-center gap-2">
          <input
            aria-label={`Apartment door or unit ${index + 1}`}
            className="w-full rounded-md border border-zinc-300 bg-white px-3 py-2 text-sm"
            maxLength={64}
            value={unit}
            onChange={event => onChange(units.map((value, i) => i === index ? event.target.value : value))}
          />
          <button type="button" aria-label={`Remove apartment door ${index + 1}`} className="p-2 text-zinc-700" onClick={() => onChange(units.filter((_, i) => i !== index))}>
            <Trash2 size={15} />
          </button>
        </div>
      ))}
      <button type="button" disabled={units.length >= MAX_APARTMENT_UNITS} className="inline-flex items-center gap-2 rounded-md border border-zinc-300 px-3 py-2 text-sm disabled:opacity-50" onClick={() => onChange([...units, ''])}>
        <Plus size={15} /> Add door or unit
      </button>
    </fieldset>
  );
}
