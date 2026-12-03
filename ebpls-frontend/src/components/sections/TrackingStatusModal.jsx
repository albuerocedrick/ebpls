import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { ArrowRight, X } from 'lucide-react';
import Button from '../ui/Button';
import useAuthStore from '../../store/authStore';
import apiClient from '../../utils/apiClient';
import { API_ENDPOINTS, ROLES, ROUTES } from '../../utils/constants';

const signInClass = 'inline-flex items-center gap-2 rounded-md bg-zinc-900 px-4 py-2.5 text-sm font-medium text-white hover:bg-zinc-800';

export default function TrackingStatusModal({ code, onClose }) {
  const dialogRef = useRef(null);
  const navigate = useNavigate();
  const userRole = useAuthStore(state => state.user?.roleName);
  const isBin = /^BIN-/i.test(code);
  const [result, setResult] = useState(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog.open) dialog.showModal();
    const controller = new AbortController();

    async function loadStatus() {
      try {
        const { data } = await apiClient.post(API_ENDPOINTS.APPLICATIONS_PUBLIC_TRACK, { code }, {
          signal: controller.signal,
        });
        if (!controller.signal.aborted) setResult({ data });
      } catch (error) {
        if (!controller.signal.aborted) setResult({ error: error.message });
      }
    }

    loadStatus();
    return () => controller.abort();
  }, [code]);

  return (
    <dialog
      ref={dialogRef}
      onClose={onClose}
      aria-labelledby="tracking-status-title"
      className="m-auto max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] max-w-lg overflow-y-auto rounded-xl border border-zinc-200 bg-white p-0 text-zinc-900 shadow-xl backdrop:bg-zinc-950/60"
    >
      <header className="flex items-center justify-between gap-4 border-b border-zinc-200 px-5 py-3 sm:px-6">
        <h2 id="tracking-status-title" className="text-base font-semibold">Track Application</h2>
        <form method="dialog">
          <button
            type="submit"
            aria-label="Close tracking status"
            className="grid size-10 place-items-center rounded-md text-zinc-700 hover:bg-zinc-100"
          >
            <X size={20} aria-hidden="true" />
          </button>
        </form>
      </header>

      <div className="p-5 sm:p-6">
        {!result && <p role="status" className="text-sm text-zinc-600">Checking application status…</p>}
        {result?.error && <p role="alert" className="text-sm text-red-700">{result.error}</p>}
        {result?.data && (
          <>
            {isBin && <p className="mb-1 text-sm text-zinc-600">Latest submitted application for this BIN</p>}
            <h3 aria-live="polite" className="text-xl font-semibold leading-tight">{result.data.stage}</h3>
            <dl className="mt-5 grid gap-4 border-b border-zinc-200 pb-5 text-sm sm:grid-cols-2">
              <div>
                <dt className="font-medium">{result.data.offices.length === 1 ? 'Responsible office' : 'Responsible offices'}</dt>
                <dd className="mt-1 text-zinc-600">{result.data.offices.join(', ')}</dd>
              </div>
              <div>
                <dt className="font-medium">Last updated</dt>
                <dd className="mt-1 text-zinc-600">{result.data.last_updated}</dd>
              </div>
            </dl>
            <div className="mt-5">
              {userRole === ROLES.APPLICANT ? (
                <Button type="button" onClick={() => navigate(ROUTES.APPLICANT_STATUS, { state: { trackingCode: code } })}>
                  View full details
                </Button>
              ) : userRole ? (
                <p className="text-sm text-zinc-600">Sign in with the Applicant account that owns this application to view full details.</p>
              ) : (
                <Link
                  to={ROUTES.LOGIN}
                  state={{ trackingCode: code }}
                  className={signInClass}
                >
                  Sign in to view full details <ArrowRight size={16} aria-hidden="true" />
                </Link>
              )}
            </div>
          </>
        )}
      </div>
    </dialog>
  );
}
