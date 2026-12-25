/**
 * Layar Pembelian (SCR-023, S8a) — kontrak R1a `13` §9; FR-098, FR-099.
 *
 *  - "PO", "Supplier", dan "Belum ditagih" (GRNI) untuk pemegang `purchasing.read`.
 *  - "Penerimaan" untuk semua: scope gudang tidak tampil di `context.me`, jadi server yang
 *    menentukan PO dan penerimaan mana yang terlihat, dan apakah nilainya ikut dikirim.
 */
import { useState } from 'react';
import { useCompanyTimeZone } from '../lib/company.js';
import {
  PURCHASING_PROCEDURES,
  type OpenGrniReport,
  type PurchasingExport,
} from '../lib/contracts-purchasing.js';
import { download } from '../lib/download.js';
import { formatDocumentDate, formatRupiah } from '../lib/format.js';
import { useSession } from '../lib/session.js';
import { useMutationProcedure, useQueryProcedure } from '../lib/use-procedure.js';
import { FormError } from '../components/form.js';
import { Pager, useCursorPager } from '../components/pager.js';
import { AsyncBoundary, Banner, Spinner } from '../components/states.js';
import { PurchaseOrdersTab } from './purchasing-orders.js';
import { ReceiptsTab } from './purchasing-receipts.js';
import { SuppliersTab } from './purchasing-suppliers.js';

type Tab = 'po' | 'receipts' | 'suppliers' | 'grni';

export function PurchasingScreen(): JSX.Element {
  const { hasPermission } = useSession();
  const canRead = hasPermission('purchasing.read');
  const [tab, setTab] = useState<Tab>(canRead ? 'po' : 'receipts');
  const timeZone = useCompanyTimeZone();
  const tabs: readonly (readonly [Tab, string])[] = canRead
    ? [
        ['po', 'PO'],
        ['receipts', 'Penerimaan'],
        ['suppliers', 'Supplier'],
        ['grni', 'Belum ditagih'],
      ]
    : [['receipts', 'Penerimaan']];
  return (
    <div className="stack">
      <div className="page-head">
        <div>
          <h1 className="page-title">Pembelian</h1>
          <p className="page-subtitle">
            {canRead
              ? 'Pesanan pembelian (PO), penerimaan barang, supplier, dan barang yang belum ditagih.'
              : 'Terima barang dari supplier untuk gudang Anda.'}
          </p>
        </div>
      </div>
      <div className="row" role="tablist" aria-label="Bagian pembelian">
        {tabs.map(([key, label]) => (
          <button
            key={key}
            type="button"
            role="tab"
            id={`purchasing-tab-${key}`}
            aria-controls="purchasing-tabpanel"
            aria-selected={tab === key}
            className={tab === key ? 'btn btn-primary btn-sm' : 'btn btn-sm'}
            onClick={() => setTab(key)}
          >
            {label}
          </button>
        ))}
      </div>
      <div role="tabpanel" id="purchasing-tabpanel" aria-labelledby={`purchasing-tab-${tab}`}>
        {timeZone === null ? (
          <Banner tone="warning" title="Zona waktu company tidak diketahui">
            <p>Pilih company aktif lebih dulu.</p>
          </Banner>
        ) : tab === 'po' ? (
          <PurchaseOrdersTab timeZone={timeZone} />
        ) : tab === 'suppliers' ? (
          <SuppliersTab />
        ) : tab === 'grni' ? (
          <OpenGrniTab />
        ) : (
          <ReceiptsTab timeZone={timeZone} />
        )}
      </div>
    </div>
  );
}

function OpenGrniTab(): JSX.Element {
  const { hasPermission } = useSession();
  const pager = useCursorPager('grni');
  const report = useQueryProcedure<OpenGrniReport>(PURCHASING_PROCEDURES.openGrni, {
    ...(pager.cursor === undefined ? {} : { cursor: pager.cursor }),
    limit: 50,
  });
  const exp = useMutationProcedure<Record<string, never>, PurchasingExport>(
    PURCHASING_PROCEDURES.exportOpenGrni,
    { idempotent: false },
  );
  const [saved, setSaved] = useState<PurchasingExport | null>(null);
  const items = report.data?.items ?? [];
  const run = async (): Promise<void> => {
    const result = await exp.run({});
    if (result === null) return;
    download(result);
    setSaved(result);
  };
  return (
    <section className="card">
      <div className="card-head">
        <h2 className="card-title">Barang diterima, belum ditagih (GRNI)</h2>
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
        <p className="small muted">
          Tagihan supplier barang belum dapat dicatat di sini, jadi penerimaan tetap terbuka.
          Pembayarannya dicatat dengan jurnal manual ke Uang Muka Pembelian; gunakan daftar ini
          untuk rekonsiliasi dengan akuntan.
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
          emptyTitle="Tidak ada penerimaan terbuka"
          emptyText="Barang yang diterima dari PO tampil di sini sampai ditagih supplier."
          onRetry={report.reload}
        >
          <p>
            Total <strong>{formatRupiah(report.data?.total)}</strong>
          </p>
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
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
                </tr>
              </thead>
              <tbody>
                {items.map((r) => (
                  <tr key={r.goodsReceiptId}>
                    <td className="mono">{r.receiptNumber}</td>
                    <td className="mono">{r.poNumber}</td>
                    <td>{r.supplierName}</td>
                    <td className="small">{formatDocumentDate(r.documentDate)}</td>
                    <td className="num">{r.ageDays} hari</td>
                    <td className="num">{formatRupiah(r.value)}</td>
                  </tr>
                ))}
              </tbody>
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
