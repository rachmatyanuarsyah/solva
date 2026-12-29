/**
 * Layar admin S4a — kontrak R1a `09` §5.1.
 *
 * Tab:
 *  - "Pesanan": daftar (nomor, tanggal, customer, total, status order/payment, batas waktu)
 *    dengan filter status/nomor/tanggal + paginasi kursor, dan detail (line, sumber harga,
 *    estimasi cost bila boleh, alamat + metode kirim dari snapshot, riwayat status).
 *  - "Pembayaran" (S5a, kontrak `10` §8): antrean review bukti transfer, receipt, tolak
 *    (`orders-payments.tsx`). Detail pesanan menampilkan bukti dan receipt.
 *  - "Order manual" (S5c, kontrak `10` §7.3, `order.createManual`): draft, tempatkan, buang
 *    (`orders-manual.tsx`). Order manual yang sudah ditempatkan ada di daftar pesanan dengan
 *    filter storefront "Order manual"; detail pesanan memuat unggah bukti oleh staf.
 *  - "Refund" (S9, kontrak `12` §7, `refund.read`, `orders-refunds.tsx`): rekening customer,
 *    persetujuan, dan pembayaran refund.
 *  - "Fulfillment" (S7a, kontrak `11` §7, `orders-fulfillment.tsx`): antrean dan aksi gudang.
 *    Detail pesanan memuat fulfillment, invoice, dan batal per qty dengan pratinjau refund.
 *  - "Pengiriman" (S7b, kontrak `11` §8.9, `orders-shipments.tsx`): resi dan status paket. Detail
 *    pesanan memuat paket dan riwayatnya.
 *  - "Metode kirim": per storefront; tambah PICKUP/FLAT_RATE, ubah tarif/catatan/status, dan
 *    prioritas gudang.
 *
 * Hak akses ditegakkan server: scope gudang hanya melihat order gudangnya, payment butuh
 * `payment.read`, PII asli butuh `customer.read`, cost butuh `inventory.cost.read`. Layar
 * menampilkan apa yang dikirim server dan state "tanpa izin" dari jawabannya.
 */
import { useState } from 'react';
import type { FormEvent } from 'react';
import {
  ORDER_PROCEDURES,
  ORDER_REASON_LABEL,
  ORDER_STATUS_LABEL,
  PAYMENT_STATUS_LABEL,
  PRICE_SOURCE_LABEL,
} from '../lib/contracts-orders.js';
import type {
  OrderDetail,
  OrderListResult,
  ShippingMethod,
  StorefrontOption,
} from '../lib/contracts-orders.js';
import { formatDateTime, formatQuantity, formatRupiah, parseRupiahInput } from '../lib/format.js';
import { OPENING_PROCEDURES } from '../lib/contracts-opening.js';
import { describeError, isApiError } from '../lib/errors.js';
import { useMutationProcedure, useQueryProcedure } from '../lib/use-procedure.js';
import { useDebounced } from '../lib/use-debounced.js';
import { useSession } from '../lib/session.js';
import { useCompanyTimeZone } from '../lib/company.js';
import { AsyncBoundary, Badge, Banner } from '../components/states.js';
import { ConfirmBar, Field, FormError, SubmitButton } from '../components/form.js';
import { Pager, useCursorPager } from '../components/pager.js';
import { PROOF_STATUS_LABEL, REFUND_REASON_LABEL } from '../lib/contracts-payments.js';
import type { CancelOrderResult } from '../lib/contracts-payments.js';
import { ReasonConfirm } from './inventory-doc-parts.js';
import { FocusPanel, useKeyPerInput } from './purchasing-common.js';
import { PaymentsTab } from './orders-payments.js';
import { ManualOrdersTab, StaffProofUpload } from './orders-manual.js';
import {
  FulfillmentTab,
  OrderFulfillments,
  QtyInput,
  WarehousePriorityCard,
  readQtyInputs,
} from './orders-fulfillment.js';
import { OrderAttribution } from './orders-attribution.js';
import { OrderShipments, ShipmentsTab } from './orders-shipments.js';
import { RefundsTab } from './orders-refunds.js';
import { refundStatusText } from '../lib/contracts-refunds.js';
import { FULFILLMENT_PROCEDURES } from '../lib/contracts-fulfillment.js';
import type {
  CancelLineInput,
  CancelLinesPreview,
  CancelLinesResult,
} from '../lib/contracts-fulfillment.js';

const STOREFRONT_MANAGE = 'storefront.manage';

type Tab = 'orders' | 'manual' | 'payments' | 'refunds' | 'fulfillment' | 'shipments' | 'shipping';

export function OrdersScreen(): JSX.Element {
  const [tab, setTab] = useState<Tab>('orders');
  const { hasPermission } = useSession();
  // Antrean butuh payment.proof.review; kartu review memanggil payment.get (payment.read).
  const canReview = hasPermission('payment.proof.review') && hasPermission('payment.read');
  const canManual = hasPermission('order.createManual');
  const canRefund = hasPermission('refund.read');
  const canFulfill = hasPermission('fulfillment.read');
  const timeZone = useCompanyTimeZone();
  return (
    <div className="stack">
      <div className="page-head">
        <div>
          <h1 className="page-title">Pesanan</h1>
          <p className="page-subtitle">
            Pesanan dari toko online, review bukti transfer, refund, penyerahan barang, pengiriman,
            dan metode kirim per storefront.
          </p>
        </div>
      </div>
      <div className="row" role="tablist" aria-label="Bagian pesanan">
        {(
          [
            ['orders', 'Pesanan'],
            ...(canManual ? ([['manual', 'Order manual']] as const) : []),
            ...(canReview ? ([['payments', 'Pembayaran']] as const) : []),
            ...(canRefund ? ([['refunds', 'Refund']] as const) : []),
            ...(canFulfill
              ? ([
                  ['fulfillment', 'Fulfillment'],
                  ['shipments', 'Pengiriman'],
                ] as const)
              : []),
            ['shipping', 'Metode kirim'],
          ] as const
        ).map(([key, label]) => (
          <button
            key={key}
            type="button"
            role="tab"
            id={`orders-tab-${key}`}
            aria-controls="orders-tabpanel"
            aria-selected={tab === key}
            className={tab === key ? 'btn btn-primary btn-sm' : 'btn btn-sm'}
            onClick={() => setTab(key)}
          >
            {label}
          </button>
        ))}
      </div>
      <div role="tabpanel" id="orders-tabpanel" aria-labelledby={`orders-tab-${tab}`}>
        {timeZone === null ? (
          <Banner tone="warning" title="Zona waktu company tidak diketahui">
            <p>Pilih company aktif lebih dulu.</p>
          </Banner>
        ) : tab === 'orders' ? (
          <OrdersTab timeZone={timeZone} />
        ) : tab === 'manual' ? (
          <ManualOrdersTab timeZone={timeZone} />
        ) : tab === 'payments' ? (
          <PaymentsTab timeZone={timeZone} />
        ) : tab === 'refunds' ? (
          <RefundsTab timeZone={timeZone} />
        ) : tab === 'fulfillment' ? (
          <FulfillmentTab timeZone={timeZone} />
        ) : tab === 'shipments' ? (
          <ShipmentsTab timeZone={timeZone} />
        ) : (
          <ShippingTab />
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Pesanan
// ---------------------------------------------------------------------------

function OrdersTab({ timeZone }: { readonly timeZone: string }): JSX.Element {
  const [status, setStatus] = useState('');
  const [storefrontId, setStorefrontId] = useState('');
  // Filter storefront hanya tampil bila boleh membaca daftar storefront (storefront.read).
  const storefronts = useQueryProcedure<StorefrontOption[]>(
    ORDER_PROCEDURES.shippingStorefronts,
    {},
  );
  const storefrontName = new Map(
    (storefronts.data ?? []).map((s) => [
      s.id,
      s.kind === 'MANUAL_ORDER' ? 'Order manual' : s.name,
    ]),
  );
  const [orderNumber, setOrderNumber] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [selected, setSelected] = useState<string | null>(null);
  const filter = {
    ...(status === '' ? {} : { status }),
    ...(storefrontId === '' ? {} : { storefrontId }),
    ...(orderNumber.trim() === '' ? {} : { orderNumber: orderNumber.trim().toUpperCase() }),
    ...(from === '' ? {} : { from }),
    ...(to === '' ? {} : { to }),
  };
  const pager = useCursorPager(JSON.stringify(filter));
  const list = useQueryProcedure<OrderListResult>(ORDER_PROCEDURES.orderList, {
    ...filter,
    ...(pager.cursor === undefined ? {} : { cursor: pager.cursor }),
    limit: 50,
  });
  const items = list.data?.items ?? [];
  return (
    <div className="stack">
      <section className="card">
        <div className="card-head">
          <h2 className="card-title">Daftar pesanan</h2>
          <div className="filter-bar">
            <label className="small" htmlFor="ord-status">
              Status
            </label>
            <select
              id="ord-status"
              className="input"
              value={status}
              onChange={(e) => setStatus(e.target.value)}
            >
              <option value="">Semua</option>
              {Object.entries(ORDER_STATUS_LABEL).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </select>
            {(storefronts.data?.length ?? 0) > 1 && (
              <select
                className="input"
                aria-label="Storefront"
                value={storefrontId}
                onChange={(e) => setStorefrontId(e.target.value)}
              >
                <option value="">Semua storefront</option>
                {(storefronts.data ?? []).map((sf) => (
                  <option key={sf.id} value={sf.id}>
                    {sf.kind === 'MANUAL_ORDER' ? 'Order manual' : sf.name}
                  </option>
                ))}
              </select>
            )}
            <input
              className="input mono"
              aria-label="Nomor pesanan"
              placeholder="SO-2026-…"
              value={orderNumber}
              onChange={(e) => setOrderNumber(e.target.value)}
            />
            <input
              className="input"
              type="date"
              aria-label="Dari tanggal"
              value={from}
              onChange={(e) => setFrom(e.target.value)}
            />
            <input
              className="input"
              type="date"
              aria-label="Sampai tanggal"
              value={to}
              onChange={(e) => setTo(e.target.value)}
            />
            <button type="button" className="btn btn-sm" onClick={list.reload}>
              Muat ulang
            </button>
          </div>
        </div>
        <div className="card-body stack">
          <AsyncBoundary
            loading={list.loading && list.data === null}
            error={list.error}
            isEmpty={items.length === 0}
            emptyTitle="Belum ada pesanan"
            emptyText="Pesanan dari checkout toko online tampil di sini."
            onRetry={list.reload}
          >
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th scope="col">Nomor</th>
                    <th scope="col">Tanggal</th>
                    <th scope="col">Customer</th>
                    {storefrontName.size > 1 && <th scope="col">Storefront</th>}
                    <th scope="col" className="num">
                      Total
                    </th>
                    <th scope="col">Status</th>
                    <th scope="col">Pembayaran</th>
                    <th scope="col">Batas bayar</th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((o) => (
                    <tr key={o.id} aria-selected={selected === o.id}>
                      <td>
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm mono"
                          onClick={() => setSelected(o.id)}
                        >
                          {o.orderNumber}
                        </button>
                        {o.isOpening && <Badge tone="info">Saldo awal</Badge>}
                      </td>
                      <td className="small">{formatDateTime(o.placedAt, timeZone)}</td>
                      <td>{o.customerName}</td>
                      {storefrontName.size > 1 && (
                        <td className="small">{storefrontName.get(o.storefrontId) ?? '—'}</td>
                      )}
                      <td className="num">{formatRupiah(o.totalAmount)}</td>
                      <td>
                        <Badge tone={o.status === 'PLACED' ? 'warning' : 'neutral'}>
                          {ORDER_STATUS_LABEL[o.status] ?? o.status}
                        </Badge>
                      </td>
                      <td className="small">
                        {o.paymentStatus === null
                          ? '—'
                          : (PAYMENT_STATUS_LABEL[o.paymentStatus] ?? o.paymentStatus)}
                      </td>
                      <td className="small">
                        {o.isOpening ? '—' : formatDateTime(o.paymentDeadlineAt, timeZone)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <Pager
              page={pager.page}
              nextCursor={list.data?.nextCursor}
              onNext={pager.next}
              onPrev={pager.prev}
            />
          </AsyncBoundary>
        </div>
      </section>
      {selected !== null && (
        <OrderDetailCard
          key={selected}
          orderId={selected}
          timeZone={timeZone}
          onClose={() => setSelected(null)}
        />
      )}
    </div>
  );
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function OrderDetailCard({
  orderId,
  timeZone,
  onClose,
}: {
  readonly orderId: string;
  readonly timeZone: string;
  readonly onClose: () => void;
}): JSX.Element {
  const detail = useQueryProcedure<OrderDetail>(ORDER_PROCEDURES.orderGet, { orderId });
  const { hasPermission } = useSession();
  const o = detail.data;
  // Hasil batal disimpan di sini: setelah reload, status CANCELLED melepas panel batal.
  const [cancelled, setCancelled] = useState<CancelOrderResult | null>(null);
  const [linesCancelled, setLinesCancelled] = useState<CancelLinesResult | null>(null);
  const [uploaded, setUploaded] = useState(false);
  const [voided, setVoided] = useState(false);
  const showCost = o?.lines.some((l) => 'estimatedUnitCost' in l) ?? false;
  return (
    <section className="card" aria-label="Detail pesanan">
      <div className="card-head">
        <h2 className="card-title">{o === null ? 'Detail pesanan' : o.orderNumber}</h2>
        <button type="button" className="btn btn-sm" onClick={onClose}>
          Tutup
        </button>
      </div>
      <div className="card-body stack">
        <AsyncBoundary
          loading={detail.loading && o === null}
          error={detail.error}
          isEmpty={false}
          emptyTitle=""
          emptyText=""
          onRetry={detail.reload}
        >
          {o !== null && (
            <>
              {o.isOpening && (
                <p className="small">
                  <Badge tone="info">Saldo awal</Badge> Pesanan lama yang sudah dibayar sebelum
                  company memakai Solva.
                </p>
              )}
              <div className="grid-2">
                <div className="stack-sm">
                  <h3 className="card-title">Customer</h3>
                  <p>
                    {o.customer.fullName}
                    <br />
                    <span className="small">{o.customer.email}</span>
                    <br />
                    <span className="small mono">{o.customer.phone}</span>
                  </p>
                  {!o.customer.unmasked && (
                    <p className="small muted">Data kontak disamarkan (butuh customer.read).</p>
                  )}
                </div>
                <div className="stack-sm">
                  <h3 className="card-title">Pengiriman</h3>
                  <p>
                    {text(o.shippingMethod?.['name'])}{' '}
                    <span className="small muted">({text(o.shippingMethod?.['methodType'])})</span>
                    <br />
                    <span className="small">
                      Ongkir {formatRupiah(text(o.shippingMethod?.['fee']) || null)}
                      {text(o.shippingMethod?.['pickupNote']) !== '' &&
                        ` · ${text(o.shippingMethod?.['pickupNote'])}`}
                    </span>
                  </p>
                  {o.address !== null && (
                    <p className="small">
                      {[
                        text(o.address['recipientName']),
                        text(o.address['line1']),
                        text(o.address['line2']),
                        text(o.address['district']),
                        text(o.address['city']),
                        text(o.address['province']),
                        text(o.address['postalCode']),
                      ]
                        .filter((x) => x !== '')
                        .join(', ')}
                    </p>
                  )}
                </div>
              </div>
              <div className="table-wrap">
                <table className="table">
                  <thead>
                    <tr>
                      <th scope="col">#</th>
                      <th scope="col">Produk</th>
                      <th scope="col" className="num">
                        Qty
                      </th>
                      <th scope="col" className="num">
                        Harga
                      </th>
                      <th scope="col">Sumber harga</th>
                      <th scope="col" className="num">
                        Jumlah
                      </th>
                      {showCost && (
                        <th scope="col" className="num">
                          Estimasi cost
                        </th>
                      )}
                    </tr>
                  </thead>
                  <tbody>
                    {o.lines.map((l) => (
                      <tr key={l.lineNo}>
                        <td>{l.lineNo}</td>
                        <td>
                          {l.productName} — {l.skuName}
                          <br />
                          <span className="small mono muted">{l.skuCode}</span>
                        </td>
                        <td className="num">
                          {formatQuantity(l.qty)}
                          {/[1-9]/.test(l.qtyCancelled) && (
                            <>
                              <br />
                              <span className="small muted">
                                batal {formatQuantity(l.qtyCancelled)}
                              </span>
                            </>
                          )}
                        </td>
                        <td className="num">{formatRupiah(l.unitPrice)}</td>
                        <td className="small">
                          {PRICE_SOURCE_LABEL[l.priceSource] ?? l.priceSource}
                        </td>
                        <td className="num">{formatRupiah(l.lineGrossAmount)}</td>
                        {showCost && (
                          <td className="num">
                            {'estimatedUnitCost' in l
                              ? l.estimatedUnitCost === null
                                ? 'belum ada'
                                : formatRupiah(l.estimatedUnitCost)
                              : '—'}
                          </td>
                        )}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {o.hiddenLineCount > 0 && (
                <p className="small muted">
                  {o.hiddenLineCount} baris di gudang lain disembunyikan (scope gudang).
                </p>
              )}
              <dl className="grid-2 small">
                {o.totals === null ? (
                  <>
                    <dt>Total</dt>
                    <dd>— (scope gudang: total memuat baris gudang lain)</dd>
                  </>
                ) : (
                  <>
                    <dt>Subtotal</dt>
                    <dd>{formatRupiah(o.totals.subtotal)}</dd>
                    <dt>Ongkir</dt>
                    <dd>{formatRupiah(o.totals.shipping)}</dd>
                    <dt>Pajak{o.totals.pricesIncludeTax ? ' (termasuk dalam harga)' : ''}</dt>
                    <dd>{formatRupiah(o.totals.tax)}</dd>
                    <dt>Total</dt>
                    <dd>
                      <strong>{formatRupiah(o.totals.total)}</strong>
                    </dd>
                  </>
                )}
                <dt>Pembayaran</dt>
                <dd>
                  {!o.paymentVisible
                    ? '— (butuh payment.read)'
                    : o.payment === null
                      ? 'Belum ada pembayaran'
                      : o.payment.method === 'OPENING_DEPOSIT'
                        ? `${PAYMENT_STATUS_LABEL[o.payment.status] ?? o.payment.status}${o.payment.status === 'CANCELLED' ? '' : ' · dibayar sebelum memakai Solva'}`
                        : `${PAYMENT_STATUS_LABEL[o.payment.status] ?? o.payment.status} · tagihan ${formatRupiah(o.payment.amountDue)} · batas ${formatDateTime(o.payment.deadlineAt, timeZone)}`}
                </dd>
              </dl>
              {o.paymentProofs !== null &&
                (o.paymentProofs.openingDeposit !== null ||
                  o.paymentProofs.proofs.length > 0 ||
                  o.paymentProofs.receipts.length > 0 ||
                  o.paymentProofs.refunds.length > 0) && (
                  <div className="stack-sm">
                    <h3 className="card-title">Bukti dan receipt</h3>
                    <ul className="small">
                      {o.paymentProofs.openingDeposit !== null && (
                        <li>
                          Deposit saldo awal: barang{' '}
                          {formatRupiah(o.paymentProofs.openingDeposit.goods)} · ongkir{' '}
                          {formatRupiah(o.paymentProofs.openingDeposit.shipping)} · dicatat{' '}
                          {formatDateTime(o.paymentProofs.openingDeposit.recordedAt, timeZone)}
                        </li>
                      )}
                      {o.paymentProofs.proofs.map((x) => (
                        <li key={x.id}>
                          Bukti {formatDateTime(x.uploadedAt, timeZone)} —{' '}
                          {PROOF_STATUS_LABEL[x.status] ?? x.status}
                          {x.rejectReason !== null && ` · ${x.rejectReason}`}
                        </li>
                      ))}
                      {o.paymentProofs.receipts.map((r) => (
                        <li key={r.id}>
                          Receipt {formatRupiah(r.amount)} · transfer {r.transferDate}
                        </li>
                      ))}
                      {o.paymentProofs.refunds.map((r) => (
                        <li key={r.id}>
                          Refund {formatRupiah(r.amount)} ·{' '}
                          {REFUND_REASON_LABEL[r.reason] ?? r.reason} · {refundStatusText(r)}
                        </li>
                      ))}
                    </ul>
                    <p className="small">
                      Diterima {formatRupiah(o.paymentProofs.amountReceived)}
                      {o.paymentProofs.partiallyReceived && ' (sebagian)'}
                    </p>
                  </div>
                )}
              {!['PLACED', 'EXPIRED', 'DRAFT'].includes(o.status) && (
                <>
                  <OrderFulfillments orderId={o.id} version={o.updatedAt} />
                  <OrderShipments orderId={o.id} version={o.updatedAt} timeZone={timeZone} />
                </>
              )}
              <div className="stack-sm">
                <h3 className="card-title">Riwayat status</h3>
                <ul className="small">
                  {o.history.map((h) => (
                    <li key={h.id}>
                      {formatDateTime(h.occurredAt, timeZone)} —{' '}
                      {h.fromStatus === null
                        ? ''
                        : `${ORDER_STATUS_LABEL[h.fromStatus] ?? h.fromStatus} → `}
                      {ORDER_STATUS_LABEL[h.toStatus] ?? h.toStatus} ({h.actorType})
                      {h.reason !== null && ` · ${ORDER_REASON_LABEL[h.reason] ?? h.reason}`}
                    </li>
                  ))}
                </ul>
              </div>
              <OrderAttribution order={o} timeZone={timeZone} onChanged={detail.reload} />
              {cancelled !== null && (
                <Banner tone="info" title="Pesanan dibatalkan">
                  <p>
                    Payment:{' '}
                    {cancelled.paymentStatus === null
                      ? '—'
                      : (PAYMENT_STATUS_LABEL[cancelled.paymentStatus] ?? cancelled.paymentStatus)}
                    {cancelled.refundId !== null && ' · refund diajukan (diproses di tab Refund)'}
                  </p>
                </Banner>
              )}
              {linesCancelled !== null && (
                <Banner tone="info" title="Barang dibatalkan">
                  <p>
                    {linesCancelled.refundAmount === null
                      ? 'Tidak ada dana yang direfund.'
                      : `Refund ${formatRupiah(linesCancelled.refundAmount)} diajukan.`}
                  </p>
                </Banner>
              )}
              {voided && (
                <Banner tone="info" title="Pesanan saldo awal dihapus">
                  <p>Depositnya dipindahkan ke Ekuitas Saldo Awal. Tidak ada refund.</p>
                </Banner>
              )}
              {uploaded && (
                <Banner tone="info" title="Bukti terunggah">
                  <p>Bukti masuk antrean review di tab Pembayaran.</p>
                </Banner>
              )}
              {canStaffUpload(
                o,
                hasPermission('payment.proof.review') && hasPermission('payment.read'),
              ) && (
                <StaffProofUpload
                  orderId={o.id}
                  onUploaded={() => {
                    setUploaded(true);
                    detail.reload();
                  }}
                />
              )}
              {['CONFIRMED', 'IN_FULFILLMENT', 'PARTIALLY_FULFILLED'].includes(o.status) &&
                o.hiddenLineCount === 0 && (
                  <CancelLinesPanel
                    key={o.updatedAt}
                    order={o}
                    onDone={(r) => {
                      setLinesCancelled(r);
                      detail.reload();
                    }}
                  />
                )}
              {o.isOpening && o.status === 'CONFIRMED' && o.hiddenLineCount === 0 && (
                <VoidOpeningPanel
                  key={`void-${o.updatedAt}`}
                  order={o}
                  onDone={() => {
                    setVoided(true);
                    detail.reload();
                  }}
                  onStale={detail.reload}
                />
              )}
              {['PLACED', 'CONFIRMED', 'IN_FULFILLMENT'].includes(o.status) && (
                <CancelOrderPanel
                  order={o}
                  onDone={(r) => {
                    setCancelled(r);
                    detail.reload();
                  }}
                />
              )}
            </>
          )}
        </AsyncBoundary>
      </div>
    </section>
  );
}

/**
 * Batal order penuh (kontrak R1a `10` §6.3): permission `order.cancel`, alasan 3–500, dampak
 * ditulis sebelum konfirmasi. Server menegakkan status dan izin.
 */
function CancelOrderPanel({
  order,
  onDone,
}: {
  readonly order: OrderDetail;
  readonly onDone: (r: CancelOrderResult) => void;
}): JSX.Element | null {
  const { hasPermission } = useSession();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  const mutation = useMutationProcedure<{ orderId: string; reason: string }, CancelOrderResult>(
    ORDER_PROCEDURES.orderCancel,
    { idempotent: true },
  );
  if (!hasPermission('order.cancel')) return null;
  if (!open) {
    return (
      <div className="row">
        <button type="button" className="btn btn-danger btn-sm" onClick={() => setOpen(true)}>
          Batalkan pesanan
        </button>
      </div>
    );
  }
  const received = hasReceived(order);
  const valid = reason.trim().length >= 3 && reason.trim().length <= 500;
  return (
    <div className="stack-sm">
      <Field
        id="cancel-reason"
        label="Alasan pembatalan"
        hint="3–500 karakter. Tidak ditampilkan ke customer."
        error={mutation.error}
      >
        <textarea
          id="cancel-reason"
          className="input"
          rows={2}
          maxLength={500}
          value={reason}
          onChange={(e) => {
            mutation.resetKey();
            setReason(e.target.value);
          }}
        />
      </Field>
      <ConfirmBar
        title="Batalkan pesanan ini?"
        tone="danger"
        impact={[
          'Reservasi stok dilepas.',
          'Bukti transfer yang menunggu review ditolak.',
          // Penerimaan hanya diketahui dengan payment.read; tanpa itu kalimat netral.
          order.status !== 'PLACED'
            ? 'Status pembayaran belum berubah; dana yang belum diajukan refund diajukan refund.'
            : received === null
              ? 'Payment dibatalkan; dana yang sudah diterima (bila ada) diajukan refund.'
              : received
                ? 'Payment dibatalkan; dana yang sudah diterima diajukan refund.'
                : 'Payment dibatalkan.',
          'Tidak dapat diurungkan.',
        ]}
        confirmLabel="Batalkan pesanan"
        pendingLabel="Membatalkan…"
        pending={mutation.pending}
        confirmDisabled={!valid}
        error={mutation.error}
        fields={['reason']}
        onConfirm={() => {
          void mutation.run({ orderId: order.id, reason: reason.trim() }).then((r) => {
            if (r !== null) onDone(r);
          });
        }}
        onCancel={() => setOpen(false)}
      />
    </div>
  );
}

/**
 * Pesanan lama yang uangnya tidak pernah ada (kontrak R1a `14` §6): deposit dikembalikan ke
 * ekuitas, bukan refund. Berbeda dari batal biasa, yang mengajukan refund ke customer.
 */
function VoidOpeningPanel({
  order,
  onDone,
  onStale,
}: {
  readonly order: OrderDetail;
  readonly onDone: () => void;
  readonly onStale: () => void;
}): JSX.Element | null {
  const { hasPermission } = useSession();
  const [open, setOpen] = useState(false);
  const m = useMutationProcedure<
    { orderId: string; expectedUpdatedAt: string; reason: string },
    unknown
  >(OPENING_PROCEDURES.voidOrder, { idempotent: true });
  const keyFor = useKeyPerInput(m.resetKey);
  if (!hasPermission('accounting.openingBalance.approve')) return null;
  if (!open) {
    return (
      <div className="row">
        <button type="button" className="btn btn-sm" onClick={() => setOpen(true)}>
          Hapus dari saldo awal
        </button>
      </div>
    );
  }
  const stale = isApiError(m.error) && m.error.details?.['reason'] === 'STALE_ORDER';
  const run = async (reason: string): Promise<void> => {
    keyFor(reason);
    const input = { orderId: order.id, expectedUpdatedAt: order.updatedAt, reason };
    if ((await m.run(input)) !== null) onDone();
  };
  return (
    <FocusPanel label="Hapus pesanan dari saldo awal">
      <div className="stack-sm">
        <ReasonConfirm
          idPrefix="opening-void"
          title={`Hapus ${order.orderNumber} dari saldo awal?`}
          impact={[
            'Hanya bila uangnya tidak pernah diterima atau pesanannya salah ketik.',
            'Pesanan dibatalkan tanpa refund dan tanpa email; stok yang dipesan dilepas.',
            'Deposit customer dan titipan ongkir pindah ke Ekuitas Saldo Awal di periode berjalan.',
            'Setelah ini seluruh saldo awal tidak dapat dibalik lagi. Bila banyak yang salah, balikkan seluruh dokumen di Akuntansi → Saldo awal.',
            'Bila uangnya memang diterima, pakai "Batalkan pesanan" supaya refund diajukan.',
          ]}
          confirmLabel="Hapus dari saldo awal"
          pendingLabel="Menghapus…"
          pending={m.pending}
          error={m.error}
          onConfirm={(reason) => void run(reason)}
          onCancel={() => setOpen(false)}
        />
        {stale && (
          <button type="button" className="btn btn-sm" onClick={onStale}>
            Muat data terbaru
          </button>
        )}
      </div>
    </FocusPanel>
  );
}

/**
 * Batal per qty (kontrak R1a `11` §6): permission `order.cancel`. Nilai refund dihitung server
 * lewat `order.cancelLinesPreview`; konfirmasi menunggu pratinjau untuk isian yang sama.
 */
function CancelLinesPanel({
  order,
  onDone,
}: {
  readonly order: OrderDetail;
  readonly onDone: (r: CancelLinesResult) => void;
}): JSX.Element | null {
  const { hasPermission } = useSession();
  const [open, setOpen] = useState(false);
  const [qty, setQty] = useState<Readonly<Record<string, string>>>({});
  const [reason, setReason] = useState('');
  const mutation = useMutationProcedure<
    {
      orderId: string;
      expectedUpdatedAt: string;
      lines: readonly CancelLineInput[];
      reason: string;
    },
    CancelLinesResult
  >(FULFILLMENT_PROCEDURES.cancelLines, { idempotent: true });
  const lines =
    readQtyInputs(qty)?.map((l): CancelLineInput => ({ orderLineId: l.id, qty: l.qty })) ?? null;
  const ready = lines !== null && lines.length > 0;
  // Pratinjau menunggu jeda ketik; konfirmasi hanya untuk isian yang sudah dihitung.
  const wanted = JSON.stringify(lines ?? []);
  const settled = useDebounced(wanted);
  const preview = useQueryProcedure<CancelLinesPreview>(
    FULFILLMENT_PROCEDURES.cancelLinesPreview,
    { orderId: order.id, lines: JSON.parse(settled) as CancelLineInput[] },
    open && ready && settled === wanted,
  );
  const cancellable = order.lines.filter((l) => /[1-9]/.test(l.qtyOpen));
  if (!hasPermission('order.cancel') || cancellable.length === 0) return null;
  if (!open) {
    return (
      <div className="row">
        <button type="button" className="btn btn-sm" onClick={() => setOpen(true)}>
          Batalkan sebagian barang
        </button>
      </div>
    );
  }
  const p = preview.data;
  const reasonLength = [...reason.trim()].length;
  return (
    <div className="stack-sm">
      <h3 className="card-title">Batalkan sebagian barang</h3>
      <p className="small muted">Hanya barang yang belum diserahkan yang dapat dibatalkan.</p>
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th scope="col">Produk</th>
              <th scope="col" className="num">
                Dipesan
              </th>
              <th scope="col" className="num">
                Dapat dibatalkan
              </th>
              <th scope="col" className="num">
                Batalkan
              </th>
            </tr>
          </thead>
          <tbody>
            {cancellable.map((l) => (
              <tr key={l.id}>
                <td>
                  {l.productName} — {l.skuName}
                </td>
                <td className="num">{formatQuantity(l.qty)}</td>
                <td className="num">{formatQuantity(l.qtyOpen)}</td>
                <td className="num">
                  <QtyInput
                    id={l.id}
                    label={`Qty dibatalkan untuk ${l.skuCode}`}
                    value={qty[l.id] ?? ''}
                    onChange={(v) => {
                      mutation.resetKey();
                      setQty((q) => ({ ...q, [l.id]: v }));
                    }}
                  />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <Field
        id="cancel-lines-reason"
        label="Alasan pembatalan"
        hint="3–500 karakter. Tidak ditampilkan ke customer."
        error={mutation.error}
      >
        <textarea
          id="cancel-lines-reason"
          className="input"
          rows={2}
          maxLength={500}
          value={reason}
          onChange={(e) => {
            mutation.resetKey();
            setReason(e.target.value);
          }}
        />
      </Field>
      {ready && preview.error !== null && (
        <Banner tone="danger" title="Tidak dapat dibatalkan">
          <p>{describeError(preview.error)}</p>
        </Banner>
      )}
      {ready && preview.error === null && p === null && (
        <p className="small muted" role="status">
          Menghitung refund…
        </p>
      )}
      {(!ready || p === null) && (
        <div className="row">
          <button type="button" className="btn btn-ghost" onClick={() => setOpen(false)}>
            Batal
          </button>
        </div>
      )}
      {ready && p !== null && (
        <ConfirmBar
          title={
            p.refundAmount === null
              ? 'Batalkan barang ini tanpa refund?'
              : `Batalkan barang ini dan ajukan refund ${formatRupiah(p.refundAmount)}?`
          }
          tone="danger"
          impact={[
            ...(lines ?? []).map((l) => {
              const line = order.lines.find((x) => x.id === l.orderLineId);
              return `${formatQuantity(l.qty)} × ${line?.productName ?? ''} — ${line?.skuName ?? ''} (${line?.skuCode ?? ''})`;
            }),
            'Reservasi stok untuk qty ini dilepas.',
            ...(p.refundsShipping ? ['Ongkir ikut direfund.'] : []),
            ...(p.orderStatus === 'CANCELLED'
              ? ['Seluruh pesanan batal.']
              : p.orderStatus === 'FULFILLED'
                ? ['Pesanan selesai diserahkan; tidak ada sisa barang.']
                : []),
            'Tidak dapat diurungkan.',
          ]}
          confirmLabel="Batalkan barang"
          pendingLabel="Membatalkan…"
          pending={mutation.pending}
          confirmDisabled={reasonLength < 3 || reasonLength > 500}
          error={mutation.error}
          fields={['reason']}
          onConfirm={() => {
            if (lines === null) return;
            void mutation
              .run({
                orderId: order.id,
                expectedUpdatedAt: order.updatedAt,
                lines,
                reason: reason.trim(),
              })
              .then((r) => {
                if (r !== null) onDone(r);
              });
          }}
          onCancel={() => setOpen(false)}
        />
      )}
    </div>
  );
}

/**
 * Tampilkan unggah bukti staf bila payment menerima bukti dan tidak ada bukti yang sedang
 * direview: `PENDING` (order `PLACED`), atau `EXPIRED` (order `EXPIRED`, late payment — jendela
 * dan penutupan diputuskan server, `10` §4.1 butir 3). Butuh `payment.proof.review` (gerbang
 * server) dan `payment.read` (status payment hanya terlihat dengan izin itu).
 */
function canStaffUpload(order: OrderDetail, allowed: boolean): boolean {
  if (!allowed || order.payment === null) return false;
  const pending = order.paymentProofs?.proofs.some((p) => p.status === 'SUBMITTED') ?? false;
  if (pending) return false;
  return (
    (order.status === 'PLACED' && order.payment.status === 'PENDING') ||
    (order.status === 'EXPIRED' && order.payment.status === 'EXPIRED')
  );
}

/** `null` bila penerimaan tidak terlihat (tanpa `payment.read`). */
function hasReceived(order: OrderDetail): boolean | null {
  if (order.paymentProofs === null) return null;
  return /[1-9]/.test(order.paymentProofs.amountReceived);
}

// ---------------------------------------------------------------------------
// Metode kirim
// ---------------------------------------------------------------------------

function ShippingTab(): JSX.Element {
  const { hasPermission } = useSession();
  const canManage = hasPermission(STOREFRONT_MANAGE);
  const storefronts = useQueryProcedure<StorefrontOption[]>(
    ORDER_PROCEDURES.shippingStorefronts,
    {},
  );
  const [picked, setPicked] = useState<string | null>(null);
  const storefrontId = picked ?? storefronts.data?.[0]?.id ?? null;
  const methods = useQueryProcedure<ShippingMethod[]>(
    ORDER_PROCEDURES.shippingList,
    { storefrontId },
    storefrontId !== null,
  );
  const [editing, setEditing] = useState<string | null>(null);
  const items = methods.data ?? [];
  return (
    <div className="stack">
      <section className="card">
        <div className="card-head">
          <h2 className="card-title">Metode kirim</h2>
          <div className="filter-bar">
            <label className="small" htmlFor="ship-sf">
              Storefront
            </label>
            <select
              id="ship-sf"
              className="input"
              value={storefrontId ?? ''}
              onChange={(e) => {
                setPicked(e.target.value);
                setEditing(null);
              }}
            >
              {(storefronts.data ?? []).map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                  {s.status === 'ACTIVE' ? '' : ' (nonaktif)'}
                </option>
              ))}
            </select>
            <button type="button" className="btn btn-sm" onClick={methods.reload}>
              Muat ulang
            </button>
          </div>
        </div>
        <div className="card-body stack">
          <AsyncBoundary
            loading={
              (storefronts.loading && storefronts.data === null) ||
              (methods.loading && methods.data === null)
            }
            error={storefronts.error ?? methods.error}
            isEmpty={items.length === 0}
            emptyTitle="Belum ada metode kirim"
            emptyText="Tanpa metode kirim aktif, pembeli tidak dapat checkout."
            onRetry={methods.reload}
          >
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th scope="col">Kode</th>
                    <th scope="col">Nama</th>
                    <th scope="col">Jenis</th>
                    <th scope="col" className="num">
                      Ongkir
                    </th>
                    <th scope="col">Status</th>
                    {canManage && <th scope="col">Aksi</th>}
                  </tr>
                </thead>
                <tbody>
                  {items.map((m) => (
                    <tr key={m.id}>
                      <td className="mono">{m.code}</td>
                      <td>
                        {m.name}
                        {m.pickupNote !== null && (
                          <>
                            <br />
                            <span className="small muted">{m.pickupNote}</span>
                          </>
                        )}
                      </td>
                      <td className="small">
                        {m.methodType === 'PICKUP' ? 'Ambil sendiri' : 'Tarif tetap'}
                      </td>
                      <td className="num">
                        {m.methodType === 'PICKUP' ? 'Gratis' : formatRupiah(m.flatFee)}
                      </td>
                      <td>
                        <Badge tone={m.status === 'ACTIVE' ? 'success' : 'neutral'}>
                          {m.status === 'ACTIVE' ? 'Aktif' : 'Nonaktif'}
                        </Badge>
                      </td>
                      {canManage && (
                        <td>
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() => setEditing(m.id)}
                          >
                            Ubah
                          </button>
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </AsyncBoundary>
          {canManage && editing !== null && items.some((m) => m.id === editing) && (
            <EditMethodForm
              key={editing}
              method={items.find((m) => m.id === editing) as ShippingMethod}
              onDone={() => {
                setEditing(null);
                methods.reload();
              }}
              onCancel={() => setEditing(null)}
            />
          )}
          {canManage && storefrontId !== null && (
            <CreateMethodForm
              key={storefrontId}
              storefrontId={storefrontId}
              onDone={methods.reload}
            />
          )}
        </div>
      </section>
      {storefrontId !== null && (
        <WarehousePriorityCard key={storefrontId} storefrontId={storefrontId} />
      )}
    </div>
  );
}

function CreateMethodForm({
  storefrontId,
  onDone,
}: {
  readonly storefrontId: string;
  readonly onDone: () => void;
}): JSX.Element {
  const create = useMutationProcedure<Record<string, unknown>, ShippingMethod>(
    ORDER_PROCEDURES.shippingCreate,
    { idempotent: true },
  );
  const [code, setCode] = useState('');
  const [name, setName] = useState('');
  const [methodType, setMethodType] = useState<'PICKUP' | 'FLAT_RATE'>('FLAT_RATE');
  const [fee, setFee] = useState('');
  const [note, setNote] = useState('');
  const parsedFee = parseRupiahInput(fee);
  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    const done = await create.run({
      storefrontId,
      code: code.trim().toUpperCase(),
      name: name.trim(),
      methodType,
      ...(methodType === 'FLAT_RATE' ? { flatFee: parsedFee ?? fee } : { pickupNote: note.trim() }),
    });
    if (done !== null) {
      setCode('');
      setName('');
      setFee('');
      setNote('');
      onDone();
    }
  };
  const touch = (): void => create.resetKey();
  return (
    <form className="stack-sm" onSubmit={(e) => void submit(e)} noValidate>
      <h3 className="card-title">Tambah metode kirim</h3>
      <div className="grid-2">
        <Field
          id="smc-code"
          name="code"
          label="Kode"
          hint="Huruf besar/angka, mis. KURIR"
          error={create.error}
        >
          <input
            id="smc-code"
            className="input mono"
            value={code}
            onChange={(e) => {
              setCode(e.target.value);
              touch();
            }}
          />
        </Field>
        <Field id="smc-name" name="name" label="Nama" error={create.error}>
          <input
            id="smc-name"
            className="input"
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              touch();
            }}
          />
        </Field>
        <Field id="smc-type" name="methodType" label="Jenis" error={create.error}>
          <select
            id="smc-type"
            className="input"
            value={methodType}
            onChange={(e) => {
              setMethodType(e.target.value === 'PICKUP' ? 'PICKUP' : 'FLAT_RATE');
              touch();
            }}
          >
            <option value="FLAT_RATE">Tarif tetap per pesanan</option>
            <option value="PICKUP">Ambil sendiri</option>
          </select>
        </Field>
        {methodType === 'FLAT_RATE' ? (
          <Field id="smc-fee" name="flatFee" label="Ongkir (Rp, bulat)" error={create.error}>
            <input
              id="smc-fee"
              className="input"
              inputMode="numeric"
              value={fee}
              onChange={(e) => {
                setFee(e.target.value);
                touch();
              }}
            />
          </Field>
        ) : (
          <Field
            id="smc-note"
            name="pickupNote"
            label="Alamat/instruksi ambil"
            error={create.error}
          >
            <input
              id="smc-note"
              className="input"
              value={note}
              onChange={(e) => {
                setNote(e.target.value);
                touch();
              }}
            />
          </Field>
        )}
      </div>
      <FormError
        error={create.error}
        fields={['code', 'name', 'methodType', 'flatFee', 'pickupNote']}
      />
      <div className="row">
        <SubmitButton
          pending={create.pending}
          disabled={code.trim() === '' || name.trim() === ''}
          label="Tambah"
          pendingLabel="Menyimpan…"
        />
      </div>
    </form>
  );
}

function EditMethodForm({
  method,
  onDone,
  onCancel,
}: {
  readonly method: ShippingMethod;
  readonly onDone: () => void;
  readonly onCancel: () => void;
}): JSX.Element {
  const update = useMutationProcedure<Record<string, unknown>, ShippingMethod>(
    ORDER_PROCEDURES.shippingUpdate,
    { idempotent: true },
  );
  const [name, setName] = useState(method.name);
  const [fee, setFee] = useState(
    method.flatFee === null ? '' : formatRupiah(method.flatFee).replace(/^Rp/, ''),
  );
  const [note, setNote] = useState(method.pickupNote ?? '');
  const [status, setStatus] = useState(method.status);
  const touch = (): void => update.resetKey();
  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    const done = await update.run({
      shippingMethodId: method.id,
      name: name.trim(),
      status,
      ...(method.methodType === 'FLAT_RATE'
        ? { flatFee: parseRupiahInput(fee) ?? fee }
        : { pickupNote: note.trim() }),
      expectedUpdatedAt: method.updatedAt,
    });
    if (done !== null) onDone();
  };
  return (
    <form className="stack-sm" onSubmit={(e) => void submit(e)} noValidate>
      <h3 className="card-title">Ubah {method.code}</h3>
      <p className="small muted">Perubahan tarif hanya berlaku untuk pesanan baru.</p>
      <div className="grid-2">
        <Field id="sme-name" name="name" label="Nama" error={update.error}>
          <input
            id="sme-name"
            className="input"
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              touch();
            }}
          />
        </Field>
        <Field id="sme-status" name="status" label="Status" error={update.error}>
          <select
            id="sme-status"
            className="input"
            value={status}
            onChange={(e) => {
              setStatus(e.target.value === 'INACTIVE' ? 'INACTIVE' : 'ACTIVE');
              touch();
            }}
          >
            <option value="ACTIVE">Aktif</option>
            <option value="INACTIVE">Nonaktif</option>
          </select>
        </Field>
        {method.methodType === 'FLAT_RATE' ? (
          <Field id="sme-fee" name="flatFee" label="Ongkir (Rp, bulat)" error={update.error}>
            <input
              id="sme-fee"
              className="input"
              inputMode="numeric"
              value={fee}
              onChange={(e) => {
                setFee(e.target.value);
                touch();
              }}
            />
          </Field>
        ) : (
          <Field
            id="sme-note"
            name="pickupNote"
            label="Alamat/instruksi ambil"
            error={update.error}
          >
            <input
              id="sme-note"
              className="input"
              value={note}
              onChange={(e) => {
                setNote(e.target.value);
                touch();
              }}
            />
          </Field>
        )}
      </div>
      <FormError
        error={update.error}
        fields={['name', 'status', 'flatFee', 'pickupNote', 'expectedUpdatedAt']}
      />
      <div className="row">
        <SubmitButton
          pending={update.pending}
          disabled={name.trim() === ''}
          label="Simpan"
          pendingLabel="Menyimpan…"
        />
        <button type="button" className="btn" onClick={onCancel}>
          Batal
        </button>
      </div>
    </form>
  );
}
