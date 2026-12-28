/**
 * SCR-026 tab "Laporan" (S6b) — GL, neraca saldo (TB), buku kas/bank, ekspor CSV.
 * Kontrak R1a `06` §8, `07` §2.2, §5.
 *
 *  - Basis tanggal akuntansi (`accounting_date`), hanya jurnal yang diposting.
 *  - Label 3.1.15.1 tampil di setiap laporan (dari server).
 *  - Ekspor CSV unduh langsung (DEC-R1A-12); batas 366 hari / 50.000 baris ditegakkan server
 *    (pesan `EXPORT_TOO_LARGE` ditampilkan apa adanya).
 */
import { useState } from 'react';
import type { FormEvent } from 'react';
import { ACCOUNTING_PROCEDURES, depositWaitText } from '../lib/contracts-accounting.js';
import type {
  Account,
  CashBankAccount,
  ExportResult,
  LedgerPage,
  OpenDepositRow,
  TrialBalance,
} from '../lib/contracts-accounting.js';
import { formatDocumentDate, formatRupiah } from '../lib/format.js';
import { download } from '../lib/download.js';
import { useMutationProcedure, useQueryProcedure } from '../lib/use-procedure.js';
import { useSession } from '../lib/session.js';
import { AsyncBoundary, Badge, Banner } from '../components/states.js';
import { FormError, SubmitButton } from '../components/form.js';
import { Pager, useCursorPager } from '../components/pager.js';
import { ReportCard } from '../components/report-card.js';

type Report = 'gl' | 'tb' | 'cash' | 'deposit' | 'export';

function todayLocal(timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone }).format(new Date());
}

function firstOfMonth(date: string): string {
  return `${date.slice(0, 8)}01`;
}

export function ReportsTab({ timeZone }: { readonly timeZone: string }): JSX.Element {
  const [report, setReport] = useState<Report>('gl');
  return (
    <div className="stack">
      <div className="row" role="group" aria-label="Jenis laporan">
        {(
          [
            ['gl', 'Buku besar (GL)'],
            ['tb', 'Neraca saldo'],
            ['cash', 'Buku kas/bank'],
            ['deposit', 'Deposit customer'],
            ['export', 'Ekspor CSV'],
          ] as const
        ).map(([k, label]) => (
          <button
            key={k}
            type="button"
            aria-pressed={report === k}
            className={report === k ? 'btn btn-primary btn-sm' : 'btn btn-sm'}
            onClick={() => setReport(k)}
          >
            {label}
          </button>
        ))}
      </div>
      {report === 'gl' && <LedgerReport timeZone={timeZone} kind="gl" />}
      {report === 'cash' && <LedgerReport timeZone={timeZone} kind="cash" />}
      {report === 'tb' && <TrialBalanceReport timeZone={timeZone} />}
      {report === 'deposit' && <OpenDepositsReport />}
      {report === 'export' && <ExportCard timeZone={timeZone} />}
    </div>
  );
}

/** Deposit customer terbuka (S10b, kontrak `15` §6.1). */
function OpenDepositsReport(): JSX.Element {
  return (
    <ReportCard<OpenDepositRow>
      title="Deposit customer terbuka"
      intro="Uang barang yang sudah diterima dan belum menjadi penjualan atau refund, penerimaan terlama dulu. Ongkirnya ada di Pembelian, laporan titipan. Totalnya sama dengan saldo deposit customer di buku besar."
      path={ACCOUNTING_PROCEDURES.reportOpenDeposits}
      exportPath={ACCOUNTING_PROCEDURES.exportOpenDeposits}
      emptyTitle="Tidak ada deposit terbuka"
      emptyText="Pesanan yang sudah dibayar tampil di sini sampai barangnya diserahkan atau uangnya direfund."
      head={
        <>
          <th scope="col">Pesanan</th>
          <th scope="col">Diterima</th>
          <th scope="col" className="num">
            Jumlah
          </th>
          <th scope="col" className="num">
            Menjadi penjualan
          </th>
          <th scope="col" className="num">
            Direfund
          </th>
          <th scope="col" className="num">
            Saldo
          </th>
          <th scope="col">Menunggu</th>
        </>
      }
      row={(r) => (
        <tr key={r.orderId}>
          <td>
            <span className="mono">{r.orderNumber}</span>{' '}
            {r.opening && <Badge tone="info">Saldo awal</Badge>}
          </td>
          <td className="small">
            {formatDocumentDate(r.receivedOn)}
            <div className="muted">{r.ageDays} hari</div>
          </td>
          <td className="num">{formatRupiah(r.received)}</td>
          <td className="num">{formatRupiah(r.invoiced)}</td>
          <td className="num">{formatRupiah(r.refunded)}</td>
          <td className="num">{formatRupiah(r.balance)}</td>
          <td>{depositWaitText(r.waitingFor)}</td>
        </tr>
      )}
    />
  );
}

function LedgerReport({
  timeZone,
  kind,
}: {
  readonly timeZone: string;
  readonly kind: 'gl' | 'cash';
}): JSX.Element {
  const today = todayLocal(timeZone);
  const accounts = useQueryProcedure<Account[]>(
    ACCOUNTING_PROCEDURES.accountList,
    {},
    kind === 'gl',
  );
  const banks = useQueryProcedure<CashBankAccount[]>(
    ACCOUNTING_PROCEDURES.cashBankList,
    { includeInactive: true },
    kind === 'cash',
  );
  const [targetId, setTargetId] = useState('');
  const [from, setFrom] = useState(firstOfMonth(today));
  const [to, setTo] = useState(today);
  const [query, setQuery] = useState<{ id: string; from: string; to: string } | null>(null);
  const pager = useCursorPager(query === null ? '' : `${query.id}|${query.from}|${query.to}`);
  const page = useQueryProcedure<LedgerPage>(
    kind === 'gl'
      ? ACCOUNTING_PROCEDURES.reportGeneralLedger
      : ACCOUNTING_PROCEDURES.reportCashBook,
    query === null
      ? {}
      : {
          ...(kind === 'gl' ? { accountId: query.id } : { cashBankAccountId: query.id }),
          from: query.from,
          to: query.to,
          limit: 100,
          ...(pager.cursor ? { cursor: pager.cursor } : {}),
        },
    query !== null,
  );
  const options =
    kind === 'gl'
      ? (accounts.data ?? [])
          .filter((a) => !a.isHeader)
          .map((a) => ({ id: a.id, label: `${a.code} — ${a.name}` }))
      : (banks.data ?? []).map((b) => ({ id: b.id, label: `${b.code} — ${b.name}` }));
  const submit = (e: FormEvent): void => {
    e.preventDefault();
    if (targetId !== '') setQuery({ id: targetId, from, to });
  };
  const data = page.data;
  return (
    <section className="card">
      <div className="card-head">
        <h2 className="card-title">{kind === 'gl' ? 'Buku besar (GL)' : 'Buku kas/bank'}</h2>
      </div>
      <div className="card-body stack">
        <form className="filter-bar" onSubmit={submit}>
          <label className="sr-only" htmlFor={`${kind}-target`}>
            {kind === 'gl' ? 'Akun' : 'Kas/bank'}
          </label>
          <select
            id={`${kind}-target`}
            className="select"
            value={targetId}
            onChange={(e) => setTargetId(e.target.value)}
          >
            <option value="">{kind === 'gl' ? '— pilih akun —' : '— pilih kas/bank —'}</option>
            {options.map((o) => (
              <option key={o.id} value={o.id}>
                {o.label}
              </option>
            ))}
          </select>
          <label className="row small">
            Dari
            <input
              type="date"
              className="input"
              value={from}
              onChange={(e) => setFrom(e.target.value)}
            />
          </label>
          <label className="row small">
            s.d.
            <input
              type="date"
              className="input"
              value={to}
              onChange={(e) => setTo(e.target.value)}
            />
          </label>
          <button
            type="submit"
            className="btn btn-primary btn-sm"
            disabled={targetId === '' || from === '' || to === ''}
          >
            Tampilkan
          </button>
        </form>
        {query === null ? (
          <p className="small muted">
            Pilih {kind === 'gl' ? 'akun' : 'kas/bank'} dan rentang tanggal.
          </p>
        ) : (
          <AsyncBoundary
            loading={page.loading && data === null}
            error={page.error}
            isEmpty={false}
            emptyTitle=""
            emptyText=""
            onRetry={page.reload}
          >
            {data !== null && (
              <>
                <p className="small muted">{data.label}</p>
                <div className="table-wrap">
                  <table className="table">
                    <thead>
                      <tr>
                        <th scope="col">Tanggal</th>
                        <th scope="col">Nomor</th>
                        <th scope="col">Keterangan</th>
                        <th scope="col" className="num">
                          Debit
                        </th>
                        <th scope="col" className="num">
                          Kredit
                        </th>
                        <th scope="col" className="num">
                          Saldo
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      <tr>
                        <td colSpan={5}>
                          <strong>Saldo awal</strong>
                        </td>
                        <td className="num">
                          <strong>{formatRupiah(data.openingBalance)}</strong>
                        </td>
                      </tr>
                      {data.lines.map((l, i) => (
                        <tr key={`${String(pager.page)}-${String(i)}`}>
                          <td className="small">{formatDocumentDate(l.accountingDate)}</td>
                          <td className="mono small">
                            {l.journalNumber}{' '}
                            {l.entryType === 'MANUAL' && <Badge tone="neutral">manual</Badge>}
                          </td>
                          <td>
                            {l.description}
                            {l.lineDescription !== null && (
                              <span className="small muted"> · {l.lineDescription}</span>
                            )}
                          </td>
                          <td className="num">
                            {Number(l.debit) === 0 ? '' : formatRupiah(l.debit)}
                          </td>
                          <td className="num">
                            {Number(l.credit) === 0 ? '' : formatRupiah(l.credit)}
                          </td>
                          <td className="num">{formatRupiah(l.runningBalance)}</td>
                        </tr>
                      ))}
                      {data.closingBalance !== null && (
                        <tr>
                          <td colSpan={5}>
                            <strong>Saldo akhir</strong>
                          </td>
                          <td className="num">
                            <strong>{formatRupiah(data.closingBalance)}</strong>
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>
                {data.lines.length === 0 && (
                  <p className="small muted">Tidak ada mutasi dalam rentang ini.</p>
                )}
                <Pager
                  page={pager.page}
                  nextCursor={data.nextCursor}
                  onNext={pager.next}
                  onPrev={pager.prev}
                />
              </>
            )}
          </AsyncBoundary>
        )}
      </div>
    </section>
  );
}

function TrialBalanceReport({ timeZone }: { readonly timeZone: string }): JSX.Element {
  const [asOf, setAsOf] = useState(todayLocal(timeZone));
  const [includeZero, setIncludeZero] = useState(false);
  const tb = useQueryProcedure<TrialBalance>(ACCOUNTING_PROCEDURES.reportTrialBalance, {
    asOf,
    includeZero,
  });
  const data = tb.data;
  const balanced = data !== null && data.totalDebit === data.totalCredit;
  return (
    <section className="card">
      <div className="card-head">
        <h2 className="card-title">Neraca saldo</h2>
        <div className="filter-bar">
          <label className="row small">
            Per tanggal
            <input
              type="date"
              className="input"
              value={asOf}
              onChange={(e) => setAsOf(e.target.value)}
            />
          </label>
          <label className="row small">
            <input
              type="checkbox"
              checked={includeZero}
              onChange={(e) => setIncludeZero(e.target.checked)}
            />
            Tampilkan saldo nol
          </label>
          <button type="button" className="btn btn-sm" onClick={tb.reload}>
            Muat ulang
          </button>
        </div>
      </div>
      <div className="card-body stack">
        <AsyncBoundary
          loading={tb.loading && data === null}
          error={tb.error}
          isEmpty={data !== null && data.rows.length === 0}
          emptyTitle="Belum ada saldo"
          emptyText="Belum ada jurnal yang diposting sampai tanggal ini."
          onRetry={tb.reload}
        >
          {data !== null && (
            <>
              <p className="small muted">{data.label}</p>
              {!balanced && (
                <Banner tone="danger" title="Neraca saldo tidak seimbang">
                  <p>Laporkan ke tim teknis; jurnal yang diposting seharusnya selalu seimbang.</p>
                </Banner>
              )}
              <div className="table-wrap">
                <table className="table">
                  <thead>
                    <tr>
                      <th scope="col">Kode</th>
                      <th scope="col">Akun</th>
                      <th scope="col" className="num">
                        Debit
                      </th>
                      <th scope="col" className="num">
                        Kredit
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.rows.map((r) => (
                      <tr key={r.accountId}>
                        <td className="mono">{r.code}</td>
                        <td>{r.name}</td>
                        <td className="num">
                          {Number(r.debitBalance) === 0 ? '' : formatRupiah(r.debitBalance)}
                        </td>
                        <td className="num">
                          {Number(r.creditBalance) === 0 ? '' : formatRupiah(r.creditBalance)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot>
                    <tr>
                      <th scope="row" colSpan={2}>
                        Total {balanced && <Badge tone="success">Seimbang</Badge>}
                      </th>
                      <td className="num">
                        <strong>{formatRupiah(data.totalDebit)}</strong>
                      </td>
                      <td className="num">
                        <strong>{formatRupiah(data.totalCredit)}</strong>
                      </td>
                    </tr>
                  </tfoot>
                </table>
              </div>
            </>
          )}
        </AsyncBoundary>
      </div>
    </section>
  );
}

function ExportCard({ timeZone }: { readonly timeZone: string }): JSX.Element {
  const { hasPermission } = useSession();
  const today = todayLocal(timeZone);
  const [kind, setKind] = useState<'JOURNAL' | 'GENERAL_LEDGER'>('JOURNAL');
  const [from, setFrom] = useState(firstOfMonth(today));
  const [to, setTo] = useState(today);
  const [last, setLast] = useState<{ filename: string; rowCount: number } | null>(null);
  // Ekspor tidak mengubah data: tanpa kunci idempotency (kontrak 07 §2.2).
  const exp = useMutationProcedure<Record<string, unknown>, ExportResult>(
    ACCOUNTING_PROCEDURES.exportCreate,
    { idempotent: false },
  );
  const submit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    const result = await exp.run({ kind, from, to });
    if (result !== null) {
      download(result);
      setLast({ filename: result.filename, rowCount: result.rowCount });
    }
  };
  if (!hasPermission('accounting.export.create')) {
    return (
      <Banner tone="info" title="Ekspor tidak tersedia">
        <p>Ekspor jurnal dan buku besar membutuhkan izin ekspor akuntansi.</p>
      </Banner>
    );
  }
  return (
    <section className="card">
      <div className="card-head">
        <h2 className="card-title">Ekspor CSV untuk akuntan</h2>
      </div>
      <form className="card-body stack" onSubmit={(e) => void submit(e)}>
        <p className="small muted">
          Hanya jurnal yang diposting, berdasarkan tanggal akuntansi. Maksimal 366 hari dan 50.000
          baris per berkas. Baris pertama berkas berisi label laporan operasional platform.
        </p>
        <div className="filter-bar">
          <label className="sr-only" htmlFor="exp-kind">
            Jenis ekspor
          </label>
          <select
            id="exp-kind"
            className="select"
            value={kind}
            onChange={(e) => setKind(e.target.value as 'JOURNAL' | 'GENERAL_LEDGER')}
          >
            <option value="JOURNAL">Jurnal (per baris)</option>
            <option value="GENERAL_LEDGER">Buku besar (semua akun)</option>
          </select>
          <label className="row small">
            Dari
            <input
              type="date"
              className="input"
              value={from}
              onChange={(e) => setFrom(e.target.value)}
            />
          </label>
          <label className="row small">
            s.d.
            <input
              type="date"
              className="input"
              value={to}
              onChange={(e) => setTo(e.target.value)}
            />
          </label>
        </div>
        <FormError error={exp.error} fields={[]} />
        {last !== null && exp.error === null && (
          <p className="small" role="status">
            Berkas <span className="mono">{last.filename}</span> diunduh ({last.rowCount} baris).
          </p>
        )}
        <div className="row">
          <SubmitButton
            pending={exp.pending}
            disabled={from === '' || to === ''}
            label="Unduh CSV"
            pendingLabel="Menyiapkan…"
          />
        </div>
      </form>
    </section>
  );
}
