import PaginatedList from '../../components/shared/PaginatedList';
import { useEffect, useState } from 'react';
import { ArrowLeft } from 'lucide-react';
import { generatePath, Link, useParams } from 'react-router-dom';
import DocumentPreviewButton from '../../components/shared/DocumentPreviewButton';
import apiClient from '../../utils/apiClient';
import { API_ENDPOINTS, ROUTES } from '../../utils/constants';

const currency = new Intl.NumberFormat('en-PH', {
  style: 'currency', currency: 'PHP',
});
const calendar = new Intl.DateTimeFormat('en-PH', {
  dateStyle: 'medium', timeZone: 'Asia/Manila',
});
const amount = value => value == null ? null : currency.format(value);
const date = value => value && calendar.format(new Date(value));
const address = item => [item?.address_line1, item?.barangay, item?.city, item?.province].filter(Boolean).join(', ');
const yesNo = value => value == null ? null : value ? 'Yes' : 'No';

function RecordSection({ title, children }) {
  return <section className="space-y-3 rounded-lg border border-zinc-200 bg-white p-5">
    <h2 className="text-sm font-semibold text-zinc-900">{title}</h2>
    {children}
  </section>;
}

function Fields({ entries }) {
  return <dl className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
    {entries.map(([label, value]) => <div key={label} className="min-w-0">
      <dt className="text-xs text-zinc-500">{label}</dt>
      <dd className="break-words text-sm text-zinc-900">{value == null || value === '' ? '—' : value}</dd>
    </div>)}
  </dl>;
}

export default function ApplicantRecord() {
  const { appNo } = useParams();
  const [loaded, setLoaded] = useState(null);

  useEffect(() => {
    const request = new AbortController();
    apiClient.get(API_ENDPOINTS.ADMIN_APPLICANT_RECORD(appNo), { signal: request.signal })
      .then(result => setLoaded({ appNo, record: result.data }))
      .catch(error => {
        if (!request.signal.aborted) setLoaded({ appNo, error: error.message || 'Unable to load the applicant record.' });
      });
    return () => request.abort();
  }, [appNo]);

  const current = loaded?.appNo === appNo ? loaded : null;
  const record = current?.record;
  const business = record?.businesses;
  const owner = business?.taxpayers;
  const account = owner?.users;
  const assessment = record?.assessment;
  const payment = assessment?.transactions;
  const shortPayment = [record?.application_short_payments].flat().find(Boolean);
  const permits = [record?.permits].flat().filter(Boolean);

  async function getFileUrl(documentId) {
    const response = await apiClient.get(API_ENDPOINTS.ADMIN_APPLICANT_DOCUMENT(appNo, documentId));
    return response.data.url;
  }

  return <div className="mx-auto max-w-6xl space-y-4">
    <Link to={ROUTES.ADMIN_APPLICATIONS} className="inline-flex items-center gap-2 text-sm font-medium text-zinc-600 hover:underline">
      <ArrowLeft size={16} /> Application Explorer
    </Link>
    <header className="flex flex-wrap items-end justify-between gap-3">
      <div>
        <p className="text-sm text-zinc-500">{appNo}</p>
        <h1 className="text-2xl font-semibold text-zinc-900">{business?.business_name || 'Applicant record'}</h1>
      </div>
      {record && <Link to={generatePath(ROUTES.BPLO_VERIFIER, { appNo: encodeURIComponent(appNo) })}
        className="rounded-md border border-zinc-300 bg-white px-3 py-2 text-sm font-medium text-zinc-700 hover:bg-zinc-50">
        Open BPLO review
      </Link>}
    </header>
    {!current && <p role="status" className="text-sm text-zinc-600">Loading applicant record…</p>}
    {current?.error && <p role="alert" className="rounded border border-red-200 bg-red-50 p-3 text-sm text-red-800">{current.error}</p>}
    {record && <>
      <RecordSection title="Applicant and account">
        <Fields entries={[
          ['Full name', [owner?.first_name, owner?.middle_name, owner?.last_name, owner?.suffix].filter(Boolean).join(' ')],
          ['Email', account?.email], ['Contact number', owner?.contact_no], ['Tax identification number', owner?.tin_no],
          ['Applicant address', address(owner)], ['Applicant gender', business?.applicant_gender],
          ['Account status', account && (account.is_active ? 'Active' : 'Inactive')], ['Account created', date(account?.created_at)],
        ]} />
        <p className="text-xs text-zinc-600">The applicant can recover access using Forgot password and their account email.</p>
      </RecordSection>
      <RecordSection title="Application">
        <Fields entries={[
          ['Type', record.application_types?.name], ['Status', record.status], ['Submitted', date(record.submitted_at)],
          ['Privacy agreement', yesNo(record.privacy_agreed)], ['Consent date', date(record.privacy_agreed_at)],
          ['Return remarks', record.return_remarks],
          ...(record.cancelled_at ? [['Cancelled', date(record.cancelled_at)], ['Cancellation reason', record.cancellation_reason]] : []),
        ]} />
      </RecordSection>
      <RecordSection title="Business details">
        <Fields entries={[
          ['Registered name', business?.business_name], ['Trade name', business?.trade_name], ['Business identification number', business?.bin],
          ['Organization', business?.organization_types?.name], ['Registration number', business?.dti_sec_cda_reg_no],
          ['Franchise', business?.is_franchise ? business.franchisor_name || 'Yes' : 'No'], ['Business address', address(business)],
          ['Employees', `${business.male_employees} male, ${business.female_employees} female`],
          ['Employees residing in the municipality', `${business.lgu_male_employees} male, ${business.lgu_female_employees} female`],
        ]} />
        <ul className="divide-y divide-zinc-100">
          <PaginatedList items={business.business_branches} footer="list">{pageRows => pageRows.map(branch => <li key={branch.branch_key} className="space-y-2 py-3">
            <p className="text-sm font-medium">{branch.branch_name}</p>
            <Fields entries={[
              ['Address', address(branch)], ['Tenancy', branch.tenancy_type], ['Branch status', branch.is_active ? 'Active' : 'Inactive'],
              ['Covered units or stalls', branch.stall_unit_numbers?.join(', ')], ['Monthly rent', amount(branch.monthly_rental)],
              ['Lessor', branch.lessor_name], ['Lessor address', branch.lessor_address],
              ['Lessor contact', branch.lessor_contact], ['Lessor email', branch.lessor_email],
            ]} />
          </li>)}</PaginatedList>
        </ul>
        {!!record.application_activities?.length && <ul className="space-y-1 text-sm">
          <PaginatedList items={record.application_activities} footer="list">{pageRows => pageRows.map(activity => <li key={activity.id}>
            {activity.business_activities?.name}{activity.psic_code && ` (${activity.psic_code})`}
            {activity.business_branches?.branch_name && ` · ${activity.business_branches.branch_name}`}
            {activity.capitalization != null && ` · Capital ${amount(activity.capitalization)}`}
            {activity.gross_sales_prev_year != null && ` · Gross sales ${amount(activity.gross_sales_prev_year)}`}
          </li>)}</PaginatedList>
        </ul>}
      </RecordSection>
      <RecordSection title="Documents">
        {record.documents.length ? <ul className="divide-y divide-zinc-100">
          {<PaginatedList items={record.documents} footer="list">{pageRows => pageRows.map(document => <li key={document.id} className="flex items-center justify-between gap-3 py-2">
            <div className="min-w-0 break-words text-sm">
              <p className="font-medium">{[document.label, document.branch, document.unit && `Unit ${document.unit}`].filter(Boolean).join(' · ')}</p>
              <p className="text-xs text-zinc-600">{[document.fileName, document.status, document.remarks].filter(Boolean).join(' · ')}</p>
            </div>
            <DocumentPreviewButton name={document.fileName} image={/\.(jpe?g|png)$/i.test(document.fileName)} getUrl={() => getFileUrl(document.id)} />
          </li>)}</PaginatedList>}
        </ul> : <p className="text-sm text-zinc-600">No files submitted.</p>}
      </RecordSection>
      <RecordSection title="Assessment and payment">
        {assessment ? <>
          <Fields entries={[
            ['Total assessment', amount(assessment.total_amount)], ['Penalty', amount(assessment.penalty_amount)],
            ['Penalty reason', assessment.penalty_reason], ['Business tax exemption', yesNo(assessment.bmbe_exempt)],
            ['Payment method', payment?.tendered_type], ['Amount tendered', amount(payment?.amount_tendered)],
            ['Payment verification', payment?.verification_status], ['Payment reference', payment?.payment_reference_no],
            ['Official receipt', payment?.or_number], ['Payment date', date(payment?.paid_at || payment?.payment_date)],
            ['Payment remarks', payment?.rejection_reason],
            ...(shortPayment ? [
              ['Short payment received', amount(shortPayment.amount_received)], ['Recorded', date(shortPayment.recorded_at)],
              ['Cancellation requested', date(shortPayment.requested_at)], ['Request reason', shortPayment.requested_reason],
              ['Reconciled', date(shortPayment.resolved_at)], ['Treasury resolution', shortPayment.resolution_note],
            ] : []),
          ]} />
          <ul className="divide-y divide-zinc-100 text-sm">
            <PaginatedList items={assessment.assessment_line_items} footer="list">{pageRows => pageRows.map(line => <li key={line.id} className="flex justify-between gap-3 py-2">
              <span>{line.fee_types?.name}<span className="block text-xs text-zinc-600">{line.computation}</span></span>
              <span className="shrink-0">{amount(line.amount)}</span>
            </li>)}</PaginatedList>
          </ul>
        </> : <p className="text-sm text-zinc-600">No assessment recorded.</p>}
      </RecordSection>
      <RecordSection title="Issued permits">
        {permits.map(permit => <Fields key={permit.permit_no} entries={[
          ['Permit number', permit.permit_no], ['Issued', date(permit.issued_at)], ['Valid until', date(permit.expires_at)],
        ]} />)}
        {!permits.length && <p className="text-sm text-zinc-600">No permit issued.</p>}
      </RecordSection>
      {!!record.history.length && <RecordSection title="Other applications by this applicant">
        <ul className="divide-y divide-zinc-100 text-sm">
          {<PaginatedList items={record.history} footer="list">{pageRows => pageRows.map(application => <li key={application.application_no} className="flex flex-wrap items-center justify-between gap-2 py-2">
            <Link to={`${ROUTES.ADMIN_APPLICATIONS}/${application.application_no}`} className="font-medium underline">
              {application.application_no} · {application.businesses?.business_name}
            </Link>
            <span className="text-zinc-600">{application.status}</span>
          </li>)}</PaginatedList>}
        </ul>
      </RecordSection>}
    </>}
  </div>;
}
