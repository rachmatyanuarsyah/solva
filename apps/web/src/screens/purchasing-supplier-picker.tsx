/** Pemilih supplier aktif satu tipe untuk form PO dan tagihan kurir. */
import { useState } from 'react';
import { PURCHASING_PROCEDURES, SUPPLIER_TYPE_LABEL } from '../lib/contracts-purchasing.js';
import type { CursorPage, SupplierSummary, SupplierType } from '../lib/contracts-purchasing.js';
import { describeError } from '../lib/errors.js';
import { useDebounced } from '../lib/use-debounced.js';
import { useQueryProcedure } from '../lib/use-procedure.js';
import { Field } from '../components/form.js';
import { FieldMessages, useFocusOnChange } from './purchasing-common.js';

export function SupplierPicker({
  idPrefix,
  supplierType,
  value,
  onChange,
  error,
}: {
  readonly idPrefix: string;
  readonly supplierType: SupplierType;
  readonly value: { readonly id: string; readonly name: string } | null;
  readonly onChange: (value: { readonly id: string; readonly name: string } | null) => void;
  readonly error: unknown;
}): JSX.Element {
  const [search, setSearch] = useState('');
  const term = useDebounced(search.trim());
  const list = useQueryProcedure<CursorPage<SupplierSummary>>(
    PURCHASING_PROCEDURES.supplierList,
    {
      supplierType,
      status: 'ACTIVE',
      ...(term === '' ? {} : { search: term }),
      limit: 50,
    },
    value === null,
  );
  const box = useFocusOnChange<HTMLDivElement>(value?.id ?? null);
  if (value !== null) {
    return (
      <div className="stack-sm" ref={box} tabIndex={-1}>
        <span className="label">Supplier</span>
        <div className="row">
          <strong>{value.name}</strong>
          <button type="button" className="btn btn-sm" onClick={() => onChange(null)}>
            Ganti supplier
          </button>
        </div>
        <FieldMessages error={error} name="supplierId" />
      </div>
    );
  }
  const items = list.data?.items ?? [];
  return (
    <div className="grid-2" ref={box} tabIndex={-1}>
      <Field id={`${idPrefix}-supplier-search`} label="Cari supplier">
        <input
          id={`${idPrefix}-supplier-search`}
          className="input"
          maxLength={60}
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
      </Field>
      <Field
        id={`${idPrefix}-supplierId`}
        label="Supplier"
        error={error}
        {...(list.data !== null && items.length === 0
          ? {
              hint: `Tidak ada ${SUPPLIER_TYPE_LABEL[supplierType].toLowerCase()} aktif yang cocok. Tambahkan di tab Supplier.`,
            }
          : (list.data?.nextCursor ?? null) !== null
            ? { hint: 'Hanya 50 pertama yang tampil; persempit pencarian.' }
            : {})}
      >
        <select
          id={`${idPrefix}-supplierId`}
          className="select"
          value=""
          onChange={(e) => {
            const s = items.find((x) => x.id === e.target.value);
            if (s !== undefined) onChange({ id: s.id, name: s.name });
          }}
        >
          <option value="">{list.loading ? 'Memuat…' : '— pilih supplier —'}</option>
          {items.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </select>
      </Field>
      {list.error !== null && <p className="field-error">{describeError(list.error)}</p>}
    </div>
  );
}
