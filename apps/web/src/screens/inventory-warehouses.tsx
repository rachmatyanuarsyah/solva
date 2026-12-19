/**
 * SCR-019 tab "Gudang & lokasi" — baca + kelola (DEC-R1A-04, kontrak R1a `05`
 * §2.1, §5).
 *
 *  - Kelola gudang (tambah, ganti nama, jadikan default, aktif/nonaktif) tampil
 *    bila `context.me` memegang `inventory.warehouse.manage` (grant TENANT/COMPANY).
 *  - Kelola lokasi tampil dengan syarat yang sama. Pemegang permission lewat
 *    assignment WAREHOUSE/BRANCH tidak terlihat di `context.me` (P-05); mereka
 *    tetap dapat memakai procedure, tetapi tombolnya belum ditampilkan di sini.
 *  - Semua aturan (default tidak dapat dinonaktifkan, gudang bersaldo, lokasi
 *    sistem, dsb.) ditegakkan server; layar hanya menyembunyikan aksi yang pasti
 *    ditolak dan menampilkan pesan server untuk sisanya.
 *  - Setiap aksi status memakai konfirmasi dengan ringkasan dampak (§14.1).
 */
import { useState } from 'react';
import type { FormEvent } from 'react';
import { INVENTORY_PROCEDURES } from '../lib/contracts-inventory.js';
import type { Location, Warehouse } from '../lib/contracts-inventory.js';
import { useMutationProcedure, useQueryProcedure } from '../lib/use-procedure.js';
import { useSession } from '../lib/session.js';
import { isPermissionError } from '../lib/errors.js';
import { AsyncBoundary, Badge } from '../components/states.js';
import { ConfirmBar, Field, FormError, SubmitButton } from '../components/form.js';

const MANAGE = 'inventory.warehouse.manage';

type PendingAction =
  | { readonly kind: 'default'; readonly target: Warehouse }
  | { readonly kind: 'status'; readonly target: Warehouse; readonly to: 'ACTIVE' | 'INACTIVE' };

export function WarehousesCard({
  onChanged,
}: {
  /** Dipanggil setelah mutation sukses (daftar gudang layar induk ikut dimuat ulang). */
  readonly onChanged?: () => void;
}): JSX.Element {
  const { hasPermission } = useSession();
  const canManage = hasPermission(MANAGE);
  const [includeInactive, setIncludeInactive] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [action, setAction] = useState<PendingAction | null>(null);
  const list = useQueryProcedure<Warehouse[]>(INVENTORY_PROCEDURES.warehouseList, {
    includeInactive,
  });
  const setDefault = useMutationProcedure<{ warehouseId: string }, Warehouse>(
    INVENTORY_PROCEDURES.warehouseSetDefault,
    { idempotent: true },
  );
  const update = useMutationProcedure<Record<string, unknown>, Warehouse>(
    INVENTORY_PROCEDURES.warehouseUpdate,
    { idempotent: true },
  );
  const items = list.data ?? [];
  const selectedWarehouse = items.find((w) => w.id === selected) ?? null;
  const refresh = (): void => {
    list.reload();
    onChanged?.();
  };
  /** Buka konfirmasi: error dan kunci idempotency aksi sebelumnya dibuang (review #111). */
  const openAction = (next: PendingAction | null): void => {
    setDefault.clearError();
    update.clearError();
    setDefault.resetKey();
    update.resetKey();
    setAction(next);
  };

  const confirm = async (): Promise<void> => {
    if (action === null) return;
    // Versi terbaru dari daftar (bukan snapshot saat tombol diklik): rename atau
    // "Muat ulang" di antaranya tidak membuat konfirmasi gagal CONFLICT terus.
    const target = items.find((w) => w.id === action.target.id) ?? action.target;
    const done =
      action.kind === 'default'
        ? await setDefault.run({ warehouseId: target.id })
        : await update.run({
            warehouseId: target.id,
            status: action.to,
            expectedUpdatedAt: target.updatedAt,
          });
    if (done !== null) {
      setAction(null);
      refresh();
    }
  };

  return (
    <section className="card">
      <div className="card-head">
        <h2 className="card-title">Gudang</h2>
        <div className="filter-bar">
          <label className="row small">
            <input
              type="checkbox"
              checked={includeInactive}
              onChange={(e) => setIncludeInactive(e.target.checked)}
            />
            Tampilkan yang nonaktif
          </label>
          <button type="button" className="btn btn-sm" onClick={list.reload}>
            Muat ulang
          </button>
        </div>
      </div>
      <div className="card-body stack">
        <AsyncBoundary
          loading={list.loading && list.data === null}
          error={list.error}
          isEmpty={items.length === 0}
          emptyTitle="Tidak ada gudang"
          emptyText="Gudang MAIN dibuat otomatis saat company dibuat."
          onRetry={list.reload}
        >
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th scope="col">Kode</th>
                  <th scope="col">Nama</th>
                  <th scope="col">Jenis</th>
                  <th scope="col">Dapat dijual</th>
                  <th scope="col">Status</th>
                  {canManage && <th scope="col">Aksi</th>}
                </tr>
              </thead>
              <tbody>
                {items.map((w) => (
                  <tr key={w.id}>
                    <td>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        onClick={() => setSelected(selected === w.id ? null : w.id)}
                        aria-expanded={selected === w.id}
                      >
                        {w.code}
                      </button>
                      {w.isDefault && <Badge tone="success">default</Badge>}
                    </td>
                    <td>{w.name}</td>
                    <td className="small">
                      {w.type === 'IN_TRANSIT' ? (
                        <Badge tone="warning">Dalam perjalanan (sistem)</Badge>
                      ) : (
                        'Fisik'
                      )}
                    </td>
                    <td className="small">{w.isSellable ? 'Ya' : 'Tidak'}</td>
                    <td>
                      <Badge tone={w.status === 'ACTIVE' ? 'success' : 'neutral'}>
                        {w.status === 'ACTIVE' ? 'Aktif' : 'Nonaktif'}
                      </Badge>
                    </td>
                    {canManage && (
                      <td className="nowrap">
                        {w.type === 'PHYSICAL' &&
                          !w.isDefault &&
                          w.isSellable &&
                          w.status === 'ACTIVE' && (
                            <button
                              type="button"
                              className="btn btn-sm"
                              onClick={() => openAction({ kind: 'default', target: w })}
                              aria-label={`Jadikan ${w.code} gudang default`}
                            >
                              Jadikan default
                            </button>
                          )}
                        {w.type === 'PHYSICAL' && !w.isDefault && (
                          <button
                            type="button"
                            className="btn btn-ghost btn-sm"
                            aria-label={`${w.status === 'ACTIVE' ? 'Nonaktifkan' : 'Aktifkan'} gudang ${w.code}`}
                            onClick={() =>
                              openAction({
                                kind: 'status',
                                target: w,
                                to: w.status === 'ACTIVE' ? 'INACTIVE' : 'ACTIVE',
                              })
                            }
                          >
                            {w.status === 'ACTIVE' ? 'Nonaktifkan' : 'Aktifkan'}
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

        {action !== null && (
          <ConfirmBar
            title={
              action.kind === 'default'
                ? `Jadikan ${action.target.code} gudang default?`
                : `${action.to === 'INACTIVE' ? 'Nonaktifkan' : 'Aktifkan'} ${action.target.code}?`
            }
            impact={
              action.kind === 'default'
                ? [
                    'Gudang default dipakai bila order atau posting tidak menyebut gudang.',
                    'Gudang default sebelumnya tidak lagi menjadi default.',
                  ]
                : action.to === 'INACTIVE'
                  ? [
                      'Gudang nonaktif tidak menerima movement baru.',
                      'Ditolak bila gudang masih punya saldo atau reservasi aktif.',
                    ]
                  : ['Gudang kembali dapat menerima movement.']
            }
            confirmLabel={action.kind === 'default' ? 'Jadikan default' : 'Ya, lanjutkan'}
            pendingLabel="Menyimpan…"
            pending={setDefault.pending || update.pending}
            error={action.kind === 'default' ? setDefault.error : update.error}
            tone={action.kind === 'status' && action.to === 'INACTIVE' ? 'danger' : 'primary'}
            onConfirm={() => void confirm()}
            onCancel={() => openAction(null)}
          />
        )}

        {canManage && !isPermissionError(list.error) && <CreateWarehouseForm onCreated={refresh} />}

        {selectedWarehouse !== null && (
          <WarehouseDetail
            key={selectedWarehouse.id}
            warehouse={selectedWarehouse}
            canManage={canManage}
            onChanged={refresh}
          />
        )}
      </div>
    </section>
  );
}

function CreateWarehouseForm({ onCreated }: { readonly onCreated: () => void }): JSX.Element {
  const mutation = useMutationProcedure<Record<string, unknown>, Warehouse>(
    INVENTORY_PROCEDURES.warehouseCreate,
    { idempotent: true },
  );
  const [code, setCode] = useState('');
  const [name, setName] = useState('');
  const [isSellable, setIsSellable] = useState(true);

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    const created = await mutation.run({ code: code.trim(), name: name.trim(), isSellable });
    if (created !== null) {
      setCode('');
      setName('');
      setIsSellable(true);
      onCreated();
    }
  };

  return (
    <form className="stack-sm" onSubmit={(e) => void submit(e)} noValidate>
      <h3 className="card-title">Tambah gudang</h3>
      <div className="grid-2">
        <Field
          id="wh-new-code"
          name="code"
          label="Kode"
          error={mutation.error}
          hint="Huruf/angka/-/_, mis. GD-JKT"
        >
          <input
            id="wh-new-code"
            className="input mono"
            value={code}
            onChange={(e) => {
              setCode(e.target.value);
              mutation.resetKey();
            }}
          />
        </Field>
        <Field id="wh-new-name" name="name" label="Nama" error={mutation.error}>
          <input
            id="wh-new-name"
            className="input"
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              mutation.resetKey();
            }}
          />
        </Field>
      </div>
      <label className="row small">
        <input
          type="checkbox"
          checked={isSellable}
          onChange={(e) => {
            setIsSellable(e.target.checked);
            mutation.resetKey();
          }}
        />
        Stok gudang ini dapat dijual
      </label>
      <FormError error={mutation.error} fields={['code', 'name', 'isSellable']} />
      <div className="row">
        <SubmitButton
          pending={mutation.pending}
          disabled={code.trim() === '' || name.trim() === ''}
          label="Tambah gudang"
          pendingLabel="Menyimpan…"
        />
      </div>
      <p className="small muted">Lokasi default MAIN dibuat otomatis.</p>
    </form>
  );
}

function WarehouseDetail({
  warehouse,
  canManage,
  onChanged,
}: {
  readonly warehouse: Warehouse;
  readonly canManage: boolean;
  readonly onChanged: () => void;
}): JSX.Element {
  const rename = useMutationProcedure<Record<string, unknown>, Warehouse>(
    INVENTORY_PROCEDURES.warehouseUpdate,
    { idempotent: true },
  );
  const [name, setName] = useState(warehouse.name);

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    const done = await rename.run({
      warehouseId: warehouse.id,
      name: name.trim(),
      expectedUpdatedAt: warehouse.updatedAt,
    });
    if (done !== null) onChanged();
  };

  return (
    <div className="stack">
      <h3 className="card-title">
        {warehouse.code} — {warehouse.name}
      </h3>
      {canManage && (
        <form
          className="filter-bar"
          style={{ justifyContent: 'flex-start' }}
          onSubmit={(e) => void submit(e)}
          noValidate
        >
          <Field id={`wh-${warehouse.id}-name`} name="name" label="Ganti nama" error={rename.error}>
            <input
              id={`wh-${warehouse.id}-name`}
              className="input"
              value={name}
              onChange={(e) => {
                setName(e.target.value);
                rename.resetKey();
              }}
            />
          </Field>
          <SubmitButton
            pending={rename.pending}
            disabled={name.trim() === '' || name.trim() === warehouse.name}
            label="Simpan nama"
            pendingLabel="Menyimpan…"
            tone="default"
          />
        </form>
      )}
      {canManage && <FormError error={rename.error} fields={['name']} />}
      <LocationsPanel warehouse={warehouse} canManage={canManage} />
    </div>
  );
}

type LocationAction =
  | { readonly kind: 'default'; readonly target: Location }
  | {
      readonly kind: 'status';
      readonly target: Location;
      readonly to: 'ACTIVE' | 'INACTIVE';
    };

function LocationsPanel({
  warehouse,
  canManage,
}: {
  readonly warehouse: Warehouse;
  readonly canManage: boolean;
}): JSX.Element {
  const list = useQueryProcedure<Location[]>(INVENTORY_PROCEDURES.locationList, {
    warehouseId: warehouse.id,
    includeInactive: true,
  });
  const create = useMutationProcedure<Record<string, unknown>, Location>(
    INVENTORY_PROCEDURES.locationCreate,
    { idempotent: true },
  );
  const setDefault = useMutationProcedure<Record<string, unknown>, Location>(
    INVENTORY_PROCEDURES.locationSetDefault,
    { idempotent: true },
  );
  const update = useMutationProcedure<Record<string, unknown>, Location>(
    INVENTORY_PROCEDURES.locationUpdate,
    { idempotent: true },
  );
  const [code, setCode] = useState('');
  const [name, setName] = useState('');
  const [action, setAction] = useState<LocationAction | null>(null);
  const items = list.data ?? [];
  const manageable = canManage && warehouse.type === 'PHYSICAL';
  const openAction = (next: LocationAction | null): void => {
    setDefault.clearError();
    update.clearError();
    setDefault.resetKey();
    update.resetKey();
    setAction(next);
  };

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    const created = await create.run({
      warehouseId: warehouse.id,
      code: code.trim(),
      name: name.trim(),
    });
    if (created !== null) {
      setCode('');
      setName('');
      list.reload();
    }
  };

  const confirm = async (): Promise<void> => {
    if (action === null) return;
    const target = items.find((l) => l.id === action.target.id) ?? action.target;
    const done =
      action.kind === 'default'
        ? await setDefault.run({ warehouseId: warehouse.id, locationId: target.id })
        : await update.run({
            warehouseId: warehouse.id,
            locationId: target.id,
            status: action.to,
            expectedUpdatedAt: target.updatedAt,
          });
    if (done !== null) {
      setAction(null);
      list.reload();
    }
  };

  return (
    <div className="stack-sm">
      <h3 className="card-title">Lokasi</h3>
      <AsyncBoundary
        loading={list.loading && list.data === null}
        error={list.error}
        isEmpty={items.length === 0}
        emptyTitle="Tidak ada lokasi"
        emptyText="Setiap gudang wajib punya satu lokasi default."
        onRetry={list.reload}
      >
        <ul className="plain-list stack-sm">
          {items.map((l) => (
            <li key={l.id} className="row small">
              <strong className="mono">{l.code}</strong>
              <span>{l.name}</span>
              {l.isDefault && <Badge tone="success">default</Badge>}
              {l.isSystem && <Badge tone="warning">sistem</Badge>}
              {l.status !== 'ACTIVE' && <Badge tone="neutral">Nonaktif</Badge>}
              {manageable && !l.isSystem && !l.isDefault && l.status === 'ACTIVE' && (
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => openAction({ kind: 'default', target: l })}
                  aria-label={`Jadikan lokasi ${l.code} default`}
                >
                  Jadikan default
                </button>
              )}
              {manageable && !l.isSystem && !l.isDefault && (
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  aria-label={`${l.status === 'ACTIVE' ? 'Nonaktifkan' : 'Aktifkan'} lokasi ${l.code}`}
                  onClick={() =>
                    openAction({
                      kind: 'status',
                      target: l,
                      to: l.status === 'ACTIVE' ? 'INACTIVE' : 'ACTIVE',
                    })
                  }
                >
                  {l.status === 'ACTIVE' ? 'Nonaktifkan' : 'Aktifkan'}
                </button>
              )}
            </li>
          ))}
        </ul>
      </AsyncBoundary>

      {action !== null && (
        <ConfirmBar
          title={
            action.kind === 'default'
              ? `Jadikan ${action.target.code} lokasi default?`
              : `${action.to === 'INACTIVE' ? 'Nonaktifkan' : 'Aktifkan'} lokasi ${action.target.code}?`
          }
          impact={
            action.kind === 'default'
              ? ['Movement tanpa lokasi masuk ke lokasi default ini.']
              : action.to === 'INACTIVE'
                ? ['Ditolak bila lokasi masih punya saldo.']
                : ['Lokasi kembali dapat menerima movement.']
          }
          confirmLabel={action.kind === 'default' ? 'Jadikan default' : 'Ya, lanjutkan'}
          pendingLabel="Menyimpan…"
          pending={setDefault.pending || update.pending}
          error={action.kind === 'default' ? setDefault.error : update.error}
          tone={action.kind === 'status' && action.to === 'INACTIVE' ? 'danger' : 'primary'}
          onConfirm={() => void confirm()}
          onCancel={() => openAction(null)}
        />
      )}

      {manageable && !isPermissionError(list.error) && (
        <form className="stack-sm" onSubmit={(e) => void submit(e)} noValidate>
          <div className="grid-2">
            <Field
              id={`loc-${warehouse.id}-code`}
              name="code"
              label="Kode lokasi baru"
              error={create.error}
            >
              <input
                id={`loc-${warehouse.id}-code`}
                className="input mono"
                value={code}
                onChange={(e) => {
                  setCode(e.target.value);
                  create.resetKey();
                }}
              />
            </Field>
            <Field id={`loc-${warehouse.id}-name`} name="name" label="Nama" error={create.error}>
              <input
                id={`loc-${warehouse.id}-name`}
                className="input"
                value={name}
                onChange={(e) => {
                  setName(e.target.value);
                  create.resetKey();
                }}
              />
            </Field>
          </div>
          <FormError error={create.error} fields={['code', 'name']} />
          <div className="row">
            <SubmitButton
              pending={create.pending}
              disabled={code.trim() === '' || name.trim() === ''}
              label="Tambah lokasi"
              pendingLabel="Menyimpan…"
              tone="default"
            />
          </div>
        </form>
      )}
    </div>
  );
}
