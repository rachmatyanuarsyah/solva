/**
 * Bagian form bersama layar R1a: field dengan pesan error per field dari
 * `VALIDATION_FAILED.details.fieldErrors`, banner error non-field, dan bilah
 * konfirmasi untuk aksi yang mengubah status (ringkasan dampak, §14.1).
 */
import { Children, cloneElement, isValidElement, useEffect, useRef } from 'react';
import type { ReactElement, ReactNode } from 'react';
import { describeError, fieldErrorsOf, isApiError } from '../lib/errors.js';
import { Banner, Spinner } from './states.js';

export function Field({
  id,
  label,
  error,
  hint,
  name,
  children,
}: {
  readonly id: string;
  readonly label: string;
  readonly error?: unknown;
  readonly hint?: string;
  /** Kunci di `fieldErrors`; default = bagian id setelah tanda hubung terakhir. */
  readonly name?: string;
  readonly children: ReactNode;
}): JSX.Element {
  const key = name ?? id.split('-').pop() ?? '';
  const messages = error === undefined ? [] : (fieldErrorsOf(error)[key] ?? []);
  const hintId = hint === undefined ? undefined : `${id}-hint`;
  const errorId = messages.length === 0 ? undefined : `${id}-error`;
  const describedBy = [hintId, errorId].filter((x) => x !== undefined).join(' ');
  // Kontrol tunggal mendapat aria-describedby/aria-invalid supaya pembaca layar
  // mengumumkan petunjuk dan pesan error.
  const control =
    Children.count(children) === 1 && isValidElement(children)
      ? cloneElement(children as ReactElement<Record<string, unknown>>, {
          ...(describedBy === '' ? {} : { 'aria-describedby': describedBy }),
          ...(messages.length > 0 ? { 'aria-invalid': true } : {}),
        })
      : children;
  return (
    <div className="field">
      <label className="label" htmlFor={id}>
        {label}
      </label>
      {control}
      {hintId !== undefined && (
        <p className="hint" id={hintId}>
          {hint}
        </p>
      )}
      {errorId !== undefined && (
        <div id={errorId}>
          {messages.map((message) => (
            <p className="field-error" key={message}>
              {message}
            </p>
          ))}
        </div>
      )}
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
  confirmDisabled = false,
  error,
  fields = [],
  tone = 'primary',
  focusOnMount = false,
  onConfirm,
  onCancel,
}: {
  readonly title: string;
  readonly impact: readonly string[];
  readonly confirmLabel: string;
  readonly pendingLabel: string;
  readonly pending: boolean;
  readonly confirmDisabled?: boolean;
  readonly error: unknown;
  /** Field yang errornya sudah tampil di isian sendiri (tidak diulang di banner). */
  readonly fields?: readonly string[];
  readonly tone?: 'primary' | 'danger';
  /** Pindahkan fokus ke konfirmasi saat muncul (menggantikan tombol pembukanya). */
  readonly focusOnMount?: boolean;
  readonly onConfirm: () => void;
  readonly onCancel: () => void;
}): JSX.Element {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (focusOnMount) box.current?.focus();
  }, [focusOnMount]);
  return (
    <div
      className="stack-sm"
      ref={box}
      {...(focusOnMount ? { role: 'group', 'aria-label': title, tabIndex: -1 } : {})}
    >
      <Banner tone={tone === 'danger' ? 'warning' : 'info'} title={title}>
        <ul>
          {impact.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
      </Banner>
      <FormError error={error} fields={fields} />
      <div className="row">
        <button
          type="button"
          className={`btn btn-${tone}`}
          disabled={pending || confirmDisabled}
          onClick={onConfirm}
        >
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
