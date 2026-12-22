/**
 * Bagian bersama tab Adjustment dan Stock opname (SCR-019/020, kontrak R1a `05`
 * §2.3, §5): pilihan gudang dokumen, daftar jurnal posting, aksi bertanda alasan.
 */
import { useState } from 'react';
import type { Warehouse, DocumentJournal } from '../lib/contracts-inventory.js';
import { ConfirmBar, Field } from '../components/form.js';

/** Gudang yang boleh dipakai dokumen: PHYSICAL dan ACTIVE (IN_TRANSIT tidak pernah tampil). */
export function documentWarehouses(warehouses: readonly Warehouse[]): Warehouse[] {
  return warehouses.filter((w) => w.type === 'PHYSICAL' && w.status === 'ACTIVE');
}

export function WarehouseSelect({
  id,
  warehouses,
  value,
  onChange,
  allowAll = false,
  error,
}: {
  readonly id: string;
  readonly warehouses: readonly Warehouse[];
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly allowAll?: boolean;
  readonly error?: unknown;
}): JSX.Element {
  const options = allowAll
    ? warehouses.filter((w) => w.type === 'PHYSICAL')
    : documentWarehouses(warehouses);
  const select = (
    <select id={id} className="select" value={value} onChange={(e) => onChange(e.target.value)}>
      <option value="">{allowAll ? 'Semua gudang' : '— pilih gudang —'}</option>
      {options.map((w) => (
        <option key={w.id} value={w.id}>
          {w.code} — {w.name}
        </option>
      ))}
    </select>
  );
  if (allowAll) {
    return (
      <>
        <label className="sr-only" htmlFor={id}>
          Gudang
        </label>
        {select}
      </>
    );
  }
  return (
    <Field id={id} label="Gudang" error={error} name="warehouseId">
      {select}
    </Field>
  );
}

/** Nomor jurnal posting. Jurnal bernilai nol tetap tercatat (kontrak 04 §5.6). */
export function JournalList({
  journals,
}: {
  readonly journals: readonly DocumentJournal[];
}): JSX.Element | null {
  if (journals.length === 0) return null;
  return (
    <div className="stack-sm">
      <h3 className="card-title">Jurnal</h3>
      <ul className="small">
        {journals.map((j) => (
          <li key={`${j.postingPurpose}-${j.journalEntryId ?? 'none'}`}>
            <span className="mono">{j.postingPurpose}</span>:{' '}
            {j.journalNumber === null ? (
              <span className="muted">belum ada jurnal</span>
            ) : (
              <span className="mono">{j.journalNumber}</span>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Konfirmasi aksi yang wajib alasan (tolak, batal). */
export function ReasonConfirm({
  idPrefix,
  title,
  impact,
  confirmLabel,
  pendingLabel,
  pending,
  error,
  onConfirm,
  onCancel,
}: {
  readonly idPrefix: string;
  readonly title: string;
  readonly impact: readonly string[];
  readonly confirmLabel: string;
  readonly pendingLabel: string;
  readonly pending: boolean;
  readonly error: unknown;
  readonly onConfirm: (reason: string) => void;
  readonly onCancel: () => void;
}): JSX.Element {
  const [reason, setReason] = useState('');
  return (
    <div className="stack-sm">
      {/* Error (termasuk field `reason`) ditampilkan sekali oleh ConfirmBar. */}
      <Field id={`${idPrefix}-reason`} label="Alasan">
        <input
          id={`${idPrefix}-reason`}
          className="input"
          value={reason}
          maxLength={500}
          onChange={(e) => setReason(e.target.value)}
        />
      </Field>
      <ConfirmBar
        title={title}
        impact={impact}
        confirmLabel={confirmLabel}
        pendingLabel={pendingLabel}
        pending={pending}
        confirmDisabled={reason.trim() === ''}
        error={error}
        tone="danger"
        onConfirm={() => onConfirm(reason.trim())}
        onCancel={onCancel}
      />
    </div>
  );
}
