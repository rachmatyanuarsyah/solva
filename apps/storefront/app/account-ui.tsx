/** Potongan tampilan halaman akun (SCR-009). */
import type { AccountError } from './lib/account.server';
import { TurnstileWidget } from './lib/turnstile';

export function ErrorAlert({ error }: { error: AccountError | undefined }) {
  if (error === undefined) return null;
  return (
    <p role="alert" className="alert">
      {error.message}
    </p>
  );
}

export function Field({
  label,
  name,
  error,
  errorName = name,
  ...input
}: React.InputHTMLAttributes<HTMLInputElement> & {
  readonly label: string;
  readonly name: string;
  readonly error: AccountError | undefined;
  readonly errorName?: string;
}) {
  const list = error?.fieldErrors[errorName];
  return (
    <label>
      {label}
      <input name={name} {...input} />
      {list !== undefined && list.length > 0 && (
        <span className="field-error">{list.join(' ')}</span>
      )}
    </label>
  );
}

export function Captcha({
  siteKey,
  resetKey,
  error,
}: {
  readonly siteKey: string | null;
  readonly resetKey: string;
  readonly error: AccountError | undefined;
}) {
  if (siteKey === null) return null;
  return (
    <fieldset>
      <legend>Verifikasi</legend>
      <input type="hidden" name="captchaSiteKey" value={siteKey} />
      <TurnstileWidget
        siteKey={siteKey}
        resetKey={resetKey}
        action="account"
        noscript="Aktifkan JavaScript untuk mengirim formulir ini."
      />
      {error?.fieldErrors['captchaToken'] !== undefined && (
        <span className="field-error">Selesaikan verifikasi, lalu kirim ulang.</span>
      )}
    </fieldset>
  );
}
