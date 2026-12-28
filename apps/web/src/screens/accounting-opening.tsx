/**
 * Tab "Saldo awal" (SCR-025, kontrak R1a `14` §8; FR-121–FR-124).
 *
 * Satu dokumen: isi per jenis (CSV, atau diketik untuk kas/bank dan akun lain), pratinjau,
 * pengajuan, persetujuan orang lain, posting, lalu laporan dan pembalikan. Semua angka dan
 * pemeriksaan dari server.
 */
import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import {
  OPENING_BLOCKER_LABEL,
  OPENING_LINE_TYPES,
  OPENING_PROCEDURES,
  OPENING_STATUS_LABEL,
  isStaleOpening,
  makerPartLabel,
} from '../lib/contracts-opening.js';
import type {
  OpeningBalance,
  OpeningList,
  OpeningPreview,
  OpeningStatus,
  OpeningWriteResult,
} from '../lib/contracts-opening.js';
import { isApiError } from '../lib/errors.js';
import {
  formatDateTime,
  formatDocumentDate,
  formatMonth,
  formatQuantity,
  formatRupiah,
} from '../lib/format.js';
import { useSession } from '../lib/session.js';
import { useMutationProcedure, useQueryProcedure } from '../lib/use-procedure.js';
import type { QueryState } from '../lib/use-procedure.js';
import { ConfirmBar, Field, FormError, SubmitButton } from '../components/form.js';
import { AsyncBoundary, Badge, Banner } from '../components/states.js';
import { OpeningLinesCard, RowErrorTable } from './accounting-opening-lines.js';
import { ReasonConfirm } from './inventory-doc-parts.js';
import { FocusPanel, Notice, useKeyPerInput } from './purchasing-common.js';

const IMPORT = 'accounting.openingBalance.import';
const APPROVE = 'accounting.openingBalance.approve';
const POST = 'accounting.openingBalance.post';

const TONE: Readonly<Record<OpeningStatus, 'neutral' | 'info' | 'warning' | 'success' | 'danger'>> =
  {
    DRAFT: 'neutral',
    VALIDATED: 'warning',
    APPROVED: 'info',
    POSTED: 'success',
    REVERSED: 'danger',
    CANCELLED: 'neutral',
  };
const OPEN: ReadonlySet<OpeningStatus> = new Set(['DRAFT', 'VALIDATED', 'APPROVED']);

export function OpeningTab({
  timeZone,
  onOpenJournal,
}: {
  readonly timeZone: string;
  readonly onOpenJournal: (id: string) => void;
}): JSX.Element {
  const { hasPermission } = useSession();
  const list = useQueryProcedure<OpeningList>(OPENING_PROCEDURES.list, {});
  const [picked, setPicked] = useState<string | null>(null);
  const [notice, setNotice] = useState('');
  /** Ada isian ketik yang terbuka: aksi dokumen menunggu supaya ketikan tidak hilang. */
  const [typing, setTyping] = useState(false);
  // Muat ulang yang gagal tidak membuang kartu beserta ketikannya.
  const last = useRef<OpeningList | null>(null);
  if (list.data !== null) last.current = list.data;
  const data = last.current;
  const items = data?.items ?? [];
  const open = items.find((d) => OPEN.has(d.status));
  const current =
    items.find((d) => d.openingBalanceId === picked) ??
    open ??
    items.find((d) => d.status === 'POSTED') ??
    items[0];
  const posted = items.some((d) => d.status === 'POSTED');
  const changed = (message: string, id: string | null): void => {
    setNotice(message);
    if (id !== null) setPicked(id);
    list.reload();
  };
  return (
    <div className="stack">
      <Notice text={notice} />
      <AsyncBoundary
        loading={list.loading && data === null}
        error={data === null ? list.error : null}
        isEmpty={false}
        emptyTitle=""
        emptyText=""
        onRetry={list.reload}
      >
        {data !== null && (
          <>
            {list.error !== null && (
              <Banner tone="warning" title="Data terbaru gagal dimuat">
                <p>Yang tampil mungkin sudah berubah.</p>
                <button type="button" className="btn btn-sm" onClick={list.reload}>
                  Muat ulang
                </button>
              </Banner>
            )}
            {data.blocker !== null && !posted && (
              <Banner tone="warning" title="Saldo awal tidak dapat dimasukkan lagi">
                <p>
                  {OPENING_BLOCKER_LABEL[data.blocker]} Saldo yang belum tercatat dimasukkan lewat
                  jurnal manual; tanyakan akuntan Anda.
                </p>
              </Banner>
            )}
            {data.blocker === null && open === undefined && (
              <CreateCard
                list={data}
                canImport={hasPermission(IMPORT)}
                onCreated={(id) => changed('Draf saldo awal dibuat.', id)}
              />
            )}
            {items.length > 1 && (
              <DocumentList
                items={items}
                selected={current?.openingBalanceId ?? null}
                disabled={typing}
                timeZone={timeZone}
                onOpen={(id) => {
                  setNotice('');
                  setPicked(id);
                }}
              />
            )}
            {current !== undefined && (
              <DocumentCard
                key={current.openingBalanceId}
                d={current}
                list={data}
                timeZone={timeZone}
                typing={typing}
                onTyping={setTyping}
                onOpenJournal={onOpenJournal}
                onChanged={changed}
                onReload={list.reload}
              />
            )}
          </>
        )}
      </AsyncBoundary>
    </div>
  );
}

function CutOverField({
  id,
  list,
  value,
  error,
  onChange,
}: {
  readonly id: string;
  readonly list: OpeningList;
  readonly value: string;
  readonly error: unknown;
  readonly onChange: (value: string) => void;
}): JSX.Element {
  return (
    <Field
      id={id}
      name="cutOverDate"
      label="Tanggal cut-over"
      error={error}
      hint={
        'Hari terakhir di pembukuan lama. Semua saldo diisi menurut keadaan di akhir hari itu.' +
        (list.locked
          ? ` Tahun buku sudah terkunci, jadi tidak boleh sebelum ${formatMonth(list.firstPeriodStart)}.`
          : '')
      }
    >
      <input
        id={id}
        type="date"
        className="input"
        max={list.today}
        {...(list.locked ? { min: list.firstPeriodStart } : {})}
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
    </Field>
  );
}

function CreateCard({
  list,
  canImport,
  onCreated,
}: {
  readonly list: OpeningList;
  readonly canImport: boolean;
  readonly onCreated: (id: string) => void;
}): JSX.Element {
  const [date, setDate] = useState('');
  const m = useMutationProcedure<{ cutOverDate: string }, OpeningWriteResult>(
    OPENING_PROCEDURES.create,
    { idempotent: true },
  );
  const submit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    const r = await m.run({ cutOverDate: date });
    if (r !== null) onCreated(r.openingBalanceId);
  };
  return (
    <section className="card" aria-label="Mulai saldo awal">
      <div className="card-head">
        <h2 className="card-title">Mulai saldo awal</h2>
      </div>
      <form className="card-body stack" onSubmit={(e) => void submit(e)} noValidate>
        <p>
          Pindahkan stok, utang, pesanan yang sudah dibayar, kas/bank, dan akun lain dari pembukuan
          lama. Lakukan ini <strong>sebelum</strong> mencatat pembayaran, penerimaan barang, atau
          perubahan stok pertama di Solva.
        </p>
        {canImport ? (
          <>
            <CutOverField
              id="opening-cutOverDate"
              list={list}
              value={date}
              error={m.error}
              onChange={(v) => {
                m.resetKey();
                setDate(v);
              }}
            />
            <FormError error={m.error} fields={['cutOverDate']} />
            <div className="row">
              <SubmitButton
                pending={m.pending}
                disabled={date === ''}
                label="Buat draf"
                pendingLabel="Membuat…"
              />
            </div>
          </>
        ) : (
          <p className="small muted">Mengisi saldo awal butuh izin {IMPORT}.</p>
        )}
      </form>
    </section>
  );
}

function DocumentList({
  items,
  selected,
  disabled,
  timeZone,
  onOpen,
}: {
  readonly items: readonly OpeningBalance[];
  readonly selected: string | null;
  readonly disabled: boolean;
  readonly timeZone: string;
  readonly onOpen: (id: string) => void;
}): JSX.Element {
  return (
    <section className="card" aria-label="Dokumen saldo awal">
      <div className="card-head">
        <h2 className="card-title">Dokumen saldo awal</h2>
      </div>
      <div className="card-body table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th scope="col">Cut-over</th>
              <th scope="col">Status</th>
              <th scope="col">Dibuat</th>
              <th scope="col">
                <span className="sr-only">Aksi</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {items.map((d) => (
              <tr key={d.openingBalanceId} aria-selected={selected === d.openingBalanceId}>
                <td>{formatDocumentDate(d.cutOverDate)}</td>
                <td>
                  <Badge tone={TONE[d.status]}>{OPENING_STATUS_LABEL[d.status]}</Badge>
                </td>
                <td className="small">
                  {formatDateTime(d.createdAt, timeZone)}
                  {d.createdByName === null ? '' : ` oleh ${d.createdByName}`}
                </td>
                <td>
                  <button
                    type="button"
                    className="btn btn-sm"
                    aria-label={`Buka dokumen ${formatDateTime(d.createdAt, timeZone)}`}
                    disabled={disabled || selected === d.openingBalanceId}
                    onClick={() => onOpen(d.openingBalanceId)}
                  >
                    Buka
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

// ---------------------------------------------------------------------------
// Dokumen
// ---------------------------------------------------------------------------

type Action = 'date' | 'validate' | 'approve' | 'post' | 'reopen' | 'cancel' | 'reverse' | 'copy';

function DocumentCard({
  d,
  list,
  timeZone,
  typing,
  onTyping,
  onOpenJournal,
  onChanged,
  onReload,
}: {
  readonly d: OpeningBalance;
  readonly list: OpeningList;
  readonly timeZone: string;
  readonly typing: boolean;
  readonly onTyping: (open: boolean) => void;
  readonly onOpenJournal: (id: string) => void;
  readonly onChanged: (message: string, id: string | null) => void;
  readonly onReload: () => void;
}): JSX.Element {
  const { hasPermission } = useSession();
  const preview = useQueryProcedure<OpeningPreview>(OPENING_PROCEDURES.preview, {
    openingBalanceId: d.openingBalanceId,
  });
  const [action, setAction] = useState<Action | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  // Versi berganti (juga oleh orang lain): pratinjau dihitung ulang dan panel lama ditutup.
  const seen = useRef(d.updatedAt);
  const reloadPreview = preview.reload;
  useEffect(() => {
    if (seen.current === d.updatedAt) return;
    seen.current = d.updatedAt;
    setAction(null);
    reloadPreview();
  }, [d.updatedAt, reloadPreview]);
  const canImport = hasPermission(IMPORT);
  const canApprove = hasPermission(APPROVE);
  const isOpen = OPEN.has(d.status);
  const p = preview.data;
  // Panel yang terbuka memakai pratinjau terakhir: muat ulang yang gagal tidak membuang galat,
  // alasan ketikan, dan kunci idempotency-nya. Versi berganti menutup panel.
  const kept = useRef<OpeningPreview | null>(null);
  if (p !== null) kept.current = p;
  /** Pratinjau versi ini sudah tiba; tanpa itu dampak aksi tidak dapat disebut. */
  const fresh = p !== null && !preview.loading;
  const ready = fresh && p.blocker === null && p.problems.length === 0 && p.errorCount === 0;
  const done = (message: string, id: string | null = d.openingBalanceId): void => {
    setAction(null);
    onChanged(message, id);
    heading.current?.focus();
  };
  const buttons: readonly (readonly [Action, string, boolean, 'primary' | 'danger' | 'default'])[] =
    [
      ['validate', 'Ajukan', d.status === 'DRAFT' && canImport, 'primary'],
      ['approve', 'Setujui', d.status === 'VALIDATED' && canApprove, 'primary'],
      ['post', 'Posting saldo awal', d.status === 'APPROVED' && hasPermission(POST), 'primary'],
      ['date', 'Ubah tanggal cut-over', d.status === 'DRAFT' && canImport, 'default'],
      [
        'reopen',
        'Kembalikan ke draf',
        (d.status === 'VALIDATED' || d.status === 'APPROVED') && (canImport || canApprove),
        'default',
      ],
      ['cancel', 'Batalkan dokumen', isOpen && canImport, 'danger'],
      [
        'copy',
        'Salin ke draf baru',
        d.status === 'REVERSED' &&
          list.blocker === null &&
          !list.items.some((x) => OPEN.has(x.status)),
        'primary',
      ],
      ['reverse', 'Balikkan saldo awal', d.status === 'POSTED' && canApprove, 'danger'],
    ];
  const needsReady: ReadonlySet<Action> = new Set(['validate', 'post']);
  return (
    <>
      <section className="card" aria-label="Dokumen terpilih">
        <div className="card-head">
          <h2 className="card-title" ref={heading} tabIndex={-1}>
            Saldo awal per {formatDocumentDate(d.cutOverDate)}
          </h2>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => {
              onReload();
              preview.reload();
            }}
          >
            Muat ulang
          </button>
        </div>
        <div className="card-body stack">
          <Summary d={d} timeZone={timeZone} />
          <PreviewBlock d={d} preview={preview} isOpen={isOpen} onOpenJournal={onOpenJournal} />
          {typing && <p className="small muted">Simpan atau batalkan isian di bawah lebih dulu.</p>}
          {action === null ? (
            <div className="row">
              {buttons
                .filter(([, , shown]) => shown)
                .map(([key, label, , tone]) => (
                  <button
                    key={key}
                    type="button"
                    className={tone === 'default' ? 'btn' : `btn btn-${tone}`}
                    disabled={typing || (needsReady.has(key) ? !ready : key !== 'date' && !fresh)}
                    onClick={() => setAction(key)}
                  >
                    {label}
                  </button>
                ))}
            </div>
          ) : (
            <ActionPanel
              key={action}
              action={action}
              d={d}
              list={list}
              preview={kept.current}
              onDone={done}
              onStale={() => done('Dokumen ini sudah diubah. Data terbaru dimuat; periksa ulang.')}
              onRefused={preview.reload}
              onCancel={() => {
                setAction(null);
                heading.current?.focus();
              }}
            />
          )}
          {d.status === 'VALIDATED' && !canApprove && (
            <p className="small muted">Menunggu persetujuan pemegang izin {APPROVE}.</p>
          )}
          {d.status === 'APPROVED' && !hasPermission(POST) && (
            <p className="small muted">Menunggu posting oleh pemegang izin {POST}.</p>
          )}
        </div>
      </section>
      <OpeningLinesCard
        d={d}
        totals={p?.totals ?? null}
        loading={preview.loading}
        onTyping={onTyping}
        locked={action !== null}
        onRefresh={onReload}
        editable={d.status === 'DRAFT' && canImport}
        onSaved={(message) => onChanged(message, d.openingBalanceId)}
        onStale={() => done('Dokumen ini sudah diubah. Data terbaru dimuat; periksa ulang.')}
      />
    </>
  );
}

function Summary({
  d,
  timeZone,
}: {
  readonly d: OpeningBalance;
  readonly timeZone: string;
}): JSX.Element {
  const row = (label: string, at: string | null, name: string | null, extra = '') =>
    at === null ? null : (
      <>
        <dt>{label}</dt>
        <dd>
          {formatDateTime(at, timeZone)}
          {name === null ? '' : ` oleh ${name}`}
          {extra}
        </dd>
      </>
    );
  return (
    <>
      <div className="row">
        <Badge tone={TONE[d.status]}>{OPENING_STATUS_LABEL[d.status]}</Badge>
        {d.selfApproved && <Badge tone="warning">Disetujui pembuatnya sendiri</Badge>}
      </div>
      <dl className="kv">
        {row('Dibuat', d.createdAt, d.createdByName)}
        {row('Diajukan', d.validatedAt, d.validatedByName)}
        {row('Disetujui', d.approvedAt, d.approvedByName)}
        {row('Diposting', d.postedAt, d.postedByName)}
        {row('Dibalik', d.reversedAt, d.reversedByName, ` — ${d.reversalReason ?? ''}`)}
        {d.cancelReason !== null && (
          <>
            <dt>Alasan batal</dt>
            <dd>{d.cancelReason}</dd>
          </>
        )}
      </dl>
    </>
  );
}

/** Debit = kredit setelah Ekuitas Saldo Awal menutup selisihnya. */
function equityText(p: OpeningPreview): string {
  if (!/[1-9]/.test(p.equity))
    return 'Debit dan kredit sudah sama, tanpa selisih ke Ekuitas Saldo Awal.';
  return p.equity.startsWith('-')
    ? `Ekuitas Saldo Awal didebit ${formatRupiah(p.equity.slice(1))} untuk menyeimbangkan: kredit lebih besar daripada debit.`
    : `Ekuitas Saldo Awal dikredit ${formatRupiah(p.equity)} untuk menyeimbangkan.`;
}

const WARNING_TEXT: Readonly<
  Record<OpeningPreview['warnings'][number]['code'], (n: number) => string>
> = {
  MANUAL_JOURNALS: (n) =>
    `Sudah ada ${String(n)} jurnal manual. Pastikan saldonya tidak dimasukkan dua kali.`,
  UNLISTED_ORDERS: (n) =>
    `${String(n)} draf pesanan lama belum ada di dokumen ini dan tidak akan ikut diposting:`,
  ZERO_UNIT_COST: (n) =>
    `${String(n)} baris stok berharga pokok 0. Laba penjualannya akan tampak lebih besar.`,
};

function PreviewBlock({
  d,
  preview,
  isOpen,
  onOpenJournal,
}: {
  readonly d: OpeningBalance;
  readonly preview: QueryState<OpeningPreview>;
  readonly isOpen: boolean;
  readonly onOpenJournal: (id: string) => void;
}): JSX.Element {
  const p = preview.data;
  return (
    <AsyncBoundary
      loading={preview.loading && p === null}
      error={preview.error}
      isEmpty={false}
      emptyTitle=""
      emptyText=""
      onRetry={preview.reload}
    >
      {p !== null && (
        <div className="stack">
          {isOpen && p.blocker !== null && (
            <Banner tone="danger" title="Dokumen ini tidak dapat diposting lagi">
              <p>{OPENING_BLOCKER_LABEL[p.blocker]}</p>
            </Banner>
          )}
          {isOpen && p.problems.length > 0 && (
            <Banner tone="warning" title="Belum dapat diajukan">
              <ul>
                {p.problems.map((x) => (
                  <li key={x.code}>
                    {x.message}
                    {(x.shortages?.length ?? 0) > 1 && (
                      <span className="small">
                        {' '}
                        (
                        {x.shortages
                          ?.map((s) => `${s.skuCode} kurang ${formatQuantity(s.shortage)}`)
                          .join(', ')}
                        )
                      </span>
                    )}
                  </li>
                ))}
              </ul>
            </Banner>
          )}
          {isOpen && p.errorCount > 0 && (
            <RowErrorTable
              title="Ada baris yang belum benar"
              count={p.errorCount}
              rows={p.errors}
            />
          )}
          {isOpen && p.warnings.length > 0 && (
            <Banner tone="warning" title="Periksa sebelum melanjutkan">
              <ul>
                {p.warnings.map((w) => (
                  <li key={w.code}>
                    {WARNING_TEXT[w.code](w.count)}
                    {w.orderNumbers !== undefined && (
                      <span className="mono small"> {w.orderNumbers.join(', ')}</span>
                    )}
                  </li>
                ))}
              </ul>
            </Banner>
          )}
          <p>
            Total debit {formatRupiah(p.debit)} · kredit {formatRupiah(p.credit)}. {equityText(p)}
          </p>
          {d.status === 'POSTED' && (
            <p className="small">
              Diposting per {formatDocumentDate(d.cutOverDate)} dengan jurnal P-16. Lihat tab
              Laporan untuk neraca saldo.{' '}
              {d.journalEntryId !== null && (
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => onOpenJournal(d.journalEntryId ?? '')}
                >
                  Lihat jurnal
                </button>
              )}
            </p>
          )}
        </div>
      )}
    </AsyncBoundary>
  );
}

// ---------------------------------------------------------------------------
// Aksi
// ---------------------------------------------------------------------------

const PROCEDURE: Readonly<Record<Action, string>> = {
  date: OPENING_PROCEDURES.setCutOverDate,
  validate: OPENING_PROCEDURES.validate,
  approve: OPENING_PROCEDURES.approve,
  post: OPENING_PROCEDURES.post,
  reopen: OPENING_PROCEDURES.reopen,
  cancel: OPENING_PROCEDURES.cancel,
  reverse: OPENING_PROCEDURES.reverse,
  copy: OPENING_PROCEDURES.copyFromReversed,
};
const DONE: Readonly<Record<Action, string>> = {
  date: 'Tanggal cut-over diubah.',
  validate: 'Saldo awal diajukan.',
  approve: 'Saldo awal disetujui.',
  post: 'Saldo awal diposting.',
  reopen: 'Dokumen kembali menjadi draf.',
  cancel: 'Dokumen dibatalkan.',
  reverse: 'Saldo awal dibalik.',
  copy: 'Isi disalin ke draf baru.',
};

function ActionPanel({
  action,
  d,
  list,
  preview,
  onDone,
  onStale,
  onRefused,
  onCancel,
}: {
  readonly action: Action;
  readonly d: OpeningBalance;
  readonly list: OpeningList;
  readonly preview: OpeningPreview | null;
  readonly onDone: (message: string, id?: string | null) => void;
  readonly onStale: () => void;
  /** Ditolak karena isi atau transaksi baru: pratinjau dimuat ulang supaya sebabnya tampil. */
  readonly onRefused: () => void;
  readonly onCancel: () => void;
}): JSX.Element {
  const { hasPermission } = useSession();
  const [date, setDate] = useState(d.cutOverDate);
  const m = useMutationProcedure<Record<string, unknown>, OpeningWriteResult>(PROCEDURE[action], {
    idempotent: true,
  });
  const keyFor = useKeyPerInput(m.resetKey);
  const latest = useRef({ onStale, onRefused });
  latest.current = { onStale, onRefused };
  useEffect(() => {
    if (m.error === null) return;
    if (isStaleOpening(m.error)) latest.current.onStale();
    else latest.current.onRefused();
  }, [m.error]);
  const run = async (extra: Record<string, unknown> = {}): Promise<void> => {
    const input = {
      openingBalanceId: d.openingBalanceId,
      expectedUpdatedAt: d.updatedAt,
      ...extra,
    };
    keyFor(JSON.stringify(input));
    const r = await m.run(input);
    if (r !== null) onDone(DONE[action], r.openingBalanceId);
  };
  const day = formatDocumentDate(d.cutOverDate);
  const count = (type: string): number =>
    preview?.totals.find((t) => t.lineType === type)?.lineCount ?? 0;
  const orders = count('CUSTOMER_DEPOSIT');
  const contents = OPENING_LINE_TYPES.filter((t) => count(t) > 0).length;

  if (action === 'date') {
    return (
      <FocusPanel label="Ubah tanggal cut-over">
        <div className="stack-sm">
          <CutOverField
            id="opening-change-cutOverDate"
            list={list}
            value={date}
            error={m.error}
            onChange={setDate}
          />
          <FormError error={m.error} fields={['cutOverDate']} />
          <div className="row">
            <button
              type="button"
              className="btn btn-primary"
              disabled={m.pending || date === '' || date === d.cutOverDate}
              onClick={() => void run({ cutOverDate: date })}
            >
              {m.pending ? 'Menyimpan…' : 'Simpan tanggal'}
            </button>
            <button type="button" className="btn btn-ghost" onClick={onCancel}>
              Batal
            </button>
          </div>
        </div>
      </FocusPanel>
    );
  }
  if (action === 'cancel' || action === 'reverse') {
    const reverse = action === 'reverse';
    return (
      <FocusPanel label={reverse ? 'Balikkan saldo awal' : 'Batalkan dokumen'}>
        <ReasonConfirm
          idPrefix={`opening-${action}`}
          title={reverse ? 'Balikkan seluruh saldo awal?' : 'Batalkan dokumen ini?'}
          impact={
            reverse
              ? [
                  `Semua stok, utang, dan jurnal saldo awal dibalik per ${day}; saldonya menjadi 0.`,
                  ...(orders === 0
                    ? []
                    : [
                        `${String(orders)} pesanan lama dibatalkan tanpa refund dan tanpa email ke customer.`,
                      ]),
                  'Hanya dapat dilakukan selama belum ada pembayaran, pergerakan stok, atau transaksi lain sesudahnya.',
                  'Isinya dapat disalin ke draf baru untuk diperbaiki.',
                ]
              : [
                  'Dokumen tidak dapat dipakai lagi. Stok dan jurnal tidak berubah.',
                  ...(orders === 0 ? [] : ['Draf pesanan lama di dokumen ini dapat diubah lagi.']),
                ]
          }
          confirmLabel={reverse ? 'Balikkan saldo awal' : 'Batalkan dokumen'}
          pendingLabel={reverse ? 'Membalik…' : 'Membatalkan…'}
          pending={m.pending}
          error={m.error}
          onConfirm={(reason) => void run({ reason })}
          onCancel={onCancel}
        />
        {reverse && <ReservedList error={m.error} />}
      </FocusPanel>
    );
  }
  const copyBlocked = action === 'copy' && orders > 0 && !hasPermission('order.createManual');
  const copyNeedsImport = action === 'copy' && !hasPermission(IMPORT);
  const text: Readonly<
    Record<
      'validate' | 'approve' | 'post' | 'reopen' | 'copy',
      readonly [string, string, string, string[]]
    >
  > = {
    validate: [
      'Ajukan saldo awal?',
      'Ajukan',
      'Mengajukan…',
      [
        `${String(contents)} jenis saldo per ${day} terkunci dan menunggu persetujuan orang lain.`,
        ...(orders === 0 ? [] : [`${String(orders)} draf pesanan lama ikut terkunci.`]),
        'Stok dan jurnal belum berubah.',
      ],
    ],
    approve: [
      'Setujui saldo awal?',
      'Setujui',
      'Menyetujui…',
      [
        'Anda menyatakan isi dokumen sudah cocok dengan pembukuan lama.',
        'Pembuat, pengisi, dan pengaju dokumen tidak boleh menyetujui, kecuali ia satu-satunya pemegang izin.',
        'Stok dan jurnal baru berubah saat diposting.',
      ],
    ],
    post: [
      `Posting saldo awal per ${day}?`,
      'Posting saldo awal',
      'Memposting…',
      [
        ...(preview === null ? [] : [equityText(preview)]),
        ...(count('STOCK') === 0
          ? []
          : [`Stok bertambah dari ${String(count('STOCK'))} baris, siap dijual.`]),
        ...(count('AP_OPEN') === 0
          ? []
          : [`${String(count('AP_OPEN'))} utang supplier menunggu pembayaran.`]),
        ...(orders === 0
          ? []
          : [
              `${String(orders)} pesanan lama menjadi pesanan lunas yang siap dikirim, tanpa email ke customer.`,
            ]),
        'Hanya sekali per company. Pembalikan hanya mungkin sebelum ada transaksi lain.',
        `Awal pembukuan terkunci: saldo awal pengganti tidak boleh sebelum ${formatMonth(d.cutOverDate)}.`,
      ],
    ],
    reopen: [
      'Kembalikan ke draf?',
      'Kembalikan ke draf',
      'Mengembalikan…',
      [
        'Isi dapat diubah lagi. Pengajuan dan persetujuan yang sudah ada dihapus.',
        ...(orders === 0 ? [] : ['Draf pesanan lama dapat diubah lagi.']),
      ],
    ],
    copy: [
      'Salin ke draf baru?',
      'Salin ke draf baru',
      'Menyalin…',
      [
        `Semua baris disalin ke draf baru per ${day}.`,
        ...(orders === 0
          ? []
          : [`${String(orders)} pesanan lama disalin menjadi draf pesanan bernomor baru.`]),
      ],
    ],
  };
  const [title, confirm, pendingText, impact] = text[action];
  return (
    <FocusPanel label={title}>
      <div className="stack-sm">
        {(copyBlocked || copyNeedsImport) && (
          <Banner tone="warning" title="Anda tidak dapat menyalin dokumen ini">
            <p>
              {copyNeedsImport
                ? `Menyalin butuh izin ${IMPORT}.`
                : 'Dokumen ini berisi pesanan lama, jadi menyalinnya juga butuh izin order.createManual. Dari role bawaan, hanya Owner yang memegang keduanya.'}
            </p>
          </Banner>
        )}
        <Makers error={m.error} />
        <ConfirmBar
          title={title}
          impact={impact}
          confirmLabel={confirm}
          pendingLabel={pendingText}
          pending={m.pending}
          confirmDisabled={copyBlocked || copyNeedsImport}
          error={m.error}
          onConfirm={() => void run()}
          onCancel={onCancel}
        />
      </div>
    </FocusPanel>
  );
}

/** Siapa yang dihitung sebagai pembuat, supaya jelas siapa yang masih boleh menyetujui. */
function Makers({ error }: { readonly error: unknown }): JSX.Element | null {
  if (!isApiError(error) || error.details?.['reason'] !== 'MAKER_CHECKER') return null;
  const makers = error.details['makers'];
  if (!Array.isArray(makers)) return null;
  return (
    <Banner tone="info" title="Tidak boleh menyetujui dokumen ini">
      <ul>
        {(makers as readonly { name: string | null; parts: readonly string[] }[]).map((x, i) => (
          <li key={`${x.name ?? ''}-${String(i)}`}>
            {x.name ?? 'Pengguna'}:{' '}
            {x.parts.length === 0
              ? 'membuat atau mengajukan'
              : `mengisi ${x.parts.map(makerPartLabel).join(', ')}`}
          </li>
        ))}
      </ul>
    </Banner>
  );
}

/** Pesanan yang menahan stok awal, sehingga pembalikan ditolak. */
function ReservedList({ error }: { readonly error: unknown }): JSX.Element | null {
  if (!isApiError(error) || error.details?.['reason'] !== 'STOCK_RESERVED') return null;
  const items = error.details['reservations'];
  if (!Array.isArray(items)) return null;
  return (
    <Banner tone="info" title="Batalkan pesanan ini lebih dulu">
      <ul>
        {(items as readonly { skuCode: string; orderNumber: string }[]).map((x) => (
          <li key={`${x.skuCode}-${x.orderNumber}`}>
            <span className="mono">{x.orderNumber}</span> menahan {x.skuCode}
          </li>
        ))}
      </ul>
    </Banner>
  );
}
