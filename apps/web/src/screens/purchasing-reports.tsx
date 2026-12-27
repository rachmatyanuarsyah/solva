/** Laporan pembelian (SCR-023, SCR-024; kontrak R1a `13` §8): GRNI, utang, dan titipan ongkir. */
import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import {
  PASS_THROUGH_WAIT_LABEL,
  PURCHASING_PROCEDURES,
  type OpenGrniReport,
  type OpenPassThroughReport,
  type OpenPayablesReport,
  type PurchasingExport,
} from '../lib/contracts-purchasing.js';
import { download } from '../lib/download.js';
import { formatDocumentDate, formatRupiah } from '../lib/format.js';
import { useSession } from '../lib/session.js';
import { useMutationProcedure, useQueryProcedure } from '../lib/use-procedure.js';
import { FormError } from '../components/form.js';
import { Pager, useCursorPager } from '../components/pager.js';
import { AsyncBoundary, Badge, Spinner } from '../components/states.js';
import { ReasonConfirm } from './inventory-doc-parts.js';
import { FocusPanel, Notice, useKeyPerInput, useStale } from './purchasing-common.js';

interface ReportPage<T> {
  readonly items: readonly T[];
  readonly nextCursor: string | null;
  readonly total: string;
}

/** Kerangka laporan: total seluruh laporan, tabel per halaman, dan unduhan CSV. */
function ReportCard<T>({
  title,
  intro,
  path,
  exportPath,
  emptyTitle,
  emptyText,
  notice = '',
  returned = 0,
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
  readonly head: ReactNode;
  readonly row: (item: T) => ReactNode;
}): JSX.Element {
  const { hasPermission } = useSession();
  const pager = useCursorPager(path);
  const report = useQueryProcedure<ReportPage<T>>(path, {
    ...(pager.cursor === undefined ? {} : { cursor: pager.cursor }),
    limit: 50,
  });
  const exp = useMutationProcedure<Record<string, never>, PurchasingExport>(exportPath, {
    idempotent: false,
  });
  const [saved, setSaved] = useState<PurchasingExport | null>(null);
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
        <Notice text={notice} />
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

export function OpenGrniTab(): JSX.Element {
  return (
    <ReportCard<OpenGrniReport['items'][number]>
      title="Barang diterima, belum ditagih (GRNI)"
      intro="Tagihan supplier barang belum dapat dicatat di sini, jadi penerimaan tetap terbuka. Pembayarannya dicatat dengan jurnal manual ke Uang Muka Pembelian; gunakan daftar ini untuk rekonsiliasi dengan akuntan."
      path={PURCHASING_PROCEDURES.openGrni}
      exportPath={PURCHASING_PROCEDURES.exportOpenGrni}
      emptyTitle="Tidak ada penerimaan terbuka"
      emptyText="Barang yang diterima dari PO tampil di sini sampai ditagih supplier."
      head={
        <>
          <th scope="col">Penerimaan</th>
          <th scope="col">PO</th>
          <th scope="col">Supplier</th>
          <th scope="col">Tanggal</th>
          <th scope="col" className="num">
            Umur
          </th>
          <th scope="col" className="num">
            Nilai
          </th>
        </>
      }
      row={(r) => (
        <tr key={r.goodsReceiptId}>
          <td>
            <span className="mono">{r.receiptNumber}</span>
            {r.opening && (
              <>
                {' '}
                <Badge tone="info">Saldo awal</Badge>
              </>
            )}
          </td>
          <td className="mono">{r.poNumber === '' ? '—' : r.poNumber}</td>
          <td>{r.supplierName}</td>
          <td className="small">{formatDocumentDate(r.documentDate)}</td>
          <td className="num">{r.ageDays} hari</td>
          <td className="num">{formatRupiah(r.value)}</td>
        </tr>
      )}
    />
  );
}

export function OpenPayablesTab({
  onOpen,
}: {
  readonly onOpen: (supplierBillId: string) => void;
}): JSX.Element {
  return (
    <ReportCard<OpenPayablesReport['items'][number]>
      title="Utang supplier terbuka"
      intro="Tagihan yang sudah diposting dan belum lunas, jatuh tempo terdekat dulu. Buka tagihannya untuk mencatat pembayaran."
      path={PURCHASING_PROCEDURES.openPayables}
      exportPath={PURCHASING_PROCEDURES.exportOpenPayables}
      emptyTitle="Tidak ada utang terbuka"
      emptyText="Tagihan kurir yang diposting tampil di sini sampai lunas."
      head={
        <>
          <th scope="col">Tagihan</th>
          <th scope="col">Supplier</th>
          <th scope="col">Jatuh tempo</th>
          <th scope="col" className="num">
            Total
          </th>
          <th scope="col" className="num">
            Sisa
          </th>
        </>
      }
      row={(r) => (
        <tr key={r.supplierBillId}>
          <td>
            <button
              type="button"
              className="btn btn-ghost btn-sm mono"
              onClick={() => onOpen(r.supplierBillId)}
            >
              {r.billNumber}
            </button>
            {r.opening && <Badge tone="info">Saldo awal</Badge>}
          </td>
          <td>{r.supplierName}</td>
          <td className="small">
            {formatDocumentDate(r.dueDate)}{' '}
            {r.daysOverdue > 0 && <Badge tone="danger">Lewat {r.daysOverdue} hari</Badge>}
          </td>
          <td className="num">{formatRupiah(r.total)}</td>
          <td className="num">{formatRupiah(r.remaining)}</td>
        </tr>
      )}
    />
  );
}

interface WaiveTarget {
  readonly fulfillmentId: string;
  readonly fulfillmentNumber: string;
  readonly orderNumber: string;
  readonly balance: string;
}

export function OpenPassThroughTab(): JSX.Element {
  const { hasPermission } = useSession();
  const canWaive = hasPermission('purchasing.payment.record');
  const [target, setTarget] = useState<WaiveTarget | null>(null);
  const [notice, setNotice] = useState('');
  const [returned, setReturned] = useState(0);
  const close = (message: string): void => {
    setTarget(null);
    setNotice(message);
    setReturned((n) => n + 1);
  };
  return (
    <div className="stack">
      <ReportCard<OpenPassThroughReport['items'][number]>
        title="Titipan ongkir terbuka"
        intro="Ongkir yang dibayar customer dan belum terpakai. Setelah semua paket order tertagih atau ditandai tidak akan ditagih, sisanya otomatis menjadi surplus dalam waktu sekitar satu jam."
        path={PURCHASING_PROCEDURES.openPassThrough}
        exportPath={PURCHASING_PROCEDURES.exportOpenPassThrough}
        emptyTitle="Tidak ada titipan terbuka"
        emptyText="Ongkir pesanan yang sudah dibayar tampil di sini sampai ditagih kurir."
        notice={notice}
        returned={returned}
        head={
          <>
            <th scope="col">Pesanan</th>
            <th scope="col">Diterima</th>
            <th scope="col" className="num">
              Ongkir
            </th>
            <th scope="col" className="num">
              Terpakai
            </th>
            <th scope="col" className="num">
              Saldo
            </th>
            <th scope="col">Menunggu</th>
          </>
        }
        row={(r) => (
          <tr key={r.orderId}>
            <td className="mono">{r.orderNumber}</td>
            <td className="small">
              {formatDocumentDate(r.collectedOn)}
              <div className="muted">{r.ageDays} hari</div>
            </td>
            <td className="num">{formatRupiah(r.collected)}</td>
            <td className="num">{formatRupiah(r.used)}</td>
            <td className="num">{formatRupiah(r.balance)}</td>
            <td>
              <div className="stack-sm">
                <span>{r.waitingFor.map((w) => PASS_THROUGH_WAIT_LABEL[w]).join(', ')}</span>
                {canWaive &&
                  r.fulfillments
                    .filter((f) => f.canWaive)
                    .map((f) => (
                      <button
                        key={f.fulfillmentId}
                        type="button"
                        className="btn btn-sm"
                        aria-label={`Tidak akan ditagih: ${f.fulfillmentNumber}`}
                        onClick={() => {
                          setNotice('');
                          setTarget({ ...f, orderNumber: r.orderNumber, balance: r.balance });
                        }}
                      >
                        Tidak akan ditagih{r.fulfillments.length > 1 && ` (${f.fulfillmentNumber})`}
                      </button>
                    ))}
              </div>
            </td>
          </tr>
        )}
      />
      {target !== null && (
        <section className="card" aria-label="Tandai tidak akan ditagih">
          <div className="card-body">
            <WaivePanel
              key={target.fulfillmentId}
              t={target}
              onDone={() => close(`${target.fulfillmentNumber} ditandai tidak akan ditagih.`)}
              onStale={() =>
                close(
                  `${target.fulfillmentNumber} sudah berubah. Data terbaru dimuat; periksa ulang.`,
                )
              }
              onCancel={() => close('')}
            />
          </div>
        </section>
      )}
    </div>
  );
}

function WaivePanel({
  t,
  onDone,
  onStale,
  onCancel,
}: {
  readonly t: WaiveTarget;
  readonly onDone: () => void;
  readonly onStale: () => void;
  readonly onCancel: () => void;
}): JSX.Element {
  const m = useMutationProcedure<Record<string, unknown>, unknown>(
    PURCHASING_PROCEDURES.waiveBilling,
    { idempotent: true },
  );
  useStale(m.error, onStale);
  const keyFor = useKeyPerInput(m.resetKey);
  const run = async (reason: string): Promise<void> => {
    keyFor(reason);
    if ((await m.run({ fulfillmentId: t.fulfillmentId, reason })) !== null) onDone();
  };
  return (
    <FocusPanel label={`Tandai ${t.fulfillmentNumber} tidak akan ditagih`}>
      <ReasonConfirm
        idPrefix="waive"
        title={`Tandai paket ${t.fulfillmentNumber} (pesanan ${t.orderNumber}) tidak akan ditagih?`}
        impact={[
          'Tanda ini tidak dapat dicabut.',
          `Bila semua paket pesanan selesai, sisa titipannya (sekarang ${formatRupiah(t.balance)}) menjadi pendapatan surplus.`,
          'Bila tagihannya ternyata datang, tagihan tetap dapat dicatat; sesudah penutupan menjadi beban penjual.',
        ]}
        confirmLabel="Tandai tidak akan ditagih"
        pendingLabel="Menandai…"
        pending={m.pending}
        error={m.error}
        onConfirm={(reason) => void run(reason)}
        onCancel={onCancel}
      />
    </FocusPanel>
  );
}
