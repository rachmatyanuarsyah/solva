/**
 * Tab "Penerimaan" (SCR-023, kontrak R1a `13` §4–§5; FR-099, DEC-R1A-67, DEC-R1A-68).
 *
 *  - Antrean PO yang menunggu barang, per gudang; form penerimaan tanpa harga.
 *  - Riwayat penerimaan dan pembalikan. Nilai dan jurnal tampil hanya bila server mengirimnya.
 */
import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { INVENTORY_PROCEDURES } from '../lib/contracts-inventory.js';
import type { Location } from '../lib/contracts-inventory.js';
import {
  PURCHASING_PROCEDURES,
  RECEIPT_STATUS_LABEL,
  baseQuantity,
  isZero,
  overReceiptLimits,
} from '../lib/contracts-purchasing.js';
import type {
  CursorPage,
  GoodsReceipt,
  GoodsReceiptSummary,
  GoodsReceiptWriteResult,
  ReceivableLine,
  ReceivableOrder,
} from '../lib/contracts-purchasing.js';
import { describeError, isApiError } from '../lib/errors.js';
import {
  formatDateTime,
  formatDocumentDate,
  formatQuantity,
  formatRupiah,
  parseQuantityInput,
} from '../lib/format.js';
import { useSession } from '../lib/session.js';
import { useMutationProcedure, useQueryProcedure } from '../lib/use-procedure.js';
import { OpeningBalanceWarning } from '../components/opening-notice.js';
import { ConfirmBar, Field } from '../components/form.js';
import { Pager, useCursorPager } from '../components/pager.js';
import { AsyncBoundary, Badge, Banner } from '../components/states.js';
import { ReasonConfirm } from './inventory-doc-parts.js';
import {
  FocusPanel,
  Notice,
  useHeadingFocus,
  useKeyPerInput,
  useStale,
} from './purchasing-common.js';

interface Target {
  readonly purchaseOrderId: string;
  readonly warehouseId: string;
}

export function ReceiptsTab({ timeZone }: { readonly timeZone: string }): JSX.Element {
  const pager = useCursorPager('open');
  const open = useQueryProcedure<CursorPage<ReceivableOrder>>(
    PURCHASING_PROCEDURES.receiptOpenOrders,
    { ...(pager.cursor === undefined ? {} : { cursor: pager.cursor }), limit: 50 },
  );
  const [target, setTarget] = useState<Target | null>(null);
  const [notice, setNotice] = useState('');
  const [history, setHistory] = useState(0);
  const queue = useRef<HTMLHeadingElement>(null);
  /** Kartu tertutup: fokus kembali ke antrean. */
  const closeCard = (message: string): void => {
    setTarget(null);
    setNotice(message);
    queue.current?.focus();
  };
  const { hasPermission } = useSession();
  // Finance dan auditor membaca riwayat tanpa hak menerima barang.
  const readOnly = isApiError(open.error) && open.error.code === 'FORBIDDEN';
  const showQueue = !(readOnly && hasPermission('purchasing.read'));
  const orders = open.data?.items ?? [];
  // Antrean yang gagal dimuat ulang tidak menutup form yang sedang diisi.
  const last = useRef<ReceivableOrder | undefined>(undefined);
  const order =
    open.data === null && last.current?.purchaseOrderId === target?.purchaseOrderId
      ? last.current
      : orders.find((o) => o.purchaseOrderId === target?.purchaseOrderId);
  last.current = order;
  // Riwayat ikut dimuat: di sanalah terlihat posting yang jawabannya tidak sampai.
  const reloadAll = (): void => {
    open.reload();
    setHistory((n) => n + 1);
  };
  const lines = order?.lines.filter((l) => l.warehouseId === target?.warehouseId) ?? [];
  const gone = target !== null && open.data !== null && !open.loading && lines.length === 0;
  useEffect(() => {
    if (!gone) return;
    closeCard('PO ini tidak punya sisa untuk gudang itu lagi. Periksa riwayat penerimaan.');
  }, [gone]);
  const groups = orders.flatMap((o) =>
    [...new Set(o.lines.map((l) => l.warehouseId))].map((warehouseId) => ({
      order: o,
      warehouseId,
      lines: o.lines.filter((l) => l.warehouseId === warehouseId),
    })),
  );
  return (
    <div className="stack">
      {showQueue && (
        <section className="card">
          <div className="card-head">
            <h2 className="card-title" ref={queue} tabIndex={-1}>
              Menunggu barang
            </h2>
            <button type="button" className="btn btn-sm" onClick={reloadAll}>
              Muat ulang
            </button>
          </div>
          <div className="card-body stack">
            <Notice text={notice} />
            <AsyncBoundary
              loading={open.loading && open.data === null}
              error={open.error}
              isEmpty={orders.length === 0 && pager.page === 1}
              emptyTitle="Tidak ada PO yang menunggu barang"
              emptyText="PO yang sudah disetujui untuk gudang Anda tampil di sini."
              onRetry={open.reload}
            >
              <div className="table-wrap">
                <table className="table">
                  <thead>
                    <tr>
                      <th scope="col">PO</th>
                      <th scope="col">Supplier</th>
                      <th scope="col">Gudang</th>
                      <th scope="col">Perkiraan tiba</th>
                      <th scope="col">Sisa barang</th>
                      <th scope="col">
                        <span className="sr-only">Aksi</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {groups.map((g) => (
                      <tr key={`${g.order.purchaseOrderId}:${g.warehouseId}`}>
                        <td className="mono">{g.order.poNumber}</td>
                        <td>{g.order.supplierName}</td>
                        <td className="small">{g.lines[0]?.warehouseName}</td>
                        <td className="small">{formatDocumentDate(g.order.expectedDate)}</td>
                        <td className="small">
                          {g.lines.slice(0, 2).map((l) => (
                            <div key={l.purchaseOrderLineId}>
                              {formatQuantity(l.remaining)} {l.purchaseUomCode} {l.skuName}
                            </div>
                          ))}
                          {g.lines.length > 2 && <div>+{g.lines.length - 2} baris lain</div>}
                        </td>
                        <td>
                          <button
                            type="button"
                            className="btn btn-primary btn-sm"
                            aria-label={`Terima ${g.order.poNumber} di ${g.lines[0]?.warehouseName ?? ''}`}
                            onClick={() => {
                              setNotice('');
                              setTarget({
                                purchaseOrderId: g.order.purchaseOrderId,
                                warehouseId: g.warehouseId,
                              });
                            }}
                          >
                            Terima
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <Pager
                page={pager.page}
                nextCursor={open.data?.nextCursor}
                onNext={(c) => {
                  setTarget(null);
                  pager.next(c);
                }}
                onPrev={() => {
                  setTarget(null);
                  pager.prev();
                }}
              />
            </AsyncBoundary>
          </div>
        </section>
      )}
      {target !== null && order !== undefined && lines.length > 0 && (
        <ReceiveCard
          key={`${target.purchaseOrderId}:${target.warehouseId}`}
          order={order}
          warehouseId={target.warehouseId}
          lines={lines}
          onStale={reloadAll}
          onVersionChanged={() => setHistory((n) => n + 1)}
          onDone={(r) => {
            closeCard(`${r.receiptNumber} diposting. Stok bertambah.`);
            setHistory((n) => n + 1);
            open.reload();
          }}
          onCancel={() => closeCard('')}
        />
      )}
      <ReceiptHistory timeZone={timeZone} refresh={history} onReversed={open.reload} />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Form penerimaan
// ---------------------------------------------------------------------------

function ReceiveCard({
  order,
  warehouseId,
  lines,
  onStale,
  onVersionChanged,
  onDone,
  onCancel,
}: {
  readonly order: ReceivableOrder;
  readonly warehouseId: string;
  readonly lines: readonly ReceivableLine[];
  readonly onStale: () => void;
  readonly onVersionChanged: () => void;
  readonly onDone: (r: GoodsReceiptWriteResult) => void;
  readonly onCancel: () => void;
}): JSX.Element {
  const heading = useHeadingFocus();
  const [qty, setQty] = useState<Readonly<Record<string, string>>>({});
  const [location, setLocation] = useState<Readonly<Record<string, string>>>({});
  const [documentDate, setDocumentDate] = useState('');
  const [deliveryNote, setDeliveryNote] = useState('');
  const [note, setNote] = useState('');
  const [localError, setLocalError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [stale, setStale] = useState(false);
  // Urutan baris pada kiriman terakhir; galat server menunjuk nomor urut ini.
  const [sent, setSent] = useState<readonly string[]>([]);
  const locations = useQueryProcedure<Location[]>(INVENTORY_PROCEDURES.locationList, {
    warehouseId,
    includeInactive: false,
  });
  const post = useMutationProcedure<Record<string, unknown>, GoodsReceiptWriteResult>(
    PURCHASING_PROCEDURES.receiptPost,
    { idempotent: true },
  );
  useStale(post.error, () => {
    setStale(true);
    setConfirming(false);
    heading.current?.focus();
    onStale();
  });
  const { resetKey, clearError } = post;
  // PO berganti versi selama kartu terbuka, termasuk oleh posting sendiri yang jawabannya hilang:
  // konfirmasi batal, supaya angka lama tidak terposting dua kali.
  const version = useRef(order.updatedAt);
  const changed = useRef(onVersionChanged);
  changed.current = onVersionChanged;
  useEffect(() => {
    if (version.current === order.updatedAt) return;
    version.current = order.updatedAt;
    setStale(true);
    setConfirming(false);
    clearError();
    heading.current?.focus();
    changed.current();
  }, [order.updatedAt, clearError]);
  // Isian atau versi PO berubah = niat baru.
  useEffect(resetKey, [resetKey, qty, location, documentDate, deliveryNote, note, order.updatedAt]);
  const limits = overReceiptLimits(
    isApiError(post.error) && post.error.code === 'OVER_RECEIPT' ? post.error.details : undefined,
  );
  const filled = lines.filter((l) => (qty[l.purchaseOrderLineId] ?? '').trim() !== '');
  const locs = locations.data ?? [];

  const check = (e: FormEvent): void => {
    e.preventDefault();
    setLocalError(null);
    setStale(false);
    if (filled.length === 0) return setLocalError('Isi qty minimal satu baris.');
    for (const l of filled) {
      const q = parseQuantityInput(qty[l.purchaseOrderLineId] ?? '');
      if (q === null || isZero(q))
        return setLocalError(
          `Baris ${String(l.lineNo)}, ${l.skuName}: qty wajib angka lebih dari 0. Titik = ribuan, koma = desimal. Kosongkan bila tidak diterima.`,
        );
      if (baseQuantity(q, l.conversionToBase) === null)
        return setLocalError(
          `Baris ${String(l.lineNo)}, ${l.skuName}: qty × isi satuan menghasilkan lebih dari 6 angka di belakang koma.`,
        );
    }
    post.clearError();
    setConfirming(true);
  };
  const back = (): void => {
    setConfirming(false);
    heading.current?.focus();
  };
  const run = async (): Promise<void> => {
    setSent(filled.map((l) => l.purchaseOrderLineId));
    const done = await post.run({
      purchaseOrderId: order.purchaseOrderId,
      warehouseId,
      expectedUpdatedAt: order.updatedAt,
      documentDate: documentDate === '' ? null : documentDate,
      deliveryNote,
      note,
      lines: filled.map((l) => ({
        purchaseOrderLineId: l.purchaseOrderLineId,
        quantity: parseQuantityInput(qty[l.purchaseOrderLineId] ?? ''),
        locationId: (location[l.purchaseOrderLineId] ?? '') || null,
      })),
    });
    if (done !== null) onDone(done);
  };
  const baseText = (l: ReceivableLine): string | null => {
    const q = parseQuantityInput(qty[l.purchaseOrderLineId] ?? '');
    const base = q === null ? null : baseQuantity(q, l.conversionToBase);
    return base === null ? null : `${formatQuantity(base)} ${l.baseUomCode}`;
  };
  return (
    <section className="card" aria-label="Terima barang">
      <div className="card-head">
        <h2 className="card-title" ref={heading} tabIndex={-1}>
          Terima {order.poNumber}
        </h2>
        <span className="small muted">
          {order.supplierName} · {lines[0]?.warehouseName}
        </span>
      </div>
      <form className="card-body stack" onSubmit={check}>
        {stale && (
          <Banner tone="warning" title="PO ini baru saja berubah">
            <p>
              Periksa Riwayat penerimaan di bawah: posting Anda sebelumnya mungkin sudah berhasil.
              Cocokkan qty dengan sisa terbaru sebelum memposting lagi.
            </p>
          </Banner>
        )}
        <fieldset
          className="stack"
          disabled={confirming}
          style={{ border: 0, margin: 0, padding: 0, minWidth: 0 }}
        >
          <div className="row">
            <button
              type="button"
              className="btn btn-sm"
              onClick={() =>
                setQty(
                  Object.fromEntries(
                    lines.map((l) => [l.purchaseOrderLineId, formatQuantity(l.remaining)]),
                  ),
                )
              }
            >
              Isi semua sisa
            </button>
            <span className="small muted">
              Hitung barang fisik dulu; kosongkan yang belum datang.
            </span>
          </div>
          {locations.error !== null && (
            <p className="field-error" role="alert">
              Pilihan lokasi gagal dimuat ({describeError(locations.error)}). Barang akan masuk ke
              lokasi default.
            </p>
          )}
          {lines.map((l) => {
            const key = l.purchaseOrderLineId;
            const index = sent.indexOf(key);
            const name = (f: string): string =>
              index < 0 ? `lines.none.${f}` : `lines.${String(index)}.${f}`;
            const max = limits.get(key);
            const base = baseText(l);
            return (
              <fieldset key={key} className="stack-sm doc-line">
                <legend className="small">
                  Baris {l.lineNo}: <span className="mono">{l.skuCode}</span> {l.skuName}
                </legend>
                <div className="grid-2">
                  <Field
                    id={`gr-${key}-quantity`}
                    label={`Diterima (${l.purchaseUomCode})`}
                    name={name('quantity')}
                    error={post.error}
                    hint={`Sisa ${formatQuantity(l.remaining)} ${l.purchaseUomCode}${
                      base !== null && l.purchaseUomCode !== l.baseUomCode ? ` · masuk ${base}` : ''
                    }`}
                  >
                    <input
                      id={`gr-${key}-quantity`}
                      className="input"
                      inputMode="decimal"
                      value={qty[key] ?? ''}
                      onChange={(e) => setQty((old) => ({ ...old, [key]: e.target.value }))}
                    />
                  </Field>
                  {locs.length > 1 && (
                    <Field
                      id={`gr-${key}-location`}
                      label="Lokasi"
                      name={name('locationId')}
                      error={post.error}
                    >
                      <select
                        id={`gr-${key}-location`}
                        className="select"
                        value={location[key] ?? ''}
                        onChange={(e) => setLocation((old) => ({ ...old, [key]: e.target.value }))}
                      >
                        <option value="">Lokasi default</option>
                        {locs
                          .filter((x) => !x.isSystem)
                          .map((x) => (
                            <option key={x.id} value={x.id}>
                              {x.code} — {x.name}
                            </option>
                          ))}
                      </select>
                    </Field>
                  )}
                </div>
                {max !== undefined && (
                  <p className="field-error" role="alert">
                    Maksimal {formatQuantity(max)} {l.purchaseUomCode}.
                  </p>
                )}
              </fieldset>
            );
          })}
          <div className="grid-2">
            <Field
              id="gr-documentDate"
              label="Tanggal terima"
              hint="Kosong = hari ini."
              error={post.error}
            >
              <input
                id="gr-documentDate"
                type="date"
                className="input"
                min={order.orderDate}
                value={documentDate}
                onChange={(e) => setDocumentDate(e.target.value)}
              />
            </Field>
            <Field id="gr-deliveryNote" label="Nomor surat jalan (opsional)" error={post.error}>
              <input
                id="gr-deliveryNote"
                className="input"
                maxLength={60}
                value={deliveryNote}
                onChange={(e) => setDeliveryNote(e.target.value)}
              />
            </Field>
          </div>
          <Field id="gr-note" label="Catatan (opsional)" error={post.error}>
            <input
              id="gr-note"
              className="input"
              maxLength={500}
              value={note}
              onChange={(e) => setNote(e.target.value)}
            />
          </Field>
        </fieldset>
        {localError !== null && (
          <p className="field-error" role="alert">
            {localError}
          </p>
        )}
        {confirming ? (
          <div className="stack-sm">
            <OpeningBalanceWarning />
            <ConfirmBar
              title="Posting penerimaan?"
              impact={[
                ...filled.map(
                  (l) =>
                    `Baris ${String(l.lineNo)}, ${l.skuName}: stok bertambah ${baseText(l) ?? ''}.`,
                ),
                'Nilai persediaan dan GRNI bertambah sesuai harga PO (jurnal P-08).',
                'Salah input hanya dapat dibalik selama barangnya belum keluar dari gudang.',
              ]}
              confirmLabel="Posting penerimaan"
              pendingLabel="Memposting…"
              pending={post.pending}
              focusOnMount
              error={post.error}
              fields={[
                'documentDate',
                'deliveryNote',
                'note',
                ...filled.flatMap((_, i) => [
                  `lines.${String(i)}.quantity`,
                  `lines.${String(i)}.locationId`,
                ]),
              ]}
              onConfirm={() => void run()}
              onCancel={back}
            />
          </div>
        ) : (
          <div className="row">
            <button type="submit" className="btn btn-primary">
              Periksa penerimaan
            </button>
            <button type="button" className="btn" onClick={onCancel}>
              Batal
            </button>
          </div>
        )}
      </form>
    </section>
  );
}

// ---------------------------------------------------------------------------
// Riwayat dan pembalikan
// ---------------------------------------------------------------------------

function ReceiptHistory({
  timeZone,
  refresh,
  onReversed,
}: {
  readonly timeZone: string;
  readonly refresh: number;
  readonly onReversed: () => void;
}): JSX.Element {
  const [status, setStatus] = useState('');
  const [selected, setSelected] = useState<string | null>(null);
  const pager = useCursorPager(`${status}|${String(refresh)}`);
  const list = useQueryProcedure<CursorPage<GoodsReceiptSummary>>(
    PURCHASING_PROCEDURES.receiptList,
    {
      ...(status === '' ? {} : { status }),
      ...(pager.cursor === undefined ? {} : { cursor: pager.cursor }),
      limit: 50,
    },
  );
  const { reload } = list;
  useEffect(() => {
    if (refresh > 0) reload();
  }, [refresh, reload]);
  const items = list.data?.items ?? [];
  const hasValue = items.some((r) => r.totalValue !== undefined);
  return (
    <>
      <section className="card">
        <div className="card-head">
          <h2 className="card-title">Riwayat penerimaan</h2>
          <div className="filter-bar">
            <select
              className="select"
              aria-label="Status penerimaan"
              value={status}
              onChange={(e) => setStatus(e.target.value)}
            >
              <option value="">Semua status</option>
              {Object.entries(RECEIPT_STATUS_LABEL).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </select>
            <button type="button" className="btn btn-sm" onClick={list.reload}>
              Muat ulang
            </button>
          </div>
        </div>
        <div className="card-body stack">
          <AsyncBoundary
            loading={list.loading && list.data === null}
            error={list.error}
            isEmpty={items.length === 0 && pager.page === 1}
            emptyTitle="Belum ada penerimaan"
            emptyText="Barang yang diterima dari PO tampil di sini."
            onRetry={list.reload}
          >
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th scope="col">Nomor</th>
                    <th scope="col">Tanggal</th>
                    <th scope="col">PO</th>
                    <th scope="col">Supplier</th>
                    <th scope="col">Gudang</th>
                    {hasValue && (
                      <th scope="col" className="num">
                        Nilai
                      </th>
                    )}
                    <th scope="col">Status</th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((r) => (
                    <tr key={r.id} aria-selected={selected === r.id}>
                      <td>
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm mono"
                          onClick={() => setSelected(r.id)}
                        >
                          {r.receiptNumber}
                        </button>
                      </td>
                      <td className="small">{formatDocumentDate(r.documentDate)}</td>
                      <td className="mono">{r.poNumber}</td>
                      <td>{r.supplierName}</td>
                      <td className="small">{r.warehouseName}</td>
                      {hasValue && <td className="num">{formatRupiah(r.totalValue)}</td>}
                      <td>
                        <Badge tone={r.status === 'POSTED' ? 'success' : 'neutral'}>
                          {RECEIPT_STATUS_LABEL[r.status]}
                        </Badge>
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
        <ReceiptCard
          key={selected}
          goodsReceiptId={selected}
          timeZone={timeZone}
          onChanged={() => {
            list.reload();
            onReversed();
          }}
          onClose={() => setSelected(null)}
        />
      )}
    </>
  );
}

function ReceiptCard({
  goodsReceiptId,
  timeZone,
  onChanged,
  onClose,
}: {
  readonly goodsReceiptId: string;
  readonly timeZone: string;
  readonly onChanged: () => void;
  readonly onClose: () => void;
}): JSX.Element {
  const { hasPermission } = useSession();
  const detail = useQueryProcedure<GoodsReceipt>(PURCHASING_PROCEDURES.receiptGet, {
    goodsReceiptId,
  });
  const [notice, setNotice] = useState('');
  const [reversing, setReversing] = useState(false);
  const heading = useHeadingFocus();
  const r = detail.data;
  const refresh = (message: string): void => {
    setNotice(message);
    setReversing(false);
    heading.current?.focus();
    detail.reload();
    onChanged();
  };
  const hasValue = r?.totalValue !== undefined;
  return (
    <section className="card" aria-label="Detail penerimaan">
      <div className="card-head">
        <h2 className="card-title" ref={heading} tabIndex={-1}>
          {r?.receiptNumber ?? 'Penerimaan'}
        </h2>
        <button type="button" className="btn btn-sm" onClick={onClose}>
          Tutup kartu
        </button>
      </div>
      <div className="card-body stack">
        <Notice text={notice} />
        <AsyncBoundary
          loading={detail.loading && r === null}
          error={detail.error}
          isEmpty={false}
          emptyTitle=""
          emptyText=""
          onRetry={detail.reload}
        >
          {r !== null && (
            <>
              <dl className="kv">
                <dt>PO</dt>
                <dd>
                  <span className="mono">{r.poNumber}</span> · {r.supplierName}
                </dd>
                <dt>Gudang</dt>
                <dd>{r.warehouseName}</dd>
                <dt>Tanggal terima</dt>
                <dd>{formatDocumentDate(r.documentDate)}</dd>
                <dt>Diposting</dt>
                <dd>
                  {formatDateTime(r.createdAt, timeZone)}
                  {r.createdByName === '' ? '' : ` oleh ${r.createdByName}`}
                </dd>
                {r.deliveryNote !== null && (
                  <>
                    <dt>Surat jalan</dt>
                    <dd>{r.deliveryNote}</dd>
                  </>
                )}
                {r.note !== null && (
                  <>
                    <dt>Catatan</dt>
                    <dd>{r.note}</dd>
                  </>
                )}
                {r.reversal !== null && (
                  <>
                    <dt>Dibalik</dt>
                    <dd>
                      {formatDateTime(r.reversal.at, timeZone)} oleh {r.reversal.byName} —{' '}
                      {r.reversal.reason}
                    </dd>
                  </>
                )}
                {(r.journals ?? []).length > 0 && (
                  <>
                    <dt>Jurnal</dt>
                    <dd>
                      {(r.journals ?? [])
                        .map((j) => j.journalNumber ?? `${j.postingPurpose} tanpa jurnal (nilai 0)`)
                        .join(', ')}
                    </dd>
                  </>
                )}
              </dl>
              <div className="table-wrap">
                <table className="table">
                  <thead>
                    <tr>
                      <th scope="col">SKU</th>
                      <th scope="col">Lokasi</th>
                      <th scope="col" className="num">
                        Diterima
                      </th>
                      <th scope="col" className="num">
                        Masuk stok
                      </th>
                      {hasValue && (
                        <>
                          <th scope="col" className="num">
                            Biaya satuan
                          </th>
                          <th scope="col" className="num">
                            Nilai
                          </th>
                        </>
                      )}
                    </tr>
                  </thead>
                  <tbody>
                    {r.lines.map((l) => (
                      <tr key={l.id}>
                        <td>
                          <span className="mono">{l.skuCode}</span> {l.skuName}
                        </td>
                        <td className="mono">{l.locationCode}</td>
                        <td className="num">
                          {formatQuantity(l.quantity)} {l.purchaseUomCode}
                        </td>
                        <td className="num">
                          {formatQuantity(l.quantityBase)} {l.baseUomCode}
                        </td>
                        {hasValue && (
                          <>
                            <td className="num">{formatRupiah(l.unitCostBase)}</td>
                            <td className="num">{formatRupiah(l.value)}</td>
                          </>
                        )}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {hasValue && (
                <p>
                  Total <strong>{formatRupiah(r.totalValue)}</strong>
                </p>
              )}
              {r.status === 'POSTED' &&
                hasPermission('purchasing.po.approve') &&
                (reversing ? (
                  <ReversePanel
                    key={r.updatedAt}
                    r={r}
                    onDone={() => refresh('Penerimaan dibalik. Stok dan jurnal dikembalikan.')}
                    onStale={() =>
                      refresh('Penerimaan ini sudah berubah. Data terbaru dimuat; periksa ulang.')
                    }
                    onCancel={() => {
                      setReversing(false);
                      heading.current?.focus();
                    }}
                  />
                ) : (
                  <div className="row">
                    <button
                      type="button"
                      className="btn btn-danger"
                      onClick={() => {
                        setNotice('');
                        setReversing(true);
                      }}
                    >
                      Balik penerimaan
                    </button>
                  </div>
                ))}
            </>
          )}
        </AsyncBoundary>
      </div>
    </section>
  );
}

function ReversePanel({
  r,
  onDone,
  onStale,
  onCancel,
}: {
  readonly r: GoodsReceipt;
  readonly onDone: () => void;
  readonly onStale: () => void;
  readonly onCancel: () => void;
}): JSX.Element {
  const m = useMutationProcedure<Record<string, unknown>, GoodsReceiptWriteResult>(
    PURCHASING_PROCEDURES.receiptReverse,
    { idempotent: true },
  );
  useStale(m.error, onStale);
  const keyFor = useKeyPerInput(m.resetKey);
  const run = async (reason: string): Promise<void> => {
    keyFor(reason);
    const done = await m.run({ goodsReceiptId: r.id, expectedUpdatedAt: r.updatedAt, reason });
    if (done !== null) onDone();
  };
  const refused = isApiError(m.error) && m.error.code === 'REVERSAL_NOT_ALLOWED';
  return (
    <FocusPanel label={`Balik ${r.receiptNumber}`}>
      <div className="stack-sm">
        {r.adjustedSince === true && (
          <Banner tone="warning" title="Ada adjustment atau opname sesudah penerimaan ini">
            <p>
              Stok yang ditambahkan sesudahnya memakai biaya rata-rata saat itu dan tidak ikut
              dikoreksi. Periksa nilainya setelah membalik.
            </p>
          </Banner>
        )}
        <ReasonConfirm
          idPrefix="gr-reverse"
          title={`Balik ${r.receiptNumber}?`}
          impact={[
            `Semua ${String(r.lines.length)} baris keluar dari stok ${r.warehouseName}.`,
            `Persediaan dan GRNI berkurang ${formatRupiah(r.totalValue)} dengan jurnal pembalik.`,
            'Sisa PO bertambah lagi sehingga barang dapat diterima ulang, kecuali PO sudah ditutup.',
          ]}
          confirmLabel="Balik penerimaan"
          pendingLabel="Membalik…"
          pending={m.pending}
          error={m.error}
          onConfirm={(reason) => void run(reason)}
          onCancel={onCancel}
        />
        {refused && (
          <Banner tone="info" title="Yang masih dapat dilakukan">
            <p>
              Barangnya sudah keluar atau sedang dipesan customer. Koreksi jumlah stok dengan
              adjustment. Nilai GRNI penerimaan ini tetap terbuka; sampaikan ke akuntan.
            </p>
          </Banner>
        )}
      </div>
    </FocusPanel>
  );
}
