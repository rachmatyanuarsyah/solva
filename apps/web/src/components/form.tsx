/**
 * Bagian form bersama layar R1a: field dengan pesan error per field dari
 * `VALIDATION_FAILED.details.fieldErrors`, banner error non-field, dan bilah
 * konfirmasi untuk aksi yang mengubah status (ringkasan dampak, §14.1).
 */
import type { ReactNode } from 'react';
import { describeError, fieldErrorsOf, isApiError } from '../lib/errors.js';
import { Banner, Spinner } from './states.js';

export function Field({
  id,
  label,
  error,
  hint,
  children,
}: {
  readonly id: string;
  readonly label: string;
  readonly error?: unknown;
  readonly hint?: string;
  readonly children: ReactNode;
}): JSX.Element {
  const messages =
    error === undefined ? [] : (fieldErrorsOf(error)[id.split('-').pop() ?? ''] ?? []);
  return (
    <div className="field">
      <label className="label" htmlFor={id}>
        {label}
      </label>
      {children}
      {hint !== undefined && <p className="hint">{hint}</p>}
      {messages.map((message) => (
        <p className="field-error" key={message}>
          {message}
        </p>
      ))}
    </div>
  );
}

/** Pesan field yang tidak cocok dengan input mana pun tetap tampil (tidak ditelan). */
export function FormError({
  error,
  fields,
}: {
  readonly error: unknown;
  readonly fields: readonly string[];
}): JSX.Element | null {
  if (error === null || error === undefined) return null;
  const fieldErrors = fieldErrorsOf(error);
  const stray = Object.entries(fieldErrors).filter(([field]) => !fields.includes(field));
  const hasFieldErrors = Object.keys(fieldErrors).length > 0;
  if (hasFieldErrors && stray.length === 0) {
    return <p className="field-error">Periksa isian yang ditandai.</p>;
  }
  return (
    <Banner tone="danger" title={hasFieldErrors ? 'Isian tidak lolos validasi' : 'Gagal menyimpan'}>
      {stray.length > 0 ? (
        <ul>
          {stray.map(([field, messages]) => (
            <li key={field}>
              <span className="mono">{field}</span>: {messages.join(', ')}
            </li>
          ))}
        </ul>
      ) : (
        <p>{describeError(error)}</p>
      )}
      {isApiError(error) && <p className="state-meta">correlationId: {error.correlationId}</p>}
    </Banner>
  );
}

export function SubmitButton({
  pending,
  disabled = false,
  label,
  pendingLabel,
  tone = 'primary',
}: {
  readonly pending: boolean;
  readonly disabled?: boolean;
  readonly label: string;
  readonly pendingLabel: string;
  readonly tone?: 'primary' | 'danger' | 'default';
}): JSX.Element {
  const cls = tone === 'default' ? 'btn' : `btn btn-${tone}`;
  return (
    <button type="submit" className={cls} disabled={pending || disabled}>
      {pending ? <Spinner /> : null}
      {pending ? pendingLabel : label}
    </button>
  );
}

/**
 * Konfirmasi sebaris untuk aksi status (aktifkan/arsipkan). Dampak ditulis
 * eksplisit sebelum user menekan tombol akhir.
 */
export function ConfirmBar({
  title,
  impact,
  confirmLabel,
  pendingLabel,
  pending,
  error,
  tone = 'primary',
  onConfirm,
  onCancel,
}: {
  readonly title: string;
  readonly impact: readonly string[];
  readonly confirmLabel: string;
  readonly pendingLabel: string;
  readonly pending: boolean;
  readonly error: unknown;
  readonly tone?: 'primary' | 'danger';
  readonly onConfirm: () => void;
  readonly onCancel: () => void;
}): JSX.Element {
  return (
    <div className="stack-sm">
      <Banner tone={tone === 'danger' ? 'warning' : 'info'} title={title}>
        <ul>
          {impact.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
      </Banner>
      <FormError error={error} fields={[]} />
      <div className="row">
        <button type="button" className={`btn btn-${tone}`} disabled={pending} onClick={onConfirm}>
          {pending ? <Spinner /> : null}
          {pending ? pendingLabel : confirmLabel}
        </button>
        <button type="button" className="btn btn-ghost" disabled={pending} onClick={onCancel}>
          Batal
        </button>
      </div>
    </div>
  );
}
