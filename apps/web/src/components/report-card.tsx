/** Kerangka laporan ber-CSV: Pembelian (`13` §8), deposit customer, dan valuasi (`15` §6). */
import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { download } from '../lib/download.js';
import { formatRupiah } from '../lib/format.js';
import { useSession } from '../lib/session.js';
import { useMutationProcedure, useQueryProcedure } from '../lib/use-procedure.js';
import { FormError } from './form.js';
import { Pager, useCursorPager } from './pager.js';
import { AsyncBoundary, Spinner } from './states.js';

export interface ReportExport {
  readonly filename: string;
  readonly contentType: 'text/csv';
  readonly rowCount: number;
  readonly content: string;
}

export interface ReportPage<T> {
  readonly items: readonly T[];
  readonly nextCursor: string | null;
  readonly total: string;
}

/** Kerangka laporan: total seluruh laporan, tabel per halaman, dan unduhan CSV. */
export function ReportCard<T, R extends ReportPage<T> = ReportPage<T>>({
  title,
  intro,
  path,
  exportPath,
  emptyTitle,
  emptyText,
  notice = '',
  returned = 0,
  summary,
  head,
  row,
}: {
  readonly title: string;
  readonly intro: string;
  readonly path: string;
  readonly exportPath: string;
  readonly emptyTitle: string;
  readonly emptyText: string;
  readonly notice?: string;
  /** Bertambah saat panel di bawah laporan ditutup: muat ulang halaman ini, fokus ke judul. */
  readonly returned?: number;
  /** Rincian di bawah total, untuk seluruh laporan. */
  readonly summary?: (report: R) => ReactNode;
  readonly head: ReactNode;
  readonly row: (item: T) => ReactNode;
}): JSX.Element {
  const { hasPermission } = useSession();
  const pager = useCursorPager(path);
  const report = useQueryProcedure<R>(path, {
    ...(pager.cursor === undefined ? {} : { cursor: pager.cursor }),
    limit: 50,
  });
  const exp = useMutationProcedure<Record<string, never>, ReportExport>(exportPath, {
    idempotent: false,
  });
  const [saved, setSaved] = useState<ReportExport | null>(null);
  const items = report.data?.items ?? [];
  const heading = useRef<HTMLHeadingElement>(null);
  const { reload } = report;
  const seen = useRef(returned);
  useEffect(() => {
    if (seen.current === returned) return;
    seen.current = returned;
    heading.current?.focus();
    reload();
  }, [returned, reload]);
  const run = async (): Promise<void> => {
    const result = await exp.run({});
    if (result === null) return;
    download(result);
    setSaved(result);
  };
  return (
    <section className="card">
      <div className="card-head">
        <h2 className="card-title" ref={heading} tabIndex={-1}>
          {title}
        </h2>
        <div className="filter-bar">
          <button type="button" className="btn btn-sm" onClick={report.reload}>
            Muat ulang
          </button>
          {hasPermission('accounting.export.create') && (
            <button
              type="button"
              className="btn btn-sm"
              disabled={exp.pending}
              onClick={() => void run()}
            >
              {exp.pending ? <Spinner /> : null}
              {exp.pending ? 'Menyiapkan…' : 'Unduh CSV'}
            </button>
          )}
        </div>
      </div>
      <div className="card-body stack">
        <p className="small muted">{intro}</p>
        <p role="status" className="small" hidden={notice === ''}>
          {notice}
        </p>
        <FormError error={exp.error} fields={[]} />
        {saved !== null && exp.error === null && (
          <p className="small" role="status">
            Berkas <span className="mono">{saved.filename}</span> diunduh ({saved.rowCount} baris).
          </p>
        )}
        <AsyncBoundary
          loading={report.loading && report.data === null}
          error={report.error}
          isEmpty={items.length === 0 && pager.page === 1}
          emptyTitle={emptyTitle}
          emptyText={emptyText}
          onRetry={report.reload}
        >
          <p>
            Total <strong>{formatRupiah(report.data?.total)}</strong>
          </p>
          {summary !== undefined && report.data !== null && summary(report.data)}
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>{head}</tr>
              </thead>
              <tbody>{items.map(row)}</tbody>
            </table>
          </div>
          <Pager
            page={pager.page}
            nextCursor={report.data?.nextCursor}
            onNext={pager.next}
            onPrev={pager.prev}
          />
        </AsyncBoundary>
      </div>
    </section>
  );
}
