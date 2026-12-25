/**
 * Tab "Refund" di `/orders` — kontrak R1a `12` §7 (SCR-015, S9; FR-018, FR-082, FR-086).
 *
 *  - Antrean "Perlu diproses" (belum dibayar) terlama dulu, dengan langkah berikutnya.
 *  - Kartu refund: isi rekening customer, setujui dengan dampak jurnal, unggah bukti, tandai
 *    dibayar atau gagal, dan riwayat.
 *
 * Izin, aturan dua orang, status, dan versi ditegakkan server. `refund.get` mengirim keadaan
 * setiap aksi (`actions`); layar menampilkan alasannya bila aksi tidak tersedia.
 */
import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { REFUND_REASON_LABEL } from '../lib/contracts-payments.js';
import {
  REFUND_PROCEDURES,
  REFUND_STATUS_LABEL,
  refundNextStep,
} from '../lib/contracts-refunds.js';
import type {
  RefundActionState,
  RefundDestinationFull,
  RefundDetail,
  RefundListResult,
  RefundStatus,
} from '../lib/contracts-refunds.js';
import { fieldErrorsOf, isApiError } from '../lib/errors.js';
import { formatDateTime, formatDay, formatRupiah, isoToZonedLocal } from '../lib/format.js';
import { uploadRefundProof } from '../lib/uploads.js';
import { useDebounced } from '../lib/use-debounced.js';
import { useMutationProcedure, useQueryProcedure } from '../lib/use-procedure.js';
import { ConfirmBar, Field, FormError, SubmitButton } from '../components/form.js';
import { Pager, useCursorPager } from '../components/pager.js';
import { ProofUploadForm, useProofViewer } from '../components/proof.js';
import { AsyncBoundary, Badge, Banner, Spinner } from '../components/states.js';

const reasonOf = (error: unknown): unknown =>
  isApiError(error) ? error.details?.['reason'] : undefined;
const length = (s: string): number => [...s.trim()].length;
const nonZero = (amount: string): boolean => /[1-9]/.test(amount);

function RefundBadge({ status }: { readonly status: RefundStatus }): JSX.Element {
  const tone =
    status === 'PAID'
      ? 'success'
      : status === 'FAILED'
        ? 'danger'
        : status === 'APPROVED'
          ? 'info'
          : 'warning';
  return <Badge tone={tone}>{REFUND_STATUS_LABEL[status] ?? status}</Badge>;
}

// ---------------------------------------------------------------------------
// Antrean
// ---------------------------------------------------------------------------

export function RefundsTab({ timeZone }: { readonly timeZone: string }): JSX.Element {
  const [status, setStatus] = useState('OPEN');
  const [orderNumber, setOrderNumber] = useState('');
  const orderFilter = useDebounced(orderNumber.trim().toUpperCase());
  const [selected, setSelected] = useState<string | null>(null);
  const filter = { status, ...(orderFilter === '' ? {} : { orderNumber: orderFilter }) };
  const pager = useCursorPager(JSON.stringify(filter));
  const list = useQueryProcedure<RefundListResult>(REFUND_PROCEDURES.list, {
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
          <h2 className="card-title">Refund</h2>
          <div className="filter-bar">
            <label className="small" htmlFor="rfd-status">
              Tampilkan
            </label>
            <select
              id="rfd-status"
              className="input"
              value={status}
              onChange={(e) => setStatus(e.target.value)}
            >
              <option value="OPEN">Perlu diproses</option>
              {Object.entries(REFUND_STATUS_LABEL).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
              <option value="ALL">Semua</option>
            </select>
            <input
              className="input mono"
              aria-label="Nomor pesanan"
              placeholder="SO-2026-…"
              aria-invalid={numberError !== undefined || undefined}
              aria-describedby={numberError === undefined ? undefined : 'rfd-number-error'}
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
            <p className="field-error" role="alert" id="rfd-number-error">
              {numberError}
            </p>
          )}
          <AsyncBoundary
            loading={list.loading && list.data === null}
            error={numberError === undefined ? list.error : null}
            isEmpty={items.length === 0 && pager.page === 1 && numberError === undefined}
            emptyTitle={
              status === 'OPEN' ? 'Tidak ada refund yang perlu diproses' : 'Tidak ada refund'
            }
            emptyText="Refund dibuat otomatis saat pesanan atau barang yang sudah dibayar dibatalkan, ada kelebihan bayar, atau pembayaran terlambat tidak dapat dipulihkan."
            onRetry={list.reload}
          >
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th scope="col">Pesanan</th>
                    <th scope="col" className="num">
                      Jumlah
                    </th>
                    <th scope="col">Alasan</th>
                    <th scope="col">Diajukan</th>
                    <th scope="col">Status</th>
                    <th scope="col">Langkah berikutnya</th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((i) => (
                    <tr key={i.id} aria-selected={selected === i.id}>
                      <td>
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm mono"
                          aria-label={`Buka refund ${i.orderNumber} ${formatRupiah(i.amount)}`}
                          onClick={() => setSelected(i.id)}
                        >
                          {i.orderNumber}
                        </button>
                      </td>
                      <td className="num">{formatRupiah(i.amount)}</td>
                      <td className="small">{REFUND_REASON_LABEL[i.reason] ?? i.reason}</td>
                      <td className="small">{formatDateTime(i.createdAt, timeZone)}</td>
                      <td>
                        <RefundBadge status={i.status} />
                      </td>
                      <td className="small">{refundNextStep(i) ?? '—'}</td>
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
        <RefundCard
          key={selected}
          refundId={selected}
          timeZone={timeZone}
          onChanged={list.reload}
          onClose={() => setSelected(null)}
        />
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Kartu refund
// ---------------------------------------------------------------------------

interface StepProps {
  readonly r: RefundDetail;
  readonly onDone: (message: string) => void;
  /** Refund sudah diubah di tempat lain: muat ulang dan beri tahu. */
  readonly onStale: () => void;
}

const STALE: ReadonlySet<unknown> = new Set([
  'STALE_REFUND',
  'DESTINATION_CHANGED',
  'REFUND_STATE',
]);

/** Panggil `onStale` sekali untuk setiap galat versi/status. */
function useStale(error: unknown, onStale: () => void): void {
  const latest = useRef(onStale);
  latest.current = onStale;
  useEffect(() => {
    if (STALE.has(reasonOf(error))) latest.current();
  }, [error]);
}

function RefundCard({
  refundId,
  timeZone,
  onChanged,
  onClose,
}: {
  readonly refundId: string;
  readonly timeZone: string;
  readonly onChanged: () => void;
  readonly onClose: () => void;
}): JSX.Element {
  const detail = useQueryProcedure<RefundDetail>(REFUND_PROCEDURES.get, { refundId });
  const [notice, setNotice] = useState('');
  const heading = useRef<HTMLHeadingElement>(null);
  // Kartu muncul di bawah tabel: pindahkan fokus supaya terlihat dan terbaca pembaca layar.
  useEffect(() => heading.current?.focus(), []);
  const r = detail.data;
  const refresh = (message: string): void => {
    setNotice(message);
    heading.current?.focus();
    detail.reload();
    onChanged();
  };
  const step = {
    onDone: refresh,
    onStale: () => refresh('Refund ini sudah berubah. Data terbaru dimuat; periksa ulang.'),
  };
  return (
    <section className="card" aria-label="Detail refund">
      <div className="card-head">
        <h2 className="card-title" ref={heading} tabIndex={-1}>
          Refund {r?.orderNumber ?? ''}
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
            Tutup
          </button>
        </div>
      </div>
      <div className="card-body stack">
        <p role="status" className="small" hidden={notice === ''}>
          {notice}
        </p>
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
              <RefundSummary r={r} timeZone={timeZone} />
              {/* `key` = versi: isian dan kunci idempotency dibuang saat refund berubah. */}
              <DestinationSection key={`dst:${r.updatedAt}`} r={r} {...step} timeZone={timeZone} />
              {(r.status === 'REQUESTED' || r.status === 'FAILED') && (
                <ApproveSection key={`apr:${r.updatedAt}`} r={r} {...step} />
              )}
              {(r.proofs.length > 0 || r.status === 'APPROVED') && (
                <ProofSection
                  r={r}
                  timeZone={timeZone}
                  onUploaded={() => refresh('Bukti terunggah.')}
                />
              )}
              {r.status === 'APPROVED' && (
                <PaySection key={`pay:${r.updatedAt}`} r={r} {...step} timeZone={timeZone} />
              )}
              <RefundHistory r={r} timeZone={timeZone} />
            </>
          )}
        </AsyncBoundary>
      </div>
    </section>
  );
}

function RefundSummary({
  r,
  timeZone,
}: {
  readonly r: RefundDetail;
  readonly timeZone: string;
}): JSX.Element {
  const creator =
    r.createdActorType === 'SYSTEM'
      ? 'sistem'
      : r.createdActorType === 'CUSTOMER'
        ? 'customer'
        : (r.createdByName ?? 'staf');
  return (
    <>
      <div className="row">
        <RefundBadge status={r.status} />
        <strong>{formatRupiah(r.amount)}</strong>
        {r.shippingAmount !== null && nonZero(r.shippingAmount) && (
          <span className="small muted">termasuk ongkir {formatRupiah(r.shippingAmount)}</span>
        )}
      </div>
      <dl className="kv">
        <dt>Alasan</dt>
        <dd>{REFUND_REASON_LABEL[r.reason] ?? r.reason}</dd>
        <dt>Diajukan</dt>
        <dd>
          {formatDateTime(r.createdAt, timeZone)} oleh {creator}
        </dd>
        {r.approvedAt !== null && (
          <>
            <dt>Disetujui</dt>
            <dd>
              {formatDateTime(r.approvedAt, timeZone)} oleh {r.approvedByName}
            </dd>
          </>
        )}
        {r.paidAt !== null && (
          <>
            <dt>Dibayar</dt>
            <dd>
              Ditransfer {r.transferredOn === null ? '—' : formatDay(r.transferredOn)}, dicatat{' '}
              {r.paidByName}
            </dd>
          </>
        )}
      </dl>
      {r.status === 'FAILED' && (
        <Banner tone="warning" title="Transfer gagal">
          <p>
            {r.failureReason} Periksa rekening customer, lalu minta persetujuan ulang sebelum
            mentransfer lagi.
          </p>
        </Banner>
      )}
    </>
  );
}

// ---------------------------------------------------------------------------
// Rekening customer
// ---------------------------------------------------------------------------

function DestinationSection({
  r,
  timeZone,
  onDone,
  onStale,
}: StepProps & { readonly timeZone: string }): JSX.Element {
  const d = r.destination;
  const editable = r.actions.setDestination.allowed;
  const [editing, setEditing] = useState(false);
  return (
    <div className="stack-sm">
      <h3 className="card-title">Rekening customer</h3>
      {d === null ? (
        <p className="small">
          Belum diisi. Hubungi customer untuk meminta rekening tujuan pengembalian dana.
        </p>
      ) : (
        <>
          <p className="small">
            {d.bankName} · <span className="mono">••{d.accountNumberLast4}</span> · a.n.{' '}
            {d.accountHolderMasked}
            <br />
            <span className="muted">
              Diisi {d.setByName}, {formatDateTime(d.setAt, timeZone)}
            </span>
          </p>
          {r.actions.viewSensitive && <FullDestination key={d.id} refundId={r.id} />}
        </>
      )}
      {!editable && d === null && r.actions.setDestination.reason === 'PERMISSION' && (
        <p className="small muted">Rekening diisi oleh Owner atau Finance.</p>
      )}
      {editable &&
        (d === null || editing ? (
          <DestinationForm
            r={r}
            onDone={onDone}
            onStale={onStale}
            {...(d === null ? {} : { onCancel: () => setEditing(false) })}
          />
        ) : (
          <div className="row">
            <button type="button" className="btn btn-sm" onClick={() => setEditing(true)}>
              Ganti rekening
            </button>
          </div>
        ))}
    </div>
  );
}

/** Tidak pernah dimuat otomatis: setiap pembukaan menulis audit di server (`12` §3). */
function FullDestination({ refundId }: { readonly refundId: string }): JSX.Element {
  const [full, setFull] = useState<RefundDestinationFull | null>(null);
  const open = useMutationProcedure<{ refundId: string }, RefundDestinationFull>(
    REFUND_PROCEDURES.destination,
    { idempotent: false },
  );
  if (full !== null) {
    return (
      <div className="stack-sm">
        <dl className="kv" aria-label="Rekening lengkap">
          <dt>Bank</dt>
          <dd>{full.bankName}</dd>
          <dt>Nomor rekening</dt>
          <dd className="mono" style={{ overflowWrap: 'anywhere' }}>
            {full.accountNumber}
          </dd>
          <dt>Atas nama</dt>
          <dd>{full.accountHolder}</dd>
        </dl>
        <div className="row">
          <button type="button" className="btn btn-sm" onClick={() => setFull(null)}>
            Sembunyikan rekening
          </button>
        </div>
      </div>
    );
  }
  return (
    <div className="stack-sm">
      <div className="row">
        <button
          type="button"
          className="btn btn-sm"
          disabled={open.pending}
          onClick={() => {
            void open.run({ refundId }).then((x) => {
              if (x !== null) setFull(x);
            });
          }}
        >
          {open.pending ? <Spinner /> : null}
          Lihat rekening
        </button>
        <span className="small muted">Setiap pembukaan rekening dicatat.</span>
      </div>
      <FormError error={open.error} fields={[]} />
    </div>
  );
}

function DestinationForm({
  r,
  onDone,
  onStale,
  onCancel,
}: StepProps & { readonly onCancel?: () => void }): JSX.Element {
  const [bankName, setBankName] = useState('');
  const [accountNumber, setAccountNumber] = useState('');
  const [accountHolder, setAccountHolder] = useState('');
  const save = useMutationProcedure<
    {
      refundId: string;
      bankName: string;
      accountNumber: string;
      accountHolder: string;
      expectedUpdatedAt: string;
    },
    unknown
  >(REFUND_PROCEDURES.setDestination, { idempotent: false });
  useStale(save.error, onStale);
  const ready = length(bankName) >= 2 && /\d/.test(accountNumber) && length(accountHolder) >= 2;
  const edit =
    (set: (v: string) => void) =>
    (e: { target: { value: string } }): void => {
      save.clearError();
      set(e.target.value);
    };
  const submit = (e: FormEvent): void => {
    e.preventDefault();
    if (!ready) return;
    void save
      .run({
        refundId: r.id,
        bankName,
        accountNumber,
        accountHolder,
        expectedUpdatedAt: r.updatedAt,
      })
      .then((x) => {
        if (x !== null) onDone('Rekening customer tersimpan. Refund menunggu persetujuan.');
      });
  };
  return (
    <form className="stack-sm" noValidate onSubmit={submit}>
      <div className="grid-2">
        <Field id="rfd-bankName" label="Bank" error={save.error}>
          <input
            id="rfd-bankName"
            className="input"
            autoComplete="off"
            maxLength={60}
            value={bankName}
            onChange={edit(setBankName)}
          />
        </Field>
        <Field
          id="rfd-accountNumber"
          label="Nomor rekening"
          hint="5–34 angka; spasi, titik, dan strip diabaikan."
          error={save.error}
        >
          <input
            id="rfd-accountNumber"
            className="input mono"
            inputMode="numeric"
            autoComplete="off"
            maxLength={50}
            value={accountNumber}
            onChange={edit(setAccountNumber)}
          />
        </Field>
        <Field id="rfd-accountHolder" label="Atas nama" error={save.error}>
          <input
            id="rfd-accountHolder"
            className="input"
            autoComplete="off"
            maxLength={120}
            value={accountHolder}
            onChange={edit(setAccountHolder)}
          />
        </Field>
      </div>
      <p className="small muted">
        Pengisi rekening tidak dapat menyetujui refund ini, kecuali tidak ada orang lain yang
        berhak.
      </p>
      <FormError error={save.error} fields={['bankName', 'accountNumber', 'accountHolder']} />
      <div className="row">
        <SubmitButton
          pending={save.pending}
          disabled={!ready}
          label="Simpan rekening"
          pendingLabel="Menyimpan…"
        />
        {onCancel !== undefined && (
          <button
            type="button"
            className="btn btn-ghost"
            disabled={save.pending}
            onClick={onCancel}
          >
            Batal
          </button>
        )}
      </div>
    </form>
  );
}

// ---------------------------------------------------------------------------
// Persetujuan
// ---------------------------------------------------------------------------

const APPROVE_REFUSAL: Readonly<Record<string, string>> = {
  PERMISSION: 'Refund disetujui oleh Owner atau Finance.',
  DESTINATION_REQUIRED: 'Refund dapat disetujui setelah rekening customer diisi.',
  SAME_PERSON:
    'Anda membuat refund ini atau mengisi rekeningnya, jadi orang lain yang harus menyetujui.',
  PASS_THROUGH_MISMATCH:
    'Titipan ongkir pesanan ini belum lengkap, jadi refund belum dapat disetujui. Hubungi pengelola sistem.',
};
const PAY_REFUSAL: Readonly<Record<string, string>> = {
  PERMISSION: 'Refund dibayar oleh Owner atau Finance.',
  SAME_PERSON: 'Anda yang menyetujui refund ini, jadi orang lain yang harus menandai dibayar.',
};

const SELF_NOTE =
  'Anda satu-satunya yang dapat melakukan langkah ini, jadi audit menandainya sebagai persetujuan sendiri.';

function Refusal({
  state,
  texts,
}: {
  readonly state: RefundActionState;
  readonly texts: Readonly<Record<string, string>>;
}): JSX.Element | null {
  const text = state.reason === null ? undefined : texts[state.reason];
  return text === undefined ? null : <p className="small muted">{text}</p>;
}

function ApproveSection({ r, onDone, onStale }: StepProps): JSX.Element {
  const [open, setOpen] = useState(false);
  const approve = useMutationProcedure<
    { refundId: string; destinationId: string; expectedUpdatedAt: string },
    unknown
  >(REFUND_PROCEDURES.approve, { idempotent: true });
  useStale(approve.error, onStale);
  const state = r.actions.approve;
  const d = r.destination;
  const i = r.approvalImpact;
  return (
    <div className="stack-sm">
      <h3 className="card-title">Persetujuan</h3>
      {!state.allowed || d === null ? (
        <Refusal state={state} texts={APPROVE_REFUSAL} />
      ) : !open ? (
        <div className="row">
          <button type="button" className="btn btn-primary btn-sm" onClick={() => setOpen(true)}>
            {r.status === 'FAILED' ? 'Setujui ulang' : 'Setujui refund'}
          </button>
        </div>
      ) : (
        <ConfirmBar
          title={`Setujui refund ${formatRupiah(r.amount)} ke ${d.bankName} ••${d.accountNumberLast4}?`}
          impact={[
            'Pastikan Anda sudah membuka dan mencocokkan rekening customer di atas.',
            ...(i === null
              ? ['Tanpa jurnal baru: utang refund sudah tercatat saat persetujuan pertama.']
              : [
                  `Jurnal: utang refund bertambah ${formatRupiah(i.payable)}; deposit customer berkurang ${formatRupiah(i.deposit)}.`,
                  ...(nonZero(i.shipping)
                    ? [`Titipan ongkir berkurang ${formatRupiah(i.shipping)}.`]
                    : []),
                  ...(nonZero(i.rounding)
                    ? [`Selisih pembulatan ${formatRupiah(i.rounding)} diselesaikan.`]
                    : []),
                ]),
            'Persetujuan tidak dapat dibatalkan. Dana baru keluar saat ditransfer.',
            ...(state.selfApproved ? [SELF_NOTE] : []),
          ]}
          confirmLabel="Setujui"
          pendingLabel="Menyetujui…"
          pending={approve.pending}
          error={approve.error}
          onConfirm={() => {
            void approve
              .run({ refundId: r.id, destinationId: d.id, expectedUpdatedAt: r.updatedAt })
              .then((x) => {
                if (x !== null)
                  onDone('Refund disetujui. Langkah berikutnya: transfer ke customer.');
              });
          }}
          onCancel={() => setOpen(false)}
        />
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Bukti dan pembayaran
// ---------------------------------------------------------------------------

function ProofSection({
  r,
  timeZone,
  onUploaded,
}: {
  readonly r: RefundDetail;
  readonly timeZone: string;
  readonly onUploaded: () => void;
}): JSX.Element {
  const viewer = useProofViewer(REFUND_PROCEDURES.proofViewUrl);
  return (
    <div className="stack-sm">
      {r.proofs.length > 0 && (
        <>
          <h3 className="card-title">Bukti transfer</h3>
          {viewer.notice}
          <ul className="stack-sm">
            {r.proofs.map((p) => (
              <li key={p.id} className="row">
                <span>{formatDateTime(p.uploadedAt, timeZone)}</span>
                <span className="small">
                  {p.contentType === 'application/pdf' ? 'PDF' : 'Gambar'} ·{' '}
                  {Math.ceil(p.sizeBytes / 1024)} KB
                </span>
                {p.used && <Badge tone="success">Dipakai</Badge>}
                {!p.current && !p.used && <Badge tone="neutral">Percobaan sebelumnya</Badge>}
                {r.actions.viewSensitive && (
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={viewer.pending}
                    aria-label={`Lihat bukti ${formatDateTime(p.uploadedAt, timeZone)}`}
                    onClick={() => viewer.open(p.id)}
                  >
                    Lihat bukti
                  </button>
                )}
              </li>
            ))}
          </ul>
          {r.actions.viewSensitive && (
            <p className="hint">Tautan bukti berlaku 5 menit dan setiap pembukaan dicatat.</p>
          )}
        </>
      )}
      {r.actions.markPaid.allowed && (
        <ProofUploadForm
          id="rfd-proof-file"
          title={r.proofs.some((p) => p.current) ? 'Unggah bukti lain' : 'Unggah bukti transfer'}
          hint="Transfer dulu ke rekening customer, lalu unggah bukti dari bank Anda."
          upload={(file, key) => uploadRefundProof(r.id, file, key)}
          onUploaded={onUploaded}
        />
      )}
    </div>
  );
}

function PaySection({
  r,
  timeZone,
  onDone,
  onStale,
}: StepProps & { readonly timeZone: string }): JSX.Element {
  const [failing, setFailing] = useState(false);
  const canFail = r.actions.markFailed.allowed;
  return (
    <div className="stack-sm">
      <h3 className="card-title">Pembayaran</h3>
      {failing ? (
        <FailForm r={r} onDone={onDone} onStale={onStale} onCancel={() => setFailing(false)} />
      ) : (
        <>
          {r.actions.markPaid.allowed ? (
            <PayForm r={r} timeZone={timeZone} onDone={onDone} onStale={onStale} />
          ) : (
            <Refusal state={r.actions.markPaid} texts={PAY_REFUSAL} />
          )}
          {canFail && (
            <div className="row">
              <button type="button" className="btn btn-sm" onClick={() => setFailing(true)}>
                Transfer gagal
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
}

interface PayInput {
  readonly refundId: string;
  readonly cashBankAccountId: string;
  readonly transferredOn: string;
  readonly proofId: string;
  readonly duplicateReason?: string;
  readonly expectedUpdatedAt: string;
}

function PayForm({
  r,
  timeZone,
  onDone,
  onStale,
}: StepProps & { readonly timeZone: string }): JSX.Element {
  const today = isoToZonedLocal(new Date().toISOString(), timeZone).slice(0, 10);
  const accounts = r.bankAccounts;
  const proofs = r.proofs.filter((p) => p.current);
  const [accountId, setAccountId] = useState(accounts.length === 1 ? (accounts[0]?.id ?? '') : '');
  const [transferredOn, setTransferredOn] = useState(today);
  // Tanpa pilihan: bukti terbaru, termasuk yang baru diunggah.
  const [picked, setPicked] = useState<string | null>(null);
  const proofId = picked ?? proofs.at(-1)?.id ?? '';
  const [duplicateOf, setDuplicateOf] = useState<readonly string[] | null>(null);
  const [duplicateReason, setDuplicateReason] = useState('');
  const [confirming, setConfirming] = useState(false);
  const pay = useMutationProcedure<PayInput, unknown>(REFUND_PROCEDURES.markPaid, {
    idempotent: true,
  });
  useStale(pay.error, onStale);
  const { error, resetKey, clearError } = pay;
  useEffect(() => {
    if (reasonOf(error) === 'DUPLICATE_PROOF' && isApiError(error)) {
      const numbers = error.details?.['orderNumbers'];
      setDuplicateOf(Array.isArray(numbers) ? numbers.map(String) : []);
      setConfirming(false);
    }
  }, [error]);
  // Bukti berganti (dipilih atau baru diunggah): peringatan duplikat dan kunci lama tidak berlaku.
  useEffect(() => {
    setDuplicateOf(null);
    setDuplicateReason('');
    setConfirming(false);
    resetKey();
    clearError();
  }, [proofId, resetKey, clearError]);
  const edit =
    (set: (v: string) => void) =>
    (e: { target: { value: string } }): void => {
      resetKey();
      clearError();
      set(e.target.value);
    };
  const ready =
    accountId !== '' &&
    transferredOn !== '' &&
    proofId !== '' &&
    (duplicateOf === null || (length(duplicateReason) >= 3 && length(duplicateReason) <= 500));
  const account = accounts.find((a) => a.id === accountId);
  const submit = (): void => {
    void pay
      .run({
        refundId: r.id,
        cashBankAccountId: accountId,
        transferredOn,
        proofId,
        ...(duplicateOf === null ? {} : { duplicateReason: duplicateReason.trim() }),
        expectedUpdatedAt: r.updatedAt,
      })
      .then((x) => {
        if (x !== null) onDone('Refund ditandai dibayar. Customer menerima email.');
      });
  };
  if (proofs.length === 0) {
    return (
      <p className="small muted">Unggah bukti transfer lebih dulu untuk menandai refund dibayar.</p>
    );
  }
  return (
    <form
      className="stack-sm"
      noValidate
      onSubmit={(e: FormEvent) => {
        e.preventDefault();
        if (ready) setConfirming(true);
      }}
    >
      {accounts.length === 0 && (
        <Banner tone="warning" title="Belum ada rekening bank aktif">
          <p>Tambahkan rekening di Akuntansi → Kas/bank sebelum menandai refund dibayar.</p>
        </Banner>
      )}
      <div className="grid-2">
        <Field id="rfd-cashBankAccountId" label="Ditransfer dari rekening" error={pay.error}>
          <select
            id="rfd-cashBankAccountId"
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
        <Field id="rfd-transferredOn" label="Tanggal transfer" error={pay.error}>
          <input
            id="rfd-transferredOn"
            className="input"
            type="date"
            max={today}
            value={transferredOn}
            onChange={edit(setTransferredOn)}
          />
        </Field>
        {proofs.length > 1 && (
          <Field id="rfd-proofId" label="Bukti yang dipakai" error={pay.error}>
            <select
              id="rfd-proofId"
              className="input"
              value={proofId}
              onChange={(e) => setPicked(e.target.value)}
            >
              {proofs.map((p) => (
                <option key={p.id} value={p.id}>
                  {formatDateTime(p.uploadedAt, timeZone)}
                </option>
              ))}
            </select>
          </Field>
        )}
      </div>
      {duplicateOf !== null && (
        <Field
          id="rfd-duplicateReason"
          label="Alasan memakai bukti yang sama"
          hint={`Bukti ini sudah dipakai untuk refund pesanan ${duplicateOf.join(', ')}. Isi hanya bila satu transfer memang melunasi beberapa refund. 3–500 karakter.`}
          error={pay.error}
        >
          <textarea
            id="rfd-duplicateReason"
            className="input"
            rows={2}
            maxLength={500}
            value={duplicateReason}
            onChange={edit(setDuplicateReason)}
          />
        </Field>
      )}
      {confirming ? (
        <ConfirmBar
          title={`Tandai ${formatRupiah(r.amount)} sudah dibayar?`}
          tone="danger"
          impact={[
            'Pastikan transfer sudah berhasil di mutasi rekening, bukan hanya diajukan.',
            `Jurnal: utang refund lunas; saldo ${account?.name ?? 'bank'} berkurang ${formatRupiah(r.amount)}.`,
            'Customer menerima email bahwa dana sudah ditransfer.',
            'Tidak dapat diurungkan, termasuk bila bank mengembalikan dananya nanti.',
            ...(r.actions.markPaid.selfApproved ? [SELF_NOTE] : []),
          ]}
          confirmLabel="Tandai dibayar"
          pendingLabel="Menyimpan…"
          pending={pay.pending}
          confirmDisabled={!ready}
          error={pay.error}
          fields={['cashBankAccountId', 'transferredOn', 'duplicateReason']}
          onConfirm={submit}
          onCancel={() => setConfirming(false)}
        />
      ) : (
        <>
          {/* Duplikat sudah dijelaskan di isian alasannya. */}
          <FormError
            error={reasonOf(pay.error) === 'DUPLICATE_PROOF' ? null : pay.error}
            fields={['cashBankAccountId', 'transferredOn', 'duplicateReason']}
          />
          <div className="row">
            <SubmitButton
              pending={pay.pending}
              disabled={!ready}
              label="Tandai dibayar…"
              pendingLabel="Menyimpan…"
            />
          </div>
        </>
      )}
    </form>
  );
}

function FailForm({
  r,
  onDone,
  onStale,
  onCancel,
}: StepProps & { readonly onCancel: () => void }): JSX.Element {
  const [reason, setReason] = useState('');
  const field = useRef<HTMLTextAreaElement>(null);
  useEffect(() => field.current?.focus(), []);
  const fail = useMutationProcedure<
    { refundId: string; reason: string; expectedUpdatedAt: string },
    unknown
  >(REFUND_PROCEDURES.markFailed, { idempotent: true });
  useStale(fail.error, onStale);
  return (
    <div className="stack-sm">
      <Field
        id="rfd-reason"
        label="Alasan gagal"
        hint="3–500 karakter. Terlihat oleh semua staf yang dapat melihat refund: jangan menulis nomor rekening atau data pribadi. Tidak ditampilkan ke customer."
        error={fail.error}
      >
        <textarea
          id="rfd-reason"
          ref={field}
          className="input"
          rows={2}
          maxLength={500}
          value={reason}
          onChange={(e) => {
            fail.resetKey();
            fail.clearError();
            setReason(e.target.value);
          }}
        />
      </Field>
      <ConfirmBar
        title="Tandai transfer gagal?"
        impact={[
          'Hanya untuk transfer yang tidak berhasil. Tanpa jurnal.',
          'Refund harus disetujui ulang sebelum ditransfer lagi.',
        ]}
        confirmLabel="Tandai gagal"
        pendingLabel="Menyimpan…"
        pending={fail.pending}
        confirmDisabled={length(reason) < 3 || length(reason) > 500}
        error={fail.error}
        fields={['reason']}
        onConfirm={() => {
          void fail
            .run({ refundId: r.id, reason: reason.trim(), expectedUpdatedAt: r.updatedAt })
            .then((x) => {
              if (x !== null) onDone('Transfer ditandai gagal. Periksa rekening customer.');
            });
        }}
        onCancel={onCancel}
      />
    </div>
  );
}

function RefundHistory({
  r,
  timeZone,
}: {
  readonly r: RefundDetail;
  readonly timeZone: string;
}): JSX.Element | null {
  if (r.events.length === 0) return null;
  return (
    <div className="stack-sm">
      <h3 className="card-title">Riwayat</h3>
      <ul className="small">
        {r.events.map((e) => (
          <li key={`${e.type}-${e.occurredAt}`}>
            {formatDateTime(e.occurredAt, timeZone)} —{' '}
            {e.type === 'DESTINATION_SET'
              ? 'Rekening customer diisi'
              : e.toStatus === 'APPROVED'
                ? 'Disetujui'
                : (REFUND_STATUS_LABEL[e.toStatus ?? ''] ?? e.toStatus)}
            {e.actorName !== null && ` · ${e.actorName}`}
            {e.reason !== null && ` · ${e.reason}`}
          </li>
        ))}
      </ul>
    </div>
  );
}
