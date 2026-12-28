/**
 * Tab "Tagihan kurir" (SCR-024, kontrak R1a `13` §6; FR-080, FR-101).
 *
 * Porsi titipan dan beban selalu dari server: pratinjau untuk draf, hasil tersimpan sesudahnya.
 */
import { useEffect, useRef, useState } from 'react';
import { ACCOUNTING_PROCEDURES } from '../lib/contracts-accounting.js';
import type { CashBankAccount } from '../lib/contracts-accounting.js';
import {
  BILL_STATUS_LABEL,
  CHARGE_KIND_LABEL,
  CHARGE_PROBLEM_LABEL,
  PURCHASING_PROCEDURES,
  isZero,
  otherCouriers,
  remainingAmount,
  sameAmount,
  sumValues,
} from '../lib/contracts-purchasing.js';
import type {
  BillPreview,
  CursorPage,
  PersonAt,
  Supplier,
  SupplierBill,
  SupplierBillStatus,
  SupplierBillSummary,
  SupplierBillWriteResult,
  SupplierPayment,
  SupplierPaymentWriteResult,
} from '../lib/contracts-purchasing.js';
import { describeError } from '../lib/errors.js';
import {
  formatDateTime,
  formatDocumentDate,
  formatRupiah,
  isoToZonedLocal,
  parseRupiahInput,
} from '../lib/format.js';
import { useSession } from '../lib/session.js';
import { useMutationProcedure, useQueryProcedure } from '../lib/use-procedure.js';
import type { QueryState } from '../lib/use-procedure.js';
import { OpeningBalanceWarning } from '../components/opening-notice.js';
import { ConfirmBar, Field } from '../components/form.js';
import { Pager, useCursorPager } from '../components/pager.js';
import { AsyncBoundary, Badge, Banner, Spinner } from '../components/states.js';
import { ReasonConfirm } from './inventory-doc-parts.js';
import { BillForm } from './purchasing-bill-form.js';
import { FocusPanel, Notice, useKeyPerInput, useStale } from './purchasing-common.js';

const TONE: Readonly<
  Record<SupplierBillStatus, 'neutral' | 'info' | 'warning' | 'success' | 'danger'>
> = {
  DRAFT: 'neutral',
  POSTED: 'info',
  PARTIALLY_PAID: 'warning',
  PAID: 'success',
  VOID: 'danger',
};

export function SupplierBillsTab({
  timeZone,
  initialBillId,
}: {
  readonly timeZone: string;
  readonly initialBillId: string | null;
}): JSX.Element {
  const { hasPermission } = useSession();
  const [status, setStatus] = useState('');
  const [dueUntil, setDueUntil] = useState('');
  const [selected, setSelected] = useState<string | null>(initialBillId);
  const [created, setCreated] = useState('');
  const filter = {
    ...(status === '' ? {} : { status }),
    ...(dueUntil === '' ? {} : { dueUntil }),
  };
  const pager = useCursorPager(JSON.stringify(filter));
  const list = useQueryProcedure<CursorPage<SupplierBillSummary>>(PURCHASING_PROCEDURES.billList, {
    ...filter,
    ...(pager.cursor === undefined ? {} : { cursor: pager.cursor }),
    limit: 50,
  });
  const items = list.data?.items ?? [];
  const open = (id: string): void => {
    setCreated('');
    setSelected(id);
  };
  return (
    <div className="stack">
      <section className="card">
        <div className="card-head">
          <h2 className="card-title">Tagihan kurir</h2>
          <div className="filter-bar">
            <select
              className="select"
              aria-label="Status tagihan"
              value={status}
              onChange={(e) => setStatus(e.target.value)}
            >
              <option value="">Semua status</option>
              {Object.entries(BILL_STATUS_LABEL).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </select>
            <label className="small" htmlFor="bill-due-until">
              Jatuh tempo sampai
            </label>
            <input
              id="bill-due-until"
              type="date"
              className="input"
              value={dueUntil}
              onChange={(e) => setDueUntil(e.target.value)}
            />
            <button type="button" className="btn btn-sm" onClick={list.reload}>
              Muat ulang
            </button>
            {hasPermission('purchasing.bill.manage') && (
              <button type="button" className="btn btn-primary btn-sm" onClick={() => open('new')}>
                Catat tagihan
              </button>
            )}
          </div>
        </div>
        <div className="card-body stack">
          <AsyncBoundary
            loading={list.loading && list.data === null}
            error={list.error}
            isEmpty={items.length === 0 && pager.page === 1}
            emptyTitle="Tidak ada tagihan"
            emptyText="Catat tagihan kurir dengan menempel daftar resi dan jumlahnya."
            onRetry={list.reload}
          >
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th scope="col">Nomor</th>
                    <th scope="col">Supplier</th>
                    <th scope="col">Tanggal</th>
                    <th scope="col">Jatuh tempo</th>
                    <th scope="col" className="num">
                      Total
                    </th>
                    <th scope="col">Status</th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((b) => (
                    <tr key={b.id} aria-selected={selected === b.id}>
                      <td>
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm mono"
                          onClick={() => open(b.id)}
                        >
                          {b.billNumber}
                        </button>
                        {b.billType === 'OPENING' && <Badge tone="info">Saldo awal</Badge>}
                      </td>
                      <td>{b.supplierName}</td>
                      <td className="small">{formatDocumentDate(b.billDate)}</td>
                      <td className="small">{formatDocumentDate(b.dueDate)}</td>
                      <td className="num">{formatRupiah(b.total)}</td>
                      <td>
                        <Badge tone={TONE[b.status]}>{BILL_STATUS_LABEL[b.status]}</Badge>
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
        <BillForm
          bill={null}
          timeZone={timeZone}
          onSaved={(r, message) => {
            setCreated(message);
            setSelected(r.supplierBillId);
            list.reload();
          }}
          onStale={() => undefined}
          onCancel={() => setSelected(null)}
        />
      ) : (
        selected !== null && (
          <BillCard
            key={selected}
            supplierBillId={selected}
            timeZone={timeZone}
            initialNotice={created}
            onChanged={list.reload}
            onClose={() => setSelected(null)}
          />
        )
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Detail
// ---------------------------------------------------------------------------

type Action =
  | { readonly kind: 'post' | 'void' | 'pay' }
  | { readonly kind: 'reverse'; readonly payment: SupplierPayment };

function BillCard({
  supplierBillId,
  timeZone,
  initialNotice,
  onChanged,
  onClose,
}: {
  readonly supplierBillId: string;
  readonly timeZone: string;
  readonly initialNotice: string;
  readonly onChanged: () => void;
  readonly onClose: () => void;
}): JSX.Element {
  const { hasPermission } = useSession();
  const canManage = hasPermission('purchasing.bill.manage');
  const canPay = hasPermission('purchasing.payment.record');
  const detail = useQueryProcedure<SupplierBill>(PURCHASING_PROCEDURES.billGet, { supplierBillId });
  const [notice, setNotice] = useState(initialNotice);
  const [editing, setEditing] = useState(false);
  const [action, setAction] = useState<Action | null>(null);
  // Versi yang baru diubah dari sini: aksinya mati sampai versi baru dimuat.
  const [saved, setSaved] = useState<string | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (!editing) heading.current?.focus();
  }, [editing]);
  const b = detail.data;
  const isDraft = b?.status === 'DRAFT';
  // Klien memanggil semua procedure lewat POST, jadi `preview` dapat dipakai sebagai query.
  const preview = useQueryProcedure<BillPreview>(
    PURCHASING_PROCEDURES.billPreview,
    {
      lines: (b?.lines ?? []).map((l) => ({
        shipmentId: l.shipmentId,
        chargeKind: l.chargeKind,
        amount: l.amount,
      })),
    },
    isDraft && canManage,
  );
  // Versi berganti (juga oleh aksi yang jawabannya hilang): panel lama tidak boleh dilanjutkan.
  const version = b?.updatedAt;
  useEffect(() => setAction(null), [version]);
  const refresh = (message: string): void => {
    setNotice(message);
    setAction(null);
    setEditing(false);
    heading.current?.focus();
    detail.reload();
    onChanged();
  };
  const onStale = (): void =>
    refresh('Tagihan ini sudah diubah. Data terbaru dimuat; periksa ulang.');
  const done = (message: string): void => {
    setSaved(b?.updatedAt ?? null);
    refresh(message);
  };
  if (editing && b !== null) {
    return (
      <BillForm
        key={b.updatedAt}
        bill={b}
        timeZone={timeZone}
        onSaved={(_r, message) => done(message)}
        onStale={onStale}
        onCancel={() => setEditing(false)}
      />
    );
  }
  const locked = b !== null && saved === b.updatedAt;
  const start = (next: Action): void => {
    setNotice('');
    setAction(next);
  };
  const closeAction = (): void => {
    setAction(null);
    heading.current?.focus();
  };
  const mismatch =
    b !== null &&
    !sameAmount(
      sumValues(b.lines.map((l) => l.amount)),
      b.billType === 'COURIER' ? b.total : sumValues(b.lines.map((l) => l.amount)),
    );
  const problems = preview.data?.lines.some((l) => l.problem !== null) ?? false;
  const awaitingPayment = b?.status === 'POSTED' || b?.status === 'PARTIALLY_PAID';
  return (
    <section className="card" aria-label="Detail tagihan">
      <div className="card-head">
        <h2 className="card-title" ref={heading} tabIndex={-1}>
          {b?.billNumber ?? 'Tagihan'}
        </h2>
        <div className="row">
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => {
              setNotice('');
              detail.reload();
              preview.reload();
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
          loading={detail.loading && b === null}
          error={detail.error}
          isEmpty={false}
          emptyTitle=""
          emptyText=""
          onRetry={detail.reload}
        >
          {b !== null && (
            <>
              <BillSummary b={b} timeZone={timeZone} />
              {b.lines.length > 0 && <BillLines b={b} preview={preview.data} />}
              {isDraft && canManage && (
                <DraftChecks b={b} preview={preview} mismatch={mismatch} problems={problems} />
              )}
              {b.payments.length > 0 && (
                <Payments
                  b={b}
                  timeZone={timeZone}
                  onReverse={
                    canPay && action === null && !locked
                      ? (payment) => start({ kind: 'reverse', payment })
                      : null
                  }
                />
              )}
              {action === null ? (
                <div className="row">
                  {isDraft && canManage && (
                    <>
                      <button
                        type="button"
                        className="btn btn-primary"
                        disabled={locked || mismatch || problems || preview.data === null}
                        onClick={() => {
                          // Titipan dapat terpakai tagihan lain sejak kartu dibuka.
                          preview.reload();
                          start({ kind: 'post' });
                        }}
                      >
                        Posting tagihan
                      </button>
                      <button
                        type="button"
                        className="btn"
                        disabled={locked}
                        onClick={() => {
                          setNotice('');
                          setEditing(true);
                        }}
                      >
                        Ubah draf
                      </button>
                    </>
                  )}
                  {awaitingPayment && canPay && (
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={locked}
                      onClick={() => start({ kind: 'pay' })}
                    >
                      Catat pembayaran
                    </button>
                  )}
                  {(isDraft || b.status === 'POSTED') &&
                    canManage &&
                    (b.billType === 'COURIER' || canPay) && (
                      <button
                        type="button"
                        className="btn btn-danger"
                        disabled={locked}
                        onClick={() => start({ kind: 'void' })}
                      >
                        Batalkan tagihan
                      </button>
                    )}
                </div>
              ) : action.kind === 'post' && preview.data !== null ? (
                <PostPanel
                  b={b}
                  preview={preview.data}
                  ready={!preview.loading && !problems}
                  onRefused={preview.reload}
                  onDone={done}
                  onStale={onStale}
                  onCancel={closeAction}
                />
              ) : action.kind === 'void' ? (
                <VoidPanel b={b} onDone={done} onStale={onStale} onCancel={closeAction} />
              ) : action.kind === 'pay' ? (
                <PayPanel
                  b={b}
                  timeZone={timeZone}
                  onDone={done}
                  onStale={onStale}
                  onCancel={closeAction}
                />
              ) : action.kind === 'reverse' ? (
                <ReversePanel
                  p={action.payment}
                  onDone={done}
                  onStale={onStale}
                  onCancel={closeAction}
                />
              ) : null}
            </>
          )}
        </AsyncBoundary>
      </div>
    </section>
  );
}

function BillSummary({
  b,
  timeZone,
}: {
  readonly b: SupplierBill;
  readonly timeZone: string;
}): JSX.Element {
  const row = (label: string, p: PersonAt | null, extra = ''): JSX.Element | null =>
    p === null ? null : (
      <>
        <dt>{label}</dt>
        <dd>
          {formatDateTime(p.at, timeZone)}
          {p.name === '' ? '' : ` oleh ${p.name}`}
          {extra}
        </dd>
      </>
    );
  return (
    <>
      <div className="row">
        <Badge tone={TONE[b.status]}>{BILL_STATUS_LABEL[b.status]}</Badge>
        {b.billType === 'OPENING' && <Badge tone="info">Saldo awal</Badge>}
        <strong>{formatRupiah(b.total)}</strong>
      </div>
      <dl className="kv">
        <dt>Supplier</dt>
        <dd>{b.supplierName}</dd>
        <dt>Tanggal tagihan</dt>
        <dd>{formatDocumentDate(b.billDate)}</dd>
        <dt>Jatuh tempo</dt>
        <dd>{formatDocumentDate(b.dueDate)}</dd>
        {!isZero(b.amountPaid) && (
          <>
            <dt>Dibayar</dt>
            <dd>
              {formatRupiah(b.amountPaid)} · sisa{' '}
              {formatRupiah(remainingAmount(b.total, b.amountPaid))}
            </dd>
          </>
        )}
        {row('Dibuat', b.created)}
        {row('Diposting', b.posted, b.journalNumber === null ? '' : ` · ${b.journalNumber}`)}
        {row(
          'Dibatalkan',
          b.voided,
          `${b.voidJournalNumber === null ? '' : ` · ${b.voidJournalNumber}`} — ${b.voided?.reason ?? ''}`,
        )}
      </dl>
    </>
  );
}

function BillLines({
  b,
  preview,
}: {
  readonly b: SupplierBill;
  readonly preview: BillPreview | null;
}): JSX.Element {
  const pass = (i: number): string | null =>
    preview?.lines[i]?.passThroughAmount ?? b.lines[i]?.passThroughAmount ?? null;
  const seller = (i: number): string | null =>
    preview?.lines[i]?.sellerAmount ?? b.lines[i]?.sellerAmount ?? null;
  const total = (values: readonly (string | null)[]): string =>
    formatRupiah(values.includes(null) ? null : sumValues(values as string[]));
  return (
    <div className="table-wrap">
      <table className="table">
        <thead>
          <tr>
            <th scope="col">Resi</th>
            <th scope="col">Pesanan</th>
            <th scope="col">Jenis</th>
            <th scope="col" className="num">
              Ditagih
            </th>
            <th scope="col" className="num">
              Dari titipan
            </th>
            <th scope="col" className="num">
              Beban penjual
            </th>
          </tr>
        </thead>
        <tbody>
          {b.lines.map((l, i) => {
            const p = preview?.lines[i];
            const problem = p?.problem ?? null;
            return (
              <tr key={l.id}>
                <td>
                  <span className="mono">{l.trackingNumber ?? '—'}</span>
                  <div className="small muted">{l.courierName}</div>
                  {problem !== null && (
                    <p className="field-error">
                      {CHARGE_PROBLEM_LABEL[problem]}
                      {problem === 'SHIPMENT_ALREADY_BILLED' && ` di ${p?.billedIn ?? ''}`}
                    </p>
                  )}
                </td>
                <td className="mono">{l.orderNumber}</td>
                <td className="small">{CHARGE_KIND_LABEL[l.chargeKind]}</td>
                <td className="num">{formatRupiah(l.amount)}</td>
                <td className="num">{problem === null ? formatRupiah(pass(i)) : '—'}</td>
                <td className="num">{problem === null ? formatRupiah(seller(i)) : '—'}</td>
              </tr>
            );
          })}
        </tbody>
        <tfoot>
          <tr>
            <th scope="row" colSpan={3}>
              Jumlah
            </th>
            <td className="num">{total(b.lines.map((l) => l.amount))}</td>
            <td className="num">{total(b.lines.map((_, i) => pass(i)))}</td>
            <td className="num">{total(b.lines.map((_, i) => seller(i)))}</td>
          </tr>
        </tfoot>
      </table>
    </div>
  );
}

function DraftChecks({
  b,
  preview,
  mismatch,
  problems,
}: {
  readonly b: SupplierBill;
  readonly preview: QueryState<BillPreview>;
  readonly mismatch: boolean;
  readonly problems: boolean;
}): JSX.Element {
  const others = otherCouriers(
    b.supplierName,
    b.lines.map((l) => l.courierName),
  );
  return (
    <>
      {preview.loading && (
        <p className="small" role="status">
          <Spinner /> Menghitung pembagian titipan…
        </p>
      )}
      {preview.error !== null && (
        <Banner tone="danger" title="Pembagian titipan gagal dihitung">
          <p>{describeError(preview.error)}</p>
          <button type="button" className="btn btn-sm" onClick={preview.reload}>
            Coba lagi
          </button>
        </Banner>
      )}
      {mismatch && (
        <Banner tone="warning" title="Jumlah baris belum sama dengan total tagihan">
          <p>
            Baris {formatRupiah(sumValues(b.lines.map((l) => l.amount)))}, total{' '}
            {formatRupiah(b.total)}. Perbaiki draf sebelum memposting.
          </p>
        </Banner>
      )}
      {problems && (
        <Banner tone="warning" title="Ada baris yang belum dapat diposting">
          <p>Ubah draf: hapus barisnya, atau pilih jenis koreksi atau retur bila sesuai.</p>
        </Banner>
      )}
      {others.length > 0 && (
        <Banner tone="warning" title="Kurir berbeda dengan supplier">
          <p>
            Tagihan {b.supplierName} memuat pengiriman {others.join(', ')}. Lanjutkan bila supplier
            ini memang menagih untuk kurir lain.
          </p>
        </Banner>
      )}
    </>
  );
}

function Payments({
  b,
  timeZone,
  onReverse,
}: {
  readonly b: SupplierBill;
  readonly timeZone: string;
  readonly onReverse: ((p: SupplierPayment) => void) | null;
}): JSX.Element {
  return (
    <div className="stack-sm">
      <h3 className="card-title">Pembayaran</h3>
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th scope="col">Tanggal</th>
              <th scope="col">Dari → ke</th>
              <th scope="col">Referensi</th>
              <th scope="col" className="num">
                Jumlah
              </th>
              <th scope="col">Status</th>
            </tr>
          </thead>
          <tbody>
            {b.payments.map((p) => (
              <tr key={p.id}>
                <td className="small">
                  {formatDocumentDate(p.paidOn)}
                  <div className="muted">{p.recorded.name}</div>
                </td>
                <td className="small">
                  {p.cashBankAccountName} →{' '}
                  {p.supplierBank === null
                    ? 'rekening belum diisi'
                    : `${p.supplierBank.bankName} ••${p.supplierBank.accountNumberLast4}`}
                </td>
                <td className="small">
                  {p.reference}
                  <div className="muted">{p.journalNumber}</div>
                </td>
                <td className="num">{formatRupiah(p.amount)}</td>
                <td className="small">
                  {p.reversal === null ? (
                    onReverse === null ? (
                      'Tercatat'
                    ) : (
                      <button
                        type="button"
                        className="btn btn-sm"
                        aria-label={`Balik pembayaran ${p.reference}`}
                        onClick={() => onReverse(p)}
                      >
                        Balik
                      </button>
                    )
                  ) : (
                    <>
                      Dibalik {formatDateTime(p.reversal.at, timeZone)} oleh {p.reversal.name} —{' '}
                      {p.reversal.reason}
                    </>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Aksi
// ---------------------------------------------------------------------------

interface PanelProps {
  readonly onDone: (message: string) => void;
  readonly onStale: () => void;
  readonly onCancel: () => void;
}

function PostPanel({
  b,
  preview,
  ready,
  onRefused,
  onDone,
  onStale,
  onCancel,
}: PanelProps & {
  readonly b: SupplierBill;
  readonly preview: BillPreview;
  /** Pratinjau terbaru sudah tiba dan tanpa baris bermasalah. */
  readonly ready: boolean;
  /** Ditolak: pratinjau dimuat ulang supaya baris penyebabnya bertanda di tabel. */
  readonly onRefused: () => void;
}): JSX.Element {
  const m = useMutationProcedure<Record<string, unknown>, SupplierBillWriteResult>(
    PURCHASING_PROCEDURES.billPost,
    { idempotent: true },
  );
  useStale(m.error, onStale);
  const run = async (): Promise<void> => {
    if ((await m.run({ supplierBillId: b.id, expectedUpdatedAt: b.updatedAt })) !== null)
      onDone('Tagihan diposting.');
    else onRefused();
  };
  return (
    <FocusPanel label={`Posting ${b.billNumber}`}>
      <div className="stack-sm">
        <OpeningBalanceWarning />
        <ConfirmBar
          title={`Posting tagihan ${b.billNumber}?`}
          impact={[
            `Utang ke ${b.supplierName} bertambah ${formatRupiah(b.total)}, jatuh tempo ${formatDocumentDate(b.dueDate)}.`,
            `${formatRupiah(preview.passThroughTotal)} memakai titipan ongkir customer dan ${formatRupiah(preview.sellerTotal)} menjadi beban penjual (jurnal P-09).`,
            'Isi tagihan terkunci. Selama belum dibayar, tagihan dapat dibatalkan.',
          ]}
          confirmLabel="Posting"
          confirmDisabled={!ready}
          pendingLabel="Memposting…"
          pending={m.pending}
          error={m.error}
          onConfirm={() => void run()}
          onCancel={onCancel}
        />
      </div>
    </FocusPanel>
  );
}

function VoidPanel({
  b,
  onDone,
  onStale,
  onCancel,
}: PanelProps & { readonly b: SupplierBill }): JSX.Element {
  const m = useMutationProcedure<Record<string, unknown>, SupplierBillWriteResult>(
    PURCHASING_PROCEDURES.billVoid,
    { idempotent: true },
  );
  useStale(m.error, onStale);
  const keyFor = useKeyPerInput(m.resetKey);
  const run = async (reason: string): Promise<void> => {
    keyFor(reason);
    const input = { supplierBillId: b.id, expectedUpdatedAt: b.updatedAt, reason };
    if ((await m.run(input)) !== null) onDone('Tagihan dibatalkan.');
  };
  return (
    <FocusPanel label={`Batalkan ${b.billNumber}`}>
      <ReasonConfirm
        idPrefix="bill-void"
        title={`Batalkan tagihan ${b.billNumber}?`}
        impact={
          b.status === 'DRAFT'
            ? ['Draf tidak dapat dipakai lagi. Jurnal dan titipan tidak berubah.']
            : b.billType === 'OPENING'
              ? [
                  `Utang ${formatRupiah(b.total)} dari saldo awal dihapus dan menambah Ekuitas Saldo Awal di periode berjalan.`,
                  'Setelah ini seluruh saldo awal tidak dapat dibalik lagi. Bila banyak yang salah, balikkan seluruh dokumen di Akuntansi → Saldo awal.',
                  'Tagihan ini tidak dapat dimasukkan lagi. Bila sebagian tetap harus dibayar, catat dengan jurnal manual: debit Ekuitas Saldo Awal, kredit bank.',
                ]
              : [
                  `Utang ${formatRupiah(b.total)} dibalik dengan jurnal pembalik.`,
                  'Titipan ongkir yang dipakai kembali terbuka, termasuk yang sudah ditutup menjadi surplus.',
                  'Nomor tagihan yang sama dapat dicatat ulang dengan isi yang benar.',
                ]
        }
        confirmLabel="Batalkan tagihan"
        pendingLabel="Membatalkan…"
        pending={m.pending}
        error={m.error}
        onConfirm={(reason) => void run(reason)}
        onCancel={onCancel}
      />
    </FocusPanel>
  );
}

function PayPanel({
  b,
  timeZone,
  onDone,
  onStale,
  onCancel,
}: PanelProps & { readonly b: SupplierBill; readonly timeZone: string }): JSX.Element {
  const remaining = remainingAmount(b.total, b.amountPaid);
  const today = isoToZonedLocal(new Date().toISOString(), timeZone).slice(0, 10);
  const accounts = useQueryProcedure<CashBankAccount[]>(ACCOUNTING_PROCEDURES.cashBankList, {});
  const supplier = useQueryProcedure<Supplier>(PURCHASING_PROCEDURES.supplierGet, {
    supplierId: b.supplierId,
  });
  const [accountId, setAccountId] = useState('');
  const [paidOn, setPaidOn] = useState(today);
  // Sisa penuh tanpa "Rp": bentuk yang sama dengan yang diketik pengguna.
  const [amount, setAmount] = useState(formatRupiah(remaining).replace(/^Rp/, ''));
  const [reference, setReference] = useState('');
  const [localError, setLocalError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const first = useRef<HTMLSelectElement>(null);
  const m = useMutationProcedure<Record<string, unknown>, SupplierPaymentWriteResult>(
    PURCHASING_PROCEDURES.paymentRecord,
    { idempotent: true },
  );
  useStale(m.error, onStale);
  const keyFor = useKeyPerInput(m.resetKey);
  const parsed = parseRupiahInput(amount);
  const account = accounts.data?.find((a) => a.id === accountId);
  const bank = supplier.data?.bankAccount ?? null;
  const check = (): void => {
    if (account === undefined) return setLocalError('Pilih rekening sumber.');
    if (parsed === null || isZero(parsed))
      return setLocalError('Jumlah wajib angka lebih dari 0. Titik = ribuan, koma = desimal.');
    if (reference.trim() === '') return setLocalError('Isi referensi transfer.');
    setLocalError(null);
    m.clearError();
    setConfirming(true);
  };
  const run = async (): Promise<void> => {
    const input = { cashBankAccountId: accountId, paidOn, amount: parsed, reference };
    keyFor(JSON.stringify(input));
    const r = await m.run({ ...input, supplierBillId: b.id, expectedUpdatedAt: b.updatedAt });
    if (r !== null)
      onDone(
        r.billStatus === 'PAID' ? 'Pembayaran tercatat. Tagihan lunas.' : 'Pembayaran tercatat.',
      );
  };
  return (
    <FocusPanel label={`Catat pembayaran ${b.billNumber}`}>
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          if (!confirming) check();
        }}
      >
        <h3 className="card-title">Catat pembayaran</h3>
        <p className="small">
          Transfer dulu ke supplier, lalu catat di sini. Rekening tujuan:{' '}
          {supplier.error !== null ? (
            <span className="field-error">{describeError(supplier.error)}</span>
          ) : supplier.data === null ? (
            'memuat…'
          ) : bank === null ? (
            'belum diisi; lengkapi di tab Supplier.'
          ) : (
            <>
              {bank.bankName}{' '}
              <span className="mono">{bank.accountNumber ?? `••${bank.accountNumberLast4}`}</span>
              {bank.accountHolder !== undefined && ` a.n. ${bank.accountHolder}`}
            </>
          )}
        </p>
        {accounts.error !== null && (
          <p className="field-error" role="alert">
            Rekening sumber gagal dimuat: {describeError(accounts.error)}. Daftar ini memerlukan
            izin membaca akuntansi.
          </p>
        )}
        <fieldset
          disabled={confirming}
          className="grid-2"
          style={{ border: 0, margin: 0, padding: 0, minWidth: 0 }}
        >
          <Field id="pay-cashBankAccountId" label="Dibayar dari" error={m.error}>
            <select
              id="pay-cashBankAccountId"
              className="select"
              ref={first}
              value={accountId}
              onChange={(e) => setAccountId(e.target.value)}
            >
              <option value="">— pilih rekening —</option>
              {(accounts.data ?? []).map((a) => (
                <option key={a.id} value={a.id}>
                  {a.code} — {a.name}
                </option>
              ))}
            </select>
          </Field>
          <Field id="pay-paidOn" label="Tanggal bayar" error={m.error}>
            <input
              id="pay-paidOn"
              type="date"
              className="input"
              required
              min={b.billDate}
              max={today}
              value={paidOn}
              onChange={(e) => setPaidOn(e.target.value)}
            />
          </Field>
          <Field
            id="pay-amount"
            label="Jumlah"
            hint={`Sisa ${formatRupiah(remaining)}`}
            error={m.error}
          >
            <input
              id="pay-amount"
              className="input"
              inputMode="decimal"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
            />
          </Field>
          <Field
            id="pay-reference"
            label="Referensi"
            hint="Nomor transaksi bank atau catatan singkat."
            error={m.error}
          >
            <input
              id="pay-reference"
              className="input"
              maxLength={100}
              value={reference}
              onChange={(e) => setReference(e.target.value)}
            />
          </Field>
        </fieldset>
        {localError !== null && (
          <p className="field-error" role="alert">
            {localError}
          </p>
        )}
        {confirming ? (
          <ConfirmBar
            title={`Catat pembayaran ${formatRupiah(parsed)}?`}
            impact={[
              `Utang ke ${b.supplierName} dan saldo ${account?.name ?? ''} berkurang ${formatRupiah(parsed)} (jurnal P-10).`,
              'Salah catat dapat dibalik dengan alasan.',
            ]}
            confirmLabel="Catat pembayaran"
            pendingLabel="Mencatat…"
            pending={m.pending}
            focusOnMount
            error={m.error}
            fields={['cashBankAccountId', 'paidOn', 'amount', 'reference']}
            onConfirm={() => void run()}
            onCancel={() => {
              setConfirming(false);
              // Setelah fieldset aktif lagi.
              setTimeout(() => first.current?.focus(), 0);
            }}
          />
        ) : (
          <div className="row">
            <button type="submit" className="btn btn-primary">
              Periksa pembayaran
            </button>
            <button type="button" className="btn" onClick={onCancel}>
              Batal
            </button>
          </div>
        )}
      </form>
    </FocusPanel>
  );
}

function ReversePanel({
  p,
  onDone,
  onStale,
  onCancel,
}: PanelProps & { readonly p: SupplierPayment }): JSX.Element {
  const m = useMutationProcedure<Record<string, unknown>, SupplierPaymentWriteResult>(
    PURCHASING_PROCEDURES.paymentReverse,
    { idempotent: true },
  );
  useStale(m.error, onStale);
  const keyFor = useKeyPerInput(m.resetKey);
  const run = async (reason: string): Promise<void> => {
    keyFor(reason);
    const input = { supplierPaymentId: p.id, expectedUpdatedAt: p.updatedAt, reason };
    if ((await m.run(input)) !== null) onDone('Pembayaran dibalik.');
  };
  return (
    <FocusPanel label={`Balik pembayaran ${p.reference}`}>
      <ReasonConfirm
        idPrefix="pay-reverse"
        title={`Balik pembayaran ${formatRupiah(p.amount)} (${p.reference})?`}
        impact={[
          `Utang dan saldo ${p.cashBankAccountName} kembali seperti sebelum pembayaran, dengan jurnal pembalik.`,
          'Pakai ini untuk salah catat atau transfer yang kembali, bukan untuk meminta uang ke supplier.',
        ]}
        confirmLabel="Balik pembayaran"
        pendingLabel="Membalik…"
        pending={m.pending}
        error={m.error}
        onConfirm={(reason) => void run(reason)}
        onCancel={onCancel}
      />
    </FocusPanel>
  );
}
