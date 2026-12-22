/**
 * SCR-026 bagian S6a — kontrak R1a `07-kontrak-trpc-akuntansi.md` §5 (DEF-R1A-32).
 *
 * Tab:
 *  - "COA & mapping": pohon akun (badge kontrol/purpose), tambah akun detail, ganti nama,
 *    nonaktif; mapping purpose dengan status wajib, usulan ganti akun, antrean usulan
 *    (setujui/tolak/batal); kas/bank (rekening baru menunggu persetujuan mapping).
 *  - "Kebijakan posting": versi aktif/mendatang, status review akuntan, syarat sistem,
 *    form pengesahan Owner dengan checklist C.1 yang wajib dicentang semua.
 *  - "Jurnal": daftar + detail jurnal (baca).
 *
 * Semua aturan (maker-checker, SELF_APPROVED, akun bersaldo, syarat pengesahan) ditegakkan
 * server; layar menyembunyikan aksi yang pasti ditolak dan menampilkan pesan server.
 * Uang = string desimal; waktu di zona waktu company.
 */
import { useEffect, useMemo, useState } from 'react';
import type { FormEvent } from 'react';
import {
  ACCOUNTING_PROCEDURES,
  ACCOUNT_TYPE_LABEL,
  PURPOSE_LABEL,
  REQUIREMENT_LABEL,
  SIGNOFF_CHECKLIST,
} from '../lib/contracts-accounting.js';
import type {
  Account,
  ApprovalKind,
  CashBankAccount,
  JournalEntry,
  JournalSummary,
  Mapping,
  MappingChangeRequest,
  MappingList,
  PolicyApproval,
  PolicyStatus,
} from '../lib/contracts-accounting.js';
import { formatDateTime, formatDocumentDate, formatRupiah } from '../lib/format.js';
import { isApiError } from '../lib/errors.js';
import { INVENTORY_PROCEDURES } from '../lib/contracts-inventory.js';
import type { Warehouse } from '../lib/contracts-inventory.js';
import { useMutationProcedure, useQueryProcedure } from '../lib/use-procedure.js';
import { useSession } from '../lib/session.js';
import { useCompanyTimeZone } from '../lib/company.js';
import { AsyncBoundary, Badge, Banner } from '../components/states.js';
import { ConfirmBar, Field, FormError, SubmitButton } from '../components/form.js';
import { Pager, useCursorPager } from '../components/pager.js';

const MANAGE = 'accounting.mapping.manage';
const POLICY_APPROVE = 'postingPolicy.approve';

type Tab = 'coa' | 'policy' | 'journal';
const TABS: readonly { readonly key: Tab; readonly label: string }[] = [
  { key: 'coa', label: 'COA & mapping' },
  { key: 'policy', label: 'Kebijakan posting' },
  { key: 'journal', label: 'Jurnal' },
];

const purposeLabel = (p: string): string => PURPOSE_LABEL[p] ?? p;

export function AccountingScreen(): JSX.Element {
  const [tab, setTab] = useState<Tab>('coa');
  const timeZone = useCompanyTimeZone();
  return (
    <div className="stack">
      <div className="page-head">
        <div>
          <h1 className="page-title">Akuntansi</h1>
          <p className="page-subtitle">
            Bagan akun, mapping posting, pengesahan kebijakan, dan jurnal. Laporan disusun sistem
            dan bukan pengganti review akuntan (3.1.15.1).
          </p>
        </div>
      </div>
      <div className="row" role="tablist" aria-label="Bagian akuntansi">
        {TABS.map((t) => (
          <button
            key={t.key}
            type="button"
            role="tab"
            id={`accounting-tab-${t.key}`}
            aria-controls="accounting-tabpanel"
            aria-selected={tab === t.key}
            className={tab === t.key ? 'btn btn-primary btn-sm' : 'btn btn-sm'}
            onClick={() => setTab(t.key)}
          >
            {t.label}
          </button>
        ))}
      </div>
      <div role="tabpanel" id="accounting-tabpanel" aria-labelledby={`accounting-tab-${tab}`}>
        {timeZone === null ? (
          <Banner tone="warning" title="Zona waktu company tidak diketahui">
            <p>Pilih company aktif lebih dulu.</p>
          </Banner>
        ) : tab === 'coa' ? (
          <CoaTab />
        ) : tab === 'policy' ? (
          <PolicyTab timeZone={timeZone} />
        ) : (
          <JournalTab timeZone={timeZone} />
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// COA & mapping
// ---------------------------------------------------------------------------

function CoaTab(): JSX.Element {
  const { hasPermission } = useSession();
  const canManage = hasPermission(MANAGE);
  const [includeInactive, setIncludeInactive] = useState(false);
  const accounts = useQueryProcedure<Account[]>(ACCOUNTING_PROCEDURES.accountList, {
    includeInactive,
  });
  const mappings = useQueryProcedure<MappingList>(ACCOUNTING_PROCEDURES.mappingList, {});
  const cashBank = useQueryProcedure<CashBankAccount[]>(ACCOUNTING_PROCEDURES.cashBankList, {
    includeInactive: true,
  });
  // Nama gudang untuk override INVENTORY; hanya bila boleh membaca stok (selain itu tampil id).
  const warehouses = useQueryProcedure<Warehouse[]>(
    INVENTORY_PROCEDURES.warehouseList,
    { includeInactive: true },
    hasPermission('inventory.read'),
  );
  const warehouseNames = useMemo(() => {
    const map = new Map<string, string>();
    for (const w of warehouses.data ?? []) map.set(w.id, `${w.code} — ${w.name}`);
    return map;
  }, [warehouses.data]);
  const reloadAll = (): void => {
    accounts.reload();
    mappings.reload();
    cashBank.reload();
  };
  return (
    <div className="stack">
      <RequestsCard
        list={mappings.data}
        cashBank={cashBank.data ?? []}
        warehouseNames={warehouseNames}
        loading={mappings.loading && mappings.data === null}
        error={mappings.error}
        canManage={canManage}
        onChanged={reloadAll}
        onRetry={mappings.reload}
      />
      <MappingsCard
        list={mappings.data}
        warehouseNames={warehouseNames}
        accounts={accounts.data ?? []}
        loading={mappings.loading && mappings.data === null}
        error={mappings.error}
        canManage={canManage}
        onChanged={reloadAll}
        onRetry={mappings.reload}
      />
      <CashBankCard
        items={cashBank.data ?? []}
        accounts={accounts.data ?? []}
        list={mappings.data}
        loading={cashBank.loading && cashBank.data === null}
        error={cashBank.error}
        canManage={canManage}
        onChanged={reloadAll}
        onRetry={cashBank.reload}
      />
      <AccountsCard
        items={accounts.data ?? []}
        loading={accounts.loading && accounts.data === null}
        error={accounts.error}
        canManage={canManage}
        includeInactive={includeInactive}
        onIncludeInactive={setIncludeInactive}
        onChanged={reloadAll}
        onRetry={accounts.reload}
      />
    </div>
  );
}

function RequestsCard({
  list,
  cashBank,
  warehouseNames,
  loading,
  error,
  canManage,
  onChanged,
  onRetry,
}: {
  readonly list: MappingList | null;
  readonly cashBank: readonly CashBankAccount[];
  readonly warehouseNames: ReadonlyMap<string, string>;
  readonly loading: boolean;
  readonly error: unknown;
  readonly canManage: boolean;
  readonly onChanged: () => void;
  readonly onRetry: () => void;
}): JSX.Element | null {
  const { me } = useSession();
  const [action, setAction] = useState<{
    kind: 'approve' | 'reject' | 'cancel';
    target: MappingChangeRequest;
  } | null>(null);
  const [reason, setReason] = useState('');
  const approve = useMutationProcedure<Record<string, unknown>, Mapping>(
    ACCOUNTING_PROCEDURES.mappingApprove,
    { idempotent: true },
  );
  const reject = useMutationProcedure<Record<string, unknown>, MappingChangeRequest>(
    ACCOUNTING_PROCEDURES.mappingReject,
    { idempotent: true },
  );
  const cancel = useMutationProcedure<Record<string, unknown>, MappingChangeRequest>(
    ACCOUNTING_PROCEDURES.mappingCancel,
    { idempotent: true },
  );
  const items = list?.pendingRequests ?? [];
  // Tetap tampil selama ada aksi terbuka, supaya pesan error (mis. usulan sudah diputuskan
  // orang lain) tidak hilang bersama kartunya.
  if (!loading && error === null && items.length === 0 && action === null) return null;
  const targetOf = (r: MappingChangeRequest): string | null => {
    if (r.cashBankAccountId !== null) {
      const cb = cashBank.find((c) => c.id === r.cashBankAccountId);
      return cb === undefined
        ? `kas/bank ${r.cashBankAccountId.slice(0, 8)}`
        : `${cb.code} — ${cb.name}`;
    }
    if (r.warehouseId !== null) {
      return `gudang ${warehouseNames.get(r.warehouseId) ?? r.warehouseId.slice(0, 8)}`;
    }
    return null;
  };
  const open = (next: typeof action): void => {
    for (const m of [approve, reject, cancel]) {
      m.clearError();
      m.resetKey();
    }
    setReason('');
    setAction(next);
  };
  const current =
    action === null ? null : (items.find((r) => r.id === action.target.id) ?? action.target);
  const confirm = async (): Promise<void> => {
    if (action === null || current === null) return;
    const base = { requestId: current.id, expectedUpdatedAt: current.updatedAt };
    const done =
      action.kind === 'approve'
        ? await approve.run(base)
        : action.kind === 'reject'
          ? await reject.run({ ...base, reason: reason.trim() })
          : await cancel.run({ ...base, reason: reason.trim() });
    if (done !== null) {
      setAction(null);
      onChanged();
    }
  };
  const mutation =
    action?.kind === 'approve' ? approve : action?.kind === 'reject' ? reject : cancel;
  return (
    <section className="card">
      <div className="card-head">
        <h2 className="card-title">Usulan mapping menunggu persetujuan</h2>
      </div>
      <div className="card-body stack">
        <AsyncBoundary
          loading={loading}
          error={error}
          isEmpty={items.length === 0}
          emptyTitle="Tidak ada usulan"
          emptyText=""
          onRetry={onRetry}
        >
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th scope="col">Purpose</th>
                  <th scope="col">Akun usulan</th>
                  <th scope="col">Alasan</th>
                  <th scope="col">Pengusul</th>
                  {canManage && <th scope="col">Aksi</th>}
                </tr>
              </thead>
              <tbody>
                {items.map((r) => {
                  const mine = r.requestedBy === me?.user.id;
                  return (
                    <tr key={r.id}>
                      <td>
                        {purposeLabel(r.purpose)}{' '}
                        <span className="mono small muted">{r.purpose}</span>
                        {targetOf(r) !== null && <div className="small">{targetOf(r)}</div>}
                      </td>
                      <td className="mono">{r.accountCode}</td>
                      <td className="small">{r.reason}</td>
                      <td className="small">
                        {mine ? 'Anda' : <span className="mono">{r.requestedBy.slice(0, 8)}</span>}
                      </td>
                      {canManage && (
                        <td className="nowrap">
                          <button
                            type="button"
                            className="btn btn-sm"
                            aria-label={`Setujui usulan ${r.purpose}`}
                            onClick={() => open({ kind: 'approve', target: r })}
                          >
                            Setujui
                          </button>
                          <button
                            type="button"
                            className="btn btn-ghost btn-sm"
                            aria-label={`${mine ? 'Batalkan' : 'Tolak'} usulan ${r.purpose}`}
                            onClick={() => open({ kind: mine ? 'cancel' : 'reject', target: r })}
                          >
                            {mine ? 'Batalkan' : 'Tolak'}
                          </button>
                        </td>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </AsyncBoundary>
        {action !== null && current !== null && (
          <div className="stack-sm">
            {action.kind !== 'approve' && (
              <Field id="req-reason" name="reason" label="Alasan" error={mutation.error}>
                <input
                  id="req-reason"
                  className="input"
                  value={reason}
                  onChange={(e) => {
                    setReason(e.target.value);
                    mutation.resetKey();
                  }}
                />
              </Field>
            )}
            <ConfirmBar
              title={
                action.kind === 'approve'
                  ? `Setujui ${purposeLabel(current.purpose)}${targetOf(current) !== null ? ` (${targetOf(current) ?? ''})` : ''} → ${current.accountCode}?`
                  : action.kind === 'reject'
                    ? 'Tolak usulan?'
                    : 'Batalkan usulan Anda?'
              }
              impact={
                action.kind === 'approve'
                  ? [
                      'Setelah disetujui, posting berikutnya memakai akun baru; jurnal lama tidak berubah.',
                      current.requestedBy === me?.user.id
                        ? 'Anda pengusul: hanya diizinkan bila Anda satu-satunya pemegang izin (tercatat SELF_APPROVED).'
                        : 'Persetujuan tercatat atas nama Anda.',
                    ]
                  : ['Usulan ditutup; mapping aktif tidak berubah.']
              }
              confirmLabel={
                action.kind === 'approve'
                  ? 'Setujui'
                  : action.kind === 'reject'
                    ? 'Tolak'
                    : 'Batalkan usulan'
              }
              pendingLabel="Menyimpan…"
              pending={mutation.pending}
              confirmDisabled={action.kind !== 'approve' && reason.trim() === ''}
              error={mutation.error}
              tone={action.kind === 'approve' ? 'primary' : 'danger'}
              onConfirm={() => void confirm()}
              onCancel={() => open(null)}
            />
          </div>
        )}
      </div>
    </section>
  );
}

function MappingsCard({
  list,
  warehouseNames,
  accounts,
  loading,
  error,
  canManage,
  onChanged,
  onRetry,
}: {
  readonly list: MappingList | null;
  readonly warehouseNames: ReadonlyMap<string, string>;
  readonly accounts: readonly Account[];
  readonly loading: boolean;
  readonly error: unknown;
  readonly canManage: boolean;
  readonly onChanged: () => void;
  readonly onRetry: () => void;
}): JSX.Element {
  const [editing, setEditing] = useState<Mapping | null>(null);
  const rows = (list?.mappings ?? []).filter((m) => m.purpose !== 'BANK' && m.validTo === null);
  const pending = new Set(
    (list?.pendingRequests ?? []).map((r) => `${r.purpose}|${r.warehouseId ?? ''}`),
  );
  return (
    <section className="card">
      <div className="card-head">
        <h2 className="card-title">Mapping akun per purpose</h2>
      </div>
      <div className="card-body stack">
        <AsyncBoundary
          loading={loading}
          error={error}
          isEmpty={rows.length === 0}
          emptyTitle="Belum ada mapping"
          emptyText="Mapping dibuat otomatis saat company disiapkan."
          onRetry={onRetry}
        >
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th scope="col">Purpose</th>
                  <th scope="col">Akun</th>
                  <th scope="col">Versi</th>
                  <th scope="col">Sifat</th>
                  {canManage && <th scope="col">Aksi</th>}
                </tr>
              </thead>
              <tbody>
                {rows.map((m) => (
                  <tr key={m.id}>
                    <td>
                      {purposeLabel(m.purpose)}{' '}
                      <span className="mono small muted">{m.purpose}</span>
                      {m.warehouseId !== null && (
                        <Badge tone="neutral">
                          override gudang{' '}
                          {warehouseNames.get(m.warehouseId) ?? m.warehouseId.slice(0, 8)}
                        </Badge>
                      )}
                    </td>
                    <td>
                      <span className="mono">{m.accountCode}</span> {m.accountName}
                    </td>
                    <td className="num">{m.version}</td>
                    <td className="small">
                      {m.requiredR1a && <Badge tone="neutral">wajib</Badge>}
                      {m.isControl && <Badge tone="warning">akun kontrol</Badge>}
                    </td>
                    {canManage && (
                      <td>
                        {pending.has(`${m.purpose}|${m.warehouseId ?? ''}`) ? (
                          <span className="small muted">Menunggu persetujuan</span>
                        ) : (
                          <button
                            type="button"
                            className="btn btn-sm"
                            aria-label={`Usulkan akun lain untuk ${m.purpose}`}
                            onClick={() => setEditing(m)}
                          >
                            Usulkan ganti
                          </button>
                        )}
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </AsyncBoundary>
        {editing !== null && (
          <ProposeForm
            key={editing.id}
            target={{
              purpose: editing.purpose,
              warehouseId: editing.warehouseId,
              cashBankAccountId: null,
              accountId: editing.accountId,
              title: purposeLabel(editing.purpose),
            }}
            accounts={accounts}
            onDone={() => {
              setEditing(null);
              onChanged();
            }}
            onCancel={() => setEditing(null)}
          />
        )}
      </div>
    </section>
  );
}

interface ProposeTarget {
  readonly purpose: string;
  readonly warehouseId: string | null;
  readonly cashBankAccountId: string | null;
  /** Akun yang sekarang dipetakan; null bila belum ada (kas/bank tanpa mapping). */
  readonly accountId: string | null;
  readonly title: string;
}

function ProposeForm({
  target,
  accounts,
  onDone,
  onCancel,
}: {
  readonly target: ProposeTarget;
  readonly accounts: readonly Account[];
  readonly onDone: () => void;
  readonly onCancel: () => void;
}): JSX.Element {
  const propose = useMutationProcedure<Record<string, unknown>, MappingChangeRequest>(
    ACCOUNTING_PROCEDURES.mappingPropose,
    { idempotent: true },
  );
  const current = accounts.find((a) => a.id === target.accountId);
  const isBank = target.purpose === 'BANK';
  // Saringan hanya kenyamanan; server tetap memeriksa target mapping (checkMappingTarget).
  const candidates = accounts.filter(
    (a) =>
      !a.isHeader &&
      a.status === 'ACTIVE' &&
      a.id !== target.accountId &&
      (isBank
        ? a.accountType === 'ASSET' && !a.isContra && a.mappedPurposes.length === 0
        : current !== undefined &&
          a.accountType === current.accountType &&
          a.isContra === current.isContra),
  );
  const [accountId, setAccountId] = useState('');
  const [reason, setReason] = useState('');
  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    const done = await propose.run({
      purpose: target.purpose,
      accountId,
      ...(target.warehouseId !== null ? { warehouseId: target.warehouseId } : {}),
      ...(target.cashBankAccountId !== null ? { cashBankAccountId: target.cashBankAccountId } : {}),
      reason: reason.trim(),
    });
    if (done !== null) onDone();
  };
  return (
    <form className="stack-sm" onSubmit={(e) => void submit(e)} noValidate>
      <h3 className="card-title">Usulkan akun untuk {target.title}</h3>
      <div className="grid-2">
        <Field id="map-account" name="accountId" label="Akun baru" error={propose.error}>
          <select
            id="map-account"
            className="input"
            value={accountId}
            onChange={(e) => {
              setAccountId(e.target.value);
              propose.resetKey();
            }}
          >
            <option value="">Pilih akun…</option>
            {candidates.map((a) => (
              <option key={a.id} value={a.id}>
                {a.code} — {a.name}
              </option>
            ))}
          </select>
        </Field>
        <Field id="map-reason" name="reason" label="Alasan" error={propose.error}>
          <input
            id="map-reason"
            className="input"
            value={reason}
            onChange={(e) => {
              setReason(e.target.value);
              propose.resetKey();
            }}
          />
        </Field>
      </div>
      <p className="small muted">
        Setelah disetujui pengguna lain, posting berikutnya memakai akun baru; jurnal lama tidak
        berubah.
      </p>
      <FormError error={propose.error} fields={['accountId', 'reason']} />
      <div className="row">
        <SubmitButton
          pending={propose.pending}
          disabled={accountId === '' || reason.trim() === ''}
          label="Kirim usulan"
          pendingLabel="Mengirim…"
        />
        <button
          type="button"
          className="btn btn-ghost"
          onClick={onCancel}
          disabled={propose.pending}
        >
          Batal
        </button>
      </div>
    </form>
  );
}

function CashBankCard({
  items,
  accounts,
  list,
  loading,
  error,
  canManage,
  onChanged,
  onRetry,
}: {
  readonly items: readonly CashBankAccount[];
  readonly accounts: readonly Account[];
  readonly list: MappingList | null;
  readonly loading: boolean;
  readonly error: unknown;
  readonly canManage: boolean;
  readonly onChanged: () => void;
  readonly onRetry: () => void;
}): JSX.Element {
  const [adding, setAdding] = useState(false);
  const [mode, setMode] = useState<{
    readonly kind: 'propose' | 'edit';
    readonly target: CashBankAccount;
  } | null>(null);
  // Usulan BANK yang menunggu bisa ada walau pendingRequestId belum dimuat ulang.
  const pendingFor = (c: CashBankAccount): boolean =>
    c.pendingRequestId !== null ||
    (list?.pendingRequests ?? []).some((r) => r.cashBankAccountId === c.id);
  const editing =
    mode === null ? null : (items.find((c) => c.id === mode.target.id) ?? mode.target);
  const done = (): void => {
    setMode(null);
    onChanged();
  };
  return (
    <section className="card">
      <div className="card-head">
        <h2 className="card-title">Kas & bank</h2>
        {canManage && !adding && (
          <button type="button" className="btn btn-sm" onClick={() => setAdding(true)}>
            Tambah kas/bank
          </button>
        )}
      </div>
      <div className="card-body stack">
        <AsyncBoundary
          loading={loading}
          error={error}
          isEmpty={items.length === 0}
          emptyTitle="Belum ada kas/bank"
          emptyText="KAS dan BANK-1 dibuat otomatis saat company disiapkan."
          onRetry={onRetry}
        >
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th scope="col">Kode</th>
                  <th scope="col">Nama</th>
                  <th scope="col">Rekening</th>
                  <th scope="col">Akun GL</th>
                  <th scope="col">Status</th>
                  {canManage && <th scope="col">Aksi</th>}
                </tr>
              </thead>
              <tbody>
                {items.map((c) => (
                  <tr key={c.id}>
                    <td className="mono">{c.code}</td>
                    <td>
                      {c.name}{' '}
                      <span className="small muted">{c.kind === 'CASH' ? 'Kas' : 'Bank'}</span>
                    </td>
                    <td className="small">
                      {c.bankName ?? ''}{' '}
                      {c.accountNumber ? <span className="mono">{c.accountNumber}</span> : ''}
                    </td>
                    <td>
                      {c.accountCode !== null ? (
                        <span className="mono">{c.accountCode}</span>
                      ) : c.pendingRequestId !== null ? (
                        <Badge tone="warning">menunggu persetujuan mapping</Badge>
                      ) : (
                        <Badge tone="danger">belum terpetakan</Badge>
                      )}
                    </td>
                    <td>
                      <Badge tone={c.status === 'ACTIVE' ? 'success' : 'neutral'}>
                        {c.status === 'ACTIVE' ? 'Aktif' : 'Nonaktif'}
                      </Badge>
                    </td>
                    {canManage && (
                      <td className="nowrap">
                        {pendingFor(c) ? (
                          <span className="small muted">Usulan menunggu</span>
                        ) : c.status !== 'ACTIVE' ? null : (
                          <button
                            type="button"
                            className="btn btn-sm"
                            aria-label={`Usulkan akun GL untuk ${c.code}`}
                            onClick={() => setMode({ kind: 'propose', target: c })}
                          >
                            {c.accountCode === null ? 'Usulkan akun' : 'Usulkan ganti'}
                          </button>
                        )}
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          aria-label={`Ubah ${c.code}`}
                          onClick={() => setMode({ kind: 'edit', target: c })}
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
        {editing !== null && mode?.kind === 'propose' && (
          <ProposeForm
            key={`propose:${editing.id}`}
            target={{
              purpose: 'BANK',
              warehouseId: null,
              cashBankAccountId: editing.id,
              accountId: editing.accountId,
              title: `${editing.code} — ${editing.name}`,
            }}
            accounts={accounts}
            onDone={done}
            onCancel={() => setMode(null)}
          />
        )}
        {editing !== null && mode?.kind === 'edit' && (
          <CashBankEdit
            key={`edit:${editing.id}`}
            item={editing}
            onDone={done}
            onCancel={() => setMode(null)}
          />
        )}
        {adding && (
          <CashBankForm
            accounts={accounts}
            onDone={() => {
              setAdding(false);
              onChanged();
            }}
            onCancel={() => setAdding(false)}
          />
        )}
      </div>
    </section>
  );
}

function CashBankEdit({
  item,
  onDone,
  onCancel,
}: {
  readonly item: CashBankAccount;
  readonly onDone: () => void;
  readonly onCancel: () => void;
}): JSX.Element {
  const update = useMutationProcedure<Record<string, unknown>, CashBankAccount>(
    ACCOUNTING_PROCEDURES.cashBankUpdate,
    { idempotent: true },
  );
  const [name, setName] = useState(item.name);
  const [bankName, setBankName] = useState(item.bankName ?? '');
  const [accountNumber, setAccountNumber] = useState(item.accountNumber ?? '');
  const [status, setStatus] = useState(item.status);
  const [confirming, setConfirming] = useState(false);
  const deactivating = item.status === 'ACTIVE' && status === 'INACTIVE';
  const touch = (): void => {
    update.resetKey();
    setConfirming(false);
  };
  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (deactivating && !confirming) {
      setConfirming(true);
      return;
    }
    await save();
  };
  const save = async (): Promise<void> => {
    const done = await update.run({
      cashBankAccountId: item.id,
      name: name.trim(),
      ...(item.kind === 'BANK'
        ? { bankName: bankName.trim() || null, accountNumber: accountNumber.trim() || null }
        : {}),
      status,
      expectedUpdatedAt: item.updatedAt,
    });
    if (done !== null) onDone();
  };
  return (
    <form className="stack-sm" onSubmit={(e) => void submit(e)} noValidate>
      <h3 className="card-title">Ubah {item.code}</h3>
      <div className="grid-2">
        <Field id="cbe-name" name="name" label="Nama" error={update.error}>
          <input
            id="cbe-name"
            className="input"
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              touch();
            }}
          />
        </Field>
        <Field id="cbe-status" name="status" label="Status" error={update.error}>
          <select
            id="cbe-status"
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
        {item.kind === 'BANK' && (
          <>
            <Field id="cbe-bank" name="bankName" label="Nama bank" error={update.error}>
              <input
                id="cbe-bank"
                className="input"
                value={bankName}
                onChange={(e) => {
                  setBankName(e.target.value);
                  touch();
                }}
              />
            </Field>
            <Field id="cbe-number" name="accountNumber" label="Nomor rekening" error={update.error}>
              <input
                id="cbe-number"
                className="input mono"
                value={accountNumber}
                onChange={(e) => {
                  setAccountNumber(e.target.value);
                  touch();
                }}
              />
            </Field>
          </>
        )}
      </div>
      <p className="small muted">
        Nama akun GL tidak ikut berubah; ganti di Bagan akun bila perlu (syarat pengesahan C.1).
      </p>
      <FormError
        error={update.error}
        fields={['name', 'bankName', 'accountNumber', 'status', 'expectedUpdatedAt']}
      />
      {confirming && (
        <ConfirmBar
          title={`Nonaktifkan ${item.code}?`}
          impact={[
            'Kas/bank nonaktif tidak dapat dipilih untuk pembayaran dan posting baru; jurnal lama tidak berubah.',
            'Bila ini satu-satunya kas/bank aktif yang terpetakan, pengesahan kebijakan bisa tertahan (mapping BANK belum lengkap).',
          ]}
          confirmLabel="Nonaktifkan"
          pendingLabel="Menyimpan…"
          pending={update.pending}
          error={update.error}
          tone="danger"
          onConfirm={() => void save()}
          onCancel={() => setConfirming(false)}
        />
      )}
      <div className="row">
        <SubmitButton
          pending={update.pending}
          disabled={name.trim() === ''}
          label="Simpan"
          pendingLabel="Menyimpan…"
        />
        <button
          type="button"
          className="btn btn-ghost"
          onClick={onCancel}
          disabled={update.pending}
        >
          Batal
        </button>
      </div>
    </form>
  );
}

function CashBankForm({
  accounts,
  onDone,
  onCancel,
}: {
  readonly accounts: readonly Account[];
  readonly onDone: () => void;
  readonly onCancel: () => void;
}): JSX.Element {
  const create = useMutationProcedure<Record<string, unknown>, CashBankAccount>(
    ACCOUNTING_PROCEDURES.cashBankCreate,
    { idempotent: true },
  );
  const [code, setCode] = useState('');
  const [kind, setKind] = useState<'CASH' | 'BANK'>('BANK');
  const [name, setName] = useState('');
  const [bankName, setBankName] = useState('');
  const [accountNumber, setAccountNumber] = useState('');
  const [accountId, setAccountId] = useState('');
  const [reason, setReason] = useState('');
  const candidates = accounts.filter(
    (a) =>
      !a.isHeader &&
      a.status === 'ACTIVE' &&
      a.accountType === 'ASSET' &&
      !a.isContra &&
      a.mappedPurposes.length === 0,
  );
  const touch = (): void => create.resetKey();
  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    const done = await create.run({
      code: code.trim().toUpperCase(),
      kind,
      name: name.trim(),
      ...(kind === 'BANK'
        ? { bankName: bankName.trim() || null, accountNumber: accountNumber.trim() || null }
        : {}),
      accountId,
      reason: reason.trim(),
    });
    if (done !== null) onDone();
  };
  return (
    <form className="stack-sm" onSubmit={(e) => void submit(e)} noValidate>
      <h3 className="card-title">Tambah kas/bank</h3>
      <div className="grid-2">
        <Field id="cb-code" name="code" label="Kode" error={create.error} hint="mis. BANK-2">
          <input
            id="cb-code"
            className="input mono"
            value={code}
            onChange={(e) => {
              setCode(e.target.value);
              touch();
            }}
          />
        </Field>
        <Field id="cb-kind" name="kind" label="Jenis" error={create.error}>
          <select
            id="cb-kind"
            className="input"
            value={kind}
            onChange={(e) => {
              setKind(e.target.value === 'CASH' ? 'CASH' : 'BANK');
              touch();
            }}
          >
            <option value="BANK">Bank</option>
            <option value="CASH">Kas</option>
          </select>
        </Field>
        <Field id="cb-name" name="name" label="Nama" error={create.error}>
          <input
            id="cb-name"
            className="input"
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              touch();
            }}
          />
        </Field>
        {kind === 'BANK' && (
          <>
            <Field id="cb-bank" name="bankName" label="Nama bank" error={create.error}>
              <input
                id="cb-bank"
                className="input"
                value={bankName}
                onChange={(e) => {
                  setBankName(e.target.value);
                  touch();
                }}
              />
            </Field>
            <Field id="cb-number" name="accountNumber" label="Nomor rekening" error={create.error}>
              <input
                id="cb-number"
                className="input mono"
                value={accountNumber}
                onChange={(e) => {
                  setAccountNumber(e.target.value);
                  touch();
                }}
              />
            </Field>
          </>
        )}
        <Field
          id="cb-account"
          name="accountId"
          label="Akun GL (aset, belum dipakai)"
          error={create.error}
        >
          <select
            id="cb-account"
            className="input"
            value={accountId}
            onChange={(e) => {
              setAccountId(e.target.value);
              touch();
            }}
          >
            <option value="">Pilih akun…</option>
            {candidates.map((a) => (
              <option key={a.id} value={a.id}>
                {a.code} — {a.name}
              </option>
            ))}
          </select>
        </Field>
        <Field id="cb-reason" name="reason" label="Alasan" error={create.error}>
          <input
            id="cb-reason"
            className="input"
            value={reason}
            onChange={(e) => {
              setReason(e.target.value);
              touch();
            }}
          />
        </Field>
      </div>
      <p className="small muted">
        Kas/bank baru baru dapat dipakai setelah usulan mapping disetujui. Selama menunggu,
        pengesahan kebijakan posting tertahan.
      </p>
      <FormError
        error={create.error}
        fields={['code', 'kind', 'name', 'bankName', 'accountNumber', 'accountId', 'reason']}
      />
      <div className="row">
        <SubmitButton
          pending={create.pending}
          disabled={
            code.trim() === '' || name.trim() === '' || accountId === '' || reason.trim() === ''
          }
          label="Tambah"
          pendingLabel="Menyimpan…"
        />
        <button
          type="button"
          className="btn btn-ghost"
          onClick={onCancel}
          disabled={create.pending}
        >
          Batal
        </button>
      </div>
    </form>
  );
}

function AccountsCard({
  items,
  loading,
  error,
  canManage,
  includeInactive,
  onIncludeInactive,
  onChanged,
  onRetry,
}: {
  readonly items: readonly Account[];
  readonly loading: boolean;
  readonly error: unknown;
  readonly canManage: boolean;
  readonly includeInactive: boolean;
  readonly onIncludeInactive: (v: boolean) => void;
  readonly onChanged: () => void;
  readonly onRetry: () => void;
}): JSX.Element {
  const [selected, setSelected] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const selectedAccount = items.find((a) => a.id === selected) ?? null;
  return (
    <section className="card">
      <div className="card-head">
        <h2 className="card-title">Bagan akun (COA)</h2>
        <div className="filter-bar">
          <label className="row small">
            <input
              type="checkbox"
              checked={includeInactive}
              onChange={(e) => onIncludeInactive(e.target.checked)}
            />
            Tampilkan yang nonaktif
          </label>
          {canManage && !adding && (
            <button type="button" className="btn btn-sm" onClick={() => setAdding(true)}>
              Tambah akun
            </button>
          )}
        </div>
      </div>
      <div className="card-body stack">
        {adding && (
          <AccountForm
            headers={items.filter((a) => a.isHeader && a.status === 'ACTIVE')}
            onDone={() => {
              setAdding(false);
              onChanged();
            }}
            onCancel={() => setAdding(false)}
          />
        )}
        <AsyncBoundary
          loading={loading}
          error={error}
          isEmpty={items.length === 0}
          emptyTitle="COA belum tersedia"
          emptyText="COA dibuat otomatis dari template saat company disiapkan."
          onRetry={onRetry}
        >
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th scope="col">Kode</th>
                  <th scope="col">Nama</th>
                  <th scope="col">Tipe</th>
                  <th scope="col">Saldo normal</th>
                  <th scope="col">Keterangan</th>
                </tr>
              </thead>
              <tbody>
                {items.map((a) => (
                  <tr key={a.id}>
                    <td className="mono">
                      {a.isHeader ? (
                        <strong>{a.code}</strong>
                      ) : !canManage ? (
                        a.code
                      ) : (
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          onClick={() => setSelected(selected === a.id ? null : a.id)}
                          aria-expanded={selected === a.id}
                        >
                          {a.code}
                        </button>
                      )}
                    </td>
                    <td style={{ paddingLeft: a.isHeader ? undefined : '1.5rem' }}>
                      {a.isHeader ? <strong>{a.name}</strong> : a.name}
                    </td>
                    <td className="small">{ACCOUNT_TYPE_LABEL[a.accountType]}</td>
                    <td className="small">
                      {a.normalBalance === 'DEBIT'
                        ? 'Debit'
                        : a.normalBalance === 'CREDIT'
                          ? 'Kredit'
                          : a.normalBalance === 'BOTH'
                            ? 'Debit/Kredit'
                            : '—'}
                      {a.isContra && ' (kontra)'}
                    </td>
                    <td className="small">
                      {a.status === 'INACTIVE' && <Badge tone="neutral">nonaktif</Badge>}
                      {a.isControl && <Badge tone="warning">akun kontrol</Badge>}
                      {a.mappedPurposes.map((p) => (
                        <Badge key={p} tone="neutral">
                          {purposeLabel(p)}
                        </Badge>
                      ))}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </AsyncBoundary>
        {selectedAccount !== null && canManage && (
          <AccountEdit key={selectedAccount.id} account={selectedAccount} onChanged={onChanged} />
        )}
      </div>
    </section>
  );
}

function AccountForm({
  headers,
  onDone,
  onCancel,
}: {
  readonly headers: readonly Account[];
  readonly onDone: () => void;
  readonly onCancel: () => void;
}): JSX.Element {
  const create = useMutationProcedure<Record<string, unknown>, Account>(
    ACCOUNTING_PROCEDURES.accountCreate,
    {
      idempotent: true,
    },
  );
  const [parentId, setParentId] = useState('');
  const [code, setCode] = useState('');
  const [name, setName] = useState('');
  const [isContra, setIsContra] = useState(false);
  const [normalBalance, setNormalBalance] = useState<'DEBIT' | 'CREDIT' | 'BOTH'>('CREDIT');
  const parent = headers.find((h) => h.id === parentId);
  const isOther = parent?.code.startsWith('8') ?? false;
  const touch = (): void => create.resetKey();
  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    const done = await create.run({
      code: code.trim(),
      name: name.trim(),
      parentId,
      ...(isOther ? { normalBalance } : { isContra }),
    });
    if (done !== null) onDone();
  };
  return (
    <form className="stack-sm" onSubmit={(e) => void submit(e)} noValidate>
      <h3 className="card-title">Tambah akun detail</h3>
      <div className="grid-2">
        <Field id="acc-parent" name="parentId" label="Kelompok (header)" error={create.error}>
          <select
            id="acc-parent"
            className="input"
            value={parentId}
            onChange={(e) => {
              setParentId(e.target.value);
              touch();
            }}
          >
            <option value="">Pilih kelompok…</option>
            {headers.map((h) => (
              <option key={h.id} value={h.id}>
                {h.code} — {h.name}
              </option>
            ))}
          </select>
        </Field>
        <Field
          id="acc-code"
          name="code"
          label="Kode"
          error={create.error}
          hint={parent ? `${parent.code[0]}-nnnn` : 'k-nnnn'}
        >
          <input
            id="acc-code"
            className="input mono"
            value={code}
            onChange={(e) => {
              setCode(e.target.value);
              touch();
            }}
          />
        </Field>
        <Field id="acc-name" name="name" label="Nama" error={create.error}>
          <input
            id="acc-name"
            className="input"
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              touch();
            }}
          />
        </Field>
        {isOther ? (
          <Field id="acc-nb" name="normalBalance" label="Saldo normal" error={create.error}>
            <select
              id="acc-nb"
              className="input"
              value={normalBalance}
              onChange={(e) => {
                setNormalBalance(e.target.value as 'DEBIT' | 'CREDIT' | 'BOTH');
                touch();
              }}
            >
              <option value="CREDIT">Kredit (pendapatan lain)</option>
              <option value="DEBIT">Debit (beban lain)</option>
              <option value="BOTH">Debit/Kredit</option>
            </select>
          </Field>
        ) : (
          <label className="row small">
            <input
              type="checkbox"
              checked={isContra}
              onChange={(e) => {
                setIsContra(e.target.checked);
                touch();
              }}
            />
            Akun kontra (mis. akumulasi penyusutan)
          </label>
        )}
      </div>
      <FormError
        error={create.error}
        fields={['parentId', 'code', 'name', 'normalBalance', 'isContra']}
      />
      <div className="row">
        <SubmitButton
          pending={create.pending}
          disabled={parentId === '' || code.trim() === '' || name.trim() === ''}
          label="Tambah akun"
          pendingLabel="Menyimpan…"
        />
        <button
          type="button"
          className="btn btn-ghost"
          onClick={onCancel}
          disabled={create.pending}
        >
          Batal
        </button>
      </div>
    </form>
  );
}

function AccountEdit({
  account,
  onChanged,
}: {
  readonly account: Account;
  readonly onChanged: () => void;
}): JSX.Element {
  const update = useMutationProcedure<Record<string, unknown>, Account>(
    ACCOUNTING_PROCEDURES.accountUpdate,
    {
      idempotent: true,
    },
  );
  const [name, setName] = useState(account.name);
  const [confirmStatus, setConfirmStatus] = useState(false);
  const to = account.status === 'ACTIVE' ? 'INACTIVE' : 'ACTIVE';
  const rename = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (
      (await update.run({
        accountId: account.id,
        name: name.trim(),
        expectedUpdatedAt: account.updatedAt,
      })) !== null
    ) {
      onChanged();
    }
  };
  const changeStatus = async (): Promise<void> => {
    if (
      (await update.run({
        accountId: account.id,
        status: to,
        expectedUpdatedAt: account.updatedAt,
      })) !== null
    ) {
      setConfirmStatus(false);
      onChanged();
    }
  };
  return (
    <div className="stack-sm">
      <form className="stack-sm" onSubmit={(e) => void rename(e)} noValidate>
        <h3 className="card-title">
          Akun <span className="mono">{account.code}</span>
        </h3>
        <Field id="acc-edit-name" name="name" label="Nama" error={update.error}>
          <input
            id="acc-edit-name"
            className="input"
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              update.resetKey();
            }}
          />
        </Field>
        <FormError error={confirmStatus ? null : update.error} fields={['name']} />
        <div className="row">
          <SubmitButton
            pending={update.pending && !confirmStatus}
            disabled={name.trim() === '' || name.trim() === account.name}
            label="Simpan nama"
            pendingLabel="Menyimpan…"
          />
          {account.mappedPurposes.length === 0 && (
            <button
              type="button"
              className="btn btn-ghost"
              onClick={() => {
                update.clearError();
                update.resetKey();
                setConfirmStatus(true);
              }}
            >
              {to === 'INACTIVE' ? 'Nonaktifkan' : 'Aktifkan'}
            </button>
          )}
        </div>
      </form>
      {confirmStatus && (
        <ConfirmBar
          title={`${to === 'INACTIVE' ? 'Nonaktifkan' : 'Aktifkan'} akun ${account.code}?`}
          impact={
            to === 'INACTIVE'
              ? [
                  'Akun nonaktif tidak dapat menerima posting.',
                  'Ditolak bila akun masih bersaldo atau dipetakan.',
                ]
              : ['Akun dapat menerima posting lagi.']
          }
          confirmLabel="Ya, lanjutkan"
          pendingLabel="Menyimpan…"
          pending={update.pending}
          error={update.error}
          tone={to === 'INACTIVE' ? 'danger' : 'primary'}
          onConfirm={() => void changeStatus()}
          onCancel={() => setConfirmStatus(false)}
        />
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Kebijakan posting
// ---------------------------------------------------------------------------

function PolicyTab({ timeZone }: { readonly timeZone: string }): JSX.Element {
  const { hasPermission } = useSession();
  const canApprove = hasPermission(POLICY_APPROVE);
  const status = useQueryProcedure<PolicyStatus>(ACCOUNTING_PROCEDURES.policyStatus, {});
  const s = status.data;
  const acceptedFor = (versionId: string): readonly ApprovalKind[] =>
    s === null
      ? []
      : s.approvals
          .filter(
            (a) =>
              a.policyVersionId === versionId && s.acceptedApprovalKinds.includes(a.approvalKind),
          )
          .map((a) => a.approvalKind);
  const activeKinds = s === null ? [] : acceptedFor(s.activeVersion.id);
  const unapprovedUpcoming =
    s === null ? [] : s.upcomingVersions.filter((v) => acceptedFor(v.id).length === 0);
  return (
    <section className="card">
      <div className="card-head">
        <h2 className="card-title">Kebijakan posting</h2>
        <button type="button" className="btn btn-sm" onClick={status.reload}>
          Muat ulang
        </button>
      </div>
      <div className="card-body stack">
        <AsyncBoundary
          loading={status.loading && s === null}
          error={status.error}
          isEmpty={false}
          emptyTitle=""
          emptyText=""
          onRetry={status.reload}
        >
          {s !== null && (
            <>
              <dl className="plain-list">
                <dt>Versi aktif</dt>
                <dd>
                  v{s.activeVersion.versionNo} sejak{' '}
                  {formatDateTime(s.activeVersion.effectiveFrom, timeZone)}
                </dd>
                <dt>Review akuntan</dt>
                <dd>
                  {s.reviewStatus === 'ACCOUNTANT_REVIEWED' ? (
                    <Badge tone="success">sudah direview akuntan</Badge>
                  ) : (
                    <Badge tone="warning">belum direview akuntan</Badge>
                  )}
                </dd>
                <dt>Pengesahan company</dt>
                <dd>
                  {s.approved && activeKinds.includes('INTERNAL') ? (
                    <Badge tone="success">disahkan — posting otomatis diizinkan</Badge>
                  ) : s.approved ? (
                    <Badge tone="warning">
                      disahkan sebagai uji pra-pengesahan (staging) — bukan pengesahan internal
                    </Badge>
                  ) : (
                    <Badge tone="danger">belum disahkan — posting otomatis ditolak</Badge>
                  )}
                </dd>
                {s.upcomingVersions.length > 0 && (
                  <>
                    <dt>Versi mendatang</dt>
                    <dd>
                      <ul className="plain-list">
                        {s.upcomingVersions.map((v) => (
                          <li key={v.id}>
                            v{v.versionNo} mulai {formatDateTime(v.effectiveFrom, timeZone)}{' '}
                            {acceptedFor(v.id).length > 0 ? (
                              <Badge tone="success">sudah disahkan</Badge>
                            ) : (
                              <Badge tone="danger">belum disahkan</Badge>
                            )}
                          </li>
                        ))}
                      </ul>
                    </dd>
                  </>
                )}
              </dl>
              {unapprovedUpcoming.length > 0 && (
                <Banner tone="warning" title="Versi mendatang belum disahkan">
                  <p>
                    Saat{' '}
                    {unapprovedUpcoming
                      .map(
                        (v) =>
                          `v${v.versionNo} berlaku (${formatDateTime(v.effectiveFrom, timeZone)})`,
                      )
                      .join(', ')}
                    , posting otomatis akan ditolak sampai versi itu disahkan.
                  </p>
                </Banner>
              )}
              {s.approvals.length > 0 && (
                <ApprovalList approvals={s.approvals} status={s} timeZone={timeZone} />
              )}
              {s.missingRequirements.length > 0 && (
                <Banner tone="warning" title="Syarat pengesahan belum terpenuhi">
                  <ul>
                    {s.missingRequirements.map((m) => (
                      <li key={`${m.code}:${m.detail ?? ''}`}>
                        {REQUIREMENT_LABEL[m.code] ?? m.code}
                        {m.detail ? (
                          <>
                            : <span className="mono">{m.detail}</span>
                          </>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                </Banner>
              )}
              {canApprove ? (
                <ApproveForm status={s} onDone={status.reload} onStale={status.reload} />
              ) : (
                !s.approved && (
                  <p className="small muted">
                    Pengesahan dicatat oleh Owner (postingPolicy.approve).
                  </p>
                )
              )}
            </>
          )}
        </AsyncBoundary>
      </div>
    </section>
  );
}

function ApprovalList({
  approvals,
  status,
  timeZone,
}: {
  readonly approvals: readonly PolicyApproval[];
  readonly status: PolicyStatus;
  readonly timeZone: string;
}): JSX.Element {
  const versionNo = (id: string): number | undefined =>
    id === status.activeVersion.id
      ? status.activeVersion.versionNo
      : status.upcomingVersions.find((v) => v.id === id)?.versionNo;
  return (
    <div className="table-wrap">
      <table className="table">
        <thead>
          <tr>
            <th scope="col">Versi</th>
            <th scope="col">Jenis</th>
            <th scope="col">Waktu</th>
            <th scope="col">Penanda tangan</th>
            <th scope="col">Rujukan checklist</th>
            <th scope="col">Review AI</th>
            <th scope="col">Build</th>
          </tr>
        </thead>
        <tbody>
          {approvals.map((a) => (
            <tr key={`${a.policyVersionId}:${a.approvalKind}`}>
              <td>v{versionNo(a.policyVersionId) ?? '?'}</td>
              <td>
                {a.approvalKind === 'INTERNAL' ? (
                  <Badge tone="success">pengesahan internal</Badge>
                ) : (
                  <Badge tone="warning">uji pra-pengesahan</Badge>
                )}
              </td>
              <td className="small">{formatDateTime(a.approvedAt, timeZone)}</td>
              <td className="small">{a.signerTitle}</td>
              <td className="small">{a.checklistRef}</td>
              <td className="small">{a.aiReviewRef ?? '—'}</td>
              <td className="small mono">{a.buildRef}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function ApproveForm({
  status,
  onDone,
  onStale,
}: {
  readonly status: PolicyStatus;
  readonly onDone: () => void;
  /** Muat ulang status tanpa mengosongkan form (mis. setelah INVALID_STATE_TRANSITION). */
  readonly onStale: () => void;
}): JSX.Element | null {
  const approve = useMutationProcedure<Record<string, unknown>, PolicyApproval>(
    ACCOUNTING_PROCEDURES.policyApprove,
    {
      idempotent: true,
    },
  );
  const versions = useMemo(() => [status.activeVersion, ...status.upcomingVersions], [status]);
  const [versionId, setVersionId] = useState(status.activeVersion.id);
  const [kind, setKind] = useState<ApprovalKind>('INTERNAL');
  const [signerTitle, setSignerTitle] = useState('');
  const [checklistRef, setChecklistRef] = useState('');
  const [aiReviewRef, setAiReviewRef] = useState('');
  const [checked, setChecked] = useState<readonly boolean[]>(SIGNOFF_CHECKLIST.map(() => false));
  const done = status.approvals.some(
    (a) => a.policyVersionId === versionId && a.approvalKind === kind,
  );
  const touch = (): void => approve.resetKey();
  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    const result = await approve.run({
      policyVersionId: versionId,
      approvalKind: kind,
      signerTitle: signerTitle.trim(),
      checklistRef: checklistRef.trim(),
      aiReviewRef: aiReviewRef.trim(),
    });
    if (result !== null) onDone();
  };
  // Status bisa basi (versi/pengesahan berubah di sesi lain): muat ulang tanpa mengosongkan form.
  useEffect(() => {
    const e = approve.error;
    if (isApiError(e) && (e.code === 'INVALID_STATE_TRANSITION' || e.code === 'CONFLICT'))
      onStale();
  }, [approve.error, onStale]);
  return (
    <form className="stack-sm" onSubmit={(e) => void submit(e)} noValidate>
      <h3 className="card-title">Catat pengesahan</h3>
      <div className="grid-2">
        <Field id="pol-version" name="policyVersionId" label="Versi" error={approve.error}>
          <select
            id="pol-version"
            className="input"
            value={versionId}
            onChange={(e) => {
              setVersionId(e.target.value);
              touch();
            }}
          >
            {versions.map((v) => (
              <option key={v.id} value={v.id}>
                v{v.versionNo}
                {v.id === status.activeVersion.id ? ' (aktif)' : ' (mendatang)'}
              </option>
            ))}
          </select>
        </Field>
        {status.acceptedApprovalKinds.includes('PRE_SIGNOFF_TEST') && (
          <Field id="pol-kind" name="approvalKind" label="Jenis" error={approve.error}>
            <select
              id="pol-kind"
              className="input"
              value={kind}
              onChange={(e) => {
                setKind(e.target.value === 'PRE_SIGNOFF_TEST' ? 'PRE_SIGNOFF_TEST' : 'INTERNAL');
                touch();
              }}
            >
              <option value="INTERNAL">Pengesahan internal</option>
              <option value="PRE_SIGNOFF_TEST">Uji pra-pengesahan (staging)</option>
            </select>
          </Field>
        )}
        <Field
          id="pol-signer"
          name="signerTitle"
          label="Jabatan penanda tangan"
          error={approve.error}
        >
          <input
            id="pol-signer"
            className="input"
            value={signerTitle}
            onChange={(e) => {
              setSignerTitle(e.target.value);
              touch();
            }}
          />
        </Field>
        <Field
          id="pol-checklist"
          name="checklistRef"
          label="Rujukan checklist C.1"
          error={approve.error}
          hint="mis. nomor dokumen bertanda tangan"
        >
          <input
            id="pol-checklist"
            className="input"
            value={checklistRef}
            onChange={(e) => {
              setChecklistRef(e.target.value);
              touch();
            }}
          />
        </Field>
        <Field
          id="pol-ai"
          name="aiReviewRef"
          label="Rujukan laporan review AI (C.2)"
          error={approve.error}
        >
          <input
            id="pol-ai"
            className="input"
            value={aiReviewRef}
            onChange={(e) => {
              setAiReviewRef(e.target.value);
              touch();
            }}
          />
        </Field>
      </div>
      <fieldset className="stack-sm">
        <legend className="small">Checklist C.1 — semua wajib dicentang</legend>
        {SIGNOFF_CHECKLIST.map((item, i) => (
          <div key={item.text} className="stack-sm">
            <label className="check-row small">
              <input
                type="checkbox"
                checked={checked[i] ?? false}
                aria-describedby={item.details !== undefined ? `signoff-details-${i}` : undefined}
                onChange={(e) => {
                  setChecked(checked.map((c, j) => (j === i ? e.target.checked : c)));
                  touch();
                }}
              />
              <span>{item.text}</span>
            </label>
            {item.details !== undefined && (
              <ul className="checklist-details small" id={`signoff-details-${i}`}>
                {item.details.map((d) => (
                  <li key={d}>{d}</li>
                ))}
              </ul>
            )}
          </div>
        ))}
      </fieldset>
      {done && <p className="small muted">Pengesahan jenis ini untuk versi ini sudah tercatat.</p>}
      <FormError
        error={approve.error}
        fields={['policyVersionId', 'approvalKind', 'signerTitle', 'checklistRef', 'aiReviewRef']}
      />
      <div className="row">
        <SubmitButton
          pending={approve.pending}
          disabled={
            done ||
            status.missingRequirements.length > 0 ||
            signerTitle.trim() === '' ||
            checklistRef.trim() === '' ||
            aiReviewRef.trim() === '' ||
            !checked.every(Boolean)
          }
          label={kind === 'INTERNAL' ? 'Sahkan kebijakan posting' : 'Catat uji pra-pengesahan'}
          pendingLabel="Menyimpan…"
        />
      </div>
    </form>
  );
}

// ---------------------------------------------------------------------------
// Jurnal
// ---------------------------------------------------------------------------

function JournalTab({ timeZone }: { readonly timeZone: string }): JSX.Element {
  const [selected, setSelected] = useState<string | null>(null);
  const pager = useCursorPager('journal');
  const list = useQueryProcedure<{ items: JournalSummary[]; nextCursor: string | null }>(
    ACCOUNTING_PROCEDURES.journalList,
    // S6a hanya jurnal SYSTEM (kontrak 07 §5); jurnal manual/draft masuk di S6b.
    { entryType: 'SYSTEM', limit: 50, ...(pager.cursor ? { cursor: pager.cursor } : {}) },
  );
  const items = list.data?.items ?? [];
  return (
    <section className="card">
      <div className="card-head">
        <h2 className="card-title">Jurnal</h2>
        <button type="button" className="btn btn-sm" onClick={list.reload}>
          Muat ulang
        </button>
      </div>
      <div className="card-body stack">
        <AsyncBoundary
          loading={list.loading && list.data === null}
          error={list.error}
          isEmpty={items.length === 0}
          emptyTitle="Belum ada jurnal"
          emptyText="Jurnal otomatis muncul setelah kebijakan disahkan dan transaksi diposting."
          onRetry={list.reload}
        >
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th scope="col">Nomor</th>
                  <th scope="col">Tanggal dokumen</th>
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
                        onClick={() => setSelected(selected === j.id ? null : j.id)}
                        aria-expanded={selected === j.id}
                      >
                        {j.journalNumber ?? '(draft)'}
                      </button>
                      {j.reversalOfEntryId !== null && <Badge tone="neutral">pembalik</Badge>}
                      {j.reversedByEntryId !== null && <Badge tone="warning">dibalik</Badge>}
                    </td>
                    <td className="small">{formatDocumentDate(j.documentDate)}</td>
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
          <Pager
            page={pager.page}
            nextCursor={list.data?.nextCursor}
            onNext={(c) => {
              setSelected(null);
              pager.next(c);
            }}
            onPrev={() => {
              setSelected(null);
              pager.prev();
            }}
          />
        </AsyncBoundary>
        {selected !== null && <JournalDetail key={selected} id={selected} timeZone={timeZone} />}
      </div>
    </section>
  );
}

function JournalDetail({
  id,
  timeZone,
}: {
  readonly id: string;
  readonly timeZone: string;
}): JSX.Element {
  const entry = useQueryProcedure<JournalEntry>(ACCOUNTING_PROCEDURES.journalGet, {
    journalEntryId: id,
  });
  const e = entry.data;
  return (
    <AsyncBoundary
      loading={entry.loading && e === null}
      error={entry.error}
      isEmpty={false}
      emptyTitle=""
      emptyText=""
      onRetry={entry.reload}
    >
      {e !== null && (
        <div className="stack-sm">
          <h3 className="card-title">
            Jurnal <span className="mono">{e.journalNumber}</span>
          </h3>
          <p className="small muted">
            Diposting {formatDateTime(e.postedAt, timeZone)} · periode{' '}
            {e.periodStart ? formatDocumentDate(e.periodStart) : '—'}
          </p>
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th scope="col">Akun</th>
                  <th scope="col">Purpose</th>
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
                    </td>
                    <td className="small">
                      {l.postingPurpose ? purposeLabel(l.postingPurpose) : ''}
                    </td>
                    <td className="num">{Number(l.debit) === 0 ? '' : formatRupiah(l.debit)}</td>
                    <td className="num">{Number(l.credit) === 0 ? '' : formatRupiah(l.credit)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </AsyncBoundary>
  );
}
