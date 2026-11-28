import { useId, useRef, useState } from 'react';
import { ExternalLink, Eye, X } from 'lucide-react';

export default function DocumentPreviewButton({ name, image, getUrl }) {
  const dialog = useRef(null);
  const request = useRef(0);
  const titleId = useId();
  const [url, setUrl] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  async function loadPreview() {
    const revision = ++request.current;
    setUrl('');
    setError('');
    setLoading(true);
    try {
      const previewUrl = await getUrl();
      if (!previewUrl) throw new Error();
      if (revision === request.current) setUrl(previewUrl);
    } catch {
      if (revision === request.current) setError('This file could not be opened. Try loading the preview again.');
    } finally {
      if (revision === request.current) setLoading(false);
    }
  }

  return <>
    <button type="button" aria-label={`View ${name}`}
      onClick={() => { dialog.current.showModal(); loadPreview(); }}
      className="inline-flex shrink-0 items-center gap-1.5 rounded border border-zinc-300 px-2.5 py-1.5 text-xs font-medium text-zinc-800 hover:bg-zinc-100 focus-visible:outline focus-visible:outline-2">
      <Eye size={14} aria-hidden="true" /> View
    </button>
    <dialog
      ref={dialog}
      aria-labelledby={titleId}
      onClose={() => { request.current += 1; setUrl(''); setError(''); }}
      className="m-auto w-[min(56rem,calc(100vw-2rem))] max-w-none rounded-lg border border-zinc-200 p-0 text-zinc-900 shadow-xl backdrop:bg-zinc-950/55"
    >
      <div className="flex items-center justify-between gap-4 border-b border-zinc-200 p-4">
        <h2 id={titleId} className="break-all text-sm font-semibold">{name}</h2>
        <button type="button" onClick={() => dialog.current.close()} aria-label="Close preview"
          className="rounded p-2 text-zinc-700 hover:bg-zinc-100">
          <X size={18} aria-hidden="true" />
        </button>
      </div>
      <div className="space-y-3 p-4">
        {loading && <p role="status" className="text-sm text-zinc-600">Loading preview…</p>}
        {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
        {url && (
          image ? <img src={url} alt={name} onError={() => { setUrl(''); setError('The preview is unavailable. Try loading it again.'); }}
            className="mx-auto max-h-[65vh] max-w-full object-contain" />
            : <iframe title={name} src={url} className="h-[65vh] w-full rounded border border-zinc-200" />
        )}
        {!loading && <div className="flex flex-wrap items-center gap-4 text-sm">
          <button type="button" onClick={loadPreview} className="font-medium text-zinc-700 underline">
            {url ? 'Refresh preview' : 'Retry preview'}
          </button>
          {url && <a href={url} target="_blank" rel="noopener noreferrer"
            className="inline-flex items-center gap-1.5 font-medium text-zinc-700 underline">
            Open in a new tab <ExternalLink size={14} aria-hidden="true" />
          </a>}
        </div>}
      </div>
    </dialog>
  </>;
}
