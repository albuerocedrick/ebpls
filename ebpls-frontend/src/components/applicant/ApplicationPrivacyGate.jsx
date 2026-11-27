import { useState } from 'react';
import { Link } from 'react-router-dom';
import { ArrowRight, ShieldCheck } from 'lucide-react';
import Button from '../ui/Button';
import { ROUTES } from '../../utils/constants';

export default function ApplicationPrivacyGate({ children, renewal = false }) {
  const [agreed, setAgreed] = useState(false);
  const [proceed, setProceed] = useState(false);
  if (proceed) return children;

  return (
    <section aria-labelledby="application-privacy-heading" className="mx-auto max-w-2xl space-y-5 py-4 sm:py-8">
      <div className="rounded-lg border border-zinc-200 bg-white p-5 sm:p-7">
        <header className="flex items-start gap-3">
          <span className="rounded-md border border-zinc-200 bg-zinc-50 p-2.5 text-zinc-800">
            <ShieldCheck size={19} aria-hidden="true" />
          </span>
          <div>
            <h1 id="application-privacy-heading" className="text-xl font-semibold text-zinc-900">Data privacy notice</h1>
            <p className="mt-1 text-sm text-zinc-600">Data Privacy Act of 2012 (RA 10173)</p>
          </div>
        </header>
        <div className="mt-5 space-y-3 text-sm leading-relaxed text-zinc-700">
          <p>
            The Municipality of Liliw uses the information you provide in eBPLS to process your business permit
            {renewal ? ' renewal' : ' application'}. This includes applicant and contact details, business and employee
            information, and the supporting documents you upload.
          </p>
          <p>Authorized municipal staff use the relevant information to review requirements, assess fees, and issue and maintain permit records.</p>
          <p>
            For questions about your records, including access, corrections, and retention, contact the Business Permits
            and Licensing Office at the Liliw Municipal Hall. You can also read about your rights through the{' '}
            <a href="https://privacy.gov.ph/data-subject-rights/" target="_blank" rel="noreferrer"
              className="font-medium underline underline-offset-2">National Privacy Commission</a>.
          </p>
        </div>
      </div>
      <form onSubmit={event => {
        event.preventDefault();
        if (agreed) setProceed(true);
      }} className="space-y-4">
        <label className="flex items-start gap-3 rounded-lg border border-zinc-200 bg-white p-4 text-sm text-zinc-900">
          <input type="checkbox" required checked={agreed} onChange={event => setAgreed(event.target.checked)}
            className="mt-0.5 size-4 shrink-0 accent-zinc-900" />
          <span>I have read this notice and agree to the described processing of my information.</span>
        </label>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <Link to={ROUTES.APPLICANT_DASHBOARD} className="text-sm font-medium text-zinc-700 underline underline-offset-2">
            Back to dashboard
          </Link>
          <Button type="submit" disabled={!agreed} rightIcon={<ArrowRight size={16} />}>
            {renewal ? 'Continue to renewal' : 'Continue to application'}
          </Button>
        </div>
      </form>
    </section>
  );
}
