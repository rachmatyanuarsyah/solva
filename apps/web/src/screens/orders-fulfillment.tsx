/**
 * Layar fulfillment S7a — kontrak R1a `11` §7 (SCR-013, FR-074, FR-075).
 *
 *  - Tab "Fulfillment": antrean per status dan gudang, detail, dan aksi kerja gudang (alokasi,
 *    pecah, picking, dikemas, bermasalah, serahkan dengan konfirmasi dampak).
 *  - `OrderFulfillments`: fulfillment dan invoice satu pesanan, untuk detail pesanan.
 *  - `WarehousePriorityCard`: urutan gudang per storefront (`config.read`/`config.manage`).
 *
 * Izin, scope gudang, status, dan versi ditegakkan server; layar hanya menyembunyikan aksi yang
 * pasti ditolak.
 */
import { useState } from 'react';
import type { ReactNode } from 'react';
import { FULFILLMENT_PROCEDURES, FULFILLMENT_STATUS_LABEL } from '../lib/contracts-fulfillment.js';
import type {
  FulfillmentDetail,
  FulfillmentListResult,
  HandOverResult,
  WarehousePriority,
} from '../lib/contracts-fulfillment.js';
import { INVENTORY_PROCEDURES } from '../lib/contracts-inventory.js';
import type { Warehouse } from '../lib/contracts-inventory.js';
import { ORDER_STATUS_LABEL } from '../lib/contracts-orders.js';
import { formatDateTime, formatQuantity, formatRupiah, parseQuantityInput } from '../lib/format.js';
import { fieldErrorsOf } from '../lib/errors.js';
import { useDebounced } from '../lib/use-debounced.js';
import { useMutationProcedure, useQueryProcedure } from '../lib/use-procedure.js';
import { useSession } from '../lib/session.js';
import { AsyncBoundary, Badge, Banner, Spinner } from '../components/states.js';
import { ConfirmBar, Field, FormError } from '../components/form.js';
import { Pager, useCursorPager } from '../components/pager.js';
import { RecipientPanel } from './orders-shipments.js';

const statusTone = (s: string): 'neutral' | 'success' | 'warning' | 'danger' | 'info' =>
  s === 'PENDING'
    ? 'warning'
    : s === 'EXCEPTION'
      ? 'danger'
      : s === 'HANDED_OVER'
        ? 'success'
        : s === 'CANCELLED'
          ? 'neutral'
          : 'info';

function StatusBadge({ status }: { readonly status: string }): JSX.Element {
  return <Badge tone={statusTone(status)}>{FULFILLMENT_STATUS_LABEL[status] ?? status}</Badge>;
}

// ---------------------------------------------------------------------------
// Tab antrean
// ---------------------------------------------------------------------------

export function FulfillmentTab({ timeZone }: { readonly timeZone: string }): JSX.Element {
  const [status, setStatus] = useState('PENDING');
  const [warehouseId, setWarehouseId] = useState('');
  const [orderNumber, setOrderNumber] = useState('');
  const orderFilter = useDebounced(orderNumber.trim().toUpperCase());
  const [selected, setSelected] = useState<string | null>(null);
  // Filter gudang hanya tampil bila boleh membaca daftar gudang (inventory.read).
  const warehouses = useQueryProcedure<Warehouse[]>(INVENTORY_PROCEDURES.warehouseList, {
    type: 'PHYSICAL',
  });
  const filter = {
    ...(status === '' ? {} : { status }),
    ...(warehouseId === '' ? {} : { warehouseId }),
    ...(orderFilter === '' ? {} : { orderNumber: orderFilter }),
  };
  const pager = useCursorPager(JSON.stringify(filter));
  const list = useQueryProcedure<FulfillmentListResult>(FULFILLMENT_PROCEDURES.list, {
    ...filter,
    ...(pager.cursor === undefined ? {} : { cursor: pager.cursor }),
    limit: 50,
  });
  const items = list.data?.items ?? [];
  const numberError = fieldErrorsOf(list.error)['orderNumber']?.[0];
  return (
    <div className="stack">
      <section className="card">
        <div className="card-head">
          <h2 className="card-title">Antrean fulfillment</h2>
          <div className="filter-bar">
            <label className="small" htmlFor="ful-status">
              Status
            </label>
            <select
              id="ful-status"
              className="input"
              value={status}
              onChange={(e) => setStatus(e.target.value)}
            >
              <option value="">Semua</option>
              {Object.entries(FULFILLMENT_STATUS_LABEL).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </select>
            {(warehouses.data?.length ?? 0) > 1 && (
              <select
                className="input"
                aria-label="Gudang"
                value={warehouseId}
                onChange={(e) => setWarehouseId(e.target.value)}
              >
                <option value="">Semua gudang</option>
                {(warehouses.data ?? []).map((w) => (
                  <option key={w.id} value={w.id}>
                    {w.name}
                  </option>
                ))}
              </select>
            )}
            <input
              className="input mono"
              aria-label="Nomor pesanan"
              placeholder="SO-2026-…"
              aria-invalid={numberError !== undefined || undefined}
              aria-describedby={numberError === undefined ? undefined : 'ful-number-error'}
              value={orderNumber}
              onChange={(e) => setOrderNumber(e.target.value)}
            />
            <button type="button" className="btn btn-sm" onClick={list.reload}>
              Muat ulang
            </button>
          </div>
        </div>
        <div className="card-body stack">
          {numberError !== undefined && (
            <p className="field-error" role="alert" id="ful-number-error">
              {numberError}
            </p>
          )}
          <AsyncBoundary
            loading={list.loading && list.data === null}
            error={numberError === undefined ? list.error : null}
            // Halaman lanjutan yang habis diproses tetap menampilkan tombol "Sebelumnya".
            isEmpty={items.length === 0 && pager.page === 1 && numberError === undefined}
            emptyTitle="Tidak ada fulfillment"
            emptyText="Fulfillment dibuat otomatis saat pembayaran pesanan lunas. Ubah filter status untuk melihat yang lain."
            onRetry={list.reload}
          >
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th scope="col">Nomor</th>
                    <th scope="col">Pesanan</th>
                    <th scope="col">Gudang</th>
                    <th scope="col">Dibuat</th>
                    <th scope="col" className="num">
                      Baris
                    </th>
                    <th scope="col">Status</th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((f) => (
                    <tr key={f.id} aria-selected={selected === f.id}>
                      <td>
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm mono"
                          onClick={() => setSelected(f.id)}
                        >
                          {f.fulfillmentNumber}
                        </button>
                        {f.splitFromId !== null && <span className="small muted"> pecahan</span>}
                      </td>
                      <td className="mono small">{f.orderNumber}</td>
                      <td>{f.warehouseName}</td>
                      <td className="small">{formatDateTime(f.createdAt, timeZone)}</td>
                      <td className="num">{f.lineCount}</td>
                      <td>
                        <StatusBadge status={f.status} />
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
        <FulfillmentCard
          key={selected}
          fulfillmentId={selected}
          timeZone={timeZone}
          onChanged={list.reload}
          onOpen={setSelected}
          onClose={() => setSelected(null)}
        />
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Detail dan aksi
// ---------------------------------------------------------------------------

const EVENT_LABEL: Readonly<Record<string, string>> = {
  SPLIT: 'Dipecah',
  QTY_CANCELLED: 'Qty dibatalkan',
};

function FulfillmentCard({
  fulfillmentId,
  timeZone,
  onChanged,
  onOpen,
  onClose,
}: {
  readonly fulfillmentId: string;
  readonly timeZone: string;
  readonly onChanged: () => void;
  readonly onOpen: (id: string) => void;
  readonly onClose: () => void;
}): JSX.Element {
  const detail = useQueryProcedure<FulfillmentDetail>(FULFILLMENT_PROCEDURES.get, {
    fulfillmentId,
  });
  const f = detail.data;
  // Hasil serah disimpan di sini: setelah muat ulang, status baru melepas panel aksi.
  const [handedOver, setHandedOver] = useState<HandOverResult | null>(null);
  const changed = (): void => {
    detail.reload();
    onChanged();
  };
  const latestChild = f?.splitInto.at(-1);
  return (
    <section className="card" aria-label="Detail fulfillment">
      <div className="card-head">
        <h2 className="card-title">{f === null ? 'Detail fulfillment' : f.fulfillmentNumber}</h2>
        <div className="row">
          <button type="button" className="btn btn-sm" onClick={detail.reload}>
            Muat ulang
          </button>
          <button type="button" className="btn btn-sm" onClick={onClose}>
            Tutup
          </button>
        </div>
      </div>
      <div className="card-body stack">
        <AsyncBoundary
          loading={detail.loading && f === null}
          error={detail.error}
          isEmpty={false}
          emptyTitle=""
          emptyText=""
          onRetry={detail.reload}
        >
          {f !== null && (
            <>
              <div className="row">
                <StatusBadge status={f.status} />
                <span className="small">
                  Pesanan <span className="mono">{f.orderNumber}</span> (
                  {ORDER_STATUS_LABEL[f.orderStatus] ?? f.orderStatus}) · {f.warehouseName}
                </span>
              </div>
              {f.exceptionReason !== null && (
                <Banner tone="warning" title="Bermasalah">
                  <p>{f.exceptionReason}</p>
                </Banner>
              )}
              <div className="table-wrap">
                <table className="table">
                  <thead>
                    <tr>
                      <th scope="col">Produk</th>
                      <th scope="col" className="num">
                        Qty
                      </th>
                      <th scope="col" className="num">
                        Qty batal
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {f.lines.map((l) => (
                      <tr key={l.id}>
                        <td>
                          {l.productName} — {l.skuName}
                          <br />
                          <span className="small mono muted">{l.skuCode}</span>
                          {!l.tracked && <span className="small muted"> · tanpa stok</span>}
                        </td>
                        <td className="num">{formatQuantity(l.qtyEffective)}</td>
                        <td className="num">{formatQuantity(l.qtyCancelled)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {f.invoiceNumber !== null && (
                <p className="small">
                  Invoice <span className="mono">{f.invoiceNumber}</span>
                  {f.invoiceTotal !== null && ` · ${formatRupiah(f.invoiceTotal)}`}
                  {f.cogs !== null && ` · HPP ${formatRupiah(f.cogs)}`} · diserahkan{' '}
                  {formatDateTime(f.handedOverAt, timeZone)}
                </p>
              )}
              {handedOver !== null && (
                <Banner tone="info" title="Barang diserahkan">
                  <p>
                    Invoice {handedOver.invoiceNumber} dibuat. Pesanan kini{' '}
                    {(
                      ORDER_STATUS_LABEL[handedOver.orderStatus] ?? handedOver.orderStatus
                    ).toLowerCase()}
                    . Untuk pesanan dengan ongkir, catat resinya di tab Pengiriman.
                  </p>
                </Banner>
              )}
              {latestChild !== undefined && (
                <div className="row">
                  <span className="small muted">
                    Dipecah menjadi {f.splitInto.length} fulfillment lain.
                  </span>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => onOpen(latestChild)}
                  >
                    Buka pecahan terakhir
                  </button>
                </div>
              )}
              {['ALLOCATED', 'PICKING', 'PACKED', 'EXCEPTION'].includes(f.status) && (
                <RecipientPanel fulfillmentId={f.id} />
              )}
              {/* `key` = versi: kunci idempotency dan form dibuang saat fulfillment berubah. */}
              <FulfillmentActions
                key={f.updatedAt}
                f={f}
                onChanged={changed}
                onHandedOver={(r) => {
                  setHandedOver(r);
                  changed();
                }}
              />
              <div className="stack-sm">
                <h3 className="card-title">Riwayat</h3>
                <ul className="small">
                  {f.history.map((h) => (
                    <li key={h.id}>
                      {formatDateTime(h.occurredAt, timeZone)} —{' '}
                      {h.toStatus === null
                        ? (EVENT_LABEL[h.eventType] ?? h.eventType)
                        : (FULFILLMENT_STATUS_LABEL[h.toStatus] ?? h.toStatus)}{' '}
                      ({h.actorType}){h.reason !== null && ` · ${h.reason}`}
                    </li>
                  ))}
                </ul>
              </div>
            </>
          )}
        </AsyncBoundary>
      </div>
    </section>
  );
}

type Panel = 'split' | 'exception' | 'handOver' | null;

function FulfillmentActions({
  f,
  onChanged,
  onHandedOver,
}: {
  readonly f: FulfillmentDetail;
  readonly onChanged: () => void;
  readonly onHandedOver: (r: HandOverResult) => void;
}): JSX.Element | null {
  const { hasPermission } = useSession();
  const [panel, setPanel] = useState<Panel>(null);
  const canAllocate = hasPermission('fulfillment.allocate');
  const canPack = hasPermission('fulfillment.pack');
  const canHandOver = hasPermission('fulfillment.handOver');
  const is = (...s: string[]): boolean => s.includes(f.status);
  const simple: { path: string; label: string; extra?: Record<string, string> }[] = [
    ...(canAllocate && is('PENDING')
      ? [{ path: FULFILLMENT_PROCEDURES.allocate, label: 'Alokasikan' }]
      : []),
    ...(canPack && is('ALLOCATED')
      ? [{ path: FULFILLMENT_PROCEDURES.startPicking, label: 'Mulai picking' }]
      : []),
    ...(canPack && is('PICKING')
      ? [{ path: FULFILLMENT_PROCEDURES.markPacked, label: 'Tandai dikemas' }]
      : []),
    ...(canPack && is('EXCEPTION')
      ? [
          {
            path: FULFILLMENT_PROCEDURES.resolveException,
            label: 'Lanjut picking',
            extra: { to: 'PICKING' },
          },
          {
            path: FULFILLMENT_PROCEDURES.resolveException,
            label: 'Selesai, sudah dikemas',
            extra: { to: 'PACKED' },
          },
        ]
      : []),
  ];
  const panels: [Exclude<Panel, null>, string][] = [
    ...(canAllocate && is('PENDING', 'ALLOCATED', 'EXCEPTION')
      ? ([['split', 'Pecah']] as [Exclude<Panel, null>, string][])
      : []),
    ...(canPack && is('PICKING', 'PACKED')
      ? ([['exception', 'Tandai bermasalah']] as [Exclude<Panel, null>, string][])
      : []),
    ...(canHandOver && is('ALLOCATED', 'PICKING', 'PACKED')
      ? ([['handOver', 'Serahkan']] as [Exclude<Panel, null>, string][])
      : []),
  ];
  if (simple.length === 0 && panels.length === 0) return null;
  const close = (): void => setPanel(null);
  if (panel === 'split') return <SplitPanel f={f} onDone={onChanged} onCancel={close} />;
  if (panel === 'exception') return <ExceptionPanel f={f} onDone={onChanged} onCancel={close} />;
  if (panel === 'handOver') return <HandOverPanel f={f} onDone={onHandedOver} onCancel={close} />;
  return (
    <div className="row">
      {simple.map((a) => (
        <SimpleAction key={a.label} f={f} {...a} onDone={onChanged} />
      ))}
      {panels.map(([key, label]) => (
        <button
          key={key}
          type="button"
          className={key === 'handOver' ? 'btn btn-primary btn-sm' : 'btn btn-sm'}
          onClick={() => setPanel(key)}
        >
          {label}
        </button>
      ))}
    </div>
  );
}

const base = (f: FulfillmentDetail): { fulfillmentId: string; expectedUpdatedAt: string } => ({
  fulfillmentId: f.id,
  expectedUpdatedAt: f.updatedAt,
});

function SimpleAction({
  f,
  path,
  label,
  extra = {},
  onDone,
}: {
  readonly f: FulfillmentDetail;
  readonly path: string;
  readonly label: string;
  readonly extra?: Record<string, string>;
  readonly onDone: () => void;
}): JSX.Element {
  const mutation = useMutationProcedure<Record<string, string>, FulfillmentDetail>(path, {
    idempotent: true,
  });
  return (
    <div className="stack-sm">
      <button
        type="button"
        className="btn btn-primary btn-sm"
        disabled={mutation.pending}
        onClick={() => {
          void mutation.run({ ...base(f), ...extra }).then((r) => {
            if (r !== null) onDone();
          });
        }}
      >
        {mutation.pending ? <Spinner /> : null}
        {label}
      </button>
      <FormError error={mutation.error} fields={[]} />
    </div>
  );
}

function HandOverPanel({
  f,
  onDone,
  onCancel,
}: {
  readonly f: FulfillmentDetail;
  readonly onDone: (r: HandOverResult) => void;
  readonly onCancel: () => void;
}): JSX.Element {
  const mutation = useMutationProcedure<ReturnType<typeof base>, HandOverResult>(
    FULFILLMENT_PROCEDURES.handOver,
    { idempotent: true },
  );
  return (
    <ConfirmBar
      title="Serahkan barang ini?"
      impact={[
        ...(f.lines.some((l) => l.tracked && /[1-9]/.test(l.qtyEffective))
          ? ['Stok berkurang dan harga pokok dibukukan.']
          : []),
        'Invoice penjualan dibuat dan pendapatan dibukukan.',
        'Tidak dapat dibatalkan. Koreksi hanya lewat retur.',
      ]}
      confirmLabel="Serahkan"
      pendingLabel="Menyerahkan…"
      pending={mutation.pending}
      error={mutation.error}
      onConfirm={() => {
        void mutation.run(base(f)).then((r) => {
          if (r !== null) onDone(r);
        });
      }}
      onCancel={onCancel}
    />
  );
}

function ExceptionPanel({
  f,
  onDone,
  onCancel,
}: {
  readonly f: FulfillmentDetail;
  readonly onDone: () => void;
  readonly onCancel: () => void;
}): JSX.Element {
  const [reason, setReason] = useState('');
  const mutation = useMutationProcedure<
    ReturnType<typeof base> & { reason: string },
    FulfillmentDetail
  >(FULFILLMENT_PROCEDURES.markException, { idempotent: true });
  const length = [...reason.trim()].length;
  return (
    <div className="stack-sm">
      <Field
        id="ful-reason"
        label="Apa masalahnya?"
        hint="3–500 karakter, mis. barang kurang 1 di rak."
        error={mutation.error}
      >
        <textarea
          id="ful-reason"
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
        title="Tandai bermasalah?"
        impact={['Barang tidak dapat diserahkan sampai masalahnya diselesaikan.']}
        confirmLabel="Tandai bermasalah"
        pendingLabel="Menyimpan…"
        pending={mutation.pending}
        confirmDisabled={length < 3 || length > 500}
        error={mutation.error}
        fields={['reason']}
        onConfirm={() => {
          void mutation.run({ ...base(f), reason: reason.trim() }).then((r) => {
            if (r !== null) onDone();
          });
        }}
        onCancel={onCancel}
      />
    </div>
  );
}

/** Isian qty per baris (kosong = tidak ikut); `null` bila ada isian tidak sah. */
export function readQtyInputs(
  raw: Readonly<Record<string, string>>,
): { id: string; qty: string }[] | null {
  const out: { id: string; qty: string }[] = [];
  for (const [id, text] of Object.entries(raw)) {
    if (text.trim() === '') continue;
    const qty = parseQuantityInput(text);
    if (qty === null || !/[1-9]/.test(qty)) return null;
    out.push({ id, qty });
  }
  return out;
}

export function QtyInput({
  id,
  label,
  value,
  onChange,
}: {
  readonly id: string;
  readonly label: string;
  readonly value: string;
  readonly onChange: (v: string) => void;
}): JSX.Element {
  const invalid = value.trim() !== '' && readQtyInputs({ [id]: value }) === null;
  return (
    <>
      <input
        id={`qty-${id}`}
        className="input num"
        style={{ width: '7rem' }}
        inputMode="decimal"
        aria-label={label}
        aria-invalid={invalid || undefined}
        aria-describedby={invalid ? `qty-${id}-error` : undefined}
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
      {invalid && (
        <p className="field-error" id={`qty-${id}-error`}>
          Angka lebih dari 0. Pakai koma untuk desimal, mis. 1,5
        </p>
      )}
    </>
  );
}

function SplitPanel({
  f,
  onDone,
  onCancel,
}: {
  readonly f: FulfillmentDetail;
  readonly onDone: () => void;
  readonly onCancel: () => void;
}): JSX.Element {
  const [qty, setQty] = useState<Readonly<Record<string, string>>>({});
  const mutation = useMutationProcedure<
    ReturnType<typeof base> & { lines: { fulfillmentLineId: string; qty: string }[] },
    FulfillmentDetail
  >(FULFILLMENT_PROCEDURES.split, { idempotent: true });
  const lines = readQtyInputs(qty);
  return (
    <div className="stack-sm">
      <h3 className="card-title">Pecah fulfillment</h3>
      <p className="small muted">
        Isi qty yang dipindahkan ke fulfillment baru. Qty harus kurang dari qty baris.
      </p>
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th scope="col">Produk</th>
              <th scope="col" className="num">
                Qty
              </th>
              <th scope="col" className="num">
                Pindahkan
              </th>
            </tr>
          </thead>
          <tbody>
            {f.lines
              .filter((l) => /[1-9]/.test(l.qtyEffective))
              .map((l) => (
                <tr key={l.id}>
                  <td>
                    {l.productName} — {l.skuName}
                  </td>
                  <td className="num">{formatQuantity(l.qtyEffective)}</td>
                  <td className="num">
                    <QtyInput
                      id={l.id}
                      label={`Qty dipindahkan untuk ${l.skuCode}`}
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
      <ConfirmBar
        title="Pecah fulfillment ini?"
        impact={[
          ...(lines ?? []).map((l) => {
            const line = f.lines.find((x) => x.id === l.id);
            return `${formatQuantity(l.qty)} × ${line?.productName ?? ''} — ${line?.skuName ?? ''} (${line?.skuCode ?? ''})`;
          }),
          'Qty yang dipindahkan menjadi fulfillment baru yang menunggu alokasi.',
        ]}
        confirmLabel="Pecah"
        pendingLabel="Memecah…"
        pending={mutation.pending}
        confirmDisabled={lines === null || lines.length === 0}
        error={mutation.error}
        onConfirm={() => {
          if (lines === null) return;
          void mutation
            .run({
              ...base(f),
              lines: lines.map((l) => ({ fulfillmentLineId: l.id, qty: l.qty })),
            })
            .then((r) => {
              if (r !== null) onDone();
            });
        }}
        onCancel={onCancel}
      />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Detail pesanan: fulfillment + invoice
// ---------------------------------------------------------------------------

/** Fulfillment dan invoice satu pesanan; `version` memicu muat ulang setelah pesanan berubah. */
export function OrderFulfillments({
  orderId,
  version,
}: {
  readonly orderId: string;
  readonly version: string;
}): JSX.Element | null {
  const { hasPermission } = useSession();
  if (!hasPermission('fulfillment.read')) return null;
  return <OrderFulfillmentList key={version} orderId={orderId} />;
}

function OrderFulfillmentList({ orderId }: { readonly orderId: string }): JSX.Element {
  const list = useQueryProcedure<FulfillmentListResult>(FULFILLMENT_PROCEDURES.list, {
    orderId,
    limit: 100,
  });
  const items = list.data?.items ?? [];
  const invoiced = items.some((f) => f.invoiceNumber !== null);
  let body: ReactNode;
  if (list.loading && list.data === null) body = <p className="small muted">Memuat…</p>;
  else if (list.error !== null) body = <FormError error={list.error} fields={[]} />;
  else if (items.length === 0)
    body = <p className="small muted">Pesanan ini tidak punya fulfillment.</p>;
  else
    body = (
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th scope="col">Nomor</th>
              <th scope="col">Gudang</th>
              <th scope="col">Status</th>
              {invoiced && <th scope="col">Invoice</th>}
              {invoiced && (
                <th scope="col" className="num">
                  Nilai invoice
                </th>
              )}
            </tr>
          </thead>
          <tbody>
            {items.map((f) => (
              <tr key={f.id}>
                <td className="mono small">{f.fulfillmentNumber}</td>
                <td>{f.warehouseName}</td>
                <td>
                  <StatusBadge status={f.status} />
                </td>
                {invoiced && <td className="mono small">{f.invoiceNumber ?? '—'}</td>}
                {invoiced && (
                  <td className="num">
                    {formatRupiah(f.invoiceTotal)}
                    {f.invoiceShipping !== null && /[1-9]/.test(f.invoiceShipping) && (
                      <>
                        <br />
                        <span className="small muted">
                          termasuk ongkir {formatRupiah(f.invoiceShipping)}
                        </span>
                      </>
                    )}
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  return (
    <div className="stack-sm">
      <h3 className="card-title">Fulfillment dan invoice</h3>
      {body}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Prioritas gudang (`11` §2.7)
// ---------------------------------------------------------------------------

export function WarehousePriorityCard({
  storefrontId,
}: {
  readonly storefrontId: string;
}): JSX.Element | null {
  const { hasPermission } = useSession();
  const canRead = hasPermission('config.read');
  const current = useQueryProcedure<WarehousePriority>(
    FULFILLMENT_PROCEDURES.priorityGet,
    { storefrontId },
    canRead,
  );
  const warehouses = useQueryProcedure<Warehouse[]>(
    INVENTORY_PROCEDURES.warehouseList,
    { includeInactive: true, type: 'PHYSICAL' },
    canRead,
  );
  if (!canRead) return null;
  return (
    <section className="card">
      <div className="card-head">
        <h2 className="card-title">Prioritas gudang</h2>
        <button
          type="button"
          className="btn btn-sm"
          onClick={() => {
            current.reload();
            warehouses.reload();
          }}
        >
          Muat ulang
        </button>
      </div>
      <div className="card-body stack">
        <p className="small muted">
          Stok pesanan diambil dari gudang teratas dulu. Bila tidak cukup, dilanjutkan ke gudang
          berikutnya.
        </p>
        <AsyncBoundary
          loading={
            (current.loading && current.data === null) ||
            (warehouses.loading && warehouses.data === null)
          }
          error={current.error ?? warehouses.error}
          isEmpty={false}
          emptyTitle=""
          emptyText=""
          onRetry={() => {
            current.reload();
            warehouses.reload();
          }}
        >
          {current.data !== null && (
            <PriorityEditor
              key={`${storefrontId}:${String(current.data.version)}`}
              current={current.data}
              warehouses={warehouses.data ?? []}
              canManage={hasPermission('config.manage')}
              onSaved={current.reload}
            />
          )}
        </AsyncBoundary>
      </div>
    </section>
  );
}

function PriorityEditor({
  current,
  warehouses,
  canManage,
  onSaved,
}: {
  readonly current: WarehousePriority;
  readonly warehouses: readonly Warehouse[];
  readonly canManage: boolean;
  readonly onSaved: () => void;
}): JSX.Element {
  const [ids, setIds] = useState<readonly string[]>(current.warehouseIds);
  const mutation = useMutationProcedure<
    { storefrontId: string; warehouseIds: readonly string[]; expectedVersion: number },
    WarehousePriority
  >(FULFILLMENT_PROCEDURES.prioritySet, { idempotent: true });
  const byId = new Map(warehouses.map((w) => [w.id, w]));
  const usable = (w: Warehouse | undefined): boolean =>
    w !== undefined && w.isSellable && w.status === 'ACTIVE';
  const skipped = ids.some((id) => !usable(byId.get(id)));
  const addable = warehouses.filter((w) => usable(w) && !ids.includes(w.id));
  const fallback = warehouses.find((w) => w.isDefault);
  const dirty = ids.join() !== current.warehouseIds.join();
  const change = (next: readonly string[]): void => {
    mutation.resetKey();
    setIds(next);
  };
  const swap = (i: number, j: number): void => {
    const next = [...ids];
    [next[i], next[j]] = [next[j] as string, next[i] as string];
    change(next);
  };
  return (
    <div className="stack">
      {ids.length === 0 ? (
        <p>
          Belum diatur. Semua pesanan memakai gudang default
          {fallback === undefined ? '' : ` (${fallback.name})`}.
        </p>
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th scope="col">Urutan</th>
                <th scope="col">Gudang</th>
                {canManage && <th scope="col">Aksi</th>}
              </tr>
            </thead>
            <tbody>
              {ids.map((id, i) => {
                const w = byId.get(id);
                const name = w?.name ?? 'Gudang tidak dikenal';
                return (
                  <tr key={id}>
                    <td>{i + 1}</td>
                    <td>
                      {name}
                      {!usable(w) && (
                        <>
                          {' '}
                          <Badge tone="warning">Dilewati: tidak dapat dijual</Badge>
                        </>
                      )}
                    </td>
                    {canManage && (
                      <td>
                        <div className="row">
                          <button
                            type="button"
                            className="btn btn-sm"
                            aria-label={`Naikkan ${name}`}
                            disabled={i === 0}
                            onClick={() => swap(i, i - 1)}
                          >
                            ↑
                          </button>
                          <button
                            type="button"
                            className="btn btn-sm"
                            aria-label={`Turunkan ${name}`}
                            disabled={i === ids.length - 1}
                            onClick={() => swap(i, i + 1)}
                          >
                            ↓
                          </button>
                          <button
                            type="button"
                            className="btn btn-ghost btn-sm"
                            aria-label={`Hapus ${name} dari daftar`}
                            onClick={() => change(ids.filter((x) => x !== id))}
                          >
                            Hapus
                          </button>
                        </div>
                      </td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {canManage && (
        <>
          {addable.length > 0 && ids.length < 20 && (
            <div className="row">
              <select
                className="input"
                aria-label="Tambah gudang"
                value=""
                onChange={(e) => {
                  if (e.target.value !== '') change([...ids, e.target.value]);
                }}
              >
                <option value="">Tambah gudang…</option>
                {addable.map((w) => (
                  <option key={w.id} value={w.id}>
                    {w.name}
                  </option>
                ))}
              </select>
            </div>
          )}
          {dirty && skipped && (
            <p className="small">Hapus gudang yang dilewati sebelum menyimpan.</p>
          )}
          <FormError error={mutation.error} fields={[]} />
          <div className="row">
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={!dirty || skipped || mutation.pending}
              onClick={() => {
                void mutation
                  .run({
                    storefrontId: current.storefrontId,
                    warehouseIds: ids,
                    expectedVersion: current.version,
                  })
                  .then((r) => {
                    if (r !== null) onSaved();
                  });
              }}
            >
              {mutation.pending ? <Spinner /> : null}
              Simpan urutan
            </button>
            {dirty && (
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                disabled={mutation.pending}
                onClick={() => change(current.warehouseIds)}
              >
                Kembalikan
              </button>
            )}
          </div>
        </>
      )}
    </div>
  );
}
