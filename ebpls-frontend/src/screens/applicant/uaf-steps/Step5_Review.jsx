import useApplicationStore from '../../../store/applicationStore';
import { documentFiles, getFormBranches, requirementKey } from '../../../utils/uafForm';
import DocumentPreviewButton from '../../../components/shared/DocumentPreviewButton';
import apiClient from '../../../utils/apiClient';
import { API_ENDPOINTS } from '../../../utils/constants';

const applicationTypes = { 1: 'New', 2: 'Renewal', 3: 'Additional Line of Business' };
const currency = value => Number(value || 0).toLocaleString('en-PH', { style: 'currency', currency: 'PHP' });

async function getPreviewUrl(file) {
  if (file.url?.startsWith('blob:')) return file.url;
  const result = await apiClient.post(API_ENDPOINTS.DOCUMENTS_APPLICATION_PREVIEW, { filePath: file.file_path });
  return result.data.url;
}

export default function Step5_Review({ requirements, loading, onEditDocuments }) {
  const form = useApplicationStore(state => state.formData);
  const update = useApplicationStore(state => state.setFormField);
  const branches = getFormBranches(form);
  const totalEmployees = Number(form.step1.male_employees || 0) + Number(form.step1.female_employees || 0);
  const totalLguEmployees = Number(form.step1.lgu_male_employees || 0) + Number(form.step1.lgu_female_employees || 0);
  return <div className="space-y-4">
    <section className="space-y-1.5 rounded-lg border border-zinc-200 p-4">
      <h3 className="text-sm font-semibold">Business identity</h3>
      <p className="mt-1 text-sm">{form.step1.business_name} · {applicationTypes[form.step1.type_id]}</p>
      <p className="text-sm text-zinc-600">
        Applicant Gender: {form.step1.applicant_gender || 'Not specified'} · Employees: {totalEmployees} total ({form.step1.male_employees || 0} Male, {form.step1.female_employees || 0} Female)
        {totalLguEmployees > 0 && ` · Residing in LGU: ${form.step1.lgu_male_employees || 0} Male, ${form.step1.lgu_female_employees || 0} Female`}
      </p>
    </section>
    {branches.map(branch => <section key={branch.branch_key} className="space-y-2 rounded-lg border border-zinc-200 p-4">
      <h3 className="text-sm font-semibold">{branch.branch_name}</h3>
      <p className="text-sm">{branch.address_line1}, {branch.barangay}, Liliw, Laguna</p>
      <p className="text-sm text-zinc-600">
        {branch.tenancy_type}
        {branch.tenancy_type === 'Rented' && branch.monthly_rental ? ` · Monthly Rental: ${currency(branch.monthly_rental)}` : ''}
        {branch.tenancy_type === 'Rented' && branch.lessor_name ? ` · Lessor: ${branch.lessor_name}` : ''}
      </p>
      {!!branch.stall_unit_numbers?.length && <p className="text-sm text-zinc-600">Covered units / stalls {branch.stall_unit_numbers.join(', ')}</p>}
      <ul className="space-y-1 text-sm">
        {(branch.lineOfBusinesses || []).map(activity => <li key={activity.name}>
          {activity.psic_code ? `[PSIC ${activity.psic_code}] ` : ''}{activity.name} · Capital {currency(activity.capital_investment)} · Previous year gross sales {currency(activity.gross_sales_prev_year)}
        </li>)}
      </ul>
    </section>)}
    <section className="space-y-2 rounded-lg border border-zinc-200 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">Uploaded documents</h3>
        <button type="button" onClick={onEditDocuments} className="text-xs font-medium text-zinc-700 underline">Edit documents in Step 4</button>
      </div>
      {loading ? <p className="text-sm">Loading requirements…</p> : <ul className="divide-y divide-zinc-100 text-sm">
        {requirements.map(requirement => {
          const branch = branches.find(item => item.branch_key === requirement.branch_key);
          const files = documentFiles(form.step4.documents, requirement);
          return <li key={requirementKey(requirement)} className="space-y-1.5 py-2">
            <p className="font-medium">{requirement.name}{branch ? ` · ${branch.branch_name}` : ''}
              {requirement.unit_identifier ? ` · Unit ${requirement.unit_identifier}` : ''}</p>
            {files.length ? <ul className="space-y-1.5">
              {files.map(file => {
                const name = file.file_name || file.file_path.split('/').at(-1) || 'Uploaded file';
                return <li key={file.file_path} className="flex items-center justify-between gap-3 rounded bg-zinc-50 px-2.5 py-1.5">
                  <span className="min-w-0 break-all text-zinc-600">{name}</span>
                  <DocumentPreviewButton name={name} image={/\.(jpe?g|png)$/i.test(file.file_path)} getUrl={() => getPreviewUrl(file)} />
                </li>;
              })}
            </ul> : <p className="text-zinc-600">Missing</p>}
          </li>;
        })}
      </ul>}
    </section>
    <label className="flex items-start gap-3 rounded-lg border border-zinc-200 p-4 text-sm">
      <input type="checkbox" className="mt-1" checked={form.step5.attestation_agreed} onChange={e => update('step5', 'attestation_agreed', e.target.checked)} />
      <span><strong className="block">Applicant attestation</strong>
        I declare under penalty of perjury that all information provided in this application is true, correct, and complete to the best of my knowledge. I authorize the Municipality of Liliw to verify these details, and understand that any misrepresentation may cause the revocation of my permit.
      </span>
    </label>
  </div>;
}
