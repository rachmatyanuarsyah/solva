/**
 * Isi dokumen saldo awal per jenis (SCR-025, kontrak R1a `14` §3.4): template, unggah CSV, ketik
 * kas/bank dan akun lain, daftar baris, dan ekspor.
 */
import { useEffect, useRef, useState } from 'react';
import type { ChangeEvent } from 'react';
import { ACCOUNTING_PROCEDURES } from '../lib/contracts-accounting.js';
import type { Account, CashBankAccount } from '../lib/contracts-accounting.js';
import {
  OPENING_LINE_TYPES,
  OPENING_PROCEDURES,
  OPENING_TYPES,
  isStaleOpening,
  onlyRowErrors,
  openingAmountCell,
  openingRowErrors,
  openingTemplate,
} from '../lib/contracts-opening.js';
import type {
  OpeningBalance,
  OpeningLineType,
  OpeningLines,
  OpeningPreview,
  OpeningRowError,
  OpeningWriteResult,
} from '../lib/contracts-opening.js';
import { isApiError } from '../lib/errors.js';
import { download } from '../lib/download.js';
import { formatQuantity, formatRupiah, newIdempotencyKey } from '../lib/format.js';
import { useSession } from '../lib/session.js';
import { uploadOpeningLines } from '../lib/uploads.js';
import { useMutationProcedure, useQueryProcedure } from '../lib/use-procedure.js';
import { ConfirmBar, FormError } from '../components/form.js';
import { AsyncBoundary, Banner } from '../components/states.js';
import { FocusPanel, useKeyPerInput } from './purchasing-common.js';

/** Dapat diketik di layar; jenis lain selalu lewat CSV. */
const TYPED: ReadonlySet<OpeningLineType> = new Set(['CASH_BANK', 'OTHER']);

type Panel = { readonly type: OpeningLineType; readonly kind: 'rows' | 'type' | 'clear' };

export function RowErrorTable({
  title,
  count,
  rows,
}: {
  readonly title: string;
  readonly count: number;
  readonly rows: readonly OpeningRowError[];
}): JSX.Element {
  return (
    <div className="stack-sm">
      <Banner tone="danger" title={title}>
        <p>
          {count} galat{count > rows.length ? `, ${String(rows.length)} pertama ditampilkan` : ''}.
        </p>
      </Banner>
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th scope="col">Jenis</th>
              <th scope="col">Baris</th>
              <th scope="col">Kolom</th>
              <th scope="col">Masalah</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((e, i) => (
              <tr key={`${e.lineType}-${String(e.row)}-${e.column ?? ''}-${String(i)}`}>
                <td className="small">{OPENING_TYPES[e.lineType].label}</td>
                <td>{e.row === 0 ? 'Berkas' : e.row}</td>
                <td className="mono small">{e.column ?? '—'}</td>
                <td>{e.message}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export function OpeningLinesCard({
  d,
  totals,
  loading,
  editable,
  locked,
  onTyping,
  onRefresh,
  onSaved,
  onStale,
}: {
  readonly d: OpeningBalance;
  /** `null` selama pratinjau belum ada; jenis yang berisi tidak boleh tampak kosong. */
  readonly totals: OpeningPreview['totals'] | null;
  readonly loading: boolean;
  readonly editable: boolean;
  /** Panel aksi dokumen sedang terbuka. */
  readonly locked: boolean;
  readonly onTyping: (open: boolean) => void;
  readonly onRefresh: () => void;
  readonly onSaved: (message: string) => void;
  readonly onStale: () => void;
}): JSX.Element {
  const { hasPermission } = useSession();
  const canExport = hasPermission('accounting.export.create');
  const [panel, setPanel] = useState<Panel | null>(null);
  /** Naik saat pengguna memuat ulang isian ketik: panel dipasang baru dengan versi terbaru. */
  const [round, setRound] = useState(0);
  const [upload, setUpload] = useState<{
    readonly type: OpeningLineType;
    readonly pending: boolean;
    readonly error: unknown;
  } | null>(null);
  const exporter = useMutationProcedure<
    { openingBalanceId: string; lineType: OpeningLineType },
    { filename: string; content: string }
  >(OPENING_PROCEDURES.export, { idempotent: false });
  useEffect(() => {
    if (!editable) {
      setPanel((p) => (p?.kind === 'rows' ? p : null));
      setUpload(null);
    }
  }, [editable]);
  // Galat unggahan versi lama tidak berlaku lagi setelah dokumen berganti versi.
  useEffect(() => {
    setUpload((x) => (x?.pending === true ? x : null));
  }, [d.updatedAt]);
  const typing = panel?.kind === 'type';
  const notify = useRef(onTyping);
  notify.current = onTyping;
  useEffect(() => {
    notify.current(typing);
    return () => notify.current(false);
  }, [typing]);
  /** Versi sebelum penyimpanan terakhir: menunggu daftar memuat versi barunya. */
  const [savedFrom, setSavedFrom] = useState<string | null>(null);
  const busy =
    upload?.pending === true || typing || locked || totals === null || savedFrom === d.updatedAt;
  /** Berkas, jenis, dan versi yang sama = niat yang sama: kunci dipakai ulang. */
  const intent = useRef({ signature: '', key: '' });

  const send = async (type: OpeningLineType, e: ChangeEvent<HTMLInputElement>): Promise<void> => {
    const input = e.target;
    const file = input.files?.[0];
    if (file === undefined) return;
    setPanel(null);
    setUpload({ type, pending: true, error: null });
    const signature = JSON.stringify([type, d.updatedAt, file.name, file.size, file.lastModified]);
    if (intent.current.signature !== signature)
      intent.current = { signature, key: newIdempotencyKey() };
    try {
      const r = await uploadOpeningLines(
        {
          openingBalanceId: d.openingBalanceId,
          lineType: type,
          expectedUpdatedAt: d.updatedAt,
        },
        file,
        intent.current.key,
      );
      setUpload(null);
      setSavedFrom(d.updatedAt);
      onSaved(`${OPENING_TYPES[type].label}: ${String(r.lineCount)} baris tersimpan.`);
    } catch (error) {
      setUpload({ type, pending: false, error });
      if (isStaleOpening(error)) onStale();
      // Mungkin tersimpan walau jawabannya hilang: tampilkan keadaan sebenarnya.
      else if (isApiError(error) && error.code === 'NETWORK_ERROR') onRefresh();
    } finally {
      // Berkas yang sama setelah diperbaiki dapat dipilih lagi.
      input.value = '';
    }
  };
  const exportCsv = async (type: OpeningLineType): Promise<void> => {
    const r = await exporter.run({ openingBalanceId: d.openingBalanceId, lineType: type });
    if (r !== null) download(r);
  };
  const saved = (message: string): void => {
    setPanel(null);
    setSavedFrom(d.updatedAt);
    onSaved(message);
  };
  return (
    <section className="card" aria-label="Isi saldo awal">
      <div className="card-head">
        <h2 className="card-title">Isi per jenis</h2>
      </div>
      <div className="card-body stack">
        {editable && (
          <p className="small">
            Isi jenis yang ada saja. Unggah CSV mengganti semua baris jenis itu; bila ada satu baris
            salah, tidak ada yang disimpan. Di CSV, tulis angka tanpa pemisah ribuan.
          </p>
        )}
        <FormError error={exporter.error} fields={[]} />
        {OPENING_LINE_TYPES.map((type) => {
          const spec = OPENING_TYPES[type];
          const total = totals?.find((t) => t.lineType === type);
          const lines = total?.lineCount ?? 0;
          const shown = panel?.type === type ? panel.kind : null;
          const failed = upload?.type === type ? upload.error : null;
          const errors = openingRowErrors(failed);
          const toggle = (kind: Panel['kind']): void => {
            setUpload(null);
            setPanel(shown === kind ? null : { type, kind });
          };
          if (!editable && totals !== null && lines === 0) return null;
          return (
            <section key={type} className="stack-sm" aria-label={spec.label}>
              <h3 className="card-title">{spec.label}</h3>
              <p className="small">
                {totals === null
                  ? loading
                    ? 'Memuat…'
                    : 'Gagal dimuat'
                  : lines === 0
                    ? 'Belum diisi'
                    : `${String(lines)} baris · ${[
                        ['debit', total?.debit ?? '0'],
                        ['kredit', total?.credit ?? '0'],
                      ]
                        .filter(([, v]) => /[1-9]/.test(v ?? ''))
                        .map(([k, v]) => `${k ?? ''} ${formatRupiah(v)}`)
                        .join(' · ')}`}
              </p>
              {editable && (
                <p className="hint">
                  {spec.hint} Maksimal {formatQuantity(String(spec.max))} baris.
                </p>
              )}
              <div className="row">
                {editable && (
                  <>
                    <label className="btn btn-sm" aria-disabled={busy}>
                      {upload?.type === type && upload.pending ? 'Mengunggah…' : 'Unggah CSV'}
                      <input
                        type="file"
                        className="sr-only"
                        accept=".csv,.txt,text/csv,text/plain"
                        aria-label={`Unggah CSV ${spec.label}`}
                        disabled={busy}
                        onChange={(e) => void send(type, e)}
                      />
                    </label>
                    <button
                      type="button"
                      className="btn btn-sm"
                      aria-label={`Unduh template ${spec.label}`}
                      onClick={() => download(openingTemplate(type))}
                    >
                      Unduh template
                    </button>
                    {TYPED.has(type) && (
                      <button
                        type="button"
                        className="btn btn-sm"
                        aria-label={`Ketik ${spec.label}`}
                        aria-expanded={shown === 'type'}
                        disabled={busy}
                        onClick={() => toggle('type')}
                      >
                        Ketik di sini
                      </button>
                    )}
                  </>
                )}
                {lines > 0 && (
                  <button
                    type="button"
                    className="btn btn-sm"
                    aria-label={`Lihat baris ${spec.label}`}
                    aria-expanded={shown === 'rows'}
                    disabled={typing}
                    onClick={() => toggle('rows')}
                  >
                    {shown === 'rows' ? 'Tutup baris' : 'Lihat baris'}
                  </button>
                )}
                {lines > 0 && canExport && (
                  <button
                    type="button"
                    className="btn btn-sm"
                    aria-label={`Ekspor ${spec.label}`}
                    disabled={exporter.pending}
                    onClick={() => void exportCsv(type)}
                  >
                    Ekspor CSV
                  </button>
                )}
                {editable && lines > 0 && (
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost"
                    aria-label={`Kosongkan ${spec.label}`}
                    disabled={busy}
                    onClick={() => toggle('clear')}
                  >
                    Kosongkan
                  </button>
                )}
              </div>
              {errors !== null ? (
                <RowErrorTable
                  title="Berkas belum disimpan"
                  count={errors.count}
                  rows={errors.rows}
                />
              ) : (
                <FormError error={failed} fields={[]} />
              )}
              {shown === 'rows' && (
                <LineRows
                  key={d.updatedAt}
                  openingBalanceId={d.openingBalanceId}
                  type={type}
                  max={spec.max}
                />
              )}
              {shown === 'type' && (
                <TypedLines
                  key={round}
                  onReset={() => setRound(round + 1)}
                  d={d}
                  type={type as 'CASH_BANK' | 'OTHER'}
                  onSaved={saved}
                  onStale={onStale}
                  onCancel={() => setPanel(null)}
                />
              )}
              {shown === 'clear' && (
                <ClearLines
                  d={d}
                  type={type}
                  lines={lines}
                  onSaved={saved}
                  onStale={onStale}
                  onCancel={() => setPanel(null)}
                />
              )}
            </section>
          );
        })}
      </div>
    </section>
  );
}

const PAGE = 100;

function LineRows({
  openingBalanceId,
  type,
  max,
}: {
  readonly openingBalanceId: string;
  readonly type: OpeningLineType;
  readonly max: number;
}): JSX.Element {
  const [stack, setStack] = useState<readonly number[]>([]);
  const cursor = stack[stack.length - 1];
  const q = useQueryProcedure<OpeningLines>(OPENING_PROCEDURES.lines, {
    openingBalanceId,
    lineType: type,
    limit: PAGE,
    ...(cursor === undefined ? {} : { cursor }),
  });
  const { columns, numeric } = OPENING_TYPES[type];
  const next = q.data?.nextCursor ?? null;
  return (
    <AsyncBoundary
      loading={q.loading && q.data === null}
      error={q.error}
      isEmpty={q.data?.items.length === 0}
      emptyTitle="Tidak ada baris"
      emptyText="Jenis ini belum diisi."
      onRetry={q.reload}
    >
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th scope="col">Baris</th>
              {columns.map(([key, label]) => (
                <th key={key} scope="col" className={numeric.includes(key) ? 'num' : ''}>
                  {label}
                </th>
              ))}
              {type === 'STOCK' && (
                <th scope="col" className="num">
                  Nilai
                </th>
              )}
            </tr>
          </thead>
          <tbody>
            {(q.data?.items ?? []).map((l) => (
              <tr key={l.row}>
                <td className="small muted">{l.row}</td>
                {columns.map(([key]) => (
                  <td key={key} className={numeric.includes(key) ? 'num' : 'small'}>
                    {numeric.includes(key) && l.cells[key] !== ''
                      ? formatQuantity(l.cells[key])
                      : (l.cells[key] ?? '')}
                  </td>
                ))}
                {type === 'STOCK' && <td className="num">{formatRupiah(l.amount)}</td>}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {max > PAGE && (stack.length > 0 || next !== null) && (
        <div className="row" style={{ justifyContent: 'flex-end' }}>
          <span className="small muted">Halaman {stack.length + 1}</span>
          <button
            type="button"
            className="btn btn-sm"
            disabled={stack.length === 0}
            onClick={() => setStack(stack.slice(0, -1))}
          >
            Sebelumnya
          </button>
          <button
            type="button"
            className="btn btn-sm"
            disabled={next === null}
            onClick={() => next !== null && setStack([...stack, next])}
          >
            Berikutnya
          </button>
        </div>
      )}
    </AsyncBoundary>
  );
}

interface LinesPanelProps {
  readonly d: OpeningBalance;
  readonly onSaved: (message: string) => void;
  readonly onStale: () => void;
  readonly onCancel: () => void;
}

function useSetLines(d: OpeningBalance, type: OpeningLineType, onStale: () => void) {
  const m = useMutationProcedure<Record<string, unknown>, OpeningWriteResult>(
    OPENING_PROCEDURES.setLines,
    { idempotent: true },
  );
  const keyFor = useKeyPerInput(m.resetKey);
  const latest = useRef(onStale);
  latest.current = onStale;
  useEffect(() => {
    if (isStaleOpening(m.error)) latest.current();
  }, [m.error]);
  const save = async (rows: readonly Readonly<Record<string, string>>[]): Promise<boolean> => {
    const input = {
      openingBalanceId: d.openingBalanceId,
      expectedUpdatedAt: d.updatedAt,
      lineType: type,
      rows,
    };
    keyFor(JSON.stringify(input));
    return (await m.run(input)) !== null;
  };
  return { m, save };
}

function ClearLines({
  d,
  type,
  lines,
  onSaved,
  onStale,
  onCancel,
}: LinesPanelProps & {
  readonly type: OpeningLineType;
  readonly lines: number;
}): JSX.Element {
  const { m, save } = useSetLines(d, type, onStale);
  const { label } = OPENING_TYPES[type];
  return (
    <FocusPanel label={`Kosongkan ${label}`}>
      <ConfirmBar
        title={`Kosongkan ${label.toLowerCase()}?`}
        impact={[
          `${String(lines)} baris dihapus dari draf ini.`,
          ...(type === 'CUSTOMER_DEPOSIT' ? ['Draf pesanannya sendiri tidak dihapus.'] : []),
        ]}
        confirmLabel="Kosongkan"
        pendingLabel="Mengosongkan…"
        pending={m.pending}
        error={m.error}
        tone="danger"
        onConfirm={() => void save([]).then((ok) => ok && onSaved(`${label} dikosongkan.`))}
        onCancel={onCancel}
      />
    </FocusPanel>
  );
}

interface TypedRow {
  readonly id: number;
  readonly code: string;
  /** Satu isian untuk kas/bank; debit dan kredit untuk akun lain. */
  readonly amounts: readonly string[];
}

/** Kas/bank dan akun lain diketik; angka gaya Indonesia, dikirim sebagai sel CSV. */
function TypedLines({
  d,
  type,
  onSaved,
  onStale,
  onCancel,
  onReset,
}: LinesPanelProps & {
  readonly type: 'CASH_BANK' | 'OTHER';
  readonly onReset: () => void;
}): JSX.Element {
  const spec = OPENING_TYPES[type];
  const [keyColumn, ...amountColumns] = spec.columns;
  const bank = type === 'CASH_BANK';
  const existing = useQueryProcedure<OpeningLines>(OPENING_PROCEDURES.lines, {
    openingBalanceId: d.openingBalanceId,
    lineType: type,
    limit: spec.max,
  });
  const banks = useQueryProcedure<CashBankAccount[]>(ACCOUNTING_PROCEDURES.cashBankList, {}, bank);
  const accounts = useQueryProcedure<Account[]>(ACCOUNTING_PROCEDURES.accountList, {}, !bank);
  const [rows, setRows] = useState<readonly TypedRow[] | null>(null);
  const nextId = useRef(1);
  /** Versi yang isinya dimuat; perubahan orang lain sesudahnya tidak boleh tertimpa. */
  const base = useRef(d.updatedAt);
  const outdated = d.updatedAt !== base.current;
  const { m, save } = useSetLines(d, type, onStale);
  const blank = (): TypedRow => ({
    id: nextId.current++,
    code: '',
    amounts: amountColumns.map(() => ''),
  });
  const loaded = existing.data;
  useEffect(() => {
    if (loaded === null || rows !== null) return;
    const filled = loaded.items.map((l) => ({
      id: nextId.current++,
      code: l.cells[keyColumn?.[0] ?? ''] ?? '',
      amounts: amountColumns.map(([c]) =>
        (l.cells[c] ?? '') === '' ? '' : formatQuantity(l.cells[c]),
      ),
    }));
    setRows(filled.length === 0 ? [blank()] : filled);
  }, [loaded, rows]);
  const options = bank
    ? (banks.data ?? [])
        .filter((b) => b.status === 'ACTIVE')
        .map((b) => [b.code, `${b.code} — ${b.name}`] as const)
    : (accounts.data ?? [])
        .filter(
          (a) =>
            !a.isHeader &&
            !a.isControl &&
            a.status === 'ACTIVE' &&
            ['ASSET', 'LIABILITY', 'EQUITY'].includes(a.accountType) &&
            !a.mappedPurposes.includes('OPENING_BALANCE_EQUITY') &&
            !a.mappedPurposes.includes('BANK'),
        )
        .map((a) => [a.code, `${a.code} — ${a.name}`] as const);
  const source = bank ? banks : accounts;
  const sent = useRef<readonly number[]>([]);
  const [showProblems, setShowProblems] = useState(false);
  /** Baris yang sama sekali kosong diabaikan. */
  const used = (rows ?? []).filter((r) => r.code !== '' || r.amounts.some((a) => a.trim() !== ''));
  const problemOf = (r: TypedRow): string | null => {
    if (!used.includes(r)) return null;
    if (r.code === '') return `Pilih ${(keyColumn?.[1] ?? '').toLowerCase()}`;
    if (used.some((x) => x.id !== r.id && x.code === r.code)) return 'Dipakai di baris lain';
    const typed = r.amounts.filter((a) => a.trim() !== '');
    if (typed.length !== 1) return bank ? 'Isi saldo' : 'Isi debit atau kredit, salah satu saja';
    return openingAmountCell(typed[0] ?? '', bank) === null
      ? 'Tulis angka seperti 1.500.000 atau 1.500.000,50'
      : null;
  };
  const set = (id: number, change: Partial<TypedRow>): void =>
    setRows((rows ?? []).map((r) => (r.id === id ? { ...r, ...change } : r)));
  const submit = async (): Promise<void> => {
    setShowProblems(true);
    if (used.length === 0 || outdated) return;
    const wrong = used.find((r) => problemOf(r) !== null);
    if (wrong !== undefined) {
      document.getElementById(`opening-${type}-${String(wrong.id)}`)?.focus();
      return;
    }
    sent.current = used.map((r) => r.id);
    const cells = used.map((r) => ({
      [keyColumn?.[0] ?? '']: r.code,
      ...Object.fromEntries(
        amountColumns.map(([c], i) => [
          c,
          (r.amounts[i] ?? '').trim() === ''
            ? ''
            : (openingAmountCell(r.amounts[i] ?? '', bank) ?? ''),
        ]),
      ),
    }));
    if (await save(cells)) onSaved(`${spec.label}: ${String(cells.length)} baris tersimpan.`);
  };
  const serverErrors = openingRowErrors(m.error)?.rows ?? [];
  // Nomor baris server = urutan baris saat dikirim, bukan urutan sekarang.
  const serverError = (r: TypedRow): readonly string[] =>
    serverErrors.filter((e) => sent.current[e.row - 1] === r.id).map((e) => e.message);
  return (
    <FocusPanel label={`Ketik ${spec.label}`}>
      <AsyncBoundary
        loading={rows === null && (existing.loading || existing.error === null)}
        error={existing.error ?? source.error}
        isEmpty={false}
        emptyTitle=""
        emptyText=""
        onRetry={() => {
          existing.reload();
          source.reload();
        }}
      >
        <div className="stack-sm">
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  {spec.columns.map(([key, label]) => (
                    <th key={key} scope="col">
                      {label}
                    </th>
                  ))}
                  <th scope="col">
                    <span className="sr-only">Aksi</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {(rows ?? []).map((r, i) => {
                  const local = showProblems ? problemOf(r) : null;
                  const messages = [...(local === null ? [] : [local]), ...serverError(r)];
                  const errorId = `opening-${type}-${String(r.id)}-error`;
                  const described =
                    messages.length === 0
                      ? {}
                      : { 'aria-describedby': errorId, 'aria-invalid': true };
                  return (
                    <tr key={r.id}>
                      <td>
                        <select
                          id={`opening-${type}-${String(r.id)}`}
                          className="select"
                          aria-label={`${keyColumn?.[1] ?? ''} baris ${String(i + 1)}`}
                          value={r.code}
                          {...described}
                          onChange={(e) => set(r.id, { code: e.target.value })}
                        >
                          <option value="">— pilih —</option>
                          {r.code !== '' && !options.some(([c]) => c === r.code) && (
                            <option value={r.code}>{r.code}</option>
                          )}
                          {options.map(([code, label]) => (
                            <option key={code} value={code}>
                              {label}
                            </option>
                          ))}
                        </select>
                        {messages.length > 0 && (
                          <div id={errorId} role="alert">
                            {messages.map((x) => (
                              <p className="field-error" key={x}>
                                {x}
                              </p>
                            ))}
                          </div>
                        )}
                      </td>
                      {amountColumns.map(([c, label], k) => (
                        <td key={c}>
                          <input
                            className="input"
                            inputMode={bank ? 'text' : 'decimal'}
                            aria-label={`${label} baris ${String(i + 1)}`}
                            value={r.amounts[k] ?? ''}
                            {...described}
                            onChange={(e) =>
                              set(r.id, {
                                amounts: r.amounts.map((a, j) => (j === k ? e.target.value : a)),
                              })
                            }
                          />
                        </td>
                      ))}
                      <td>
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          aria-label={`Hapus baris ${String(i + 1)}`}
                          onClick={() => setRows((rows ?? []).filter((x) => x.id !== r.id))}
                        >
                          Hapus
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {outdated && (
            <Banner tone="warning" title="Dokumen ini sudah diubah pengguna lain">
              <p>Ketikan Anda belum disimpan. Memuat isi terbaru menggantinya.</p>
              <button type="button" className="btn btn-sm" onClick={onReset}>
                Muat isi terbaru
              </button>
            </Banner>
          )}
          {onlyRowErrors(m.error) ? null : <FormError error={m.error} fields={[]} />}
          <div className="row">
            <button
              type="button"
              className="btn btn-sm"
              disabled={(rows?.length ?? 0) >= spec.max}
              onClick={() => setRows([...(rows ?? []), blank()])}
            >
              Tambah baris
            </button>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={m.pending || used.length === 0 || outdated}
              onClick={() => void submit()}
            >
              {m.pending ? 'Menyimpan…' : 'Simpan'}
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              disabled={m.pending}
              onClick={onCancel}
            >
              Batal
            </button>
          </div>
        </div>
      </AsyncBoundary>
    </FocusPanel>
  );
}
