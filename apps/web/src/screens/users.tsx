/**
 * SCR-003 — Pengguna, role, scope. (FR-016, FR-020)
 *
 * Procedure yang ADA di kontrak R0 (03-kontrak-trpc.md §5.3):
 *  - `membership.list`      → daftar anggota tenant
 *  - `membership.invite`    → undang anggota
 *  - `rbac.role.list`       → daftar role + permission per role
 *  - `rbac.role.create`     → buat role kustom
 *  - `rbac.role.update`     → ubah role kustom
 *  - `rbac.assignment.grant`→ beri role pada scope
 *  - `rbac.assignment.revoke`→ cabut role
 *
 * Procedure yang BELUM ADA (lihat laporan ENDPOINT HILANG):
 *  - `rbac.permission.list` — katalog permission. Tanpa ini, editor role tidak
 *    bisa menampilkan pilihan permission yang sah. Layar TIDAK mengarang daftar
 *    permission dari dokumen: katalog adalah DATA di tabel `permissions`
 *    (05-matriks-permission.md §2 aturan 3), dan menyalinnya ke klien akan
 *    menyimpang begitu katalog berubah.
 *  - `org.branch.list` / `org.warehouse.list` — pilihan scope BRANCH/WAREHOUSE.
 *    `branch.read` baru R1a; belum ada procedure yang mengembalikan daftarnya.
 *    Karena itu scope yang bisa dipilih hanya TENANT dan COMPANY.
 *
 * State: loading, kosong, error, tanpa izin — keempatnya ada, per tab.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { FormEvent } from 'react';
import { callProcedure } from '../lib/trpc.js';
import { R0_12_PROCEDURES } from '../lib/contracts.js';
import type {
  MembershipInviteResult,
  MembershipSummary,
  RoleSummary,
  ScopeType,
} from '../lib/contracts.js';
import { describeError, fieldErrorsOf, isApiError, isPermissionError } from '../lib/errors.js';
import { useSession } from '../lib/session.js';
import {
  Badge,
  Banner,
  EmptyState,
  ErrorState,
  PermissionState,
  Spinner,
  TableSkeleton,
} from '../components/states.js';

type Tab = 'members' | 'roles';

interface Loadable<T> {
  readonly loading: boolean;
  readonly error: unknown;
  readonly data: T | null;
}

const EMPTY_LOADABLE: Loadable<never> = { loading: true, error: null, data: null };

/** Scope yang benar-benar bisa dipilih hari ini. Lihat catatan di atas. */
const SELECTABLE_SCOPES: readonly ScopeType[] = ['TENANT', 'COMPANY'];

const SCOPE_LABEL: Record<ScopeType, string> = {
  TENANT: 'Tenant (semua company)',
  COMPANY: 'Company',
  BRANCH: 'Cabang',
  WAREHOUSE: 'Gudang',
  OWN_RECORD: 'Hanya record sendiri',
};

export function UsersScreen(): JSX.Element {
  const { me, hasPermission } = useSession();
  const [tab, setTab] = useState<Tab>('members');

  const canReadMembers = hasPermission('membership.read');
  const canReadRoles = hasPermission('role.read');

  return (
    <div className="stack">
      <div className="page-head">
        <div>
          <h1 className="page-title">Pengguna, role, dan scope</h1>
          <p className="page-subtitle">
            Kelola anggota tenant, role kustom, dan pemberian role pada scope tertentu. Perubahan
            role dan membership selalu diaudit.
          </p>
        </div>
      </div>

      <div className="row" role="tablist" aria-label="Bagian pengguna dan role">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'members'}
          className={tab === 'members' ? 'btn btn-primary btn-sm' : 'btn btn-sm'}
          onClick={() => setTab('members')}
        >
          Anggota
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'roles'}
          className={tab === 'roles' ? 'btn btn-primary btn-sm' : 'btn btn-sm'}
          onClick={() => setTab('roles')}
        >
          Role
        </button>
      </div>

      {tab === 'members' &&
        (canReadMembers ? (
          <MembersPanel companies={me?.companies ?? []} />
        ) : (
          <div className="card">
            <PermissionState />
          </div>
        ))}

      {tab === 'roles' &&
        (canReadRoles ? (
          <RolesPanel />
        ) : (
          <div className="card">
            <PermissionState />
          </div>
        ))}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Anggota                                                             */
/* ------------------------------------------------------------------ */

function MembersPanel({
  companies,
}: {
  readonly companies: readonly { readonly id: string; readonly displayName: string }[];
}): JSX.Element {
  const { hasPermission } = useSession();
  const [state, setState] = useState<Loadable<readonly MembershipSummary[]>>(EMPTY_LOADABLE);
  const [inviteOpen, setInviteOpen] = useState(false);

  const load = useCallback(async (): Promise<void> => {
    setState({ loading: true, error: null, data: null });
    try {
      const result = await callProcedure<{ members: readonly MembershipSummary[] }>(
        R0_12_PROCEDURES.membershipList,
      );
      setState({ loading: false, error: null, data: result.members });
    } catch (caught) {
      setState({ loading: false, error: caught, data: null });
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const canManage = hasPermission('membership.manage');

  return (
    <section className="card">
      <div className="card-head">
        <h2 className="card-title">Anggota tenant</h2>
        <div className="row">
          <button type="button" className="btn btn-sm" onClick={() => void load()}>
            Muat ulang
          </button>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={() => setInviteOpen((open) => !open)}
            disabled={!canManage}
            title={canManage ? undefined : 'Butuh permission membership.manage'}
          >
            Undang anggota
          </button>
        </div>
      </div>

      {inviteOpen && canManage && (
        <div className="card-body" style={{ borderBottom: '1px solid var(--border)' }}>
          <InviteForm
            companies={companies}
            onDone={() => {
              setInviteOpen(false);
              void load();
            }}
            onCancel={() => setInviteOpen(false)}
          />
        </div>
      )}

      {state.loading ? (
        <TableSkeleton rows={4} />
      ) : state.error !== null ? (
        isPermissionError(state.error) ? (
          <PermissionState error={state.error} onRetry={() => void load()} />
        ) : (
          <ErrorState error={state.error} onRetry={() => void load()} />
        )
      ) : state.data === null || state.data.length === 0 ? (
        <EmptyState
          title="Belum ada anggota"
          text="Tenant ini belum punya anggota selain Anda. Undang anggota pertama untuk mulai membagi pekerjaan."
          {...(canManage
            ? {
                action: (
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={() => setInviteOpen(true)}
                  >
                    Undang anggota
                  </button>
                ),
              }
            : {})}
        />
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th scope="col">Nama</th>
                <th scope="col">Email</th>
                <th scope="col">Status</th>
                <th scope="col">Role</th>
                <th scope="col">Company</th>
              </tr>
            </thead>
            <tbody>
              {state.data.map((member) => (
                <tr key={member.userId}>
                  <td>{member.displayName}</td>
                  <td className="muted">{member.email}</td>
                  <td>
                    <Badge
                      tone={
                        member.status === 'ACTIVE'
                          ? 'success'
                          : member.status === 'INVITED'
                            ? 'info'
                            : 'warning'
                      }
                    >
                      {member.status}
                    </Badge>
                  </td>
                  <td>
                    {member.roles.length === 0 ? (
                      <span className="subtle">tanpa role</span>
                    ) : (
                      <div className="stack-sm">
                        {member.roles.map((role) => (
                          <span key={`${role.roleId}-${role.scopeType}`}>
                            {role.roleName}{' '}
                            <span className="subtle small">· {SCOPE_LABEL[role.scopeType]}</span>
                          </span>
                        ))}
                      </div>
                    )}
                  </td>
                  <td className="muted small">
                    {member.companyIds.length === 0
                      ? '—'
                      : member.companyIds
                          .map(
                            (id) =>
                              companies.find((company) => company.id === id)?.displayName ?? id,
                          )
                          .join(', ')}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function InviteForm({
  companies,
  onDone,
  onCancel,
}: {
  readonly companies: readonly { readonly id: string; readonly displayName: string }[];
  readonly onDone: () => void;
  readonly onCancel: () => void;
}): JSX.Element {
  const [email, setEmail] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [companyIds, setCompanyIds] = useState<string[]>([]);
  const [roleId, setRoleId] = useState('');
  const [roles, setRoles] = useState<Loadable<readonly RoleSummary[]>>(EMPTY_LOADABLE);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const result = await callProcedure<{ roles: readonly RoleSummary[] }>(
          R0_12_PROCEDURES.roleList,
        );
        if (!cancelled) {
          setRoles({ loading: false, error: null, data: result.roles });
        }
      } catch (caught) {
        if (!cancelled) {
          setRoles({ loading: false, error: caught, data: null });
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const submit = useCallback(
    async (event: FormEvent<HTMLFormElement>): Promise<void> => {
      event.preventDefault();
      setBusy(true);
      setError(null);
      try {
        await callProcedure<MembershipInviteResult>(R0_12_PROCEDURES.membershipInvite, {
          email: email.trim(),
          displayName: displayName.trim(),
          companyIds,
          roleId,
        });
        onDone();
      } catch (caught) {
        setError(caught);
      } finally {
        setBusy(false);
      }
    },
    [email, displayName, companyIds, roleId, onDone],
  );

  const fieldErrors = fieldErrorsOf(error);

  return (
    <form className="stack" onSubmit={(event) => void submit(event)} noValidate>
      <div className="grid-2">
        <div className="field">
          <label className="label" htmlFor="invite-email">
            Email
          </label>
          <input
            id="invite-email"
            className="input"
            type="email"
            required
            value={email}
            onChange={(event) => setEmail(event.target.value)}
            aria-invalid={fieldErrors['email'] !== undefined}
            disabled={busy}
          />
          {fieldErrors['email']?.map((message) => (
            <p className="field-error" key={message}>
              {message}
            </p>
          ))}
        </div>

        <div className="field">
          <label className="label" htmlFor="invite-name">
            Nama tampilan
          </label>
          <input
            id="invite-name"
            className="input"
            required
            value={displayName}
            onChange={(event) => setDisplayName(event.target.value)}
            aria-invalid={fieldErrors['displayName'] !== undefined}
            disabled={busy}
          />
          {fieldErrors['displayName']?.map((message) => (
            <p className="field-error" key={message}>
              {message}
            </p>
          ))}
        </div>
      </div>

      <div className="field">
        <span className="label">Company</span>
        {companies.length === 0 ? (
          <p className="hint">Tidak ada company yang bisa dipilih.</p>
        ) : (
          <div className="stack-sm">
            {companies.map((company) => (
              <label className="checkbox-row" key={company.id}>
                <input
                  type="checkbox"
                  checked={companyIds.includes(company.id)}
                  onChange={(event) =>
                    setCompanyIds((current) =>
                      event.target.checked
                        ? [...current, company.id]
                        : current.filter((id) => id !== company.id),
                    )
                  }
                  disabled={busy}
                />
                <span>{company.displayName}</span>
              </label>
            ))}
          </div>
        )}
      </div>

      <div className="field" style={{ maxWidth: 420 }}>
        <label className="label" htmlFor="invite-role">
          Role awal
        </label>
        {roles.loading ? (
          <p className="hint">Memuat role…</p>
        ) : roles.error !== null ? (
          <p className="field-error">{describeError(roles.error)}</p>
        ) : (
          <select
            id="invite-role"
            className="select"
            value={roleId}
            onChange={(event) => setRoleId(event.target.value)}
            required
            disabled={busy}
          >
            <option value="">Pilih role…</option>
            {(roles.data ?? []).map((role) => (
              <option key={role.id} value={role.id}>
                {role.name}
                {role.isTemplate ? ' (template)' : ''}
              </option>
            ))}
          </select>
        )}
      </div>

      {error !== null && (
        <Banner tone="danger" title="Undangan gagal dikirim">
          <p>{describeError(error)}</p>
          {isApiError(error) && (
            <p className="state-meta" style={{ marginTop: 'var(--s2)' }}>
              correlationId: {error.correlationId}
            </p>
          )}
        </Banner>
      )}

      <div className="row">
        <button
          type="submit"
          className="btn btn-primary"
          disabled={busy || roleId === '' || email.trim() === '' || displayName.trim() === ''}
        >
          {busy ? <Spinner /> : null}
          {busy ? 'Mengirim…' : 'Kirim undangan'}
        </button>
        <button type="button" className="btn btn-ghost" onClick={onCancel} disabled={busy}>
          Batal
        </button>
      </div>
    </form>
  );
}

/* ------------------------------------------------------------------ */
/* Role                                                                */
/* ------------------------------------------------------------------ */

function RolesPanel(): JSX.Element {
  const { hasPermission } = useSession();
  const [state, setState] = useState<Loadable<readonly RoleSummary[]>>(EMPTY_LOADABLE);
  const [createOpen, setCreateOpen] = useState(false);

  const load = useCallback(async (): Promise<void> => {
    setState({ loading: true, error: null, data: null });
    try {
      const result = await callProcedure<{ roles: readonly RoleSummary[] }>(
        R0_12_PROCEDURES.roleList,
        { includeTemplates: true },
      );
      setState({ loading: false, error: null, data: result.roles });
    } catch (caught) {
      setState({ loading: false, error: caught, data: null });
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const canManage = hasPermission('role.manage');
  const templates = useMemo(
    () => (state.data ?? []).filter((role) => role.isTemplate),
    [state.data],
  );
  const custom = useMemo(() => (state.data ?? []).filter((role) => !role.isTemplate), [state.data]);

  return (
    <div className="stack">
      <section className="card">
        <div className="card-head">
          <h2 className="card-title">Role</h2>
          <div className="row">
            <button type="button" className="btn btn-sm" onClick={() => void load()}>
              Muat ulang
            </button>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => setCreateOpen((open) => !open)}
              disabled={!canManage}
              title={canManage ? undefined : 'Butuh permission role.manage'}
            >
              Buat role kustom
            </button>
          </div>
        </div>

        {createOpen && canManage && (
          <div className="card-body" style={{ borderBottom: '1px solid var(--border)' }}>
            <CreateRoleForm
              onDone={() => {
                setCreateOpen(false);
                void load();
              }}
              onCancel={() => setCreateOpen(false)}
            />
          </div>
        )}

        {state.loading ? (
          <TableSkeleton rows={5} />
        ) : state.error !== null ? (
          isPermissionError(state.error) ? (
            <PermissionState error={state.error} onRetry={() => void load()} />
          ) : (
            <ErrorState error={state.error} onRetry={() => void load()} />
          )
        ) : state.data === null || state.data.length === 0 ? (
          <EmptyState
            title="Belum ada role"
            text="Tenant ini belum punya role. Role template seharusnya dibuat saat provisioning; bila kosong, periksa hasil provisioning tenant."
          />
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th scope="col">Role</th>
                  <th scope="col">Jenis</th>
                  <th scope="col">Jumlah permission</th>
                  <th scope="col">Scope maksimum</th>
                </tr>
              </thead>
              <tbody>
                {[...templates, ...custom].map((role) => (
                  <tr key={role.id}>
                    <td>
                      <div>{role.name}</div>
                      <div className="subtle small mono">{role.key}</div>
                    </td>
                    <td>
                      <Badge tone={role.isTemplate ? 'neutral' : 'info'}>
                        {role.isTemplate ? 'Template' : 'Kustom'}
                      </Badge>
                    </td>
                    <td>{role.permissions.length}</td>
                    <td className="muted small">
                      {widestScope(role.permissions.map((permission) => permission.scope))}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="card">
        <div className="card-head">
          <h2 className="card-title">Beri role pada pengguna</h2>
          <Badge tone="neutral">Scope terbatas</Badge>
        </div>
        <div className="card-body stack">
          <Banner tone="info" title="Pilihan scope BRANCH dan WAREHOUSE belum tersedia">
            Belum ada procedure yang mengembalikan daftar cabang atau gudang (
            <code>org.branch.list</code> / <code>org.warehouse.list</code>). Karena itu pemberian
            role di sini hanya untuk scope TENANT dan COMPANY. Memberi scope yang tidak bisa
            diverifikasi akan menghasilkan penolakan server, bukan data yang benar.
          </Banner>
          <GrantForm roles={state.data ?? []} onDone={() => void load()} />
        </div>
      </section>
    </div>
  );
}

function widestScope(scopes: readonly ScopeType[]): string {
  const order: readonly ScopeType[] = ['TENANT', 'COMPANY', 'BRANCH', 'WAREHOUSE', 'OWN_RECORD'];
  for (const candidate of order) {
    if (scopes.includes(candidate)) {
      return SCOPE_LABEL[candidate];
    }
  }
  return '—';
}

function CreateRoleForm({
  onDone,
  onCancel,
}: {
  readonly onDone: () => void;
  readonly onCancel: () => void;
}): JSX.Element {
  const [key, setKey] = useState('');
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const submit = useCallback(
    async (event: FormEvent<HTMLFormElement>): Promise<void> => {
      event.preventDefault();
      setBusy(true);
      setError(null);
      try {
        await callProcedure<{ roleId: string }>(R0_12_PROCEDURES.roleCreate, {
          key: key.trim(),
          name: name.trim(),
          permissions: [],
        });
        onDone();
      } catch (caught) {
        setError(caught);
      } finally {
        setBusy(false);
      }
    },
    [key, name, onDone],
  );

  const fieldErrors = fieldErrorsOf(error);

  return (
    <form className="stack" onSubmit={(event) => void submit(event)} noValidate>
      <div className="grid-2">
        <div className="field">
          <label className="label" htmlFor="role-key">
            Key role
          </label>
          <input
            id="role-key"
            className="input mono"
            required
            placeholder="mis. gudang_pagi"
            value={key}
            onChange={(event) => setKey(event.target.value)}
            aria-invalid={fieldErrors['key'] !== undefined}
            disabled={busy}
          />
          {fieldErrors['key']?.map((message) => (
            <p className="field-error" key={message}>
              {message}
            </p>
          ))}
        </div>
        <div className="field">
          <label className="label" htmlFor="role-name">
            Nama role
          </label>
          <input
            id="role-name"
            className="input"
            required
            value={name}
            onChange={(event) => setName(event.target.value)}
            aria-invalid={fieldErrors['name'] !== undefined}
            disabled={busy}
          />
          {fieldErrors['name']?.map((message) => (
            <p className="field-error" key={message}>
              {message}
            </p>
          ))}
        </div>
      </div>

      <Banner tone="warning" title="Pemilihan permission belum tersedia">
        Katalog permission belum punya procedure pembaca (<code>rbac.permission.list</code>). Role
        dibuat tanpa permission, lalu permission ditambahkan setelah endpoint itu ada. Layar tidak
        menyalin katalog dari dokumen karena katalog adalah data di tabel <code>permissions</code>.
      </Banner>

      {error !== null && (
        <Banner tone="danger" title="Role gagal dibuat">
          <p>{describeError(error)}</p>
          {isApiError(error) && (
            <p className="state-meta" style={{ marginTop: 'var(--s2)' }}>
              correlationId: {error.correlationId}
            </p>
          )}
        </Banner>
      )}

      <div className="row">
        <button
          type="submit"
          className="btn btn-primary"
          disabled={busy || key.trim() === '' || name.trim() === ''}
        >
          {busy ? <Spinner /> : null}
          {busy ? 'Menyimpan…' : 'Buat role'}
        </button>
        <button type="button" className="btn btn-ghost" onClick={onCancel} disabled={busy}>
          Batal
        </button>
      </div>
    </form>
  );
}

function GrantForm({
  roles,
  onDone,
}: {
  readonly roles: readonly RoleSummary[];
  readonly onDone: () => void;
}): JSX.Element {
  const { me } = useSession();
  const [userId, setUserId] = useState('');
  const [roleId, setRoleId] = useState('');
  const [scopeType, setScopeType] = useState<ScopeType>('COMPANY');
  const [companyId, setCompanyId] = useState(me?.activeCompanyId ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [success, setSuccess] = useState<string | null>(null);

  const submit = useCallback(
    async (event: FormEvent<HTMLFormElement>): Promise<void> => {
      event.preventDefault();
      setBusy(true);
      setError(null);
      setSuccess(null);
      try {
        const result = await callProcedure<{ assignmentId: string }>(
          R0_12_PROCEDURES.assignmentGrant,
          {
            userId: userId.trim(),
            roleId,
            scopeType,
            ...(scopeType === 'COMPANY' && companyId !== '' ? { companyId } : {}),
          },
        );
        setSuccess(`Role diberikan. ID pemberian: ${result.assignmentId}`);
        onDone();
      } catch (caught) {
        setError(caught);
      } finally {
        setBusy(false);
      }
    },
    [userId, roleId, scopeType, companyId, onDone],
  );

  const fieldErrors = fieldErrorsOf(error);

  return (
    <form className="stack" onSubmit={(event) => void submit(event)} noValidate>
      <div className="grid-2">
        <div className="field">
          <label className="label" htmlFor="grant-user">
            User ID
          </label>
          <input
            id="grant-user"
            className="input mono"
            required
            value={userId}
            onChange={(event) => setUserId(event.target.value)}
            aria-invalid={fieldErrors['userId'] !== undefined}
            disabled={busy}
          />
          <p className="hint">
            Diambil dari kolom ID pada daftar anggota. Pencarian pengguna belum punya endpoint
            sendiri.
          </p>
          {fieldErrors['userId']?.map((message) => (
            <p className="field-error" key={message}>
              {message}
            </p>
          ))}
        </div>

        <div className="field">
          <label className="label" htmlFor="grant-role">
            Role
          </label>
          <select
            id="grant-role"
            className="select"
            required
            value={roleId}
            onChange={(event) => setRoleId(event.target.value)}
            disabled={busy}
          >
            <option value="">Pilih role…</option>
            {roles.map((role) => (
              <option key={role.id} value={role.id}>
                {role.name}
              </option>
            ))}
          </select>
        </div>

        <div className="field">
          <label className="label" htmlFor="grant-scope">
            Scope
          </label>
          <select
            id="grant-scope"
            className="select"
            value={scopeType}
            onChange={(event) => setScopeType(event.target.value as ScopeType)}
            disabled={busy}
          >
            {SELECTABLE_SCOPES.map((scope) => (
              <option key={scope} value={scope}>
                {SCOPE_LABEL[scope]}
              </option>
            ))}
          </select>
        </div>

        {scopeType === 'COMPANY' && (
          <div className="field">
            <label className="label" htmlFor="grant-company">
              Company
            </label>
            <select
              id="grant-company"
              className="select"
              value={companyId}
              onChange={(event) => setCompanyId(event.target.value)}
              disabled={busy}
            >
              {(me?.companies ?? []).map((company) => (
                <option key={company.id} value={company.id}>
                  {company.displayName}
                </option>
              ))}
            </select>
          </div>
        )}
      </div>

      {error !== null && (
        <Banner tone="danger" title="Role gagal diberikan">
          <p>{describeError(error)}</p>
          {isApiError(error) && (
            <p className="state-meta" style={{ marginTop: 'var(--s2)' }}>
              correlationId: {error.correlationId}
            </p>
          )}
        </Banner>
      )}

      {success !== null && (
        <Banner tone="info" title="Berhasil">
          <p>{success}</p>
        </Banner>
      )}

      <div className="row">
        <button
          type="submit"
          className="btn btn-primary"
          disabled={busy || userId.trim() === '' || roleId === ''}
        >
          {busy ? <Spinner /> : null}
          {busy ? 'Menyimpan…' : 'Beri role'}
        </button>
      </div>
    </form>
  );
}
