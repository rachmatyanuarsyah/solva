/**
 * SCR-026 tab "Jurnal" — daftar/detail jurnal (S6a) + jurnal manual (S6b), kontrak R1a
 * `07-kontrak-trpc-akuntansi.md` §2.2, §5; `06` §7.
 *
 *  - Jurnal manual: draf (deskripsi, tanggal, baris akun/debit/kredit dengan total berjalan),
 *    ajukan/batalkan (pembuat), setujui/tolak (tanda pengaju sendiri dan SELF_APPROVED),
 *    ajukan reversal untuk jurnal MANUAL POSTED.
 *  - Akun control tidak ditawarkan di pilihan dan tetap ditolak server (CONTROL_ACCOUNT_LOCKED).
 *  - Izin dan maker-checker ditegakkan server; tombol tampil menurut status dan peran di
 *    dokumen; pesan server ditampilkan apa adanya.
 *  - `reversedByEntryId` = reversal aktif (menunggu atau diposting); label membedakannya.
 */
import { useEffect, useMemo, useState } from 'react';
import type { FormEvent } from 'react';
import { ACCOUNTING_PROCEDURES, JOURNAL_STATUS_LABEL } from '../lib/contracts-accounting.js';
import type { Account, JournalEntry, JournalSummary } from '../lib/contracts-accounting.js';
import {
  formatDateTime,
  formatDocumentDate,
  formatRupiah,
  parseRupiahInput,
} from '../lib/format.js';
import { useMutationProcedure, useQueryProcedure } from '../lib/use-procedure.js';
import { useSession } from '../lib/session.js';
import { FirstJournalWarning } from '../components/opening-notice.js';
import { AsyncBoundary, Badge, Banner } from '../components/states.js';
import { ConfirmBar, Field, FormError, SubmitButton } from '../components/form.js';
import { Pager, useCursorPager } from '../components/pager.js';
import { ReasonConfirm } from './inventory-doc-parts.js';

const CREATE = 'accounting.journal.createManual';

const STATUS_TONE: Record<string, 'success' | 'warning' | 'danger' | 'neutral'> = {
  DRAFT: 'neutral',
  PENDING_APPROVAL: 'warning',
  POSTED: 'success',
  REJECTED: 'danger',
  CANCELLED: 'neutral',
};

function StatusBadge({ status }: { readonly status: string }): JSX.Element {
  return (
    <Badge tone={STATUS_TONE[status] ?? 'neutral'}>{JOURNAL_STATUS_LABEL[status] ?? status}</Badge>
  );
}

/** Jumlah rupiah skala 4 dalam bigint (ADR-011), untuk total berjalan form. */
function toScaled(v: string): bigint | null {
  const m = /^(\d+)(?:\.(\d{1,4}))?$/.exec(v);
  if (m === null) return null;
  return BigInt(m[1] ?? '0') * 10000n + BigInt((m[2] ?? '').padEnd(4, '0'));
}
const fromScaled = (n: bigint): string => {
  const neg = n < 0n;
  const a = neg ? -n : n;
  return `${neg ? '-' : ''}${(a / 10000n).toString()}.${(a % 10000n).toString().padStart(4, '0')}`;
};

type View = { kind: 'list' } | { kind: 'new' } | { kind: 'detail'; id: string };

export function JournalTab({
  timeZone,
  openId = null,
}: {
  readonly timeZone: string;
  /** Jurnal yang langsung dibuka, mis. dari tab Saldo awal. */
  readonly openId?: string | null;
}): JSX.Element {
  const [view, setView] = useState<View>(
    openId === null ? { kind: 'list' } : { kind: 'detail', id: openId },
  );
  if (view.kind === 'new') {
    return (
      <ManualForm
        initial={null}
        onDone={(e) => setView(e === null ? { kind: 'list' } : { kind: 'detail', id: e.id })}
      />
    );
  }
  if (view.kind === 'detail') {
    return (
      <JournalDetail
        key={view.id}
        id={view.id}
        timeZone={timeZone}
        onBack={() => setView({ kind: 'list' })}
        onOpen={(id) => setView({ kind: 'detail', id })}
      />
    );
  }
  return (
    <JournalList
      timeZone={timeZone}
      onNew={() => setView({ kind: 'new' })}
      onOpen={(id) => setView({ kind: 'detail', id })}
    />
  );
}

function JournalList({
  timeZone,
  onNew,
  onOpen,
}: {
  readonly timeZone: string;
  readonly onNew: () => void;
  readonly onOpen: (id: string) => void;
}): JSX.Element {
  const { hasPermission } = useSession();
  const [entryType, setEntryType] = useState('');
  const [status, setStatus] = useState('');
  const [mine, setMine] = useState(false);
  const pager = useCursorPager(`${entryType}|${status}|${String(mine)}`);
  const list = useQueryProcedure<{ items: JournalSummary[]; nextCursor: string | null }>(
    ACCOUNTING_PROCEDURES.journalList,
    {
      limit: 50,
      ...(entryType === '' ? {} : { entryType }),
      ...(status === '' ? {} : { status }),
      ...(mine ? { createdBy: 'me' } : {}),
      ...(pager.cursor ? { cursor: pager.cursor } : {}),
    },
  );
  const items = list.data?.items ?? [];
  return (
    <section className="card">
      <div className="card-head">
        <h2 className="card-title">Jurnal</h2>
        <div className="filter-bar">
          <label className="sr-only" htmlFor="jr-type">
            Jenis
          </label>
          <select
            id="jr-type"
            className="select"
            value={entryType}
            onChange={(e) => setEntryType(e.target.value)}
          >
            <option value="">Semua jenis</option>
            <option value="SYSTEM">Sistem</option>
            <option value="MANUAL">Manual</option>
          </select>
          <label className="sr-only" htmlFor="jr-status">
            Status
          </label>
          <select
            id="jr-status"
            className="select"
            value={status}
            onChange={(e) => setStatus(e.target.value)}
          >
            <option value="">Semua status</option>
            {Object.entries(JOURNAL_STATUS_LABEL).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </select>
          <label className="row small">
            <input type="checkbox" checked={mine} onChange={(e) => setMine(e.target.checked)} />
            Buatan saya
          </label>
          <button type="button" className="btn btn-sm" onClick={list.reload}>
            Muat ulang
          </button>
          {hasPermission(CREATE) && (
            <button type="button" className="btn btn-primary btn-sm" onClick={onNew}>
              Jurnal manual baru
            </button>
          )}
        </div>
      </div>
      <div className="card-body stack">
        <AsyncBoundary
          loading={list.loading && list.data === null}
          error={list.error}
          isEmpty={items.length === 0}
          emptyTitle="Belum ada jurnal"
          emptyText="Jurnal sistem muncul setelah transaksi diposting; jurnal manual dibuat dari tombol di atas."
          onRetry={list.reload}
        >
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th scope="col">Nomor</th>
                  <th scope="col">Status</th>
                  <th scope="col">Tanggal</th>
                  <th scope="col">Keterangan</th>
                  <th scope="col">Sumber</th>
                  <th scope="col" className="num">
                    Nilai
                  </th>
                </tr>
              </thead>
              <tbody>
                {items.map((j) => (
                  <tr key={j.id}>
                    <td className="mono">
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        onClick={() => onOpen(j.id)}
                      >
                        {j.journalNumber ?? '(belum bernomor)'}
                      </button>
                      {j.reversalOfEntryId !== null && <Badge tone="neutral">pembalik</Badge>}
                      {j.reversedByEntryId !== null && <Badge tone="warning">ada reversal</Badge>}
                    </td>
                    <td>
                      <StatusBadge status={j.status} />
                    </td>
                    <td className="small">
                      {j.accountingDate !== null
                        ? formatDocumentDate(j.accountingDate)
                        : formatDocumentDate(j.documentDate)}
                    </td>
                    <td>{j.description}</td>
                    <td className="small mono">
                      {j.entryType === 'SYSTEM'
                        ? `${j.sourceType ?? ''} · ${j.postingPurpose ?? ''}`
                        : 'Manual'}
                    </td>
                    <td className="num">{formatRupiah(j.totalDebit)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="small muted">
            Tanggal = tanggal akuntansi untuk jurnal yang diposting, tanggal dokumen untuk lainnya.
            Waktu di zona waktu company ({timeZone}).
          </p>
          <Pager
            page={pager.page}
            nextCursor={list.data?.nextCursor}
            onNext={pager.next}
            onPrev={pager.prev}
          />
        </AsyncBoundary>
      </div>
    </section>
  );
}

interface DraftLine {
  readonly key: string;
  readonly accountId: string;
  readonly debit: string;
  readonly credit: string;
  readonly description: string;
}

let seq = 0;
const blank = (): DraftLine => ({
  key: `j${String((seq += 1))}`,
  accountId: '',
  debit: '',
  credit: '',
  description: '',
});

function ManualForm({
  initial,
  onDone,
}: {
  readonly initial: JournalEntry | null;
  readonly onDone: (saved: JournalEntry | null) => void;
}): JSX.Element {
  const accounts = useQueryProcedure<Account[]>(ACCOUNTING_PROCEDURES.accountList, {});
  // Akun aktif non-control; akun draf lama yang kini nonaktif/control tetap tampil berlabel
  // (server menolaknya saat disimpan/diajukan).
  const used = useMemo(() => new Set(initial?.lines.map((l) => l.accountId) ?? []), [initial]);
  const choices = useMemo(
    () =>
      (accounts.data ?? [])
        .filter((a) => !a.isHeader && ((a.status === 'ACTIVE' && !a.isControl) || used.has(a.id)))
        .map((a) => ({
          id: a.id,
          label: `${a.code} — ${a.name}${
            a.status !== 'ACTIVE' ? ' (nonaktif)' : a.isControl ? ' (control)' : ''
          }`,
        })),
    [accounts.data, used],
  );
  const [description, setDescription] = useState(initial?.description ?? '');
  const [documentDate, setDocumentDate] = useState(initial?.documentDate ?? '');
  const [lines, setLines] = useState<DraftLine[]>(() =>
    initial === null
      ? [blank(), blank()]
      : initial.lines.map((l) => ({
          key: `j${String((seq += 1))}`,
          accountId: l.accountId,
          debit: Number(l.debit) === 0 ? '' : l.debit.replace('.', ','),
          credit: Number(l.credit) === 0 ? '' : l.credit.replace('.', ','),
          description: l.description ?? '',
        })),
  );
  const [localError, setLocalError] = useState<string | null>(null);
  const create = useMutationProcedure<Record<string, unknown>, JournalEntry>(
    ACCOUNTING_PROCEDURES.journalCreateManual,
    { idempotent: true },
  );
  const update = useMutationProcedure<Record<string, unknown>, JournalEntry>(
    ACCOUNTING_PROCEDURES.journalUpdateDraft,
    { idempotent: true },
  );
  const m = initial === null ? create : update;
  const patch = (key: string, next: Partial<DraftLine>): void =>
    setLines((all) => all.map((l) => (l.key === key ? { ...l, ...next } : l)));

  const totals = useMemo(() => {
    let d = 0n;
    let c = 0n;
    for (const l of lines) {
      const dv = l.debit.trim() === '' ? '0' : parseRupiahInput(l.debit);
      const cv = l.credit.trim() === '' ? '0' : parseRupiahInput(l.credit);
      d += (dv === null ? null : toScaled(dv)) ?? 0n;
      c += (cv === null ? null : toScaled(cv)) ?? 0n;
    }
    return { d, c };
  }, [lines]);

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    setLocalError(null);
    const payload: Record<string, unknown>[] = [];
    for (const [i, l] of lines.entries()) {
      if (l.accountId === '') return setLocalError(`Baris ${String(i + 1)}: pilih akun.`);
      const d = l.debit.trim() === '' ? '0' : parseRupiahInput(l.debit);
      const c = l.credit.trim() === '' ? '0' : parseRupiahInput(l.credit);
      if (d !== null && c !== null && Number(d) > 0 === Number(c) > 0) {
        return setLocalError(
          `Baris ${String(i + 1)}: isi debit atau kredit saja (salah satu > 0).`,
        );
      }
      if (d === null || c === null) {
        return setLocalError(
          `Baris ${String(i + 1)}: nominal tidak valid (contoh 15.000 atau 15000,50).`,
        );
      }
      payload.push({
        accountId: l.accountId,
        debit: d,
        credit: c,
        ...(l.description.trim() === '' ? {} : { description: l.description.trim() }),
      });
    }
    const common = {
      description: description.trim(),
      documentDate: documentDate === '' ? null : documentDate,
      lines: payload,
    };
    const saved =
      initial === null
        ? await create.run(common)
        : await update.run({
            journalEntryId: initial.id,
            expectedUpdatedAt: initial.updatedAt,
            ...common,
          });
    if (saved !== null) onDone(saved);
  };

  const diff = totals.d - totals.c;
  return (
    <section className="card">
      <div className="card-head">
        <h2 className="card-title">
          {initial === null ? 'Jurnal manual baru' : 'Ubah draf jurnal'}
        </h2>
      </div>
      <form className="card-body stack" onSubmit={(e) => void submit(e)}>
        <Banner tone="info" title="Control account tidak dapat dipakai">
          <p>
            Akun persediaan, utang usaha, uang muka pelanggan, dan akun control lain dikoreksi lewat
            dokumen asalnya (adjustment, tagihan, refund, saldo awal), bukan jurnal manual.
          </p>
        </Banner>
        <Field id="jm-description" label="Keterangan" error={m.error}>
          <input
            id="jm-description"
            className="input"
            maxLength={500}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
          />
        </Field>
        <Field
          id="jm-documentDate"
          label="Tanggal dokumen"
          hint="Kosong = hari ini. Periode dan nomor jurnal ditentukan saat disetujui (tanpa backdating)."
          error={m.error}
        >
          <input
            id="jm-documentDate"
            type="date"
            className="input"
            value={documentDate}
            onChange={(e) => setDocumentDate(e.target.value)}
          />
        </Field>
        <AsyncBoundary
          loading={accounts.loading && accounts.data === null}
          error={accounts.error}
          isEmpty={false}
          emptyTitle=""
          emptyText=""
          onRetry={accounts.reload}
        >
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th scope="col">Akun</th>
                  <th scope="col" className="num">
                    Debit
                  </th>
                  <th scope="col" className="num">
                    Kredit
                  </th>
                  <th scope="col">Keterangan baris</th>
                  <th scope="col">
                    <span className="sr-only">Aksi</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {lines.map((l, i) => (
                  <tr key={l.key}>
                    <td>
                      <select
                        aria-label={`Akun baris ${String(i + 1)}`}
                        className="select"
                        value={l.accountId}
                        onChange={(e) => patch(l.key, { accountId: e.target.value })}
                      >
                        <option value="">— pilih akun —</option>
                        {choices.map((a) => (
                          <option key={a.id} value={a.id}>
                            {a.label}
                          </option>
                        ))}
                      </select>
                    </td>
                    <td>
                      <input
                        aria-label={`Debit baris ${String(i + 1)}`}
                        className="input num"
                        inputMode="decimal"
                        value={l.debit}
                        onChange={(e) => patch(l.key, { debit: e.target.value })}
                      />
                    </td>
                    <td>
                      <input
                        aria-label={`Kredit baris ${String(i + 1)}`}
                        className="input num"
                        inputMode="decimal"
                        value={l.credit}
                        onChange={(e) => patch(l.key, { credit: e.target.value })}
                      />
                    </td>
                    <td>
                      <input
                        aria-label={`Keterangan baris ${String(i + 1)}`}
                        className="input"
                        maxLength={500}
                        value={l.description}
                        onChange={(e) => patch(l.key, { description: e.target.value })}
                      />
                    </td>
                    <td>
                      {lines.length > 1 && (
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() => setLines((all) => all.filter((x) => x.key !== l.key))}
                        >
                          Hapus
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr>
                  <th scope="row">Total</th>
                  <td className="num">{formatRupiah(fromScaled(totals.d))}</td>
                  <td className="num">{formatRupiah(fromScaled(totals.c))}</td>
                  <td colSpan={2}>
                    {diff === 0n && totals.d > 0n ? (
                      <Badge tone="success">Seimbang</Badge>
                    ) : (
                      <Badge tone="warning">Selisih {formatRupiah(fromScaled(diff))}</Badge>
                    )}
                  </td>
                </tr>
              </tfoot>
            </table>
          </div>
        </AsyncBoundary>
        <div className="row">
          <button
            type="button"
            className="btn btn-sm"
            disabled={lines.length >= 200}
            onClick={() => setLines((all) => [...all, blank()])}
          >
            Tambah baris
          </button>
        </div>
        <p className="small muted">Draf boleh belum seimbang; pengajuan mewajibkan seimbang.</p>
        {localError !== null && <p className="field-error">{localError}</p>}
        <FormError error={m.error} fields={['description', 'documentDate']} />
        <div className="row">
          <SubmitButton
            pending={m.pending}
            disabled={description.trim() === ''}
            label={initial === null ? 'Simpan draf' : 'Simpan perubahan'}
            pendingLabel="Menyimpan…"
          />
          <button type="button" className="btn" onClick={() => onDone(initial)}>
            Batal
          </button>
        </div>
      </form>
    </section>
  );
}

type Pending = 'submit' | 'approve' | 'reject' | 'cancel' | 'reverse' | null;

function JournalDetail({
  id,
  timeZone,
  onBack,
  onOpen,
}: {
  readonly id: string;
  readonly timeZone: string;
  readonly onBack: () => void;
  readonly onOpen: (id: string) => void;
}): JSX.Element {
  const { me, hasPermission } = useSession();
  const myId = me?.user.id ?? null;
  const doc = useQueryProcedure<JournalEntry>(ACCOUNTING_PROCEDURES.journalGet, {
    journalEntryId: id,
  });
  const [editing, setEditing] = useState(false);
  const [pending, setPending] = useState<Pending>(null);
  const [reverseText, setReverseText] = useState('');
  const submitM = useMutationProcedure<Record<string, unknown>, JournalEntry>(
    ACCOUNTING_PROCEDURES.journalSubmit,
    { idempotent: true },
  );
  const approveM = useMutationProcedure<Record<string, unknown>, JournalEntry>(
    ACCOUNTING_PROCEDURES.journalApprove,
    { idempotent: true },
  );
  const rejectM = useMutationProcedure<Record<string, unknown>, JournalEntry>(
    ACCOUNTING_PROCEDURES.journalReject,
    { idempotent: true },
  );
  const cancelM = useMutationProcedure<Record<string, unknown>, JournalEntry>(
    ACCOUNTING_PROCEDURES.journalCancel,
    { idempotent: true },
  );
  const reverseM = useMutationProcedure<Record<string, unknown>, JournalEntry>(
    ACCOUNTING_PROCEDURES.journalReverse,
    { idempotent: true },
  );
  useEffect(() => {
    for (const x of [submitM, approveM, rejectM, cancelM, reverseM]) {
      x.clearError();
      x.resetKey();
    }
    // Hanya saat aksi berganti: kunci idempotency dan error aksi sebelumnya dibuang.
  }, [pending]);

  const e = doc.data;
  if (editing && e !== null) {
    return (
      <ManualForm
        initial={e}
        onDone={() => {
          setEditing(false);
          doc.reload();
        }}
      />
    );
  }

  const act = async (m: typeof submitM, extra: Record<string, unknown> = {}): Promise<void> => {
    if (e === null) return;
    const done = await m.run({ journalEntryId: e.id, expectedUpdatedAt: e.updatedAt, ...extra });
    if (done !== null) {
      setPending(null);
      doc.reload();
    }
  };
  const isCreator = e !== null && e.createdBy === myId;
  const decidePerm =
    e !== null && e.reversalOfEntryId !== null
      ? 'accounting.journal.reverse'
      : 'accounting.journal.approve';
  const isSubmitter = e !== null && e.submittedBy === myId;
  const manual = e !== null && e.entryType === 'MANUAL';
  const canAskReverse =
    manual &&
    e.status === 'POSTED' &&
    e.reversalOfEntryId === null &&
    e.reversedByEntryId === null &&
    hasPermission('accounting.journal.reverse');

  return (
    <section className="card">
      <div className="card-head">
        <h2 className="card-title">
          Jurnal{' '}
          {e?.journalNumber ? <span className="mono">{e.journalNumber}</span> : '(belum bernomor)'}
        </h2>
        <div className="filter-bar">
          <button type="button" className="btn btn-sm" onClick={doc.reload}>
            Muat ulang
          </button>
          <button type="button" className="btn btn-sm" onClick={onBack}>
            Kembali ke daftar
          </button>
        </div>
      </div>
      <div className="card-body stack">
        <AsyncBoundary
          loading={doc.loading && doc.data === null}
          error={doc.error}
          isEmpty={false}
          emptyTitle=""
          emptyText=""
          onRetry={doc.reload}
        >
          {e !== null && (
            <>
              <dl className="doc-meta">
                <dt>Status</dt>
                <dd>
                  <StatusBadge status={e.status} />{' '}
                  {e.approvalFlag === 'SELF_APPROVED' && (
                    <Badge tone="warning">Diputus sendiri (satu-satunya pemegang izin)</Badge>
                  )}
                </dd>
                <dt>Jenis</dt>
                <dd>
                  {e.entryType === 'SYSTEM'
                    ? `Sistem · ${e.sourceType ?? ''} · ${e.postingPurpose ?? ''}`
                    : 'Manual'}
                </dd>
                <dt>Keterangan</dt>
                <dd>{e.description}</dd>
                <dt>Tanggal dokumen</dt>
                <dd>{formatDocumentDate(e.documentDate)}</dd>
                {e.accountingDate !== null && (
                  <>
                    <dt>Tanggal akuntansi</dt>
                    <dd>
                      {formatDocumentDate(e.accountingDate)} · diposting{' '}
                      {formatDateTime(e.postedAt, timeZone)}
                    </dd>
                  </>
                )}
                {e.submittedAt !== null && (
                  <>
                    <dt>Diajukan</dt>
                    <dd>
                      {formatDateTime(e.submittedAt, timeZone)}
                      {isSubmitter && ' (oleh Anda)'}
                    </dd>
                  </>
                )}
                {e.decidedAt !== null && (
                  <>
                    <dt>Diputuskan</dt>
                    <dd>
                      {formatDateTime(e.decidedAt, timeZone)}
                      {e.decisionReason !== null && ` — ${e.decisionReason}`}
                    </dd>
                  </>
                )}
                {e.reversalOfEntryId !== null && (
                  <>
                    <dt>Membalik</dt>
                    <dd>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        onClick={() => onOpen(e.reversalOfEntryId as string)}
                      >
                        Lihat jurnal asal
                      </button>
                    </dd>
                  </>
                )}
                {e.reversedByEntryId !== null && (
                  <>
                    <dt>Reversal</dt>
                    <dd>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        onClick={() => onOpen(e.reversedByEntryId as string)}
                      >
                        Lihat jurnal pembalik (menunggu atau diposting)
                      </button>
                    </dd>
                  </>
                )}
              </dl>

              <div className="table-wrap">
                <table className="table">
                  <thead>
                    <tr>
                      <th scope="col">Akun</th>
                      <th scope="col">Keterangan</th>
                      <th scope="col" className="num">
                        Debit
                      </th>
                      <th scope="col" className="num">
                        Kredit
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {e.lines.map((l) => (
                      <tr key={l.lineNo}>
                        <td>
                          <span className="mono">{l.accountCode}</span> {l.accountName}
                          {l.cashBankAccountId !== null && <Badge tone="neutral">kas/bank</Badge>}
                        </td>
                        <td className="small">{l.description ?? l.postingPurpose ?? ''}</td>
                        <td className="num">
                          {Number(l.debit) === 0 ? '' : formatRupiah(l.debit)}
                        </td>
                        <td className="num">
                          {Number(l.credit) === 0 ? '' : formatRupiah(l.credit)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              {pending === null && manual && (
                <div className="row">
                  {e.status === 'DRAFT' && isCreator && (
                    <>
                      <button type="button" className="btn" onClick={() => setEditing(true)}>
                        Ubah draf
                      </button>
                      <button
                        type="button"
                        className="btn btn-primary"
                        onClick={() => setPending('submit')}
                      >
                        Ajukan
                      </button>
                      <button
                        type="button"
                        className="btn btn-danger"
                        onClick={() => setPending('cancel')}
                      >
                        Batalkan draf
                      </button>
                    </>
                  )}
                  {e.status === 'PENDING_APPROVAL' && hasPermission(decidePerm) && (
                    <>
                      <button
                        type="button"
                        className="btn btn-primary"
                        onClick={() => setPending('approve')}
                      >
                        Setujui dan posting
                      </button>
                      <button
                        type="button"
                        className="btn btn-danger"
                        onClick={() => setPending('reject')}
                      >
                        Tolak
                      </button>
                    </>
                  )}
                  {canAskReverse && (
                    <button type="button" className="btn" onClick={() => setPending('reverse')}>
                      Ajukan reversal
                    </button>
                  )}
                </div>
              )}
              {e.status === 'PENDING_APPROVAL' && isSubmitter && pending === null && (
                <p className="small muted">
                  Anda pengaju jurnal ini. Keputusan oleh Anda hanya diterima bila tidak ada
                  pemegang izin lain (ditandai "diputus sendiri"). Untuk menarik pengajuan, minta
                  penolakan.
                </p>
              )}
              {manual && e.status === 'DRAFT' && !isCreator && (
                <p className="small muted">Draf hanya dapat diubah pembuatnya.</p>
              )}

              {pending === 'submit' && (
                <ConfirmBar
                  title="Ajukan jurnal?"
                  impact={[
                    'Jurnal harus seimbang; baris terkunci setelah diajukan.',
                    'Persetujuan oleh pemegang izin lain memposting jurnal ke periode berjalan.',
                  ]}
                  confirmLabel="Ajukan"
                  pendingLabel="Mengajukan…"
                  pending={submitM.pending}
                  error={submitM.error}
                  onConfirm={() => void act(submitM)}
                  onCancel={() => setPending(null)}
                />
              )}
              {pending === 'approve' && (
                <div className="stack-sm">
                  <FirstJournalWarning />
                  <ConfirmBar
                    title="Setujui dan posting?"
                    impact={[
                      'Jurnal diberi nomor dan diposting ke periode berjalan (tanpa backdating).',
                      'Jurnal yang diposting tidak dapat diubah; koreksi lewat reversal.',
                    ]}
                    confirmLabel="Setujui"
                    pendingLabel="Memposting…"
                    pending={approveM.pending}
                    error={approveM.error}
                    onConfirm={() => void act(approveM)}
                    onCancel={() => setPending(null)}
                  />
                </div>
              )}
              {pending === 'reject' && (
                <ReasonConfirm
                  idPrefix="jm-reject"
                  title="Tolak jurnal?"
                  impact={['Jurnal menjadi Ditolak dan tidak dapat diubah.']}
                  confirmLabel="Tolak"
                  pendingLabel="Menolak…"
                  pending={rejectM.pending}
                  error={rejectM.error}
                  onConfirm={(reason) => void act(rejectM, { reason })}
                  onCancel={() => setPending(null)}
                />
              )}
              {pending === 'cancel' && (
                <ReasonConfirm
                  idPrefix="jm-cancel"
                  title="Batalkan draf?"
                  impact={['Draf menjadi Dibatalkan dan tetap tercatat.']}
                  confirmLabel="Batalkan draf"
                  pendingLabel="Membatalkan…"
                  pending={cancelM.pending}
                  error={cancelM.error}
                  onConfirm={(reason) => void act(cancelM, { reason })}
                  onCancel={() => setPending(null)}
                />
              )}
              {pending === 'reverse' && (
                <div className="stack-sm">
                  <Field id="jm-reverse-description" label="Keterangan jurnal pembalik">
                    <input
                      id="jm-reverse-description"
                      className="input"
                      maxLength={500}
                      value={reverseText}
                      onChange={(ev) => setReverseText(ev.target.value)}
                    />
                  </Field>
                  <ConfirmBar
                    title="Ajukan reversal?"
                    impact={[
                      'Jurnal pembalik dengan baris persis terbalik dibuat dan menunggu persetujuan.',
                      'Harus disetujui pemegang izin reversal lain.',
                    ]}
                    confirmLabel="Ajukan reversal"
                    pendingLabel="Mengajukan…"
                    pending={reverseM.pending}
                    confirmDisabled={reverseText.trim() === ''}
                    error={reverseM.error}
                    onConfirm={() =>
                      void (async () => {
                        const done = await reverseM.run({
                          journalEntryId: e.id,
                          description: reverseText.trim(),
                        });
                        if (done !== null) {
                          setPending(null);
                          onOpen(done.id);
                        }
                      })()
                    }
                    onCancel={() => setPending(null)}
                  />
                </div>
              )}
            </>
          )}
        </AsyncBoundary>
      </div>
    </section>
  );
}
