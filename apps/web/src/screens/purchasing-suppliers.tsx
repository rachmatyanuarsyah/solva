/** Tab "Supplier" (SCR-023, kontrak R1a `13` §4; FR-098, DEC-R1A-69). */
import { useRef, useState } from 'react';
import type { FormEvent } from 'react';
import {
  PURCHASING_PROCEDURES,
  SUPPLIER_STATUS_LABEL,
  SUPPLIER_TYPE_LABEL,
} from '../lib/contracts-purchasing.js';
import type {
  CursorPage,
  Supplier,
  SupplierStatus,
  SupplierSummary,
  SupplierType,
  SupplierWriteResult,
} from '../lib/contracts-purchasing.js';
import { useSession } from '../lib/session.js';
import { useDebounced } from '../lib/use-debounced.js';
import { useMutationProcedure, useQueryProcedure } from '../lib/use-procedure.js';
import { Field, FormError, SubmitButton } from '../components/form.js';
import { Pager, useCursorPager } from '../components/pager.js';
import { AsyncBoundary, Badge } from '../components/states.js';
import { Notice, useHeadingFocus, useStale } from './purchasing-common.js';

export function SuppliersTab(): JSX.Element {
  const { hasPermission } = useSession();
  const canManage =
    hasPermission('purchasing.po.manage') || hasPermission('purchasing.bill.manage');
  const [type, setType] = useState('');
  const [status, setStatus] = useState('ACTIVE');
  const [search, setSearch] = useState('');
  const term = useDebounced(search.trim());
  const [selected, setSelected] = useState<string | null>(null);
  const filter = {
    ...(type === '' ? {} : { supplierType: type }),
    ...(status === '' ? {} : { status }),
    ...(term === '' ? {} : { search: term }),
  };
  const pager = useCursorPager(JSON.stringify(filter));
  const list = useQueryProcedure<CursorPage<SupplierSummary>>(PURCHASING_PROCEDURES.supplierList, {
    ...filter,
    ...(pager.cursor === undefined ? {} : { cursor: pager.cursor }),
    limit: 50,
  });
  const items = list.data?.items ?? [];
  return (
    <div className="stack">
      <section className="card">
        <div className="card-head">
          <h2 className="card-title">Supplier</h2>
          <div className="filter-bar">
            <select
              className="select"
              aria-label="Jenis supplier"
              value={type}
              onChange={(e) => setType(e.target.value)}
            >
              <option value="">Semua jenis</option>
              {Object.entries(SUPPLIER_TYPE_LABEL).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </select>
            <select
              className="select"
              aria-label="Status supplier"
              value={status}
              onChange={(e) => setStatus(e.target.value)}
            >
              <option value="">Semua status</option>
              {Object.entries(SUPPLIER_STATUS_LABEL).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </select>
            <input
              className="input"
              aria-label="Cari nama supplier"
              placeholder="Cari nama"
              maxLength={60}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
            <button type="button" className="btn btn-sm" onClick={list.reload}>
              Muat ulang
            </button>
            {canManage && (
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => setSelected('new')}
              >
                Tambah supplier
              </button>
            )}
          </div>
        </div>
        <div className="card-body stack">
          <AsyncBoundary
            loading={list.loading && list.data === null}
            error={list.error}
            isEmpty={items.length === 0 && pager.page === 1}
            emptyTitle="Tidak ada supplier"
            emptyText="Tambahkan supplier barang untuk membuat PO, atau kurir untuk mencatat tagihannya nanti."
            onRetry={list.reload}
          >
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th scope="col">Nama</th>
                    <th scope="col">Jenis</th>
                    <th scope="col">Kontak</th>
                    <th scope="col" className="num">
                      Termin
                    </th>
                    <th scope="col">Status</th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((s) => (
                    <tr key={s.id} aria-selected={selected === s.id}>
                      <td>
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          onClick={() => setSelected(s.id)}
                        >
                          {s.name}
                        </button>
                      </td>
                      <td className="small">{SUPPLIER_TYPE_LABEL[s.supplierType]}</td>
                      <td className="small">
                        {[s.contactName, s.phone].filter((x) => x !== null).join(' · ') || '—'}
                      </td>
                      <td className="num">{s.paymentTermDays} hari</td>
                      <td>
                        <Badge tone={s.status === 'ACTIVE' ? 'success' : 'neutral'}>
                          {SUPPLIER_STATUS_LABEL[s.status]}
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
      {selected === 'new' ? (
        <NewSupplierCard
          onCreated={(id) => {
            setSelected(id);
            list.reload();
          }}
          onClose={() => setSelected(null)}
        />
      ) : (
        selected !== null && (
          <SupplierCard
            key={selected}
            supplierId={selected}
            canManage={canManage}
            onChanged={list.reload}
            onClose={() => setSelected(null)}
          />
        )
      )}
    </div>
  );
}

function NewSupplierCard({
  onCreated,
  onClose,
}: {
  readonly onCreated: (supplierId: string) => void;
  readonly onClose: () => void;
}): JSX.Element {
  const heading = useHeadingFocus();
  return (
    <section className="card" aria-label="Supplier baru">
      <div className="card-head">
        <h2 className="card-title" ref={heading} tabIndex={-1}>
          Supplier baru
        </h2>
      </div>
      <div className="card-body">
        <SupplierForm s={null} onSaved={onCreated} onStale={() => undefined} onCancel={onClose} />
      </div>
    </section>
  );
}

function SupplierCard({
  supplierId,
  canManage,
  onChanged,
  onClose,
}: {
  readonly supplierId: string;
  readonly canManage: boolean;
  readonly onChanged: () => void;
  readonly onClose: () => void;
}): JSX.Element {
  const { hasPermission } = useSession();
  const detail = useQueryProcedure<Supplier>(PURCHASING_PROCEDURES.supplierGet, { supplierId });
  const [notice, setNotice] = useState('');
  const [editing, setEditing] = useState(false);
  const heading = useHeadingFocus();
  const s = detail.data;
  const refresh = (message: string): void => {
    setNotice(message);
    setEditing(false);
    heading.current?.focus();
    detail.reload();
    onChanged();
  };
  const onStale = (): void =>
    refresh('Supplier ini sudah diubah pengguna lain. Data terbaru dimuat; periksa ulang.');
  return (
    <section className="card" aria-label="Detail supplier">
      <div className="card-head">
        <h2 className="card-title" ref={heading} tabIndex={-1}>
          {s?.name ?? 'Supplier'}
        </h2>
        <button type="button" className="btn btn-sm" onClick={onClose}>
          Tutup
        </button>
      </div>
      <div className="card-body stack">
        <Notice text={notice} />
        <AsyncBoundary
          loading={detail.loading && s === null}
          error={detail.error}
          isEmpty={false}
          emptyTitle=""
          emptyText=""
          onRetry={detail.reload}
        >
          {s !== null &&
            (editing ? (
              <SupplierForm
                key={s.updatedAt}
                s={s}
                onSaved={() => refresh('Supplier tersimpan.')}
                onStale={onStale}
                onCancel={() => {
                  setEditing(false);
                  heading.current?.focus();
                }}
              />
            ) : (
              <>
                <dl className="kv">
                  <dt>Jenis</dt>
                  <dd>{SUPPLIER_TYPE_LABEL[s.supplierType]}</dd>
                  <dt>Status</dt>
                  <dd>{SUPPLIER_STATUS_LABEL[s.status]}</dd>
                  <dt>Kontak</dt>
                  <dd>
                    {[s.contactName, s.phone, s.email].filter((x) => x !== null).join(' · ') || '—'}
                  </dd>
                  <dt>Alamat</dt>
                  <dd>{s.address ?? '—'}</dd>
                  <dt>NPWP/identitas pajak</dt>
                  <dd>{s.taxId ?? '—'}</dd>
                  <dt>Termin pembayaran</dt>
                  <dd>{s.paymentTermDays} hari</dd>
                </dl>
                {canManage && (
                  <div className="row">
                    <button
                      type="button"
                      className="btn"
                      onClick={() => {
                        setNotice('');
                        setEditing(true);
                      }}
                    >
                      Ubah supplier
                    </button>
                  </div>
                )}
                <BankAccountSection
                  key={`bank:${s.updatedAt}`}
                  s={s}
                  editable={hasPermission('purchasing.payment.record')}
                  onSaved={() => refresh('Rekening supplier tersimpan.')}
                  onStale={onStale}
                />
              </>
            ))}
        </AsyncBoundary>
      </div>
    </section>
  );
}

const SUPPLIER_FIELDS = [
  'supplierType',
  'name',
  'contactName',
  'phone',
  'email',
  'address',
  'taxId',
  'paymentTermDays',
] as const;

function SupplierForm({
  s,
  onSaved,
  onStale,
  onCancel,
}: {
  /** `null` = supplier baru. */
  readonly s: Supplier | null;
  readonly onSaved: (supplierId: string) => void;
  readonly onStale: () => void;
  readonly onCancel: () => void;
}): JSX.Element {
  const [type, setType] = useState<SupplierType>(s?.supplierType ?? 'GOODS');
  const [status, setStatus] = useState<SupplierStatus>(s?.status ?? 'ACTIVE');
  const [f, setF] = useState({
    name: s?.name ?? '',
    contactName: s?.contactName ?? '',
    phone: s?.phone ?? '',
    email: s?.email ?? '',
    address: s?.address ?? '',
    taxId: s?.taxId ?? '',
    paymentTermDays: String(s?.paymentTermDays ?? 0),
  });
  const save = useMutationProcedure<Record<string, unknown>, SupplierWriteResult>(
    s === null ? PURCHASING_PROCEDURES.supplierCreate : PURCHASING_PROCEDURES.supplierUpdate,
    { idempotent: true },
  );
  useStale(save.error, onStale);
  const set = (patch: Partial<typeof f>): void => {
    setF((old) => ({ ...old, ...patch }));
    save.resetKey();
  };
  const submit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    const done = await save.run({
      ...f,
      paymentTermDays: /^\d{1,3}$/.test(f.paymentTermDays.trim())
        ? Number.parseInt(f.paymentTermDays, 10)
        : -1,
      ...(s === null
        ? { supplierType: type }
        : { supplierId: s.id, status, expectedUpdatedAt: s.updatedAt }),
    });
    if (done !== null) onSaved(done.supplierId);
  };
  const input = (
    name: keyof typeof f,
    label: string,
    maxLength: number,
    extra: { readonly hint?: string; readonly inputMode?: 'numeric' | 'tel' | 'email' } = {},
  ): JSX.Element => (
    <Field
      id={`sup-${name}`}
      label={label}
      error={save.error}
      {...(extra.hint === undefined ? {} : { hint: extra.hint })}
    >
      <input
        id={`sup-${name}`}
        className="input"
        maxLength={maxLength}
        {...(extra.inputMode === undefined ? {} : { inputMode: extra.inputMode })}
        value={f[name]}
        onChange={(e) => set({ [name]: e.target.value })}
      />
    </Field>
  );
  return (
    <form className="stack" onSubmit={(e) => void submit(e)}>
      <div className="grid-2">
        {s === null ? (
          <Field
            id="sup-supplierType"
            label="Jenis"
            hint="Tidak dapat diubah setelah disimpan."
            error={save.error}
          >
            <select
              id="sup-supplierType"
              className="select"
              value={type}
              onChange={(e) => {
                setType(e.target.value as SupplierType);
                save.resetKey();
              }}
            >
              {Object.entries(SUPPLIER_TYPE_LABEL).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </select>
          </Field>
        ) : (
          <Field
            id="sup-status"
            label="Status"
            hint="Supplier nonaktif tidak dapat dipakai di PO baru; PO yang sudah disetujui tetap berjalan."
            error={save.error}
          >
            <select
              id="sup-status"
              className="select"
              value={status}
              onChange={(e) => {
                setStatus(e.target.value as SupplierStatus);
                save.resetKey();
              }}
            >
              {Object.entries(SUPPLIER_STATUS_LABEL).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </select>
          </Field>
        )}
        {input('name', 'Nama', 120)}
        {input('contactName', 'Nama kontak (opsional)', 120)}
        {input('phone', 'Telepon (opsional)', 30, { inputMode: 'tel' })}
        {input('email', 'Email (opsional)', 254, { inputMode: 'email' })}
        {input('taxId', 'NPWP/identitas pajak (opsional)', 32)}
        {input('paymentTermDays', 'Termin pembayaran (hari)', 3, {
          inputMode: 'numeric',
          hint: '0 = tunai',
        })}
        {input('address', 'Alamat (opsional)', 500)}
      </div>
      <FormError error={save.error} fields={[...SUPPLIER_FIELDS, 'status']} />
      <div className="row">
        <SubmitButton
          pending={save.pending}
          disabled={f.name.trim() === ''}
          label="Simpan supplier"
          pendingLabel="Menyimpan…"
        />
        <button type="button" className="btn" disabled={save.pending} onClick={onCancel}>
          Batal
        </button>
      </div>
    </form>
  );
}

function BankAccountSection({
  s,
  editable,
  onSaved,
  onStale,
}: {
  readonly s: Supplier;
  readonly editable: boolean;
  readonly onSaved: () => void;
  readonly onStale: () => void;
}): JSX.Element {
  const b = s.bankAccount;
  const heading = useRef<HTMLHeadingElement>(null);
  const [open, setOpen] = useState(false);
  const [bankName, setBankName] = useState(b?.bankName ?? '');
  const [accountNumber, setAccountNumber] = useState('');
  const [accountHolder, setAccountHolder] = useState(b?.accountHolder ?? '');
  // Tanpa kunci idempotency: hash-nya membuat nomor rekening dapat ditebak (DEF-R1A-114).
  const save = useMutationProcedure<Record<string, unknown>, SupplierWriteResult>(
    PURCHASING_PROCEDURES.supplierSetBankAccount,
    { idempotent: false },
  );
  useStale(save.error, onStale);
  const submit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    const done = await save.run({
      supplierId: s.id,
      bankName,
      accountNumber,
      accountHolder,
      expectedUpdatedAt: s.updatedAt,
    });
    if (done !== null) onSaved();
  };
  return (
    <div className="stack-sm">
      <h3 className="card-title" ref={heading} tabIndex={-1}>
        Rekening supplier
      </h3>
      {b === null ? (
        <p className="small">Belum diisi.</p>
      ) : (
        <p className="small">
          {b.bankName}{' '}
          <span className="mono">{b.accountNumber ?? `••${b.accountNumberLast4}`}</span>
          {b.accountHolder !== undefined && ` a.n. ${b.accountHolder}`}
        </p>
      )}
      {!editable ? (
        <p className="small muted">Rekening diubah oleh Owner atau Finance.</p>
      ) : !open ? (
        <div className="row">
          <button type="button" className="btn btn-sm" onClick={() => setOpen(true)}>
            {b === null ? 'Isi rekening' : 'Ganti rekening'}
          </button>
        </div>
      ) : (
        <form className="stack-sm" onSubmit={(e) => void submit(e)}>
          <div className="grid-2">
            <Field id="bank-bankName" label="Bank" error={save.error}>
              <input
                id="bank-bankName"
                className="input"
                autoFocus
                maxLength={60}
                value={bankName}
                onChange={(e) => setBankName(e.target.value)}
              />
            </Field>
            <Field
              id="bank-accountNumber"
              label="Nomor rekening"
              hint="Cocokkan dengan dokumen supplier; perubahan rekening lewat chat sering dipalsukan."
              error={save.error}
            >
              <input
                id="bank-accountNumber"
                className="input mono"
                inputMode="numeric"
                autoComplete="off"
                maxLength={50}
                value={accountNumber}
                onChange={(e) => setAccountNumber(e.target.value)}
              />
            </Field>
            <Field id="bank-accountHolder" label="Atas nama" error={save.error}>
              <input
                id="bank-accountHolder"
                className="input"
                maxLength={120}
                value={accountHolder}
                onChange={(e) => setAccountHolder(e.target.value)}
              />
            </Field>
          </div>
          <FormError error={save.error} fields={['bankName', 'accountNumber', 'accountHolder']} />
          <div className="row">
            <SubmitButton
              pending={save.pending}
              label="Simpan rekening"
              pendingLabel="Menyimpan…"
            />
            <button
              type="button"
              className="btn"
              disabled={save.pending}
              onClick={() => {
                setOpen(false);
                setAccountNumber('');
                save.clearError();
                heading.current?.focus();
              }}
            >
              Batal
            </button>
          </div>
        </form>
      )}
    </div>
  );
}
