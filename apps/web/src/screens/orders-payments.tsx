/**
 * Tab "Pembayaran" di `/orders` — kontrak R1a `10` §4.2, §5, §8 (S5a).
 *
 * - Antrean review: bukti `SUBMITTED` urut waktu unggah, tanda SLA/duplikat/late payment,
 *   filter storefront, paginasi kursor.
 * - Review satu payment: daftar bukti (pratinjau lewat signed URL 5 menit, diaudit server),
 *   form receipt (checklist, jumlah rupiah bulat, rekening tujuan, tanggal, pengirim, alasan
 *   override duplikat), tolak dengan alasan; receipt dan refund yang sudah tercatat.
 *
 * Hak akses ditegakkan server (`payment.proof.review`, `payment.recordReceipt`,
 * `payment.rejectProof`); tombol disembunyikan bila izin tidak ada di sesi.
 */
import { useState } from 'react';
import type { FormEvent } from 'react';
import { PAYMENT_STATUS_LABEL } from '../lib/contracts-orders.js';
import type { StorefrontOption } from '../lib/contracts-orders.js';
import { ORDER_PROCEDURES } from '../lib/contracts-orders.js';
import {
  PAYMENT_EVENT_LABEL,
  PAYMENT_PROCEDURES,
  PROOF_STATUS_LABEL,
} from '../lib/contracts-payments.js';
import type {
  PaymentDetail,
  PaymentProofView,
  RecordReceiptInput,
  RecordReceiptResult,
  ReviewQueuePage,
} from '../lib/contracts-payments.js';
import { isApiError } from '../lib/errors.js';
import { formatDateTime, formatRupiah, isoToZonedLocal, parseRupiahInput } from '../lib/format.js';
import { useMutationProcedure, useQueryProcedure } from '../lib/use-procedure.js';
import { useSession } from '../lib/session.js';
import { AsyncBoundary, Badge, Banner } from '../components/states.js';
import { Field, FormError, SubmitButton } from '../components/form.js';
import { Pager, useCursorPager } from '../components/pager.js';

const REJECT = 'payment.rejectProof';
const RUPIAH_SCALE = 10_000n;
/** Batas jumlah satu receipt (domain `recordReceipt`). */
const MAX_RECEIPT_RUPIAH = 1_000_000_000n;
const OVERRIDE_MIN = 10;

export function PaymentsTab({ timeZone }: { readonly timeZone: string }): JSX.Element {
  const [storefrontId, setStorefrontId] = useState('');
  const [selected, setSelected] = useState<{ paymentId: string; proofId: string } | null>(null);
  const storefronts = useQueryProcedure<StorefrontOption[]>(
    ORDER_PROCEDURES.shippingStorefronts,
    {},
  );
  const storefrontName = new Map((storefronts.data ?? []).map((s) => [s.id, s.name]));
  const pager = useCursorPager(storefrontId);
  const queue = useQueryProcedure<ReviewQueuePage>(PAYMENT_PROCEDURES.reviewQueue, {
    ...(storefrontId === '' ? {} : { storefrontId }),
    ...(pager.cursor === undefined ? {} : { cursor: pager.cursor }),
    limit: 50,
  });
  const items = queue.data?.items ?? [];
  return (
    <div className="stack">
      {(storefronts.data ?? []).length > 1 && (
        <div className="row">
          <Field id="pay-filter-storefront" label="Storefront">
            <select
              id="pay-filter-storefront"
              className="input"
              value={storefrontId}
              onChange={(e) => setStorefrontId(e.target.value)}
            >
              <option value="">Semua</option>
              {(storefronts.data ?? []).map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          </Field>
        </div>
      )}
      <section className="card" aria-label="Antrean review pembayaran">
        <div className="card-head">
          <h2 className="card-title">Antrean review</h2>
          <button type="button" className="btn btn-sm" onClick={queue.reload}>
            Muat ulang
          </button>
        </div>
        <div className="card-body">
          <AsyncBoundary
            loading={queue.loading && queue.data === null}
            error={queue.error}
            isEmpty={items.length === 0}
            emptyTitle="Tidak ada bukti menunggu review"
            emptyText="Bukti transfer yang diunggah customer muncul di sini."
            onRetry={queue.reload}
          >
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th scope="col">Pesanan</th>
                    <th scope="col">Diunggah</th>
                    <th scope="col">Tagihan</th>
                    <th scope="col">Diterima</th>
                    <th scope="col">Tanda</th>
                    <th scope="col">
                      <span className="sr-only">Aksi</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((i) => (
                    <tr key={i.proofId}>
                      <td>
                        <span className="mono">{i.orderNumber}</span>
                        {storefrontName.has(i.storefrontId) && (
                          <div className="small">{storefrontName.get(i.storefrontId)}</div>
                        )}
                      </td>
                      <td>{formatDateTime(i.uploadedAt, timeZone)}</td>
                      <td>{formatRupiah(i.amountDue)}</td>
                      <td>{formatRupiah(i.amountReceived)}</td>
                      <td>
                        <div className="row">
                          {i.slaBreached && <Badge tone="danger">Lewat SLA</Badge>}
                          {i.hasDuplicate && <Badge tone="warning">Duplikat</Badge>}
                          {i.isLatePayment && <Badge tone="info">Late payment</Badge>}
                        </div>
                      </td>
                      <td>
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() =>
                            setSelected({ paymentId: i.paymentId, proofId: i.proofId })
                          }
                        >
                          Review
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <Pager
              page={pager.page}
              nextCursor={queue.data?.nextCursor}
              onNext={pager.next}
              onPrev={pager.prev}
            />
          </AsyncBoundary>
        </div>
      </section>
      {selected !== null && (
        <PaymentReviewCard
          key={selected.paymentId}
          paymentId={selected.paymentId}
          focusProofId={selected.proofId}
          timeZone={timeZone}
          onClose={() => setSelected(null)}
          onDone={() => {
            queue.reload();
          }}
        />
      )}
    </div>
  );
}

function PaymentReviewCard({
  paymentId,
  focusProofId,
  timeZone,
  onClose,
  onDone,
}: {
  readonly paymentId: string;
  readonly focusProofId: string;
  readonly timeZone: string;
  readonly onClose: () => void;
  readonly onDone: () => void;
}): JSX.Element {
  const detail = useQueryProcedure<PaymentDetail>(PAYMENT_PROCEDURES.get, { paymentId });
  const p = detail.data;
  const [message, setMessage] = useState<string | null>(null);
  const submitted = p?.proofs.find((x) => x.status === 'SUBMITTED') ?? null;
  const refresh = (text: string): void => {
    setMessage(text);
    detail.reload();
    onDone();
  };
  return (
    <section className="card" aria-label="Review pembayaran">
      <div className="card-head">
        <h2 className="card-title">{p === null ? 'Review pembayaran' : p.orderNumber}</h2>
        <button type="button" className="btn btn-sm" onClick={onClose}>
          Tutup
        </button>
      </div>
      <div className="card-body stack">
        {message !== null && <Banner tone="info" title={message} />}
        <AsyncBoundary
          loading={detail.loading && p === null}
          error={detail.error}
          isEmpty={false}
          emptyTitle=""
          emptyText=""
          onRetry={detail.reload}
        >
          {p !== null && (
            <>
              <dl className="kv">
                <dt>Status</dt>
                <dd>{PAYMENT_STATUS_LABEL[p.status] ?? p.status}</dd>
                <dt>Tagihan</dt>
                <dd>{formatRupiah(p.amountDue)}</dd>
                <dt>Diterima</dt>
                <dd>
                  {formatRupiah(p.amountReceived)}
                  {p.partiallyReceived && ' (sebagian)'}
                </dd>
                <dt>Batas bayar</dt>
                <dd>{formatDateTime(p.deadlineAt, timeZone)}</dd>
              </dl>
              <ProofList proofs={p.proofs} focusProofId={focusProofId} timeZone={timeZone} />
              {submitted !== null && (
                <ReviewForms
                  payment={p}
                  proof={submitted}
                  timeZone={timeZone}
                  onRecorded={(r) => refresh(receiptMessage(r))}
                  onRejected={() => refresh('Bukti ditolak. Customer dapat mengunggah bukti baru.')}
                />
              )}
              <ReceiptList payment={p} timeZone={timeZone} />
            </>
          )}
        </AsyncBoundary>
      </div>
    </section>
  );
}

/** Pesan hasil receipt, termasuk late payment (kontrak R1a `10` §6.2). */
function receiptMessage(r: RecordReceiptResult): string {
  if (r.paymentStatus === 'PAID') {
    return `Receipt dicatat. Pembayaran lunas, pesanan ${r.orderStatus === 'CONFIRMED' ? 'dikonfirmasi' : r.orderStatus}.${r.refundId === null ? '' : ' Kelebihan bayar diajukan sebagai refund.'}`;
  }
  if (r.paymentStatus === 'EXPIRED') {
    return r.refundId !== null
      ? 'Late payment dicatat, tetapi pesanan tidak dapat dipulihkan (stok tidak tersedia atau di luar jendela). Seluruh dana diajukan refund.'
      : 'Late payment parsial dicatat. Customer dapat mengunggah bukti pelunasan selama jendela late payment.';
  }
  return 'Receipt parsial dicatat. Customer dapat mengunggah bukti pelunasan.';
}

function ProofList({
  proofs,
  focusProofId,
  timeZone,
}: {
  readonly proofs: readonly PaymentProofView[];
  readonly focusProofId: string;
  readonly timeZone: string;
}): JSX.Element {
  const view = useMutationProcedure<{ proofId: string }, { url: string; expiresAt: string }>(
    PAYMENT_PROCEDURES.proofViewUrl,
    { idempotent: false },
  );
  const [blocked, setBlocked] = useState(false);
  const open = async (proofId: string): Promise<void> => {
    // Jendela dibuka sinkron (tidak diblokir popup blocker), lalu diarahkan ke signed URL.
    // Pop-up diblokir → signed URL tidak diminta (tidak ada audit "dilihat" palsu).
    const win = window.open('about:blank', '_blank');
    if (win === null) {
      setBlocked(true);
      return;
    }
    setBlocked(false);
    win.opener = null;
    const r = await view.run({ proofId });
    let safe = false;
    try {
      safe = r !== null && new URL(r.url).protocol === 'https:';
    } catch {
      safe = false;
    }
    if (r === null || !safe) {
      win.close();
      return;
    }
    win.location.href = r.url;
  };
  return (
    <div className="stack-sm">
      <h3 className="card-title">Bukti transfer</h3>
      <FormError error={view.error} fields={[]} />
      {blocked && (
        <Banner tone="warning" title="Pop-up diblokir browser">
          <p>Izinkan pop-up untuk halaman admin ini, lalu klik "Lihat bukti" lagi.</p>
        </Banner>
      )}
      <ul className="stack-sm">
        {proofs.map((x) => (
          <li key={x.id} className="row" aria-current={x.id === focusProofId ? 'true' : undefined}>
            <span>{formatDateTime(x.uploadedAt, timeZone)}</span>
            <Badge
              tone={
                x.status === 'ACCEPTED' ? 'success' : x.status === 'REJECTED' ? 'danger' : 'info'
              }
            >
              {PROOF_STATUS_LABEL[x.status] ?? x.status}
            </Badge>
            <span className="small">
              {x.contentType === 'application/pdf' ? 'PDF' : 'Gambar'} ·{' '}
              {Math.ceil(x.sizeBytes / 1024)} KB
            </span>
            {x.uploadedBy === 'USER' && (
              <Badge tone="neutral">{x.uploadedByCaller ? 'Diunggah Anda' : 'Diunggah staf'}</Badge>
            )}
            {x.duplicateOrderNumbers.length > 0 && (
              <Badge tone="warning">Sama dengan {x.duplicateOrderNumbers.join(', ')}</Badge>
            )}
            {x.rejectReason !== null && <span className="small">Alasan: {x.rejectReason}</span>}
            {x.selfVerificationReason !== null && (
              <span className="small">Alasan verifikasi sendiri: {x.selfVerificationReason}</span>
            )}
            <button
              type="button"
              className="btn btn-sm"
              disabled={view.pending}
              onClick={() => void open(x.id)}
            >
              Lihat bukti
            </button>
          </li>
        ))}
      </ul>
      <p className="hint">Tautan bukti berlaku 5 menit dan setiap pembukaan dicatat di audit.</p>
    </div>
  );
}

/** Sisa tagihan dalam rupiah bulat (string digit) untuk nilai awal jumlah receipt. */
function remainingRupiah(due: string, received: string): string {
  const scaled = (v: string): bigint => {
    const [w = '0', f = ''] = v.split('.');
    return BigInt(w) * RUPIAH_SCALE + BigInt((f + '0000').slice(0, 4));
  };
  const rest = scaled(due) - scaled(received);
  if (rest <= 0n) return '';
  return String((rest + RUPIAH_SCALE - 1n) / RUPIAH_SCALE);
}

function ReviewForms({
  payment,
  proof,
  timeZone,
  onRecorded,
  onRejected,
}: {
  readonly payment: PaymentDetail;
  readonly proof: PaymentProofView;
  readonly timeZone: string;
  readonly onRecorded: (r: RecordReceiptResult) => void;
  readonly onRejected: () => void;
}): JSX.Element | null {
  const { hasPermission } = useSession();
  // Sama dengan scope yang ditegakkan server untuk receipt; tolak tetap dicek server.
  const canRecord = payment.canRecordReceipt;
  const canReject = hasPermission(REJECT);
  const [mode, setMode] = useState<'receipt' | 'reject'>('receipt');
  if (!canRecord && !canReject) return null;
  return (
    <div className="stack-sm">
      <div className="row" role="group" aria-label="Keputusan review">
        {canRecord && (
          <button
            type="button"
            aria-pressed={mode === 'receipt'}
            className={mode === 'receipt' ? 'btn btn-primary btn-sm' : 'btn btn-sm'}
            onClick={() => setMode('receipt')}
          >
            Catat receipt
          </button>
        )}
        {canReject && (
          <button
            type="button"
            aria-pressed={mode === 'reject'}
            className={mode === 'reject' ? 'btn btn-danger btn-sm' : 'btn btn-sm'}
            onClick={() => setMode('reject')}
          >
            Tolak bukti
          </button>
        )}
      </div>
      {mode === 'receipt' && canRecord ? (
        <ReceiptForm payment={payment} proof={proof} timeZone={timeZone} onDone={onRecorded} />
      ) : (
        canReject && <RejectForm proof={proof} onDone={onRejected} />
      )}
    </div>
  );
}

function ReceiptForm({
  payment,
  proof,
  timeZone,
  onDone,
}: {
  readonly payment: PaymentDetail;
  readonly proof: PaymentProofView;
  readonly timeZone: string;
  readonly onDone: (r: RecordReceiptResult) => void;
}): JSX.Element {
  const today = isoToZonedLocal(new Date().toISOString(), timeZone).slice(0, 10);
  const accounts = payment.receiptAccounts;
  const [amount, setAmount] = useState(remainingRupiah(payment.amountDue, payment.amountReceived));
  const [accountId, setAccountId] = useState(accounts.length === 1 ? (accounts[0]?.id ?? '') : '');
  const [transferDate, setTransferDate] = useState(today);
  const [senderName, setSenderName] = useState('');
  const [override, setOverride] = useState('');
  const [selfReason, setSelfReason] = useState('');
  const [check, setCheck] = useState({ amount: false, date: false, account: false, sender: false });
  const mutation = useMutationProcedure<RecordReceiptInput, RecordReceiptResult>(
    PAYMENT_PROCEDURES.recordReceipt,
    { idempotent: true },
  );
  const duplicate =
    proof.duplicateOrderNumbers.length > 0 ||
    (isApiError(mutation.error) && mutation.error.details?.['reason'] === 'DUPLICATE_PROOF');
  const amountDigits = parseRupiahInput(amount) ?? '';
  const valid =
    /^[1-9]\d{0,9}$/.test(amountDigits) &&
    BigInt(amountDigits) <= MAX_RECEIPT_RUPIAH &&
    accountId !== '' &&
    transferDate !== '' &&
    senderName.trim() !== '' &&
    check.amount &&
    check.date &&
    check.account &&
    check.sender &&
    (!duplicate || override.trim().length >= OVERRIDE_MIN) &&
    (!proof.uploadedByCaller || [...selfReason.trim()].length >= OVERRIDE_MIN);
  const submit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (!valid) return;
    const r = await mutation.run({
      paymentId: payment.id,
      proofId: proof.id,
      amount: amountDigits,
      cashBankAccountId: accountId,
      transferDate,
      senderName: senderName.trim(),
      checklist: check,
      ...(duplicate ? { duplicateOverrideReason: override.trim() } : {}),
      ...(proof.uploadedByCaller ? { selfVerificationReason: selfReason.trim() } : {}),
    });
    if (r !== null) onDone(r);
  };
  const toggle = (key: keyof typeof check) => (e: { target: { checked: boolean } }) => {
    mutation.resetKey();
    setCheck((c) => ({ ...c, [key]: e.target.checked }));
  };
  const edit =
    (set: (v: string) => void) =>
    (e: { target: { value: string } }): void => {
      mutation.resetKey();
      set(e.target.value);
    };
  return (
    <form className="stack-sm" onSubmit={(e) => void submit(e)} noValidate>
      {accounts.length === 0 && (
        <Banner tone="warning" title="Belum ada rekening bank aktif">
          <p>Tambahkan rekening di Akuntansi → Kas/bank sebelum mencatat receipt.</p>
        </Banner>
      )}
      <div className="grid-2">
        <Field
          id="rcpt-amount"
          label="Jumlah diterima (rupiah)"
          hint="Sesuai mutasi rekening, tanpa sen. Titik = ribuan, contoh 150.000."
        >
          <input
            id="rcpt-amount"
            className="input"
            inputMode="numeric"
            value={amount}
            onChange={edit(setAmount)}
          />
        </Field>
        <Field id="rcpt-cashBankAccountId" label="Rekening tujuan">
          <select
            id="rcpt-cashBankAccountId"
            className="input"
            value={accountId}
            onChange={edit(setAccountId)}
          >
            <option value="">Pilih rekening</option>
            {accounts.map((a) => (
              <option key={a.id} value={a.id}>
                {a.code} · {a.bankName ?? a.name}
                {a.accountNumberLast4 === null ? '' : ` ••${a.accountNumberLast4}`}
              </option>
            ))}
          </select>
        </Field>
        <Field id="rcpt-transferDate" label="Tanggal transfer">
          <input
            id="rcpt-transferDate"
            className="input"
            type="date"
            max={today}
            value={transferDate}
            onChange={edit(setTransferDate)}
          />
        </Field>
        <Field id="rcpt-senderName" label="Nama pengirim">
          <input
            id="rcpt-senderName"
            className="input"
            maxLength={120}
            autoComplete="off"
            value={senderName}
            onChange={edit(setSenderName)}
          />
        </Field>
      </div>
      <fieldset className="stack-sm">
        <legend className="label">Checklist verifikasi mutasi</legend>
        {(
          [
            ['amount', 'Jumlah cocok dengan mutasi'],
            ['date', 'Tanggal cocok dengan mutasi'],
            ['account', 'Masuk ke rekening yang dipilih'],
            ['sender', 'Nama pengirim cocok'],
          ] as const
        ).map(([key, label]) => (
          <label key={key} className="row">
            <input type="checkbox" checked={check[key]} onChange={toggle(key)} />
            {label}
          </label>
        ))}
      </fieldset>
      {duplicate && (
        <Field
          id="rcpt-duplicateOverrideReason"
          label="Alasan tetap menerima bukti duplikat"
          hint="Bukti yang sama dipakai di pesanan lain. Minimal 10 karakter; dicatat di audit."
        >
          <textarea
            id="rcpt-duplicateOverrideReason"
            className="input"
            rows={2}
            maxLength={500}
            value={override}
            onChange={edit(setOverride)}
          />
        </Field>
      )}
      {proof.uploadedByCaller && (
        <Field
          id="rcpt-selfVerificationReason"
          label="Alasan memverifikasi bukti unggahan sendiri"
          hint="Bukti ini Anda unggah sendiri. Jelaskan dari mana bukti diterima dan bagaimana mutasi dicek. 10–500 karakter; dicatat di audit."
        >
          <textarea
            id="rcpt-selfVerificationReason"
            className="input"
            rows={2}
            maxLength={500}
            value={selfReason}
            onChange={edit(setSelfReason)}
          />
        </Field>
      )}
      <FormError
        error={mutation.error}
        fields={[
          'amount',
          'cashBankAccountId',
          'transferDate',
          'senderName',
          'duplicateOverrideReason',
          'selfVerificationReason',
        ]}
      />
      <div className="row">
        <SubmitButton
          pending={mutation.pending}
          disabled={!valid}
          label="Catat receipt"
          pendingLabel="Mencatat…"
        />
        <span className="small">
          Mencatat jurnal P-01; bila lunas, pesanan langsung dikonfirmasi.
        </span>
      </div>
    </form>
  );
}

function RejectForm({
  proof,
  onDone,
}: {
  readonly proof: PaymentProofView;
  readonly onDone: () => void;
}): JSX.Element {
  const [reason, setReason] = useState('');
  const mutation = useMutationProcedure<{ proofId: string; reason: string }, unknown>(
    PAYMENT_PROCEDURES.rejectProof,
    { idempotent: true },
  );
  const valid = reason.trim().length >= 3;
  const submit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (!valid) return;
    const r = await mutation.run({ proofId: proof.id, reason: reason.trim() });
    if (r !== null) onDone();
  };
  return (
    <form className="stack-sm" onSubmit={(e) => void submit(e)} noValidate>
      <Field
        id="reject-reason"
        label="Alasan penolakan"
        hint="Ditampilkan ke customer di halaman pesanan. Jangan memuat data pribadi."
      >
        <textarea
          id="reject-reason"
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
      <FormError error={mutation.error} fields={['reason']} />
      <SubmitButton
        pending={mutation.pending}
        disabled={!valid}
        label="Tolak bukti"
        pendingLabel="Menolak…"
        tone="danger"
      />
    </form>
  );
}

function ReceiptList({
  payment,
  timeZone,
}: {
  readonly payment: PaymentDetail;
  readonly timeZone: string;
}): JSX.Element | null {
  if (payment.receipts.length === 0 && payment.refunds.length === 0 && payment.events.length === 0)
    return null;
  return (
    <div className="stack-sm">
      {payment.receipts.length > 0 && (
        <>
          <h3 className="card-title">Receipt</h3>
          <ul className="small">
            {payment.receipts.map((r) => (
              <li key={r.id}>
                {formatRupiah(r.amount)} · transfer {r.transferDate} · {r.senderName} · dicatat{' '}
                {formatDateTime(r.recordedAt, timeZone)}
                {r.latePayment && ' · late payment'}
              </li>
            ))}
          </ul>
        </>
      )}
      {payment.refunds.length > 0 && (
        <>
          <h3 className="card-title">Refund</h3>
          <ul className="small">
            {payment.refunds.map((r) => (
              <li key={r.id}>
                {formatRupiah(r.amount)} · {r.reason} · {r.status}
              </li>
            ))}
          </ul>
        </>
      )}
      {payment.events.length > 0 && (
        <>
          <h3 className="card-title">Peristiwa</h3>
          <ul className="small">
            {payment.events.map((ev) => (
              <li key={`${ev.eventType}-${ev.occurredAt}`}>
                {formatDateTime(ev.occurredAt, timeZone)} —{' '}
                {PAYMENT_EVENT_LABEL[ev.eventType] ?? ev.eventType}
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}
