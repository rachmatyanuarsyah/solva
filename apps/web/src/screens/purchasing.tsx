/**
 * Layar Pembelian (SCR-023, SCR-024) — kontrak R1a `13` §9; FR-079, FR-080, FR-098–FR-101.
 *
 *  - Semua tab selain "Penerimaan" untuk pemegang `purchasing.read`.
 *  - "Penerimaan" untuk semua: scope gudang tidak tampil di `context.me`, jadi server yang
 *    menentukan PO dan penerimaan mana yang terlihat, dan apakah nilainya ikut dikirim.
 */
import { useState } from 'react';
import { useCompanyTimeZone } from '../lib/company.js';
import { useSession } from '../lib/session.js';
import { Banner } from '../components/states.js';
import { SupplierBillsTab } from './purchasing-bills.js';
import { PurchaseOrdersTab } from './purchasing-orders.js';
import { ReceiptsTab } from './purchasing-receipts.js';
import { OpenGrniTab, OpenPassThroughTab, OpenPayablesTab } from './purchasing-reports.js';
import { SuppliersTab } from './purchasing-suppliers.js';

type Tab = 'po' | 'receipts' | 'suppliers' | 'bills' | 'payables' | 'passThrough' | 'grni';

export function PurchasingScreen(): JSX.Element {
  const { hasPermission } = useSession();
  const canRead = hasPermission('purchasing.read');
  const [tab, setTab] = useState<Tab>(canRead ? 'po' : 'receipts');
  // Tagihan yang dibuka dari laporan utang.
  const [billId, setBillId] = useState<string | null>(null);
  const timeZone = useCompanyTimeZone();
  const tabs: readonly (readonly [Tab, string])[] = canRead
    ? [
        ['po', 'PO'],
        ['receipts', 'Penerimaan'],
        ['suppliers', 'Supplier'],
        ['bills', 'Tagihan kurir'],
        ['payables', 'Utang'],
        ['passThrough', 'Titipan ongkir'],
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
              ? 'Pesanan pembelian (PO), penerimaan barang, tagihan kurir, dan pembayaran supplier.'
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
            onClick={() => {
              setBillId(null);
              setTab(key);
            }}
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
        ) : tab === 'bills' ? (
          <SupplierBillsTab key={billId ?? ''} timeZone={timeZone} initialBillId={billId} />
        ) : tab === 'payables' ? (
          <OpenPayablesTab
            onOpen={(id) => {
              setBillId(id);
              setTab('bills');
            }}
          />
        ) : tab === 'passThrough' ? (
          <OpenPassThroughTab />
        ) : tab === 'grni' ? (
          <OpenGrniTab />
        ) : (
          <ReceiptsTab timeZone={timeZone} />
        )}
      </div>
    </div>
  );
}
