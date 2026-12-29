/** SCR-033 — "Audit & data": audit log tenant dan ekspor data (kontrak R1a `16` §3–§6). */
import { Fragment, useEffect, useState } from 'react';
import {
  AUDIT_CATEGORY_OPTIONS,
  AUDIT_PROCEDURES,
  detailNote,
  lastWeek,
  previousMonth,
  rangeError,
  sentence,
  type AuditActors,
  type AuditItem,
  type AuditPage,
} from '../lib/contracts-audit.js';
import { useCompanyTimeZone } from '../lib/company.js';
import { download } from '../lib/download.js';
import { describeError } from '../lib/errors.js';
import { formatDateTime } from '../lib/format.js';
import { useSession } from '../lib/session.js';
import { useMutationProcedure, useQueryProcedure } from '../lib/use-procedure.js';
import { ExportData } from './export-data.js';
import { Pager, useCursorPager } from '../components/pager.js';
import type { ReportExport } from '../components/report-card.js';
import { AsyncBoundary, Badge, Banner, LoadingState, Spinner } from '../components/states.js';

const TABS = [
  { key: 'log', label: 'Audit log', permission: 'audit.read' },
  { key: 'export', label: 'Ekspor data', permission: 'export.create' },
] as const;

export function AuditDataScreen(): JSX.Element {
  const tz = useCompanyTimeZone();
  const { hasPermission } = useSession();
  const tabs = TABS.filter((t) => hasPermission(t.permission));
  const [chosen, setChosen] = useState<(typeof TABS)[number]['key'] | null>(null);
  const tab = tabs.find((t) => t.key === chosen) ?? tabs[0];
  return (
    <div className="stack">
      <header className="page-head">
        <div>
          <h1 className="page-title">Audit &amp; data</h1>
          <p className="page-subtitle">Siapa melakukan apa, dan salinan data company Anda.</p>
        </div>
      </header>
      {tabs.length > 1 && (
        <div className="row" role="tablist" aria-label="Bagian audit dan data">
          {tabs.map((t) => (
            <button
              key={t.key}
              type="button"
              role="tab"
              id={`audit-tab-${t.key}`}
              aria-controls="audit-tabpanel"
              aria-selected={tab?.key === t.key}
              className={tab?.key === t.key ? 'btn btn-primary btn-sm' : 'btn btn-sm'}
              onClick={() => setChosen(t.key)}
            >
              {t.label}
            </button>
          ))}
        </div>
      )}
      {tz === null || tab === undefined ? (
        <LoadingState />
      ) : (
        <div
          className="stack"
          id="audit-tabpanel"
          {...(tabs.length > 1
            ? { role: 'tabpanel', 'aria-labelledby': `audit-tab-${tab.key}` }
            : {})}
        >
          {tab.key === 'log' ? <AuditLog tz={tz} /> : <ExportData tz={tz} />}
        </div>
      )}
    </div>
  );
}

interface Filter {
  readonly from: string;
  readonly to: string;
  readonly category: string;
  readonly actorId: string;
  readonly companyId: string;
  readonly selfApproved: boolean;
}

function AuditLog({ tz }: { readonly tz: string }): JSX.Element {
  const { hasPermission } = useSession();
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(new Date());
  const [filter, setFilter] = useState<Filter>({
    ...lastWeek(today),
    category: '',
    actorId: '',
    companyId: '',
    selfApproved: false,
  });
  // Rentang terakhir yang sah: mengetik tanggal tidak mengosongkan daftar.
  const [range, setRange] = useState({ from: filter.from, to: filter.to });
  const invalid = rangeError(filter.from, filter.to);
  const [open, setOpen] = useState<string | null>(null);
  const [saved, setSaved] = useState<ReportExport | null>(null);
  const exp = useMutationProcedure<Record<string, unknown>, ReportExport>(
    AUDIT_PROCEDURES.exportCsv,
    { idempotent: false },
  );
  const set = (patch: Partial<Filter>): void => {
    const next = { ...filter, ...patch };
    setFilter(next);
    setOpen(null);
    setSaved(null);
    exp.clearError();
    if (rangeError(next.from, next.to) === null) setRange({ from: next.from, to: next.to });
  };
  const query = {
    ...range,
    ...(filter.category === '' ? {} : { category: filter.category }),
    ...(filter.actorId === '' ? {} : { actorId: filter.actorId }),
    ...(filter.companyId === '' ? {} : { companyId: filter.companyId }),
    ...(filter.selfApproved ? { flag: 'SELF_APPROVED' } : {}),
  };
  const pager = useCursorPager(JSON.stringify(query));
  const page = useQueryProcedure<AuditPage>(AUDIT_PROCEDURES.list, {
    ...query,
    limit: 50,
    ...(pager.cursor === undefined ? {} : { cursor: pager.cursor }),
  });
  const actors = useQueryProcedure<AuditActors>(AUDIT_PROCEDURES.actors, {});
  const save = async (): Promise<void> => {
    setSaved(null);
    const result = await exp.run(query);
    if (result === null) return;
    download(result);
    setSaved(result);
  };
  const items = page.data?.items ?? [];
  // Disimpan terpisah: pilihan company tidak hilang selama memuat atau saat galat.
  const [companies, setCompanies] = useState<AuditPage['companies']>([]);
  useEffect(() => {
    if (page.data !== null) setCompanies(page.data.tenantWide ? page.data.companies : []);
  }, [page.data]);
  const showCompany = companies.length > 1;
  return (
    <section className="card">
      <div className="card-head">
        <h2 className="card-title">Audit log</h2>
        <div className="filter-bar">
          <button type="button" className="btn btn-sm" onClick={page.reload}>
            Muat ulang
          </button>
          {hasPermission('export.create') && (
            <button
              type="button"
              className="btn btn-sm"
              disabled={exp.pending || invalid !== null}
              onClick={() => void save()}
            >
              {exp.pending ? <Spinner /> : null}
              {exp.pending ? 'Menyiapkan…' : 'Unduh CSV'}
            </button>
          )}
        </div>
      </div>
      <div className="card-body stack">
        <div className="filter-bar" style={{ justifyContent: 'flex-start' }}>
          <div className="field">
            <label className="label" htmlFor="audit-from">
              Dari tanggal
            </label>
            <input
              id="audit-from"
              type="date"
              className="input"
              value={filter.from}
              aria-invalid={invalid !== null}
              aria-describedby={invalid === null ? undefined : 'audit-range-error'}
              onChange={(e) => set({ from: e.target.value })}
            />
          </div>
          <div className="field">
            <label className="label" htmlFor="audit-to">
              Sampai tanggal
            </label>
            <input
              id="audit-to"
              type="date"
              className="input"
              value={filter.to}
              aria-invalid={invalid !== null}
              aria-describedby={invalid === null ? undefined : 'audit-range-error'}
              onChange={(e) => set({ to: e.target.value })}
            />
          </div>
          <div className="field">
            <label className="label" htmlFor="audit-category">
              Kelompok
            </label>
            <select
              id="audit-category"
              className="select"
              value={filter.category}
              onChange={(e) => set({ category: e.target.value })}
            >
              <option value="">Semua kelompok</option>
              {AUDIT_CATEGORY_OPTIONS.map(([k, label]) => (
                <option key={k} value={k}>
                  {label}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label className="label" htmlFor="audit-actor">
              Pelaku
            </label>
            <select
              id="audit-actor"
              className="select"
              value={filter.actorId}
              disabled={actors.data === null}
              onChange={(e) => set({ actorId: e.target.value })}
            >
              <option value="">
                {actors.error === null ? 'Semua pelaku' : 'Daftar pelaku gagal dimuat'}
              </option>
              {(actors.data?.items ?? []).map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                </option>
              ))}
            </select>
          </div>
          {showCompany && (
            <div className="field">
              <label className="label" htmlFor="audit-company">
                Company
              </label>
              <select
                id="audit-company"
                className="select"
                value={filter.companyId}
                onChange={(e) => set({ companyId: e.target.value })}
              >
                <option value="">Semua company</option>
                {companies.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            </div>
          )}
        </div>
        {invalid !== null && (
          <p id="audit-range-error" className="field-error" role="alert">
            {invalid}
          </p>
        )}
        <div className="row">
          <label className="row small">
            <input
              type="checkbox"
              checked={filter.selfApproved}
              onChange={(e) => set({ selfApproved: e.target.checked })}
            />
            Hanya yang disetujui sendiri
          </label>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => set({ ...lastWeek(today), selfApproved: false })}
          >
            7 hari terakhir
          </button>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() =>
              set({
                ...previousMonth(today),
                selfApproved: true,
                category: '',
                actorId: '',
                companyId: '',
              })
            }
          >
            Laporan bulan lalu
          </button>
        </div>
        <p className="small muted">
          Laporan bulan lalu menampilkan tindakan yang disetujui pembuatnya sendiri, karena saat itu
          tidak ada penyetuju lain. PO dan bukti bayar yang diunggah sendiri tidak termasuk, karena
          memang diizinkan.
        </p>
        {exp.error !== null && (
          <Banner tone="danger" title="Gagal mengunduh">
            <p>{describeError(exp.error)}</p>
          </Banner>
        )}
        {saved !== null && exp.error === null && (
          <p className="small" role="status">
            Berkas <span className="mono">{saved.filename}</span> diunduh ({saved.rowCount} baris).
          </p>
        )}
        <AsyncBoundary
          loading={page.loading && page.data === null}
          error={page.error}
          isEmpty={items.length === 0 && pager.page === 1}
          emptyTitle="Tidak ada catatan"
          emptyText="Tidak ada tindakan yang cocok dengan filter ini."
          onRetry={page.reload}
        >
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th scope="col">Waktu</th>
                  <th scope="col">Tindakan</th>
                  {showCompany && <th scope="col">Company</th>}
                  <th scope="col">Kelompok</th>
                  <th scope="col">
                    <span className="sr-only">Rincian</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {items.map((i) => (
                  <Fragment key={i.id}>
                    <tr>
                      <td className="small nowrap">{formatDateTime(i.at, tz)}</td>
                      <td>
                        {sentence(i)}{' '}
                        {i.flags.map((f) => (
                          <Badge key={f.code} tone="warning">
                            {f.label}
                          </Badge>
                        ))}
                      </td>
                      {showCompany && <td>{i.companyName ?? 'Seluruh tenant'}</td>}
                      <td>{i.categoryLabel ?? '—'}</td>
                      <td>
                        <button
                          type="button"
                          className="btn btn-sm"
                          aria-expanded={open === i.id}
                          aria-label={`Rincian: ${sentence(i)}`}
                          onClick={() => setOpen(open === i.id ? null : i.id)}
                        >
                          {open === i.id ? 'Tutup' : 'Rincian'}
                        </button>
                      </td>
                    </tr>
                    {open === i.id && (
                      <tr>
                        <td colSpan={showCompany ? 5 : 4}>
                          <Detail item={i} />
                        </td>
                      </tr>
                    )}
                  </Fragment>
                ))}
              </tbody>
            </table>
          </div>
          <Pager
            page={pager.page}
            nextCursor={page.data?.nextCursor}
            onNext={pager.next}
            onPrev={pager.prev}
          />
        </AsyncBoundary>
      </div>
    </section>
  );
}

function Detail({ item }: { readonly item: AuditItem }): JSX.Element {
  const note = detailNote(item);
  return (
    <div className="stack-sm">
      {item.fields.length > 0 && (
        <table className="table">
          <thead>
            <tr>
              <th scope="col">Data</th>
              <th scope="col">Sebelum</th>
              <th scope="col">Sesudah</th>
            </tr>
          </thead>
          <tbody>
            {item.fields.map((f) => (
              <tr key={f.key}>
                <th scope="row">{f.label}</th>
                <td>{f.before ?? '—'}</td>
                <td>{f.after ?? '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {note !== null && <p className="small muted">{note}</p>}
    </div>
  );
}
