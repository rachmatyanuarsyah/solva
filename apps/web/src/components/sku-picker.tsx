/**
 * Pemilih SKU: cari produk (`catalog.product.list` + `search`) → pilih produk
 * (`catalog.product.get`) → pilih SKU. Kontrak R1a tidak punya `catalog.sku.list`;
 * pemilih ini memakai dua procedure yang ada, bukan daftar karangan.
 */
import { useEffect, useState } from 'react';
import { R1A_PROCEDURES } from '../lib/contracts-r1a.js';
import type { ProductDetail, ProductPage, Sku } from '../lib/contracts-r1a.js';
import { useQueryProcedure } from '../lib/use-procedure.js';
import { describeError } from '../lib/errors.js';
import { Spinner } from './states.js';

export function SkuPicker({
  idPrefix,
  value,
  onChange,
  onSkusLoaded,
}: {
  readonly idPrefix: string;
  readonly value: Sku | null;
  readonly onChange: (sku: Sku | null) => void;
  readonly onSkusLoaded?: (skus: readonly Sku[]) => void;
}): JSX.Element {
  const [draft, setDraft] = useState('');
  const [search, setSearch] = useState<string | null>(null);
  const [productId, setProductId] = useState<string | null>(null);

  const products = useQueryProcedure<ProductPage>(
    R1A_PROCEDURES.productList,
    { search: search ?? '', limit: 20 },
    search !== null,
  );
  const detail = useQueryProcedure<ProductDetail>(
    R1A_PROCEDURES.productGet,
    { productId },
    productId !== null,
  );

  useEffect(() => {
    if (detail.data !== null) onSkusLoaded?.(detail.data.skus);
  }, [detail.data, onSkusLoaded]);

  // Bukan <form>: pemilih ini dipasang DI DALAM form lain (form bersarang tidak sah).
  const submit = (): void => {
    setProductId(null);
    onChange(null);
    setSearch(draft.trim());
  };

  return (
    <div className="stack-sm">
      <div className="row" role="search">
        <label className="sr-only" htmlFor={`${idPrefix}-search`}>
          Cari produk atau kode SKU
        </label>
        <input
          id={`${idPrefix}-search`}
          className="input"
          placeholder="Cari nama produk atau kode SKU"
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault();
              submit();
            }
          }}
        />
        <button type="button" className="btn btn-sm" onClick={submit}>
          Cari
        </button>
      </div>

      {search !== null && products.loading && (
        <p className="small muted" role="status">
          <Spinner /> Mencari produk…
        </p>
      )}
      {products.error !== null && <p className="field-error">{describeError(products.error)}</p>}
      {products.data !== null && products.data.items.length === 0 && (
        <p className="small muted">Tidak ada produk yang cocok.</p>
      )}
      {products.data !== null && products.data.items.length > 0 && (
        <div className="field">
          <label className="label" htmlFor={`${idPrefix}-product`}>
            Produk
          </label>
          <select
            id={`${idPrefix}-product`}
            className="select"
            value={productId ?? ''}
            onChange={(event) => {
              onChange(null);
              setProductId(event.target.value === '' ? null : event.target.value);
            }}
          >
            <option value="">— pilih produk —</option>
            {products.data.items.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name} ({p.status})
              </option>
            ))}
          </select>
        </div>
      )}

      {productId !== null && detail.loading && (
        <p className="small muted" role="status">
          <Spinner /> Memuat SKU…
        </p>
      )}
      {detail.error !== null && <p className="field-error">{describeError(detail.error)}</p>}
      {detail.data !== null && detail.data.skus.length === 0 && (
        <p className="small muted">Produk ini belum punya SKU.</p>
      )}
      {detail.data !== null && detail.data.skus.length > 0 && (
        <div className="field">
          <label className="label" htmlFor={`${idPrefix}-skuId`}>
            SKU
          </label>
          <select
            id={`${idPrefix}-skuId`}
            className="select"
            value={value?.id ?? ''}
            onChange={(event) =>
              onChange(detail.data?.skus.find((s) => s.id === event.target.value) ?? null)
            }
          >
            <option value="">— pilih SKU —</option>
            {detail.data.skus.map((s) => (
              <option key={s.id} value={s.id}>
                {s.skuCode} — {s.name}
                {s.status === 'ACTIVE' ? '' : ' (nonaktif)'}
              </option>
            ))}
          </select>
        </div>
      )}
    </div>
  );
}
