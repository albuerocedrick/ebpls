import { useState } from 'react';
import Button from '../ui/Button';

export const PAGE_SIZE = 10;

export default function PaginatedList({ items = [], children, columns, footer }) {
  const [requestedPage, setPage] = useState(1);
  const total = items?.length ?? 0;
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const page = Math.min(requestedPage, pages);
  const start = (page - 1) * PAGE_SIZE;
  const navigation = pages > 1 && (
    <nav aria-label="Pagination" className="col-span-full flex flex-wrap items-center justify-between gap-2 px-3 py-3 text-xs text-zinc-600">
      <span>{start + 1}–{Math.min(start + PAGE_SIZE, total)} of {total}</span>
      <div className="flex items-center gap-2">
        <Button type="button" variant="secondary" size="sm" disabled={page === 1} onClick={() => setPage(page - 1)}>Previous</Button>
        <span>Page {page} of {pages}</span>
        <Button type="button" variant="secondary" size="sm" disabled={page === pages} onClick={() => setPage(page + 1)}>Next</Button>
      </div>
    </nav>
  );
  return <>
    {children((items ?? []).slice(start, start + PAGE_SIZE))}
    {navigation && (columns ? <tr><td colSpan={columns}>{navigation}</td></tr>
      : footer === 'list' ? <li>{navigation}</li> : navigation)}
  </>;
}
