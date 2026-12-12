/**
 * SCR-001 — Login, MFA, recovery code. (FR-013, FR-014)
 *
 * Procedure: `auth.login`, `auth.mfa.verify`, `auth.mfa.useRecoveryCode`
 * (03-kontrak-trpc.md §5.3).
 *
 * State yang ditangani:
 *  - loading   : tombol dinonaktifkan selama request berjalan (cegah klik ganda)
 *  - kosong    : form awal tanpa pesan (bukan "kosong" dalam arti data)
 *  - error     : pesan server apa adanya + correlationId; RATE_LIMITED menghormati Retry-After
 *  - tanpa izin: FORBIDDEN / TENANT_SUSPENDED ditampilkan sebagai penolakan akses
 *
 * TIDAK dibangun (H4 — keputusan kebijakan auth belum ada):
 *  - "Ingat saya" yang mengubah masa sesi. Masa sesi adalah kebijakan auth;
 *    belum ada ADR/parameter yang menetapkannya, jadi tidak ada kontrolnya.
 *  - Alur MFA alternatif (SMS/email OTP). Kontrak hanya punya TOTP + recovery code.
 *  - Kode error "MFA wajib belum terdaftar" (DEF-09) belum diputuskan; layar
 *    menampilkan penolakan jujur, bukan mengarang alur enrolment di tengah login.
 */
import { useCallback, useState } from 'react';
import type { FormEvent } from 'react';
import { callProcedure } from '../lib/trpc.js';
import { R0_12_PROCEDURES } from '../lib/contracts.js';
import type { LoginResult, RecoveryCodeResult } from '../lib/contracts.js';
import { describeError, fieldErrorsOf, isApiError } from '../lib/errors.js';
import { Banner, Spinner } from '../components/states.js';

type Step =
  | { readonly kind: 'credentials' }
  | { readonly kind: 'mfa'; readonly challengeToken: string }
  | { readonly kind: 'recovery'; readonly challengeToken: string };

interface SubmitState {
  readonly busy: boolean;
  readonly error: unknown;
  readonly notice: string | null;
}

const IDLE: SubmitState = { busy: false, error: null, notice: null };

export function LoginScreen({
  onAuthenticated,
}: {
  readonly onAuthenticated: () => void;
}): JSX.Element {
  const [step, setStep] = useState<Step>({ kind: 'credentials' });
  const [submit, setSubmit] = useState<SubmitState>(IDLE);

  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [totpCode, setTotpCode] = useState('');
  const [recoveryCode, setRecoveryCode] = useState('');
  const [remainingCodes, setRemainingCodes] = useState<number | null>(null);

  const reset = useCallback((next: Step) => {
    setStep(next);
    setSubmit(IDLE);
    setTotpCode('');
    setRecoveryCode('');
  }, []);

  const handleLogin = useCallback(
    async (event: FormEvent<HTMLFormElement>): Promise<void> => {
      event.preventDefault();
      setSubmit({ busy: true, error: null, notice: null });
      try {
        const result = await callProcedure<LoginResult>(R0_12_PROCEDURES.login, {
          email: email.trim(),
          password,
          audience: 'STAFF',
        });
        setPassword('');
        if (result.mfaRequired) {
          setStep({ kind: 'mfa', challengeToken: result.challengeToken });
          setSubmit({
            busy: false,
            error: null,
            notice: 'Masukkan kode dari aplikasi autentikator.',
          });
          return;
        }
        onAuthenticated();
      } catch (caught) {
        setSubmit({ busy: false, error: caught, notice: null });
      }
    },
    [email, password, onAuthenticated],
  );

  const handleMfa = useCallback(
    async (event: FormEvent<HTMLFormElement>): Promise<void> => {
      event.preventDefault();
      if (step.kind !== 'mfa') {
        return;
      }
      setSubmit({ busy: true, error: null, notice: null });
      try {
        await callProcedure<{ ok: true }>(R0_12_PROCEDURES.mfaVerify, {
          challengeToken: step.challengeToken,
          totpCode: totpCode.trim(),
        });
        onAuthenticated();
      } catch (caught) {
        setSubmit({ busy: false, error: caught, notice: null });
      }
    },
    [step, totpCode, onAuthenticated],
  );

  const handleRecovery = useCallback(
    async (event: FormEvent<HTMLFormElement>): Promise<void> => {
      event.preventDefault();
      if (step.kind !== 'recovery') {
        return;
      }
      setSubmit({ busy: true, error: null, notice: null });
      try {
        const result = await callProcedure<RecoveryCodeResult>(
          R0_12_PROCEDURES.mfaUseRecoveryCode,
          { challengeToken: step.challengeToken, recoveryCode: recoveryCode.trim() },
        );
        setRemainingCodes(result.remainingCodes);
        onAuthenticated();
      } catch (caught) {
        setSubmit({ busy: false, error: caught, notice: null });
      }
    },
    [step, recoveryCode, onAuthenticated],
  );

  const fieldErrors = fieldErrorsOf(submit.error);
  const rateLimited = isApiError(submit.error) && submit.error.code === 'RATE_LIMITED';
  const denied =
    isApiError(submit.error) &&
    (submit.error.code === 'FORBIDDEN' || submit.error.code === 'TENANT_SUSPENDED');

  return (
    <div className="auth-shell">
      <main className="auth-card">
        <div className="auth-brand">
          <span className="app-brand-mark" aria-hidden="true">
            S
          </span>
          Solva Admin
        </div>

        {step.kind === 'credentials' && (
          <>
            <h1 className="auth-title">Masuk</h1>
            <p className="auth-sub">Gunakan akun staf yang terdaftar pada tenant Anda.</p>

            <form className="stack" onSubmit={(event) => void handleLogin(event)} noValidate>
              <div className="field">
                <label className="label" htmlFor="login-email">
                  Email
                </label>
                <input
                  id="login-email"
                  className="input"
                  type="email"
                  autoComplete="username"
                  required
                  value={email}
                  onChange={(event) => setEmail(event.target.value)}
                  aria-invalid={fieldErrors['email'] !== undefined}
                  disabled={submit.busy}
                />
                {fieldErrors['email']?.map((message) => (
                  <p className="field-error" key={message}>
                    {message}
                  </p>
                ))}
              </div>

              <div className="field">
                <label className="label" htmlFor="login-password">
                  Kata sandi
                </label>
                <input
                  id="login-password"
                  className="input"
                  type="password"
                  autoComplete="current-password"
                  required
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
                  aria-invalid={fieldErrors['password'] !== undefined}
                  disabled={submit.busy}
                />
                {fieldErrors['password']?.map((message) => (
                  <p className="field-error" key={message}>
                    {message}
                  </p>
                ))}
              </div>

              <button type="submit" className="btn btn-primary btn-block" disabled={submit.busy}>
                {submit.busy ? <Spinner /> : null}
                {submit.busy ? 'Memeriksa…' : 'Masuk'}
              </button>
            </form>
          </>
        )}

        {step.kind === 'mfa' && (
          <>
            <h1 className="auth-title">Verifikasi dua langkah</h1>
            <p className="auth-sub">
              Masukkan 6 digit dari aplikasi autentikator Anda. Kode berlaku singkat.
            </p>

            <form className="stack" onSubmit={(event) => void handleMfa(event)} noValidate>
              <div className="field">
                <label className="label" htmlFor="mfa-code">
                  Kode autentikator
                </label>
                <input
                  id="mfa-code"
                  className="input input-mono"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  maxLength={6}
                  required
                  value={totpCode}
                  onChange={(event) => setTotpCode(event.target.value.replace(/\D/g, ''))}
                  aria-invalid={fieldErrors['totpCode'] !== undefined}
                  disabled={submit.busy}
                />
                {fieldErrors['totpCode']?.map((message) => (
                  <p className="field-error" key={message}>
                    {message}
                  </p>
                ))}
              </div>

              <button
                type="submit"
                className="btn btn-primary btn-block"
                disabled={submit.busy || totpCode.length !== 6}
              >
                {submit.busy ? <Spinner /> : null}
                {submit.busy ? 'Memverifikasi…' : 'Verifikasi'}
              </button>

              <button
                type="button"
                className="btn btn-ghost btn-block"
                onClick={() => reset({ kind: 'recovery', challengeToken: step.challengeToken })}
                disabled={submit.busy}
              >
                Tidak bisa memakai autentikator? Pakai recovery code
              </button>
            </form>
          </>
        )}

        {step.kind === 'recovery' && (
          <>
            <h1 className="auth-title">Recovery code</h1>
            <p className="auth-sub">
              Setiap recovery code hanya bisa dipakai sekali. Setelah dipakai, kode itu tidak
              berlaku lagi.
            </p>

            <form className="stack" onSubmit={(event) => void handleRecovery(event)} noValidate>
              <div className="field">
                <label className="label" htmlFor="recovery-code">
                  Recovery code
                </label>
                <input
                  id="recovery-code"
                  className="input input-mono"
                  autoComplete="off"
                  required
                  value={recoveryCode}
                  onChange={(event) => setRecoveryCode(event.target.value)}
                  aria-invalid={fieldErrors['recoveryCode'] !== undefined}
                  disabled={submit.busy}
                />
                {fieldErrors['recoveryCode']?.map((message) => (
                  <p className="field-error" key={message}>
                    {message}
                  </p>
                ))}
              </div>

              <button
                type="submit"
                className="btn btn-primary btn-block"
                disabled={submit.busy || recoveryCode.trim().length === 0}
              >
                {submit.busy ? <Spinner /> : null}
                {submit.busy ? 'Memeriksa…' : 'Pakai recovery code'}
              </button>

              <button
                type="button"
                className="btn btn-ghost btn-block"
                onClick={() => reset({ kind: 'credentials' })}
                disabled={submit.busy}
              >
                Kembali ke halaman masuk
              </button>
            </form>
          </>
        )}

        {submit.notice !== null && (
          <div style={{ marginTop: 'var(--s4)' }}>
            <Banner tone="info" title={submit.notice} />
          </div>
        )}

        {submit.error !== null && (
          <div style={{ marginTop: 'var(--s4)' }} role="alert">
            <Banner
              tone={denied ? 'danger' : 'danger'}
              title={denied ? 'Akses ditolak' : 'Tidak dapat melanjutkan'}
            >
              <p>{describeError(submit.error)}</p>
              {rateLimited &&
                isApiError(submit.error) &&
                submit.error.retryAfterSeconds !== undefined && (
                  <p className="small" style={{ marginTop: 'var(--s1)' }}>
                    Coba lagi dalam {submit.error.retryAfterSeconds} detik.
                  </p>
                )}
              {isApiError(submit.error) && (
                <p className="state-meta" style={{ marginTop: 'var(--s2)' }}>
                  correlationId: {submit.error.correlationId}
                </p>
              )}
            </Banner>
          </div>
        )}

        {remainingCodes !== null && (
          <p className="small muted" style={{ marginTop: 'var(--s3)' }}>
            Sisa recovery code: {remainingCodes}. Segera buat batch baru bila tinggal sedikit.
          </p>
        )}

        <p className="auth-foot">
          MFA wajib untuk Owner, Tenant Administrator, Finance, dan semua role platform. Bila akun
          Anda belum mendaftarkan MFA, hubungi Tenant Administrator.
        </p>
      </main>
    </div>
  );
}
