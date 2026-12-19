/**
 * SCR-019 (bagian S3a, baca saja) — gudang, lokasi, saldo stok, riwayat
 * movement, reservasi. Kontrak R1a `05-kontrak-trpc-inventory.md` §2.1 dan §5.
 *
 * Batas yang disengaja:
 *  - Tanpa tombol adjustment (S3b) dan tanpa kelola gudang/lokasi (menunggu
 *    DEC-R1A-04 dan PR mutation gudang).
 *  - Saldo di produksi kosong sampai ada jalur masuk stok (kontrak 04 §0).
 *  - Akses dihitung server per gudang (P-05): pemegang scope WAREHOUSE/BRANCH
 *    tidak membawa `inventory.read` di `context.me`, jadi layar tidak menebak
 *    dari daftar permission — state "tanpa izin" datang dari jawaban server.
 *  - Nilai persediaan hanya tampil bila server mengirimnya (`inventory.cost.read`).
 *  - Gudang `IN_TRANSIT` tampil di daftar gudang bertanda, tidak pernah di pilihan
 *    filter gudang (kontrak 05 §5).
 *
 * Kuantitas dan uang = string desimal; waktu di zona waktu company.
 */
import { useCallback, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { INVENTORY_PROCEDURES, POSTING_TYPE_LABEL } from '../lib/contracts-inventory.js';
import type {
  BalanceRow,
  Location,
  Movement,
  Page,
  Reservation,
  Warehouse,
} from '../lib/contracts-inventory.js';
import { formatDateTime, formatDocumentDate, formatQuantity, formatRupiah } from '../lib/format.js';
import { useQueryProcedure } from '../lib/use-procedure.js';
import { useSession } from '../lib/session.js';
import { useCompanyTimeZone } from '../lib/company.js';
import { AsyncBoundary, Badge, Banner } from '../components/states.js';

type Tab = 'balances' | 'movements' | 'reservations' | 'warehouses';

const TABS: readonly { readonly key: Tab; readonly label: string }[] = [
  { key: 'balances', label: 'Saldo stok' },
  { key: 'movements', label: 'Riwayat movement' },
  { key: 'reservations', label: 'Reservasi' },
  { key: 'warehouses', label: 'Gudang & lokasi' },
];

const PAGE_SIZE = 50;

/** Tumpukan cursor: maju menyimpan cursor halaman berikutnya, mundur membuangnya. */
function useCursorPager(resetKey: string): {
  readonly cursor: string | undefined;
  readonly page: number;
  readonly next: (cursor: string) => void;
  readonly prev: () => void;
} {
  const [state, setState] = useState<{ key: string; stack: readonly string[] }>({
    key: resetKey,
    stack: [],
  });
  // Filter berubah → tumpukan lama DIBUANG (bukan hanya diabaikan), supaya
  // kembali ke filter sebelumnya mulai lagi dari halaman 1 (review #103).
  if (state.key !== resetKey) setState({ key: resetKey, stack: [] });
  const stack = state.key === resetKey ? state.stack : [];
  const next = useCallback(
    (c: string) => setState({ key: resetKey, stack: [...stack, c] }),
    [resetKey, stack],
  );
  const prev = useCallback(
    () => setState({ key: resetKey, stack: stack.slice(0, -1) }),
    [resetKey, stack],
  );
  return { cursor: stack[stack.length - 1], page: stack.length + 1, next, prev };
}

function Pager({
  page,
  nextCursor,
  onNext,
  onPrev,
}: {
  readonly page: number;
  readonly nextCursor: string | null | undefined;
  readonly onNext: (cursor: string) => void;
  readonly onPrev: () => void;
}): JSX.Element {
  return (
    <div className="row" style={{ justifyContent: 'flex-end' }}>
      <span className="small muted">Halaman {page}</span>
      <button type="button" className="btn btn-sm" onClick={onPrev} disabled={page === 1}>
        Sebelumnya
      </button>
      <button
        type="button"
        className="btn btn-sm"
        onClick={() => nextCursor && onNext(nextCursor)}
        disabled={!nextCursor}
      >
        Berikutnya
      </button>
    </div>
  );
}

/** Pilihan gudang untuk filter: hanya PHYSICAL (kontrak 05 §5). */
function WarehouseFilter({
  id,
  warehouses,
  value,
  onChange,
}: {
  readonly id: string;
  readonly warehouses: readonly Warehouse[];
  readonly value: string;
  readonly onChange: (value: string) => void;
}): JSX.Element {
  return (
    <>
      <label className="sr-only" htmlFor={id}>
        Gudang
      </label>
      <select id={id} className="select" value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">Semua gudang</option>
        {warehouses
          .filter((w) => w.type === 'PHYSICAL')
          .map((w) => (
            <option key={w.id} value={w.id}>
              {w.code} — {w.name}
            </option>
          ))}
      </select>
    </>
  );
}

export function InventoryScreen(): JSX.Element {
  const { me } = useSession();
  const timeZone = useCompanyTimeZone();
  const [tab, setTab] = useState<Tab>('balances');
  const warehouses = useQueryProcedure<Warehouse[]>(INVENTORY_PROCEDURES.warehouseList, {
    includeInactive: true,
  });
  const names = useMemo(() => {
    const map = new Map<string, string>();
    for (const w of warehouses.data ?? []) map.set(w.id, w.code);
    return map;
  }, [warehouses.data]);
  const whLabel = useCallback((id: string) => names.get(id) ?? id.slice(0, 8), [names]);

  if (me?.activeCompanyId === null) {
    return (
      <Banner tone="warning" title="Belum ada company aktif">
        <p>Pilih company di dashboard. Stok dikelola per company.</p>
      </Banner>
    );
  }
  if (timeZone === null) {
    return (
      <Banner tone="danger" title="Zona waktu company tidak diketahui">
        <p>Waktu tidak dapat ditampilkan dengan benar. Muat ulang halaman.</p>
      </Banner>
    );
  }

  let body: ReactNode;
  switch (tab) {
    case 'balances':
      body = <BalancesCard warehouses={warehouses.data ?? []} whLabel={whLabel} tz={timeZone} />;
      break;
    case 'movements':
      body = <MovementsCard warehouses={warehouses.data ?? []} whLabel={whLabel} tz={timeZone} />;
      break;
    case 'reservations':
      body = (
        <ReservationsCard warehouses={warehouses.data ?? []} whLabel={whLabel} tz={timeZone} />
      );
      break;
    default:
      body = <WarehousesCard />;
  }

  return (
    <div className="stack">
      <div className="page-head">
        <div>
          <h1 className="page-title">Stok dan gudang</h1>
          <p className="page-subtitle">
            Saldo dibaca dari ledger movement (satu sumber quantity). Penyesuaian stok dan stock
            opname menyusul.
          </p>
        </div>
      </div>
      <AsyncBoundary
        loading={warehouses.loading && warehouses.data === null}
        error={warehouses.error}
        isEmpty={(warehouses.data ?? []).length === 0}
        emptyTitle="Tidak ada gudang yang dapat Anda lihat"
        emptyText="Akses stok diberikan per gudang. Minta admin menambahkan gudang ke peran Anda."
        onRetry={warehouses.reload}
      >
        <div className="row" role="tablist" aria-label="Bagian stok">
          {TABS.map((t) => (
            <button
              key={t.key}
              type="button"
              role="tab"
              id={`inventory-tab-${t.key}`}
              aria-controls="inventory-tabpanel"
              aria-selected={tab === t.key}
              className={tab === t.key ? 'btn btn-primary btn-sm' : 'btn btn-sm'}
              onClick={() => setTab(t.key)}
            >
              {t.label}
            </button>
          ))}
        </div>
        <div role="tabpanel" id="inventory-tabpanel" aria-labelledby={`inventory-tab-${tab}`}>
          {body}
        </div>
      </AsyncBoundary>
    </div>
  );
}

interface ListProps {
  readonly warehouses: readonly Warehouse[];
  readonly whLabel: (id: string) => string;
  readonly tz: string;
}

function BalancesCard({ warehouses, whLabel, tz }: ListProps): JSX.Element {
  const [warehouseId, setWarehouseId] = useState('');
  const [searchDraft, setSearchDraft] = useState('');
  const [search, setSearch] = useState('');
  const [onlyNonZero, setOnlyNonZero] = useState(true);
  const filters = useMemo(
    () => ({
      ...(warehouseId === '' ? {} : { warehouseId }),
      ...(search === '' ? {} : { search }),
      onlyNonZero,
      limit: PAGE_SIZE,
    }),
    [warehouseId, search, onlyNonZero],
  );
  const pager = useCursorPager(JSON.stringify(filters));
  const page = useQueryProcedure<Page<BalanceRow>>(INVENTORY_PROCEDURES.balanceList, {
    ...filters,
    ...(pager.cursor === undefined ? {} : { cursor: pager.cursor }),
  });
  const items = page.data?.items ?? [];
  const showValue = items.some((r) => r.inventoryValue !== undefined);

  return (
    <section className="card">
      <div className="card-head">
        <h2 className="card-title">Saldo stok</h2>
        <form
          className="filter-bar"
          onSubmit={(e) => {
            e.preventDefault();
            setSearch(searchDraft.trim());
          }}
        >
          <WarehouseFilter
            id="bal-wh"
            warehouses={warehouses}
            value={warehouseId}
            onChange={setWarehouseId}
          />
          <label className="sr-only" htmlFor="bal-search">
            Cari SKU
          </label>
          <input
            id="bal-search"
            className="input"
            placeholder="Kode atau nama SKU"
            value={searchDraft}
            onChange={(e) => setSearchDraft(e.target.value)}
          />
          <button type="submit" className="btn btn-sm">
            Cari
          </button>
          <label className="row small">
            <input
              type="checkbox"
              checked={onlyNonZero}
              onChange={(e) => setOnlyNonZero(e.target.checked)}
            />
            Hanya yang bersaldo
          </label>
          <button type="button" className="btn btn-sm" onClick={page.reload}>
            Muat ulang
          </button>
        </form>
      </div>
      <div className="card-body stack">
        <AsyncBoundary
          loading={page.loading && page.data === null}
          error={page.error}
          isEmpty={items.length === 0}
          emptyTitle="Belum ada saldo"
          emptyText="Stok masuk lewat penerimaan barang, saldo awal, atau penyesuaian — fitur itu menyusul."
          onRetry={page.reload}
        >
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th scope="col">Gudang</th>
                  <th scope="col">SKU</th>
                  <th scope="col" className="num">
                    On hand
                  </th>
                  <th scope="col" className="num">
                    Direservasi
                  </th>
                  <th scope="col" className="num">
                    Tersedia
                  </th>
                  {showValue && (
                    <>
                      <th scope="col" className="num">
                        Nilai
                      </th>
                      <th scope="col" className="num">
                        Biaya rata-rata
                      </th>
                    </>
                  )}
                  <th scope="col">Diperbarui</th>
                </tr>
              </thead>
              <tbody>
                {items.map((r) => (
                  <tr key={`${r.warehouseId}|${r.skuId}`}>
                    <td className="small">{whLabel(r.warehouseId)}</td>
                    <td>
                      <div>{r.skuCode}</div>
                      <div className="small subtle">{r.skuName}</div>
                    </td>
                    <td className="num">{formatQuantity(r.onHand)}</td>
                    <td className="num">{formatQuantity(r.reserved)}</td>
                    <td className="num">{formatQuantity(r.available)}</td>
                    {showValue && (
                      <>
                        <td className="num">{formatRupiah(r.inventoryValue)}</td>
                        <td className="num">{formatRupiah(r.averageCost)}</td>
                      </>
                    )}
                    <td className="small nowrap">{formatDateTime(r.updatedAt, tz)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </AsyncBoundary>
        {/* Di luar boundary: saat halaman 2+ gagal, "Sebelumnya" tetap tersedia. */}
        {(pager.page > 1 || items.length > 0) && (
          <Pager
            page={pager.page}
            nextCursor={page.data?.nextCursor}
            onNext={pager.next}
            onPrev={pager.prev}
          />
        )}
      </div>
    </section>
  );
}

function MovementsCard({ warehouses, whLabel, tz }: ListProps): JSX.Element {
  const [warehouseId, setWarehouseId] = useState('');
  const [postingType, setPostingType] = useState('');
  const filters = useMemo(
    () => ({
      ...(warehouseId === '' ? {} : { warehouseId }),
      ...(postingType === '' ? {} : { postingType }),
      limit: PAGE_SIZE,
    }),
    [warehouseId, postingType],
  );
  const pager = useCursorPager(JSON.stringify(filters));
  const page = useQueryProcedure<Page<Movement>>(INVENTORY_PROCEDURES.movementList, {
    ...filters,
    ...(pager.cursor === undefined ? {} : { cursor: pager.cursor }),
  });
  const items = page.data?.items ?? [];

  return (
    <section className="card">
      <div className="card-head">
        <h2 className="card-title">Riwayat movement</h2>
        <div className="filter-bar">
          <WarehouseFilter
            id="mov-wh"
            warehouses={warehouses}
            value={warehouseId}
            onChange={setWarehouseId}
          />
          <label className="sr-only" htmlFor="mov-type">
            Jenis posting
          </label>
          <select
            id="mov-type"
            className="select"
            value={postingType}
            onChange={(e) => setPostingType(e.target.value)}
          >
            <option value="">Semua jenis</option>
            {Object.entries(POSTING_TYPE_LABEL).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </select>
          <button type="button" className="btn btn-sm" onClick={page.reload}>
            Muat ulang
          </button>
        </div>
      </div>
      <div className="card-body stack">
        <AsyncBoundary
          loading={page.loading && page.data === null}
          error={page.error}
          isEmpty={items.length === 0}
          emptyTitle="Belum ada movement"
          emptyText="Setiap perubahan stok tercatat di sini dan tidak pernah diubah atau dihapus."
          onRetry={page.reload}
        >
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th scope="col">Waktu posting</th>
                  <th scope="col">Jenis</th>
                  <th scope="col">Gudang</th>
                  <th scope="col">SKU</th>
                  <th scope="col">Movement</th>
                  <th scope="col" className="num">
                    Qty
                  </th>
                  <th scope="col">Tgl dokumen</th>
                </tr>
              </thead>
              <tbody>
                {items.map((m) => (
                  <tr key={m.id}>
                    <td className="small nowrap">{formatDateTime(m.postedAt, tz)}</td>
                    <td className="small">
                      {POSTING_TYPE_LABEL[m.postingType] ?? m.postingType}
                      {m.reversalOfId !== null && <Badge tone="warning">dibalik</Badge>}
                    </td>
                    <td className="small">{whLabel(m.warehouseId)}</td>
                    <td>
                      <div className="small">{m.skuCode}</div>
                      <div className="small subtle">{m.skuName}</div>
                    </td>
                    <td className="small">{m.movementType}</td>
                    <td className="num">{formatQuantity(m.quantityDelta)}</td>
                    <td className="small nowrap">{formatDocumentDate(m.documentDate)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </AsyncBoundary>
        {/* Di luar boundary: saat halaman 2+ gagal, "Sebelumnya" tetap tersedia. */}
        {(pager.page > 1 || items.length > 0) && (
          <Pager
            page={pager.page}
            nextCursor={page.data?.nextCursor}
            onNext={pager.next}
            onPrev={pager.prev}
          />
        )}
      </div>
    </section>
  );
}

function ReservationsCard({ warehouses, whLabel, tz }: ListProps): JSX.Element {
  const [warehouseId, setWarehouseId] = useState('');
  const [status, setStatus] = useState<'' | 'ACTIVE' | 'CLOSED'>('ACTIVE');
  const filters = useMemo(
    () => ({
      ...(warehouseId === '' ? {} : { warehouseId }),
      ...(status === '' ? {} : { status }),
      limit: PAGE_SIZE,
    }),
    [warehouseId, status],
  );
  const pager = useCursorPager(JSON.stringify(filters));
  const page = useQueryProcedure<Page<Reservation>>(INVENTORY_PROCEDURES.reservationList, {
    ...filters,
    ...(pager.cursor === undefined ? {} : { cursor: pager.cursor }),
  });
  const items = page.data?.items ?? [];

  return (
    <section className="card">
      <div className="card-head">
        <h2 className="card-title">Reservasi</h2>
        <div className="filter-bar">
          <WarehouseFilter
            id="rsv-wh"
            warehouses={warehouses}
            value={warehouseId}
            onChange={setWarehouseId}
          />
          <label className="sr-only" htmlFor="rsv-status">
            Status
          </label>
          <select
            id="rsv-status"
            className="select"
            value={status}
            onChange={(e) => setStatus(e.target.value as '' | 'ACTIVE' | 'CLOSED')}
          >
            <option value="">Semua status</option>
            <option value="ACTIVE">ACTIVE</option>
            <option value="CLOSED">CLOSED</option>
          </select>
          <button type="button" className="btn btn-sm" onClick={page.reload}>
            Muat ulang
          </button>
        </div>
      </div>
      <div className="card-body stack">
        <AsyncBoundary
          loading={page.loading && page.data === null}
          error={page.error}
          isEmpty={items.length === 0}
          emptyTitle="Tidak ada reservasi"
          emptyText="Reservasi dibuat otomatis oleh order; layar ini hanya membaca."
          onRetry={page.reload}
        >
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th scope="col">Dibuat</th>
                  <th scope="col">Gudang</th>
                  <th scope="col">SKU</th>
                  <th scope="col">Sumber</th>
                  <th scope="col" className="num">
                    Qty
                  </th>
                  <th scope="col" className="num">
                    Sisa
                  </th>
                  <th scope="col">Status</th>
                  <th scope="col">Kedaluwarsa</th>
                </tr>
              </thead>
              <tbody>
                {items.map((r) => (
                  <tr key={r.id}>
                    <td className="small nowrap">{formatDateTime(r.createdAt, tz)}</td>
                    <td className="small">{whLabel(r.warehouseId)}</td>
                    <td>
                      <div className="small">{r.skuCode}</div>
                      <div className="small subtle">{r.skuName}</div>
                    </td>
                    <td className="small">{r.sourceType}</td>
                    <td className="num">{formatQuantity(r.quantity)}</td>
                    <td className="num">{formatQuantity(r.quantityRemaining)}</td>
                    <td>
                      <Badge tone={r.status === 'ACTIVE' ? 'success' : 'neutral'}>{r.status}</Badge>
                    </td>
                    <td className="small nowrap">{formatDateTime(r.expiresAt, tz)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </AsyncBoundary>
        {/* Di luar boundary: saat halaman 2+ gagal, "Sebelumnya" tetap tersedia. */}
        {(pager.page > 1 || items.length > 0) && (
          <Pager
            page={pager.page}
            nextCursor={page.data?.nextCursor}
            onNext={pager.next}
            onPrev={pager.prev}
          />
        )}
      </div>
    </section>
  );
}

function WarehousesCard(): JSX.Element {
  const [includeInactive, setIncludeInactive] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const list = useQueryProcedure<Warehouse[]>(INVENTORY_PROCEDURES.warehouseList, {
    includeInactive,
  });
  const items = list.data ?? [];

  return (
    <section className="card">
      <div className="card-head">
        <h2 className="card-title">Gudang</h2>
        <div className="row">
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
                      <Badge tone={w.status === 'ACTIVE' ? 'success' : 'neutral'}>{w.status}</Badge>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {selected !== null && <LocationsPanel warehouseId={selected} />}
        </AsyncBoundary>
      </div>
    </section>
  );
}

function LocationsPanel({ warehouseId }: { readonly warehouseId: string }): JSX.Element {
  const list = useQueryProcedure<Location[]>(INVENTORY_PROCEDURES.locationList, {
    warehouseId,
    includeInactive: true,
  });
  const items = list.data ?? [];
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
              <strong>{l.code}</strong>
              <span>{l.name}</span>
              {l.isDefault && <Badge tone="success">default</Badge>}
              {l.isSystem && <Badge tone="warning">sistem</Badge>}
              {l.status !== 'ACTIVE' && <Badge tone="neutral">{l.status}</Badge>}
            </li>
          ))}
        </ul>
      </AsyncBoundary>
    </div>
  );
}
