/**
 * SCR-016 — Katalog dan SKU (FR-034, FR-035, FR-036, FR-038).
 *
 * Procedure (kontrak R1a `02` §2.1): `catalog.uom.*`, `catalog.category.*`,
 * `catalog.brand.*`, `catalog.product.*`, `catalog.sku.create`,
 * `catalog.sku.setUomConversion`. Semua `companyProcedure`: company aktif
 * ditentukan sesi; layar tidak pernah mengirim `tenantId`/`companyId`.
 *
 * Belum di layar ini (menyusul, bukan dikarang): varian (`catalog.variant.upsert`),
 * ubah produk/SKU
 * (`*.update` dengan `expectedUpdatedAt`).
 *
 * State per bagian: loading, kosong, error, tanpa izin, dan aksi nonaktif
 * selama request berjalan.
 */
import { useCallback, useMemo, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { R1A_PROCEDURES } from '../lib/contracts-r1a.js';
import type {
  Brand,
  Category,
  Product,
  ProductDetail,
  ProductPage,
  ProductStatus,
  Sku,
  TaxCategory,
  Uom,
} from '../lib/contracts-r1a.js';
import { callProcedure } from '../lib/trpc.js';
import {
  formatDateTime,
  formatQuantity,
  formatRupiah,
  parseQuantityInput,
  parseRupiahInput,
} from '../lib/format.js';
import { useMutationProcedure, useQueryProcedure } from '../lib/use-procedure.js';
import { useSession } from '../lib/session.js';
import { useCompanyTimeZone } from '../lib/company.js';
import { isApiError, isPermissionError } from '../lib/errors.js';
import { ProductMediaCard } from './product-media.js';
import { AsyncBoundary, Badge, Banner, PermissionState, Spinner } from '../components/states.js';
import { ConfirmBar, Field, FormError, SubmitButton } from '../components/form.js';

type Tab = 'products' | 'master';

const STATUS_TONE: Record<ProductStatus, 'neutral' | 'success' | 'warning'> = {
  DRAFT: 'neutral',
  ACTIVE: 'success',
  ARCHIVED: 'warning',
};

export function CatalogScreen(): JSX.Element {
  const { hasPermission, me } = useSession();
  const [tab, setTab] = useState<Tab>('products');
  const timeZone = useCompanyTimeZone();

  if (!hasPermission('catalog.read')) {
    return <PermissionState />;
  }
  if (me?.activeCompanyId === null) {
    return (
      <Banner tone="warning" title="Belum ada company aktif">
        <p>Pilih company di dashboard. Katalog dikelola per company.</p>
      </Banner>
    );
  }

  if (timeZone === null) {
    return (
      <Banner tone="danger" title="Zona waktu company tidak diketahui">
        <p>Waktu tidak dapat ditampilkan atau disimpan dengan benar. Muat ulang halaman.</p>
      </Banner>
    );
  }

  return (
    <div className="stack">
      <div className="page-head">
        <div>
          <h1 className="page-title">Katalog dan SKU</h1>
          <p className="page-subtitle">
            Produk, SKU, barcode, satuan dasar, dan konversi satuan untuk company aktif.
          </p>
        </div>
      </div>
      <div className="row" role="tablist" aria-label="Bagian katalog">
        {(
          [
            ['products', 'Produk & SKU'],
            ['master', 'Satuan, kategori, brand'],
          ] as const
        ).map(([key, label]) => (
          <button
            key={key}
            type="button"
            role="tab"
            id={`catalog-tab-${key}`}
            aria-controls="catalog-tabpanel"
            aria-selected={tab === key}
            className={tab === key ? 'btn btn-primary btn-sm' : 'btn btn-sm'}
            onClick={() => setTab(key)}
          >
            {label}
          </button>
        ))}
      </div>
      <div role="tabpanel" id="catalog-tabpanel" aria-labelledby={`catalog-tab-${tab}`}>
        {tab === 'products' ? <ProductsTab /> : <MasterTab />}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Produk
// ---------------------------------------------------------------------------

function ProductsTab(): JSX.Element {
  const { hasPermission } = useSession();
  const canManage = hasPermission('catalog.manage');
  const [selected, setSelected] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [refresh, setRefresh] = useState(0);

  if (selected !== null) {
    return (
      <ProductDetailCard
        productId={selected}
        canManage={canManage}
        onBack={() => {
          setSelected(null);
          setRefresh((n) => n + 1);
        }}
      />
    );
  }

  return (
    <div className="stack">
      {canManage && creating && (
        <CreateProductCard
          onCancel={() => setCreating(false)}
          onCreated={(product) => {
            setCreating(false);
            setSelected(product.id);
          }}
        />
      )}
      <ProductListCard
        key={refresh}
        canManage={canManage}
        creating={creating}
        onCreate={() => setCreating(true)}
        onSelect={setSelected}
      />
    </div>
  );
}

function ProductListCard({
  canManage,
  creating,
  onCreate,
  onSelect,
}: {
  readonly canManage: boolean;
  readonly creating: boolean;
  readonly onCreate: () => void;
  readonly onSelect: (id: string) => void;
}): JSX.Element {
  const tz = useCompanyTimeZone() ?? 'UTC';
  const [status, setStatus] = useState<ProductStatus | ''>('');
  const [draft, setDraft] = useState('');
  const [search, setSearch] = useState('');
  const [pages, setPages] = useState<readonly Product[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreError, setMoreError] = useState<unknown>(null);

  const filter = useMemo(
    () => ({
      ...(status === '' ? {} : { status }),
      ...(search === '' ? {} : { search }),
      limit: 50,
    }),
    [status, search],
  );
  const first = useQueryProcedure<ProductPage>(R1A_PROCEDURES.productList, filter);
  const items = useMemo(() => [...(first.data?.items ?? []), ...pages], [first.data, pages]);
  const nextCursor = pages.length > 0 ? cursor : (first.data?.nextCursor ?? null);

  // Generasi paginasi: jawaban "Muat lagi" dari filter lama diabaikan.
  const generation = useRef(0);
  const resetPaging = (): void => {
    generation.current += 1;
    setPages([]);
    setCursor(null);
    setMoreError(null);
  };

  const loadMore = async (): Promise<void> => {
    if (nextCursor === null) return;
    const gen = generation.current;
    setLoadingMore(true);
    setMoreError(null);
    try {
      const page = await callProcedure<ProductPage>(R1A_PROCEDURES.productList, {
        ...filter,
        cursor: nextCursor,
      });
      if (gen !== generation.current) return;
      setPages((prev) => [...prev, ...page.items]);
      setCursor(page.nextCursor);
    } catch (error) {
      if (gen === generation.current) setMoreError(error);
    } finally {
      setLoadingMore(false);
    }
  };

  const filtered = status !== '' || search !== '';

  return (
    <section className="card">
      <div className="card-head">
        <h2 className="card-title">Produk</h2>
        <div className="row">
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => (resetPaging(), first.reload())}
          >
            Muat ulang
          </button>
          {canManage && !creating && (
            <button type="button" className="btn btn-primary btn-sm" onClick={onCreate}>
              Produk baru
            </button>
          )}
        </div>
      </div>
      <div className="card-body stack">
        <form
          className="row"
          role="search"
          onSubmit={(event) => {
            event.preventDefault();
            resetPaging();
            setSearch(draft.trim());
          }}
        >
          <label className="sr-only" htmlFor="product-filter-search">
            Cari
          </label>
          <input
            id="product-filter-search"
            className="input"
            placeholder="Cari nama, slug, atau kode SKU"
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
          />
          <label className="sr-only" htmlFor="product-filter-status">
            Status
          </label>
          <select
            id="product-filter-status"
            className="select"
            value={status}
            onChange={(event) => {
              resetPaging();
              setStatus(event.target.value as ProductStatus | '');
            }}
          >
            <option value="">Semua status</option>
            <option value="DRAFT">DRAFT</option>
            <option value="ACTIVE">ACTIVE</option>
            <option value="ARCHIVED">ARCHIVED</option>
          </select>
          <button type="submit" className="btn btn-sm">
            Terapkan
          </button>
        </form>

        <AsyncBoundary
          loading={first.loading && first.data === null}
          error={first.error}
          isEmpty={items.length === 0}
          emptyTitle={filtered ? 'Tidak ada produk yang cocok' : 'Belum ada produk'}
          emptyText={
            filtered
              ? 'Ubah kata kunci atau status.'
              : canManage
                ? 'Buat produk pertama, lalu tambahkan SKU dan aktifkan.'
                : 'Produk akan muncul setelah dibuat oleh pengelola katalog.'
          }
          onRetry={first.reload}
        >
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th scope="col">Nama</th>
                  <th scope="col">Slug</th>
                  <th scope="col">Status</th>
                  <th scope="col">Diubah</th>
                </tr>
              </thead>
              <tbody>
                {items.map((p) => (
                  <tr key={p.id}>
                    <td>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        onClick={() => onSelect(p.id)}
                      >
                        {p.name}
                      </button>
                    </td>
                    <td className="mono small">{p.slug}</td>
                    <td>
                      <Badge tone={STATUS_TONE[p.status]}>{p.status}</Badge>
                    </td>
                    <td className="small nowrap">{formatDateTime(p.updatedAt, tz)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {moreError !== null && <FormError error={moreError} fields={[]} />}
          {nextCursor !== null && (
            <button
              type="button"
              className="btn btn-sm"
              disabled={loadingMore}
              onClick={() => void loadMore()}
            >
              {loadingMore ? <Spinner /> : null}
              {loadingMore ? 'Memuat…' : 'Muat lagi'}
            </button>
          )}
        </AsyncBoundary>
      </div>
    </section>
  );
}

function CreateProductCard({
  onCancel,
  onCreated,
}: {
  readonly onCancel: () => void;
  readonly onCreated: (product: Product) => void;
}): JSX.Element {
  const categories = useQueryProcedure<Category[]>(R1A_PROCEDURES.categoryList, {});
  const brands = useQueryProcedure<Brand[]>(R1A_PROCEDURES.brandList, {});
  const mutation = useMutationProcedure<Record<string, unknown>, Product>(
    R1A_PROCEDURES.productCreate,
    { idempotent: true },
  );
  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [description, setDescription] = useState('');
  const [categoryId, setCategoryId] = useState('');
  const [brandId, setBrandId] = useState('');

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    const product = await mutation.run({
      name: name.trim(),
      ...(slug.trim() === '' ? {} : { slug: slug.trim() }),
      ...(description.trim() === '' ? {} : { description: description.trim() }),
      ...(categoryId === '' ? {} : { primaryCategoryId: categoryId }),
      ...(brandId === '' ? {} : { brandId }),
    });
    if (product !== null) onCreated(product);
  };

  return (
    <section className="card">
      <div className="card-head">
        <h2 className="card-title">Produk baru</h2>
        <Badge tone="neutral">Dibuat sebagai DRAFT</Badge>
      </div>
      <form className="card-body stack" onSubmit={(e) => void submit(e)} noValidate>
        <div className="grid-2">
          <Field id="product-name" label="Nama produk" error={mutation.error}>
            <input
              id="product-name"
              className="input"
              required
              value={name}
              onChange={(e) => {
                mutation.resetKey();
                setName(e.target.value);
              }}
            />
          </Field>
          <Field
            id="product-slug"
            label="Slug (opsional)"
            hint="Kosongkan untuk dibuat dari nama."
            error={mutation.error}
          >
            <input
              id="product-slug"
              className="input mono"
              value={slug}
              onChange={(e) => {
                mutation.resetKey();
                setSlug(e.target.value);
              }}
            />
          </Field>
          <Field id="product-primaryCategoryId" label="Kategori utama" error={mutation.error}>
            <select
              id="product-primaryCategoryId"
              className="select"
              value={categoryId}
              disabled={categories.loading}
              onChange={(e) => {
                mutation.resetKey();
                setCategoryId(e.target.value);
              }}
            >
              <option value="">— tanpa kategori —</option>
              {(categories.data ?? []).map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </Field>
          <Field id="product-brandId" label="Brand" error={mutation.error}>
            <select
              id="product-brandId"
              className="select"
              value={brandId}
              disabled={brands.loading}
              onChange={(e) => {
                mutation.resetKey();
                setBrandId(e.target.value);
              }}
            >
              <option value="">— tanpa brand —</option>
              {(brands.data ?? []).map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name}
                </option>
              ))}
            </select>
          </Field>
        </div>
        <Field id="product-description" label="Deskripsi (opsional)" error={mutation.error}>
          <textarea
            id="product-description"
            className="input"
            rows={3}
            value={description}
            onChange={(e) => {
              mutation.resetKey();
              setDescription(e.target.value);
            }}
          />
        </Field>
        {(categories.error !== null || brands.error !== null) && (
          <p className="field-error">
            Daftar kategori/brand gagal dimuat; produk tetap bisa dibuat.
          </p>
        )}
        <FormError
          error={mutation.error}
          fields={['name', 'slug', 'description', 'primaryCategoryId', 'brandId']}
        />
        <div className="row">
          <SubmitButton
            pending={mutation.pending}
            disabled={name.trim() === ''}
            label="Simpan produk"
            pendingLabel="Menyimpan…"
          />
          <button
            type="button"
            className="btn btn-ghost"
            onClick={onCancel}
            disabled={mutation.pending}
          >
            Batal
          </button>
        </div>
      </form>
    </section>
  );
}

function ProductDetailCard({
  productId,
  canManage,
  onBack,
}: {
  readonly productId: string;
  readonly canManage: boolean;
  readonly onBack: () => void;
}): JSX.Element {
  const tz = useCompanyTimeZone() ?? 'UTC';
  const product = useQueryProcedure<ProductDetail>(R1A_PROCEDURES.productGet, { productId });
  const uoms = useQueryProcedure<Uom[]>(R1A_PROCEDURES.uomList, {});
  const [confirm, setConfirm] = useState<'activate' | 'archive' | null>(null);
  const activate = useMutationProcedure<{ productId: string }, Product>(
    R1A_PROCEDURES.productActivate,
    { idempotent: true },
  );
  const archive = useMutationProcedure<{ productId: string }, Product>(
    R1A_PROCEDURES.productArchive,
    { idempotent: true },
  );

  const uomCode = useCallback(
    (id: string) => uoms.data?.find((u) => u.id === id)?.code ?? '—',
    [uoms.data],
  );

  const runStatus = async (kind: 'activate' | 'archive'): Promise<void> => {
    const m = kind === 'activate' ? activate : archive;
    const result = await m.run({ productId });
    if (result !== null) {
      setConfirm(null);
      product.reload();
    }
  };

  const p = product.data;
  const activeSkus = p?.skus.filter((s) => s.status === 'ACTIVE').length ?? 0;

  return (
    <div className="stack">
      <div className="row">
        <button type="button" className="btn btn-ghost btn-sm" onClick={onBack}>
          ← Daftar produk
        </button>
      </div>
      <AsyncBoundary
        loading={product.loading && product.data === null}
        error={product.error}
        isEmpty={false}
        emptyTitle=""
        emptyText=""
        onRetry={product.reload}
      >
        {p !== null && (
          <>
            <section className="card">
              <div className="card-head">
                <h2 className="card-title">{p.name}</h2>
                <Badge tone={STATUS_TONE[p.status]}>{p.status}</Badge>
              </div>
              <div className="card-body stack">
                <dl className="kv">
                  <dt>Slug</dt>
                  <dd className="mono">{p.slug}</dd>
                  <dt>Deskripsi</dt>
                  <dd>{p.description ?? '—'}</dd>
                  <dt>Diubah</dt>
                  <dd>{formatDateTime(p.updatedAt, tz)}</dd>
                </dl>
                {canManage && confirm === null && (
                  <div className="row">
                    {p.status === 'DRAFT' && (
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        disabled={activeSkus === 0}
                        title={
                          activeSkus === 0 ? 'Butuh minimal satu SKU ACTIVE (INV-C4)' : undefined
                        }
                        onClick={() => setConfirm('activate')}
                      >
                        Aktifkan
                      </button>
                    )}
                    {p.status === 'ACTIVE' && (
                      <button
                        type="button"
                        className="btn btn-danger btn-sm"
                        onClick={() => setConfirm('archive')}
                      >
                        Arsipkan
                      </button>
                    )}
                    {p.status === 'DRAFT' && activeSkus === 0 && (
                      <span className="small muted">Tambahkan SKU dulu sebelum mengaktifkan.</span>
                    )}
                  </div>
                )}
                {confirm === 'activate' && (
                  <ConfirmBar
                    title="Aktifkan produk?"
                    impact={[
                      `Status DRAFT → ACTIVE; ${String(activeSkus)} SKU aktif dapat dijual.`,
                      'Produk tampil di storefront; mengubah slug nanti membuat redirect 301 dari alamat lama.',
                    ]}
                    confirmLabel="Ya, aktifkan"
                    pendingLabel="Mengaktifkan…"
                    pending={activate.pending}
                    error={activate.error}
                    onConfirm={() => void runStatus('activate')}
                    onCancel={() => (activate.clearError(), setConfirm(null))}
                  />
                )}
                {confirm === 'archive' && (
                  <ConfirmBar
                    tone="danger"
                    title="Arsipkan produk?"
                    impact={[
                      'Status ACTIVE → ARCHIVED; semua SKU produk ini tidak dapat dijual.',
                      'Tidak dapat dikembalikan ke ACTIVE dari layar ini.',
                    ]}
                    confirmLabel="Ya, arsipkan"
                    pendingLabel="Mengarsipkan…"
                    pending={archive.pending}
                    error={archive.error}
                    onConfirm={() => void runStatus('archive')}
                    onCancel={() => (archive.clearError(), setConfirm(null))}
                  />
                )}
              </div>
            </section>

            <section className="card">
              <div className="card-head">
                <h2 className="card-title">SKU</h2>
                <Badge tone="neutral">{`${String(p.skus.length)} SKU`}</Badge>
              </div>
              <div className="card-body stack">
                {p.skus.length === 0 ? (
                  <p className="muted small">
                    Belum ada SKU. Produk tanpa SKU ACTIVE tidak dapat diaktifkan.
                  </p>
                ) : (
                  <div className="table-wrap">
                    <table className="table">
                      <thead>
                        <tr>
                          <th scope="col">Kode</th>
                          <th scope="col">Nama</th>
                          <th scope="col">Satuan dasar</th>
                          <th scope="col">Stok dilacak</th>
                          <th scope="col">Harga dasar</th>
                          <th scope="col">Pajak</th>
                          <th scope="col">Barcode</th>
                          <th scope="col">Status</th>
                        </tr>
                      </thead>
                      <tbody>
                        {p.skus.map((s) => (
                          <tr key={s.id}>
                            <td className="mono nowrap">{s.skuCode}</td>
                            <td>{s.name}</td>
                            <td className="mono">{uomCode(s.baseUomId)}</td>
                            <td>{s.trackInventory ? 'Ya' : 'Tidak'}</td>
                            <td className="nowrap">{formatRupiah(s.basePrice)}</td>
                            <td>{s.taxCategory}</td>
                            <td className="mono small">{s.barcodes.join(', ') || '—'}</td>
                            <td>
                              <Badge tone={s.status === 'ACTIVE' ? 'success' : 'neutral'}>
                                {s.status}
                              </Badge>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
                {canManage && p.status !== 'ARCHIVED' && (
                  <CreateSkuForm
                    productId={p.id}
                    uoms={uoms.data ?? []}
                    uomsLoading={uoms.loading}
                    uomsError={uoms.error}
                    onCreated={product.reload}
                  />
                )}
                {canManage && p.skus.length > 0 && (
                  <UomConversionForm skus={p.skus} uoms={uoms.data ?? []} />
                )}
              </div>
            </section>

            <ProductMediaCard productId={p.id} skus={p.skus} />
          </>
        )}
      </AsyncBoundary>
    </div>
  );
}

function CreateSkuForm({
  productId,
  uoms,
  uomsLoading,
  uomsError,
  onCreated,
}: {
  readonly productId: string;
  readonly uoms: readonly Uom[];
  readonly uomsLoading: boolean;
  readonly uomsError: unknown;
  readonly onCreated: () => void;
}): JSX.Element {
  const mutation = useMutationProcedure<Record<string, unknown>, Sku>(R1A_PROCEDURES.skuCreate, {
    idempotent: true,
  });
  const [skuCode, setSkuCode] = useState('');
  const [name, setName] = useState('');
  const [baseUomId, setBaseUomId] = useState('');
  const [trackInventory, setTrackInventory] = useState(true);
  const [basePrice, setBasePrice] = useState('');
  const [taxCategory, setTaxCategory] = useState<TaxCategory>('STANDARD');
  const [barcodes, setBarcodes] = useState('');
  const [localError, setLocalError] = useState<string | null>(null);

  const edit =
    <T,>(setter: (v: T) => void) =>
    (value: T): void => {
      mutation.resetKey();
      setLocalError(null);
      setter(value);
    };

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    const price = basePrice.trim() === '' ? null : parseRupiahInput(basePrice);
    if (basePrice.trim() !== '' && price === null) {
      setLocalError(
        'Harga dasar tidak sah. Titik = ribuan, koma = desimal. Contoh: 15000, 15.000 atau 15.000,50',
      );
      return;
    }
    const codes = barcodes
      .split(/[\s,]+/)
      .map((c) => c.trim())
      .filter((c) => c !== '');
    const sku = await mutation.run({
      productId,
      skuCode: skuCode.trim(),
      name: name.trim(),
      baseUomId,
      trackInventory,
      taxCategory,
      ...(price === null ? {} : { basePrice: price }),
      ...(codes.length === 0 ? {} : { barcodes: codes }),
    });
    if (sku !== null) {
      setSkuCode('');
      setName('');
      setBasePrice('');
      setBarcodes('');
      onCreated();
    }
  };

  if (!uomsLoading && uomsError === null && uoms.length === 0) {
    return (
      <Banner tone="info" title="Belum ada satuan">
        <p>Buat satuan (UOM) di tab "Satuan, kategori, brand" sebelum menambah SKU.</p>
      </Banner>
    );
  }

  return (
    <form className="stack" onSubmit={(e) => void submit(e)} noValidate>
      <h3 className="card-title">Tambah SKU</h3>
      <div className="grid-2">
        <Field
          id="sku-skuCode"
          label="Kode SKU"
          hint="Unik per company; tidak dapat diubah."
          error={mutation.error}
        >
          <input
            id="sku-skuCode"
            className="input mono"
            value={skuCode}
            onChange={(e) => edit(setSkuCode)(e.target.value)}
          />
        </Field>
        <Field id="sku-name" label="Nama SKU" error={mutation.error}>
          <input
            id="sku-name"
            className="input"
            value={name}
            onChange={(e) => edit(setName)(e.target.value)}
          />
        </Field>
        <Field id="sku-baseUomId" label="Satuan dasar" error={mutation.error ?? uomsError}>
          <select
            id="sku-baseUomId"
            className="select"
            value={baseUomId}
            disabled={uomsLoading}
            onChange={(e) => edit(setBaseUomId)(e.target.value)}
          >
            <option value="">{uomsLoading ? 'Memuat…' : '— pilih satuan —'}</option>
            {uoms.map((u) => (
              <option key={u.id} value={u.id}>
                {u.code} — {u.name}
              </option>
            ))}
          </select>
        </Field>
        <Field
          id="sku-basePrice"
          label="Harga dasar (opsional)"
          hint="Fallback bila tidak ada price list. Contoh: 15.000"
          error={mutation.error}
        >
          <input
            id="sku-basePrice"
            className="input"
            inputMode="decimal"
            value={basePrice}
            onChange={(e) => edit(setBasePrice)(e.target.value)}
          />
        </Field>
        <Field id="sku-taxCategory" label="Kategori pajak" error={mutation.error}>
          <select
            id="sku-taxCategory"
            className="select"
            value={taxCategory}
            onChange={(e) => edit(setTaxCategory)(e.target.value as TaxCategory)}
          >
            <option value="STANDARD">STANDARD</option>
            <option value="EXEMPT">EXEMPT</option>
          </select>
        </Field>
        <Field
          id="sku-barcodes"
          label="Barcode (opsional)"
          hint="Pisahkan dengan koma."
          error={mutation.error}
        >
          <input
            id="sku-barcodes"
            className="input mono"
            value={barcodes}
            onChange={(e) => edit(setBarcodes)(e.target.value)}
          />
        </Field>
      </div>
      <label className="checkbox-row">
        <input
          type="checkbox"
          checked={trackInventory}
          onChange={(e) => edit(setTrackInventory)(e.target.checked)}
        />
        Lacak stok untuk SKU ini (FR-036)
      </label>
      {localError !== null && <p className="field-error">{localError}</p>}
      <FormError
        error={mutation.error}
        fields={[
          'skuCode',
          'name',
          'baseUomId',
          'basePrice',
          'taxCategory',
          'barcodes',
          'trackInventory',
        ]}
      />
      <div className="row">
        <SubmitButton
          pending={mutation.pending}
          disabled={skuCode.trim() === '' || name.trim() === '' || baseUomId === ''}
          label="Tambah SKU"
          pendingLabel="Menyimpan…"
        />
      </div>
    </form>
  );
}

function UomConversionForm({
  skus,
  uoms,
}: {
  readonly skus: readonly Sku[];
  readonly uoms: readonly Uom[];
}): JSX.Element {
  const mutation = useMutationProcedure<Record<string, unknown>, unknown>(
    R1A_PROCEDURES.skuSetUomConversion,
    { idempotent: true },
  );
  const [skuId, setSkuId] = useState(skus[0]?.id ?? '');
  const [uomId, setUomId] = useState('');
  const [factor, setFactor] = useState('');
  const [localError, setLocalError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);

  const sku = skus.find((s) => s.id === skuId);
  const candidates = uoms.filter((u) => u.id !== sku?.baseUomId);
  const baseCode = uoms.find((u) => u.id === sku?.baseUomId)?.code ?? 'satuan dasar';
  const targetCode = uoms.find((u) => u.id === uomId)?.code ?? '…';

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    setSaved(null);
    const conversionToBase = parseQuantityInput(factor);
    if (conversionToBase === null || /^0+(\.0+)?$/.test(conversionToBase)) {
      setLocalError(
        'Faktor konversi harus angka > 0 (maks. 6 digit desimal). Titik = ribuan, koma = desimal.',
      );
      return;
    }
    const result = await mutation.run({ skuId, uomId, conversionToBase });
    if (result !== null) {
      setSaved(`1 ${targetCode} = ${formatQuantity(conversionToBase)} ${baseCode} tersimpan.`);
      setFactor('');
    }
  };

  return (
    <form className="stack" onSubmit={(e) => void submit(e)} noValidate>
      <h3 className="card-title">Konversi satuan (FR-038)</h3>
      <div className="grid-2">
        <Field id="conv-skuId" label="SKU" error={mutation.error}>
          <select
            id="conv-skuId"
            className="select"
            value={skuId}
            onChange={(e) => setSkuId(e.target.value)}
          >
            {skus.map((s) => (
              <option key={s.id} value={s.id}>
                {s.skuCode}
              </option>
            ))}
          </select>
        </Field>
        <Field id="conv-uomId" label="Satuan lain" error={mutation.error}>
          <select
            id="conv-uomId"
            className="select"
            value={uomId}
            onChange={(e) => setUomId(e.target.value)}
          >
            <option value="">— pilih satuan —</option>
            {candidates.map((u) => (
              <option key={u.id} value={u.id}>
                {u.code} — {u.name}
              </option>
            ))}
          </select>
        </Field>
        <Field
          id="conv-conversionToBase"
          label={`Isi per 1 ${targetCode} (dalam ${baseCode})`}
          hint="Contoh: 1 DUS = 12 PCS → isi 12; 1 GR = 0,001 KG → isi 0,001"
          error={mutation.error}
        >
          <input
            id="conv-conversionToBase"
            className="input"
            inputMode="decimal"
            value={factor}
            onChange={(e) => {
              setLocalError(null);
              setFactor(e.target.value);
            }}
          />
        </Field>
      </div>
      {candidates.length === 0 && (
        <p className="small muted">Butuh satuan selain satuan dasar SKU ini.</p>
      )}
      {localError !== null && <p className="field-error">{localError}</p>}
      {saved !== null && (
        <p className="small" role="status">
          {saved}
        </p>
      )}
      <FormError error={mutation.error} fields={['skuId', 'uomId', 'conversionToBase']} />
      <div className="row">
        <SubmitButton
          pending={mutation.pending}
          disabled={skuId === '' || uomId === '' || factor.trim() === ''}
          label="Simpan konversi"
          pendingLabel="Menyimpan…"
          tone="default"
        />
      </div>
    </form>
  );
}

// ---------------------------------------------------------------------------
// Master: UOM, kategori, brand
// ---------------------------------------------------------------------------

function MasterTab(): JSX.Element {
  const { hasPermission } = useSession();
  const canManage = hasPermission('catalog.manage');
  return (
    <div className="stack">
      <MasterList<Uom>
        title="Satuan (UOM)"
        listPath={R1A_PROCEDURES.uomList}
        createPath={R1A_PROCEDURES.uomCreate}
        canManage={canManage}
        idempotent
        fields={[
          {
            key: 'code',
            label: 'Kode',
            hint: 'Huruf besar/angka/_ maks. 16, mis. PCS',
            mono: true,
          },
          { key: 'name', label: 'Nama' },
        ]}
        columns={(u) => [u.code, u.name, u.status]}
        headers={['Kode', 'Nama', 'Status']}
        emptyText="Satuan dibutuhkan sebelum SKU dapat dibuat."
      />
      <MasterList<Category>
        title="Kategori"
        listPath={R1A_PROCEDURES.categoryList}
        createPath={R1A_PROCEDURES.categoryCreate}
        canManage={canManage}
        idempotent
        fields={[
          { key: 'name', label: 'Nama' },
          { key: 'slug', label: 'Slug (opsional)', mono: true, optional: true },
        ]}
        columns={(c) => [c.name, c.slug, c.status]}
        headers={['Nama', 'Slug', 'Status']}
        emptyText="Kategori opsional; produk dapat dibuat tanpa kategori."
      />
      <MasterList<Brand>
        title="Brand"
        listPath={R1A_PROCEDURES.brandList}
        createPath={R1A_PROCEDURES.brandCreate}
        canManage={canManage}
        idempotent
        fields={[
          { key: 'name', label: 'Nama' },
          { key: 'slug', label: 'Slug (opsional)', mono: true, optional: true },
        ]}
        columns={(b) => [b.name, b.slug, b.status]}
        headers={['Nama', 'Slug', 'Status']}
        emptyText="Brand opsional."
      />
    </div>
  );
}

interface MasterField {
  readonly key: string;
  readonly label: string;
  readonly hint?: string;
  readonly mono?: boolean;
  readonly optional?: boolean;
}

function MasterList<T extends { readonly id: string }>({
  title,
  listPath,
  createPath,
  canManage,
  idempotent,
  fields,
  columns,
  headers,
  emptyText,
}: {
  readonly title: string;
  readonly listPath: string;
  readonly createPath: string;
  readonly canManage: boolean;
  readonly idempotent: boolean;
  readonly fields: readonly MasterField[];
  readonly columns: (row: T) => readonly string[];
  readonly headers: readonly string[];
  readonly emptyText: string;
}): JSX.Element {
  const list = useQueryProcedure<T[]>(listPath, {});
  const mutation = useMutationProcedure<Record<string, string>, T>(createPath, { idempotent });
  const [values, setValues] = useState<Record<string, string>>({});
  const prefix = title.toLowerCase().replace(/[^a-z]+/g, '');

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    const input: Record<string, string> = {};
    for (const f of fields) {
      const v = (values[f.key] ?? '').trim();
      if (v !== '' || !f.optional) input[f.key] = v;
    }
    const created = await mutation.run(input);
    if (created !== null) {
      setValues({});
      list.reload();
    }
  };

  const required = fields.filter((f) => f.optional !== true);
  const incomplete = required.some((f) => (values[f.key] ?? '').trim() === '');

  return (
    <section className="card">
      <div className="card-head">
        <h2 className="card-title">{title}</h2>
        <button type="button" className="btn btn-sm" onClick={list.reload}>
          Muat ulang
        </button>
      </div>
      <div className="card-body stack">
        <AsyncBoundary
          loading={list.loading && list.data === null}
          error={list.error}
          isEmpty={(list.data ?? []).length === 0}
          emptyTitle={`Belum ada ${title.replace(/\s*\(.*\)$/, '').toLowerCase()}`}
          emptyText={emptyText}
          onRetry={list.reload}
        >
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  {headers.map((h) => (
                    <th scope="col" key={h}>
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {(list.data ?? []).map((row) => (
                  <tr key={row.id}>
                    {columns(row).map((cell, i) => (
                      <td key={headers[i] ?? i} className={i === 0 ? '' : 'small'}>
                        {cell}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </AsyncBoundary>
        {canManage && !isPermissionError(list.error) && (
          <form className="stack" onSubmit={(e) => void submit(e)} noValidate>
            <div className="grid-2">
              {fields.map((f) => (
                <Field
                  key={f.key}
                  id={`${prefix}-${f.key}`}
                  label={f.label}
                  error={mutation.error}
                  {...(f.hint === undefined ? {} : { hint: f.hint })}
                >
                  <input
                    id={`${prefix}-${f.key}`}
                    className={f.mono === true ? 'input mono' : 'input'}
                    value={values[f.key] ?? ''}
                    onChange={(e) => {
                      mutation.resetKey();
                      setValues((prev) => ({ ...prev, [f.key]: e.target.value }));
                    }}
                  />
                </Field>
              ))}
            </div>
            <FormError error={mutation.error} fields={fields.map((f) => f.key)} />
            <div className="row">
              <SubmitButton
                pending={mutation.pending}
                disabled={incomplete}
                label={`Tambah ${title.split(' ')[0]?.toLowerCase() ?? ''}`}
                pendingLabel="Menyimpan…"
                tone="default"
              />
              {isApiError(mutation.error) && mutation.error.code === 'CONFLICT' && (
                <span className="small muted">Kode/slug sudah dipakai di company ini.</span>
              )}
            </div>
          </form>
        )}
      </div>
    </section>
  );
}
