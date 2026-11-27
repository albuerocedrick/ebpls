import { ChevronDown } from 'lucide-react';
import { formatDate, formatPHP } from '../../utils/formatters';

const pesos = value => value == null || value === '' ? null : formatPHP(value);

function SummaryGroup({ title, fields }) {
  return (
    <section>
      <h4 className="mb-2 text-xs font-semibold text-zinc-900">{title}</h4>
      <dl className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-xs">
        {fields.map(([label, value]) => (
          <div key={label} className="contents">
            <dt className="text-zinc-600">{label}</dt>
            <dd className="break-words font-medium text-zinc-900">{value == null || value === '' ? '—' : value}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

export default function BusinessSummaryDetails({ application, business, branches }) {
  const owner = business?.taxpayers;
  const ownerName = [owner?.first_name, owner?.middle_name, owner?.last_name, owner?.suffix].filter(Boolean).join(' ');
  const activities = application.activities || [];
  const locations = [
    { ...business, branch_name: 'Main branch' },
    ...branches.filter(branch => !branch.is_main),
  ].filter(branch => branch.tenancy_type === 'Rented');

  return (
    <details className="group border-t border-zinc-200 pt-2">
      <summary className="flex w-fit cursor-pointer list-none items-center gap-1.5 rounded text-xs font-semibold text-zinc-900 focus-visible:outline-2 focus-visible:outline-offset-4 [&::-webkit-details-marker]:hidden">
        <span className="group-open:hidden">Show more</span>
        <span className="hidden group-open:inline">Show less</span>
        <ChevronDown size={14} aria-hidden="true" className="transition-transform group-open:rotate-180 motion-reduce:transition-none" />
      </summary>
      <div className="mt-4 space-y-4">
        <div className="grid gap-4 xl:grid-cols-2">
          <SummaryGroup title="Application" fields={[
            ['Application number', application.application_no],
            ['Application type', application.application_types?.name],
            ['Status', application.status],
            ['Submitted', application.submitted_at && formatDate(application.submitted_at, { dateStyle: 'medium', timeZone: 'Asia/Manila' })],
            ['Organization type', business?.organization_types?.name],
            ['DTI / SEC / CDA registration', business?.dti_sec_cda_reg_no],
            ['Franchise', business?.is_franchise ? business.franchisor_name || 'Yes' : 'No'],
          ]} />
          <SummaryGroup title="Owner and employees" fields={[
            ['Owner name', ownerName],
            ['Email', owner?.users?.email],
            ['Contact number', owner?.contact_no],
            ['TIN', owner?.tin_no],
            ['Applicant gender', business?.applicant_gender],
            ['Male employees', business?.male_employees],
            ['Female employees', business?.female_employees],
            ['Male employees residing in Liliw', business?.lgu_male_employees],
            ['Female employees residing in Liliw', business?.lgu_female_employees],
          ]} />
        </div>
        {locations.map(branch => (
          <SummaryGroup key={branch.branch_id || 'main'} title={`Rental details · ${branch.branch_name}`} fields={[
            ['Monthly rental', pesos(branch.monthly_rental)],
            ['Lessor name', branch.lessor_name],
            ['Lessor address', branch.lessor_address],
            ['Lessor contact', branch.lessor_contact],
            ['Lessor email', branch.lessor_email],
          ]} />
        ))}
        <section>
          <h4 className="mb-2 text-xs font-semibold text-zinc-900">Lines of business</h4>
          {activities.length ? (
            <div className="overflow-x-auto rounded-md border border-zinc-200">
              <table className="w-full text-left text-xs">
                <thead className="bg-zinc-50 text-zinc-700">
                  <tr>{['Activity', 'Branch', 'PSIC', 'Capitalization', 'Prior-year gross sales'].map(label => (
                    <th key={label} scope="col" className="px-2 py-1.5 font-semibold">{label}</th>
                  ))}</tr>
                </thead>
                <tbody className="divide-y divide-zinc-200">
                  {activities.map((activity, index) => (
                    <tr key={`${activity.branch?.branch_id || 'main'}-${activity.activity_id || index}`}>
                      <td className="px-2 py-1.5">{activity.name}</td>
                      <td className="px-2 py-1.5">{activity.branch?.branch_name || 'Main branch'}</td>
                      <td className="px-2 py-1.5 font-mono">{activity.psic_code || '—'}</td>
                      <td className="whitespace-nowrap px-2 py-1.5">{pesos(activity.capitalization) || '—'}</td>
                      <td className="whitespace-nowrap px-2 py-1.5">{pesos(activity.gross_sales_prev_year) || '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : <p className="text-xs text-zinc-600">No activities declared.</p>}
        </section>
      </div>
    </details>
  );
}
