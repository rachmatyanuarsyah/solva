/**
 * Tab "PO" (SCR-023, kontrak R1a `13` §3–§4; FR-099).
 *
 * Status, izin, dan versi ditegakkan server. Total dan qty base di form adalah pratinjau dengan
 * rumus server (`contracts-purchasing.ts`).
 */
import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { INVENTORY_PROCEDURES } from '../lib/contracts-inventory.js';
import type { Warehouse } from '../lib/contracts-inventory.js';
import {
  PO_STATUS_LABEL,
  PURCHASING_MAX_LINES,
  PURCHASING_PROCEDURES,
  RECEIPT_STATUS_LABEL,
  baseQuantity,
  isZero,
  lineValue,
  remainingQuantity,
  sumValues,
} from '../lib/contracts-purchasing.js';
import type {
  CursorPage,
  GoodsReceiptSummary,
  PersonAt,
  PurchaseOrder,
  PurchaseOrderStatus,
  PurchaseOrderSummary,
  PurchaseOrderWriteResult,
  SupplierSummary,
} from '../lib/contracts-purchasing.js';
import { R1A_PROCEDURES } from '../lib/contracts-r1a.js';
import type { Uom } from '../lib/contracts-r1a.js';
import { describeError } from '../lib/errors.js';
import {
  formatDateTime,
  formatDocumentDate,
  formatQuantity,
  formatRupiah,
  isoToZonedLocal,
  parseQuantityInput,
  parseRupiahInput,
} from '../lib/format.js';
import { useSession } from '../lib/session.js';
import { useDebounced } from '../lib/use-debounced.js';
import { useMutationProcedure, useQueryProcedure } from '../lib/use-procedure.js';
import { ConfirmBar, Field, FormError, SubmitButton } from '../components/form.js';
import { Pager, useCursorPager } from '../components/pager.js';
import { SkuPicker } from '../components/sku-picker.js';
import { AsyncBoundary, Badge, Banner } from '../components/states.js';
import { ReasonConfirm, documentWarehouses } from './inventory-doc-parts.js';
import {
  FieldMessages,
  FocusPanel,
  Notice,
  isStale,
  useFocusOnChange,
  useHeadingFocus,
  useKeyPerInput,
  useStale,
} from './purchasing-common.js';

const TONE: Readonly<
  Record<PurchaseOrderStatus, 'neutral' | 'info' | 'warning' | 'success' | 'danger'>
> = {
  DRAFT: 'neutral',
  APPROVED: 'info',
  PARTIALLY_RECEIVED: 'warning',
  RECEIVED: 'success',
  CLOSED: 'neutral',
  CANCELLED: 'danger',
};

function StatusBadge({ status }: { readonly status: PurchaseOrderStatus }): JSX.Element {
  return <Badge tone={TONE[status]}>{PO_STATUS_LABEL[status]}</Badge>;
}

export function PurchaseOrdersTab({ timeZone }: { readonly timeZone: string }): JSX.Element {
  const { hasPermission } = useSession();
  const [status, setStatus] = useState('');
  const [number, setNumber] = useState('');
  const prefix = useDebounced(number.toUpperCase().replace(/[^A-Z0-9-]/g, ''));
  const [selected, setSelected] = useState<string | null>(null);
  const filter = {
    ...(status === '' ? {} : { status }),
    ...(prefix === '' ? {} : { poNumber: prefix }),
  };
  const pager = useCursorPager(JSON.stringify(filter));
  const list = useQueryProcedure<CursorPage<PurchaseOrderSummary>>(PURCHASING_PROCEDURES.poList, {
    ...filter,
    ...(pager.cursor === undefined ? {} : { cursor: pager.cursor }),
    limit: 50,
  });
  const items = list.data?.items ?? [];
  return (
    <div className="stack">
      <section className="card">
        <div className="card-head">
          <h2 className="card-title">Pesanan pembelian (PO)</h2>
          <div className="filter-bar">
            <select
              className="select"
              aria-label="Status PO"
              value={status}
              onChange={(e) => setStatus(e.target.value)}
            >
              <option value="">Semua status</option>
              {Object.entries(PO_STATUS_LABEL).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </select>
            <input
              className="input mono"
              aria-label="Nomor PO"
              placeholder="PO-2026-…"
              maxLength={32}
              value={number}
              onChange={(e) => setNumber(e.target.value)}
            />
            <button type="button" className="btn btn-sm" onClick={list.reload}>
              Muat ulang
            </button>
            {hasPermission('purchasing.po.manage') && (
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => setSelected('new')}
              >
                Buat PO
              </button>
            )}
          </div>
        </div>
        <div className="card-body stack">
          <AsyncBoundary
            loading={list.loading && list.data === null}
            error={list.error}
            isEmpty={items.length === 0 && pager.page === 1}
            emptyTitle="Tidak ada PO"
            emptyText="PO mencatat barang dan harga yang dipesan ke supplier. Barang diterima di tab Penerimaan setelah PO disetujui."
            onRetry={list.reload}
          >
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th scope="col">Nomor</th>
                    <th scope="col">Tanggal</th>
                    <th scope="col">Supplier</th>
                    <th scope="col">Perkiraan tiba</th>
                    <th scope="col" className="num">
                      Total
                    </th>
                    <th scope="col">Status</th>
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
                          {o.poNumber}
                        </button>
                      </td>
                      <td className="small">{formatDocumentDate(o.orderDate)}</td>
                      <td>{o.supplierName}</td>
                      <td className="small">{formatDocumentDate(o.expectedDate)}</td>
                      <td className="num">{formatRupiah(o.total)}</td>
                      <td>
                        <StatusBadge status={o.status} />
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
      {selected === 'new' ? (
        <OrderForm
          key="new"
          po={null}
          timeZone={timeZone}
          onSaved={(id) => {
            setSelected(id);
            list.reload();
          }}
          onStale={() => undefined}
          onCancel={() => setSelected(null)}
        />
      ) : (
        selected !== null && (
          <OrderCard
            key={selected}
            purchaseOrderId={selected}
            timeZone={timeZone}
            onChanged={list.reload}
            onClose={() => setSelected(null)}
          />
        )
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Detail dan aksi
// ---------------------------------------------------------------------------

type Action = 'approve' | 'cancel' | 'close';

function OrderCard({
  purchaseOrderId,
  timeZone,
  onChanged,
  onClose,
}: {
  readonly purchaseOrderId: string;
  readonly timeZone: string;
  readonly onChanged: () => void;
  readonly onClose: () => void;
}): JSX.Element {
  const { hasPermission } = useSession();
  const canManage = hasPermission('purchasing.po.manage');
  const canApprove = hasPermission('purchasing.po.approve');
  const detail = useQueryProcedure<PurchaseOrder>(PURCHASING_PROCEDURES.poGet, { purchaseOrderId });
  const [notice, setNotice] = useState('');
  const [editing, setEditing] = useState(false);
  const [action, setAction] = useState<Action | null>(null);
  // Versi yang baru diubah dari sini: aksinya mati sampai versi baru dimuat.
  const [saved, setSaved] = useState<string | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  // Saat kartu dibuka, dan saat kembali dari form ubah.
  useEffect(() => {
    if (!editing) heading.current?.focus();
  }, [editing]);
  const po = detail.data;
  const refresh = (message: string): void => {
    setNotice(message);
    setAction(null);
    setEditing(false);
    heading.current?.focus();
    detail.reload();
    onChanged();
  };
  const onStale = (): void =>
    refresh('PO ini sudah diubah pengguna lain. Data terbaru dimuat; periksa ulang.');
  if (editing && po !== null) {
    return (
      <OrderForm
        key={po.updatedAt}
        po={po}
        timeZone={timeZone}
        onSaved={() => {
          setSaved(po.updatedAt);
          refresh('PO tersimpan.');
        }}
        onStale={onStale}
        onCancel={() => setEditing(false)}
      />
    );
  }
  const open = (next: Action): void => {
    setNotice('');
    setAction(next);
  };
  const locked = po !== null && saved === po.updatedAt;
  return (
    <section className="card" aria-label="Detail PO">
      <div className="card-head">
        <h2 className="card-title" ref={heading} tabIndex={-1}>
          {po?.poNumber ?? 'PO'}
        </h2>
        <div className="row">
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => {
              setNotice('');
              detail.reload();
            }}
          >
            Muat ulang
          </button>
          <button type="button" className="btn btn-sm" onClick={onClose}>
            Tutup kartu
          </button>
        </div>
      </div>
      <div className="card-body stack">
        <Notice text={notice} />
        <AsyncBoundary
          loading={detail.loading && po === null}
          error={detail.error}
          isEmpty={false}
          emptyTitle=""
          emptyText=""
          onRetry={detail.reload}
        >
          {po !== null && (
            <>
              <OrderSummary po={po} timeZone={timeZone} />
              <OrderLinesTable po={po} />
              {['APPROVED', 'PARTIALLY_RECEIVED', 'RECEIVED', 'CLOSED'].includes(po.status) && (
                <Banner tone="info" title="Pembayaran ke supplier">
                  <p>
                    Catat pembayaran PO ini dengan jurnal manual: debit Uang Muka Pembelian, kredit
                    bank. Tagihan supplier barang belum tersedia.
                  </p>
                </Banner>
              )}
              <OrderReceipts purchaseOrderId={po.id} version={po.updatedAt} />
              {action === null ? (
                <div className="row">
                  {po.status === 'DRAFT' && canManage && (
                    <button
                      type="button"
                      className="btn"
                      disabled={locked}
                      onClick={() => setEditing(true)}
                    >
                      Ubah draf
                    </button>
                  )}
                  {po.status === 'DRAFT' && canApprove && (
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={locked}
                      onClick={() => open('approve')}
                    >
                      Setujui PO
                    </button>
                  )}
                  {((po.status === 'DRAFT' && canManage) ||
                    (po.status === 'APPROVED' && canApprove)) && (
                    <button
                      type="button"
                      className="btn btn-danger"
                      disabled={locked}
                      onClick={() => open('cancel')}
                    >
                      Batalkan PO
                    </button>
                  )}
                  {(po.status === 'PARTIALLY_RECEIVED' || po.status === 'RECEIVED') &&
                    canApprove && (
                      <button
                        type="button"
                        className="btn"
                        disabled={locked}
                        onClick={() => open('close')}
                      >
                        Tutup PO
                      </button>
                    )}
                  {po.status === 'DRAFT' && !canApprove && (
                    <p className="small muted">
                      PO disetujui oleh Owner, Finance, atau Inventory Manager.
                    </p>
                  )}
                </div>
              ) : (
                <OrderAction
                  key={`${action}:${po.updatedAt}`}
                  po={po}
                  action={action}
                  onDone={(message) => {
                    setSaved(po.updatedAt);
                    refresh(message);
                  }}
                  onStale={onStale}
                  onCancel={() => {
                    setAction(null);
                    heading.current?.focus();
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

function OrderSummary({
  po,
  timeZone,
}: {
  readonly po: PurchaseOrder;
  readonly timeZone: string;
}): JSX.Element {
  const row = (label: string, p: PersonAt | null): JSX.Element | null =>
    p === null ? null : (
      <>
        <dt>{label}</dt>
        <dd>
          {formatDateTime(p.at, timeZone)}
          {p.name === '' ? '' : ` oleh ${p.name}`}
        </dd>
      </>
    );
  return (
    <>
      <div className="row">
        <StatusBadge status={po.status} />
        <strong>{formatRupiah(po.total)}</strong>
      </div>
      <dl className="kv">
        <dt>Supplier</dt>
        <dd>{po.supplierName}</dd>
        <dt>Tanggal PO</dt>
        <dd>{formatDocumentDate(po.orderDate)}</dd>
        <dt>Perkiraan tiba</dt>
        <dd>{formatDocumentDate(po.expectedDate)}</dd>
        {po.note !== null && (
          <>
            <dt>Catatan</dt>
            <dd>{po.note}</dd>
          </>
        )}
        {row('Dibuat', po.created)}
        {row('Disetujui', po.approved)}
        {row('Dibatalkan', po.cancelled)}
        {row('Ditutup', po.closed)}
        {po.statusReason !== null && (
          <>
            <dt>Alasan</dt>
            <dd>{po.statusReason}</dd>
          </>
        )}
      </dl>
    </>
  );
}

function OrderLinesTable({ po }: { readonly po: PurchaseOrder }): JSX.Element {
  return (
    <div className="table-wrap">
      <table className="table">
        <thead>
          <tr>
            <th scope="col">SKU</th>
            <th scope="col">Gudang</th>
            <th scope="col" className="num">
              Dipesan
            </th>
            <th scope="col" className="num">
              Diterima
            </th>
            <th scope="col" className="num">
              Sisa
            </th>
            <th scope="col" className="num">
              Harga
            </th>
            <th scope="col" className="num">
              Nilai
            </th>
          </tr>
        </thead>
        <tbody>
          {po.lines.map((l) => (
            <tr key={l.id}>
              <td>
                <span className="mono">{l.skuCode}</span> {l.skuName}
                {l.purchaseUomCode !== l.baseUomCode && (
                  <div className="small muted">
                    1 {l.purchaseUomCode} = {formatQuantity(l.conversionToBase)} {l.baseUomCode}
                  </div>
                )}
              </td>
              <td className="small">{l.warehouseName}</td>
              <td className="num">
                {formatQuantity(l.quantity)} {l.purchaseUomCode}
              </td>
              <td className="num">{formatQuantity(l.quantityReceived)}</td>
              <td className="num">
                {formatQuantity(remainingQuantity(l.quantity, l.quantityReceived))}
              </td>
              <td className="num">{formatRupiah(l.unitPrice)}</td>
              <td className="num">{formatRupiah(l.value)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function OrderReceipts({
  purchaseOrderId,
  version,
}: {
  readonly purchaseOrderId: string;
  readonly version: string;
}): JSX.Element | null {
  const list = useQueryProcedure<CursorPage<GoodsReceiptSummary>>(
    PURCHASING_PROCEDURES.receiptList,
    { purchaseOrderId, limit: 50 },
  );
  const { reload } = list;
  const seen = useRef(version);
  useEffect(() => {
    if (seen.current === version) return;
    seen.current = version;
    reload();
  }, [version, reload]);
  if (list.error !== null) return <p className="field-error">{describeError(list.error)}</p>;
  const items = list.data?.items ?? [];
  if (items.length === 0) return null;
  return (
    <div className="stack-sm">
      <h3 className="card-title">Penerimaan</h3>
      <ul className="small plain-list">
        {items.map((r) => (
          <li key={r.id}>
            <span className="mono">{r.receiptNumber}</span> · {formatDocumentDate(r.documentDate)} ·{' '}
            {r.warehouseName} · {formatRupiah(r.totalValue)} · {RECEIPT_STATUS_LABEL[r.status]}
          </li>
        ))}
        {(list.data?.nextCursor ?? null) !== null && <li>Selengkapnya di tab Penerimaan.</li>}
      </ul>
    </div>
  );
}

function OrderAction({
  po,
  action,
  onDone,
  onStale,
  onCancel,
}: {
  readonly po: PurchaseOrder;
  readonly action: Action;
  readonly onDone: (message: string) => void;
  readonly onStale: () => void;
  readonly onCancel: () => void;
}): JSX.Element {
  const m = useMutationProcedure<Record<string, unknown>, PurchaseOrderWriteResult>(
    {
      approve: PURCHASING_PROCEDURES.poApprove,
      cancel: PURCHASING_PROCEDURES.poCancel,
      close: PURCHASING_PROCEDURES.poClose,
    }[action],
    { idempotent: true },
  );
  useStale(m.error, onStale);
  const keyFor = useKeyPerInput(m.resetKey);
  const run = async (reason?: string): Promise<void> => {
    keyFor(reason ?? '');
    const done = await m.run({
      purchaseOrderId: po.id,
      expectedUpdatedAt: po.updatedAt,
      ...(reason === undefined ? {} : { reason }),
    });
    if (done !== null)
      onDone({ approve: 'PO disetujui.', cancel: 'PO dibatalkan.', close: 'PO ditutup.' }[action]);
  };
  const left = po.lines.filter((l) => !isZero(remainingQuantity(l.quantity, l.quantityReceived)));
  const common = { pending: m.pending, error: m.error, onCancel };
  const needsReason =
    (action === 'cancel' && po.status !== 'DRAFT') || (action === 'close' && left.length > 0);
  const text = {
    approve: {
      title: `Setujui ${po.poNumber}?`,
      impact: [
        `${String(po.lines.length)} baris, total ${formatRupiah(po.total)} ke ${po.supplierName}.`,
        'Isi PO terkunci dan gudang dapat menerima barangnya. Stok dan jurnal belum berubah.',
      ],
      confirmLabel: 'Setujui',
      pendingLabel: 'Menyetujui…',
    },
    cancel: {
      title: `Batalkan ${po.poNumber}?`,
      impact: ['PO tidak dapat dipakai lagi. Stok dan jurnal tidak berubah.'],
      confirmLabel: 'Batalkan PO',
      pendingLabel: 'Membatalkan…',
    },
    close: {
      title: `Tutup ${po.poNumber}?`,
      impact: [
        left.length === 0
          ? 'Semua barang sudah diterima.'
          : `${String(left.length)} baris masih punya sisa yang tidak akan diterima.`,
        'PO tidak menerima barang lagi dan tidak dapat dibuka kembali.',
      ],
      confirmLabel: 'Tutup PO',
      pendingLabel: 'Menutup…',
    },
  }[action];
  return (
    <FocusPanel label={text.title}>
      {needsReason ? (
        <ReasonConfirm
          idPrefix={`po-${action}`}
          {...text}
          {...common}
          onConfirm={(reason) => void run(reason)}
        />
      ) : (
        <ConfirmBar
          {...text}
          {...common}
          tone={action === 'cancel' ? 'danger' : 'primary'}
          onConfirm={() => void run()}
        />
      )}
    </FocusPanel>
  );
}

// ---------------------------------------------------------------------------
// Form
// ---------------------------------------------------------------------------

interface DraftLine {
  readonly key: string;
  readonly sku: { readonly id: string; readonly label: string } | null;
  /** Dari pemilih SKU; draf lama hanya membawa kodenya. */
  readonly baseUomId: string | null;
  readonly baseUomCode: string;
  readonly warehouseId: string;
  readonly uomId: string;
  readonly conversion: string;
  /** Satuan baru dipilih dan default katalog belum tiba; mati begitu pengguna mengisi. */
  readonly awaitDefault: boolean;
  readonly quantity: string;
  readonly unitPrice: string;
}

let lineSeq = 0;
const nextKey = (): string => `p${String((lineSeq += 1))}`;
const blank = (warehouseId: string): DraftLine => ({
  key: nextKey(),
  sku: null,
  baseUomId: null,
  baseUomCode: '',
  warehouseId,
  uomId: '',
  conversion: '',
  awaitDefault: false,
  quantity: '',
  unitPrice: '',
});

/** Nilai kontrak → isian gaya Indonesia. */
const asInput = (value: string): string => formatQuantity(value);

interface Parsed {
  readonly quantity: string | null;
  readonly conversion: string | null;
  readonly unitPrice: string | null;
  readonly base: string | null;
  readonly value: string | null;
}

function parseLine(l: DraftLine): Parsed {
  const quantity = parseQuantityInput(l.quantity);
  const conversion = parseQuantityInput(l.conversion);
  const unitPrice = parseRupiahInput(l.unitPrice);
  return {
    quantity,
    conversion,
    unitPrice,
    base: quantity === null || conversion === null ? null : baseQuantity(quantity, conversion),
    value: quantity === null || unitPrice === null ? null : lineValue(quantity, unitPrice),
  };
}

function OrderForm({
  po,
  timeZone,
  onSaved,
  onStale,
  onCancel,
}: {
  /** `null` = PO baru. */
  readonly po: PurchaseOrder | null;
  readonly timeZone: string;
  readonly onSaved: (purchaseOrderId: string) => void;
  readonly onStale: () => void;
  readonly onCancel: () => void;
}): JSX.Element {
  const heading = useHeadingFocus();
  const warehouses = useQueryProcedure<Warehouse[]>(INVENTORY_PROCEDURES.warehouseList, {});
  const uoms = useQueryProcedure<Uom[]>(R1A_PROCEDURES.uomList, {});
  const [supplier, setSupplier] = useState(
    po === null ? null : { id: po.supplierId, name: po.supplierName },
  );
  const [orderDate, setOrderDate] = useState(
    po?.orderDate ?? isoToZonedLocal(new Date().toISOString(), timeZone).slice(0, 10),
  );
  const [expectedDate, setExpectedDate] = useState(po?.expectedDate ?? '');
  const [note, setNote] = useState(po?.note ?? '');
  const [lines, setLines] = useState<DraftLine[]>(() =>
    po === null
      ? [blank('')]
      : po.lines.map((l) => ({
          key: nextKey(),
          sku: { id: l.skuId, label: `${l.skuCode} — ${l.skuName}` },
          baseUomId: null,
          baseUomCode: l.baseUomCode,
          warehouseId: l.warehouseId,
          uomId: l.purchaseUomId,
          conversion: asInput(l.conversionToBase),
          awaitDefault: false,
          quantity: asInput(l.quantity),
          unitPrice: asInput(l.unitPrice),
        })),
  );
  const [localError, setLocalError] = useState<string | null>(null);
  const save = useMutationProcedure<Record<string, unknown>, PurchaseOrderWriteResult>(
    po === null ? PURCHASING_PROCEDURES.poCreate : PURCHASING_PROCEDURES.poUpdate,
    { idempotent: true },
  );
  const { resetKey, clearError } = save;
  const addButton = useRef<HTMLButtonElement>(null);
  // Isian berubah = niat baru: kunci idempotency lama tidak boleh dipakai ulang.
  useEffect(resetKey, [resetKey, supplier, orderDate, expectedDate, note, lines]);

  const patch = (key: string, next: Partial<DraftLine>): void =>
    setLines((all) => all.map((l) => (l.key === key ? { ...l, ...next } : l)));
  const parsed = lines.map(parseLine);
  const values = parsed.flatMap((p) => (p.value === null ? [] : [p.value]));

  const submit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    const fail = (i: number, text: string): void =>
      setLocalError(`Baris ${String(i + 1)}: ${text}`);
    setLocalError(null);
    if (supplier === null) return setLocalError('Pilih supplier.');
    const payload: Record<string, unknown>[] = [];
    for (const [i, l] of lines.entries()) {
      const p = parsed[i] as Parsed;
      if (l.sku === null) return fail(i, 'pilih SKU.');
      if (l.warehouseId === '') return fail(i, 'pilih gudang.');
      if (l.uomId === '') return fail(i, 'pilih satuan beli.');
      if (p.conversion === null || isZero(p.conversion))
        return fail(i, 'isi satuan wajib angka lebih dari 0. Titik = ribuan, koma = desimal.');
      if (p.quantity === null || isZero(p.quantity))
        return fail(i, 'qty wajib angka lebih dari 0. Titik = ribuan, koma = desimal.');
      if (p.unitPrice === null)
        return fail(i, 'harga wajib angka (boleh 0). Titik = ribuan, koma = desimal.');
      if (p.base === null)
        return fail(i, 'qty × isi satuan menghasilkan lebih dari 6 angka di belakang koma.');
      payload.push({
        skuId: l.sku.id,
        warehouseId: l.warehouseId,
        purchaseUomId: l.uomId,
        conversionToBase: p.conversion,
        quantity: p.quantity,
        unitPrice: p.unitPrice,
      });
    }
    const done = await save.run({
      supplierId: supplier.id,
      orderDate,
      expectedDate: expectedDate === '' ? null : expectedDate,
      note,
      lines: payload,
      ...(po === null ? {} : { purchaseOrderId: po.id, expectedUpdatedAt: po.updatedAt }),
    });
    if (done !== null) onSaved(done.purchaseOrderId);
  };

  const uomList = uoms.data ?? [];
  const loadError = warehouses.error ?? uoms.error;
  return (
    <section className="card" aria-label="Form PO">
      <div className="card-head">
        <h2 className="card-title" ref={heading} tabIndex={-1}>
          {po === null ? 'PO baru' : `Ubah draf ${po.poNumber}`}
        </h2>
      </div>
      <form className="card-body stack" onSubmit={(e) => void submit(e)}>
        {loadError !== null && (
          <Banner tone="danger" title="Gudang atau satuan gagal dimuat">
            <p>{describeError(loadError)}</p>
          </Banner>
        )}
        <SupplierPicker value={supplier} onChange={setSupplier} error={save.error} />
        <div className="grid-2">
          <Field id="po-orderDate" label="Tanggal PO" error={save.error}>
            <input
              id="po-orderDate"
              type="date"
              className="input"
              required
              value={orderDate}
              onChange={(e) => setOrderDate(e.target.value)}
            />
          </Field>
          <Field id="po-expectedDate" label="Perkiraan tiba (opsional)" error={save.error}>
            <input
              id="po-expectedDate"
              type="date"
              className="input"
              value={expectedDate}
              onChange={(e) => setExpectedDate(e.target.value)}
            />
          </Field>
        </div>
        <Field id="po-note" label="Catatan (opsional)" error={save.error}>
          <input
            id="po-note"
            className="input"
            maxLength={500}
            value={note}
            onChange={(e) => setNote(e.target.value)}
          />
        </Field>
        <h3 className="card-title">Baris</h3>
        {lines.map((l, i) => (
          <OrderLineEditor
            key={l.key}
            index={i}
            line={l}
            parsed={parsed[i] as Parsed}
            warehouses={warehouses.data ?? []}
            uoms={uomList}
            error={save.error}
            onPatch={(next) => patch(l.key, next)}
            onRemove={
              lines.length === 1
                ? null
                : () => {
                    setLines((all) => all.filter((x) => x.key !== l.key));
                    // Galat server memakai nomor baris, yang kini bergeser.
                    clearError();
                    setLocalError(null);
                    addButton.current?.focus();
                  }
            }
          />
        ))}
        <div className="row-between">
          <button
            type="button"
            className="btn btn-sm"
            ref={addButton}
            disabled={lines.length >= PURCHASING_MAX_LINES}
            onClick={() => setLines((all) => [...all, blank(all.at(-1)?.warehouseId ?? '')])}
          >
            Tambah baris
          </button>
          <p>
            Total <strong>{formatRupiah(sumValues(values))}</strong>
            {values.length < lines.length && (
              <span className="small muted"> (baris belum lengkap)</span>
            )}
          </p>
        </div>
        {localError !== null && (
          <p className="field-error" role="alert">
            {localError}
          </p>
        )}
        <FormError
          error={save.error}
          fields={[
            'supplierId',
            'orderDate',
            'expectedDate',
            'note',
            ...lines.flatMap((_, i) =>
              [
                'skuId',
                'warehouseId',
                'purchaseUomId',
                'conversionToBase',
                'quantity',
                'unitPrice',
              ].map((f) => `lines.${String(i)}.${f}`),
            ),
          ]}
        />
        {po !== null && isStale(save.error) && (
          <Banner tone="warning" title="Draf ini sudah berubah">
            <p>Isian Anda belum tersimpan. Memuat versi terbaru akan membuangnya.</p>
            <button type="button" className="btn btn-sm" onClick={onStale}>
              Muat versi terbaru
            </button>
          </Banner>
        )}
        <div className="row">
          <SubmitButton
            pending={save.pending}
            label={po === null ? 'Simpan draf' : 'Simpan perubahan'}
            pendingLabel="Menyimpan…"
          />
          <button type="button" className="btn" disabled={save.pending} onClick={onCancel}>
            Batal
          </button>
        </div>
      </form>
    </section>
  );
}

function SupplierPicker({
  value,
  onChange,
  error,
}: {
  readonly value: { readonly id: string; readonly name: string } | null;
  readonly onChange: (value: { readonly id: string; readonly name: string } | null) => void;
  readonly error: unknown;
}): JSX.Element {
  const [search, setSearch] = useState('');
  const term = useDebounced(search.trim());
  const list = useQueryProcedure<CursorPage<SupplierSummary>>(
    PURCHASING_PROCEDURES.supplierList,
    {
      supplierType: 'GOODS',
      status: 'ACTIVE',
      ...(term === '' ? {} : { search: term }),
      limit: 50,
    },
    value === null,
  );
  const box = useFocusOnChange<HTMLDivElement>(value?.id ?? null);
  if (value !== null) {
    return (
      <div className="stack-sm" ref={box} tabIndex={-1}>
        <span className="label">Supplier</span>
        <div className="row">
          <strong>{value.name}</strong>
          <button type="button" className="btn btn-sm" onClick={() => onChange(null)}>
            Ganti supplier
          </button>
        </div>
        <FieldMessages error={error} name="supplierId" />
      </div>
    );
  }
  const items = list.data?.items ?? [];
  return (
    <div className="grid-2" ref={box} tabIndex={-1}>
      <Field id="po-supplier-search" label="Cari supplier">
        <input
          id="po-supplier-search"
          className="input"
          maxLength={60}
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
      </Field>
      <Field
        id="po-supplierId"
        label="Supplier"
        error={error}
        {...(list.data !== null && items.length === 0
          ? { hint: 'Tidak ada supplier barang aktif yang cocok. Tambahkan di tab Supplier.' }
          : (list.data?.nextCursor ?? null) !== null
            ? { hint: 'Hanya 50 pertama yang tampil; persempit pencarian.' }
            : {})}
      >
        <select
          id="po-supplierId"
          className="select"
          value=""
          onChange={(e) => {
            const s = items.find((x) => x.id === e.target.value);
            if (s !== undefined) onChange({ id: s.id, name: s.name });
          }}
        >
          <option value="">{list.loading ? 'Memuat…' : '— pilih supplier —'}</option>
          {items.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </select>
      </Field>
      {list.error !== null && <p className="field-error">{describeError(list.error)}</p>}
    </div>
  );
}

function OrderLineEditor({
  index,
  line: l,
  parsed,
  warehouses,
  uoms,
  error,
  onPatch,
  onRemove,
}: {
  readonly index: number;
  readonly line: DraftLine;
  readonly parsed: Parsed;
  readonly warehouses: readonly Warehouse[];
  readonly uoms: readonly Uom[];
  readonly error: unknown;
  readonly onPatch: (next: Partial<DraftLine>) => void;
  readonly onRemove: (() => void) | null;
}): JSX.Element {
  const skuId = l.sku?.id ?? '';
  const box = useFocusOnChange<HTMLFieldSetElement>(skuId);
  const conversions = useQueryProcedure<{ uomId: string; conversionToBase: string }[]>(
    R1A_PROCEDURES.skuUomConversions,
    { skuId },
    skuId !== '',
  );
  const baseId = l.baseUomId ?? uoms.find((u) => u.code === l.baseUomCode)?.id ?? null;
  const baseCode = uoms.find((u) => u.id === baseId)?.code ?? l.baseUomCode;
  const uomCode = uoms.find((u) => u.id === l.uomId)?.code ?? '';
  const active = documentWarehouses(warehouses);
  const isBase = l.uomId !== '' && l.uomId === baseId;
  const name = (field: string): string => `lines.${String(index)}.${field}`;
  const id = (field: string): string => `po-${l.key}-${field}`;
  const defaultFor = (uomId: string): string | undefined =>
    conversions.data?.find((c) => c.uomId === uomId)?.conversionToBase;
  const pickUom = (uomId: string): void => {
    const conversion = defaultFor(uomId);
    onPatch({
      uomId,
      conversion: uomId === baseId ? '1' : conversion === undefined ? '' : asInput(conversion),
      awaitDefault: uomId !== '' && uomId !== baseId && conversion === undefined,
    });
  };
  // Konversi default dapat tiba setelah satuan dipilih; isian pengguna tidak ditimpa.
  const late = l.awaitDefault ? defaultFor(l.uomId) : undefined;
  useEffect(() => {
    if (late !== undefined) onPatch({ conversion: asInput(late), awaitDefault: false });
    // Hanya saat default baru tersedia.
  }, [late]);
  return (
    <fieldset className="stack-sm doc-line" ref={box} tabIndex={-1}>
      <legend className="small">Baris {index + 1}</legend>
      {l.sku === null ? (
        <SkuPicker
          idPrefix={id('sku')}
          value={null}
          onChange={(sku) => {
            if (sku !== null)
              onPatch({
                sku: { id: sku.id, label: `${sku.skuCode} — ${sku.name}` },
                baseUomId: sku.baseUomId,
                uomId: sku.baseUomId,
                conversion: '1',
                awaitDefault: false,
              });
          }}
        />
      ) : (
        <p className="row">
          <span className="mono">{l.sku.label}</span>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() =>
              onPatch({ sku: null, baseUomId: null, baseUomCode: '', uomId: '', conversion: '' })
            }
          >
            Ganti SKU
          </button>
        </p>
      )}
      <FieldMessages error={error} name={name('skuId')} />
      <div className="grid-2">
        <Field id={id('warehouse')} label="Gudang tujuan" error={error} name={name('warehouseId')}>
          <select
            id={id('warehouse')}
            className="select"
            value={l.warehouseId}
            onChange={(e) => onPatch({ warehouseId: e.target.value })}
          >
            <option value="">— pilih gudang —</option>
            {l.warehouseId !== '' && !active.some((w) => w.id === l.warehouseId) && (
              <option value={l.warehouseId}>
                {warehouses.find((w) => w.id === l.warehouseId)?.name ?? 'Gudang'} (nonaktif)
              </option>
            )}
            {active.map((w) => (
              <option key={w.id} value={w.id}>
                {w.code} — {w.name}
              </option>
            ))}
          </select>
        </Field>
        <Field id={id('uom')} label="Satuan beli" error={error} name={name('purchaseUomId')}>
          <select
            id={id('uom')}
            className="select"
            disabled={l.sku === null}
            value={l.uomId}
            onChange={(e) => pickUom(e.target.value)}
          >
            <option value="">— pilih satuan —</option>
            {uoms
              .filter((u) => u.status === 'ACTIVE' || u.id === l.uomId)
              .map((u) => (
                <option key={u.id} value={u.id}>
                  {u.code} — {u.name}
                </option>
              ))}
          </select>
        </Field>
        {!isBase && l.uomId !== '' && (
          <Field
            id={id('conversion')}
            label={`Isi 1 ${uomCode} (dalam ${baseCode})`}
            hint={
              conversions.error === null
                ? 'Untuk PO ini saja; default diatur di katalog.'
                : `Default katalog gagal dimuat: ${describeError(conversions.error)}`
            }
            error={error}
            name={name('conversionToBase')}
          >
            <input
              id={id('conversion')}
              className="input"
              inputMode="decimal"
              value={l.conversion}
              onChange={(e) => onPatch({ conversion: e.target.value, awaitDefault: false })}
            />
          </Field>
        )}
        <Field
          id={id('quantity')}
          label={`Qty${uomCode === '' ? '' : ` (${uomCode})`}`}
          error={error}
          name={name('quantity')}
          {...(!isBase && parsed.base !== null
            ? { hint: `= ${formatQuantity(parsed.base)} ${baseCode}` }
            : {})}
        >
          <input
            id={id('quantity')}
            className="input"
            inputMode="decimal"
            value={l.quantity}
            onChange={(e) => onPatch({ quantity: e.target.value })}
          />
        </Field>
        <Field
          id={id('price')}
          label="Harga per satuan beli, termasuk PPN bila ada"
          error={error}
          name={name('unitPrice')}
          hint={
            parsed.value === null
              ? 'Yang benar-benar dibayar. 0 untuk barang bonus.'
              : `Nilai baris ${formatRupiah(parsed.value)}`
          }
        >
          <input
            id={id('price')}
            className="input"
            inputMode="decimal"
            value={l.unitPrice}
            onChange={(e) => onPatch({ unitPrice: e.target.value })}
          />
        </Field>
      </div>
      {onRemove !== null && (
        <div className="row">
          <button type="button" className="btn btn-sm" onClick={onRemove}>
            Hapus baris {index + 1}
          </button>
        </div>
      )}
    </fieldset>
  );
}
