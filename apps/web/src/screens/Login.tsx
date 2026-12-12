/**
 * SCR-001 — Login, MFA, recovery code (FR-013, FR-014).
 *
 * Procedure yang dibutuhkan (03-kontrak-trpc.md §5.3):
 *   auth.login, auth.mfa.verify, auth.mfa.useRecoveryCode
 *
 * Ketiganya BELUM ada di `apps/api` (server R0 hanya melayani /health), jadi
 * layar ini menampilkan state "belum tersedia" yang jujur. Tidak ada kredensial
 * contoh, tidak ada sesi palsu, tidak ada data hardcode.
 *
 * H4 — TIDAK dibuat karena menuntut keputusan kebijakan auth yang belum ada:
 *   - alur MFA alternatif (mis. email OTP / SMS) — kontrak hanya menetapkan TOTP;
 *   - "ingat saya" yang mengubah masa sesi — tidak ada di kontrak R0.
 */
import { useState } from 'react';
import { PROCEDURES, callProcedure } from '../lib/api.js';
import { StateView, type ScreenState } from '../ui/StateView.js';

type Step = 'credentials' | 'mfa' | 'recovery';

const REQUIRED_ENDPOINTS = [
  PROCEDURES.authLogin,
  PROCEDURES.authMfaVerify,
  PROCEDURES.authMfaUseRecoveryCode,
] as const;

export function LoginScreen(): JSX.Element {
  const [step, setStep] = useState<Step>('credentials');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [totpCode, setTotpCode] = useState('');
  const [recoveryCode, setRecoveryCode] = useState('');
  const [challengeToken, setChallengeToken] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [state, setState] = useState<ScreenState>({ kind: 'ready', children: null });

  async function submitCredentials(): Promise<void> {
    setSubmitting(true);
    const result = await callProcedure<{ mfaRequired: boolean; challengeToken?: string }>(
      PROCEDURES.authLogin,
      { email, password, audience: 'STAFF' },
    );
    setSubmitting(false);

    if (result.kind === 'unavailable') {
      setState({ kind: 'unavailable', message: 'Layanan masuk belum tersedia di server.', endpoints: [...REQUIRED_ENDPOINTS] });
      return;
    }
    if (result.kind === 'denied') {
      setState({ kind: 'denied', message: result.error.message });
      return;
    }
    if (result.kind === 'error') {
      setState({ kind: 'error', message: result.error.message, correlationId: result.error.correlationId, onRetry: () => void submitCredentials() });
      return;
    }

    if (result.data.mfaRequired) {
      setChallengeToken(result.data.challengeToken ?? null);
      setStep('mfa');
      setState({ kind: 'ready', children: null });
      return;
    }
    setState({ kind: 'empty', title: 'Masuk berhasil', description: 'Sesi dibuat oleh server. Lanjutkan ke dashboard.' });
  }

  async function submitMfa(): Promise<void> {
    if (challengeToken === null) {
      setState({ kind: 'error', message: 'Token tantangan MFA tidak ada. Ulangi dari langkah masuk.' });
      return;
    }
    setSubmitting(true);
    const result = await callProcedure(PROCEDURES.authMfaVerify, { challengeToken, totpCode });
    setSubmitting(false);

    if (result.kind === 'unavailable') {
      setState({ kind: 'unavailable', message: 'Verifikasi MFA belum tersedia di server.', endpoints: [...REQUIRED_ENDPOINTS] });
      return;
    }
    if (result.kind === 'denied') {
      setState({ kind: 'denied', message: result.error.message });
      return;
    }
    if (result.kind === 'error') {
      setState({ kind: 'error', message: result.error.message, correlationId: result.error.correlationId, onRetry: () => void submitMfa() });
      return;
    }
    setState({ kind: 'empty', title: 'MFA terverifikasi', description: 'Sesi dibuat oleh server. Lanjutkan ke dashboard.' });
  }

  async function submitRecovery(): Promise<void> {
    if (challengeToken === null) {
      setState({ kind: 'error', message: 'Token tantangan MFA tidak ada. Ulangi dari langkah masuk.' });
      return;
    }
    setSubmitting(true);
    const result = await callProcedure(PROCEDURES.authMfaUseRecoveryCode, { challengeToken, recoveryCode });
    setSubmitting(false);

    if (result.kind === 'unavailable') {
      setState({ kind: 'unavailable', message: 'Pemakaian kode pemulihan belum tersedia di server.', endpoints: [...REQUIRED_ENDPOINTS] });
      return;
    }
    if (result.kind === 'denied') {
      setState({ kind: 'denied', message: result.error.message });
      return;
    }
    if (result.kind === 'error') {
      setState({ kind: 'error', message: result.error.message, correlationId: result.error.correlationId, onRetry: () => void submitRecovery() });
      return;
    }
    setState({ kind: 'empty', title: 'Kode pemulihan diterima', description: 'Sesi dibuat oleh server. Sisa kode ditampilkan server pada respons.' });
  }

  return (
    <section aria-labelledby="scr-001-title">
      <h1 className="screen__title" id="scr-001-title">
        Masuk
      </h1>
      <p className="screen__lead">Masuk ke Admin Solva dengan akun staf Anda.</p>

      <div className="card">
        {step === 'credentials' && (
          <form
            className="form"
            onSubmit={(event) => {
              event.preventDefault();
              void submitCredentials();
            }}
          >
            <div className="field">
              <label className="field__label" htmlFor="login-email">
                Email
              </label>
              <input
                className="field__input"
                id="login-email"
                type="email"
                autoComplete="username"
                required
                value={email}
                onChange={(event) => setEmail(event.target.value)}
              />
            </div>
            <div className="field">
              <label className="field__label" htmlFor="login-password">
                Kata sandi
              </label>
              <input
                className="field__input"
                id="login-password"
                type="password"
                autoComplete="current-password"
                required
                value={password}
                onChange={(event) => setPassword(event.target.value)}
              />
            </div>
            <button className="btn btn--primary" type="submit" disabled={submitting}>
              {submitting ? 'Memproses…' : 'Masuk'}
            </button>
          </form>
        )}

        {step === 'mfa' && (
          <form
            className="form"
            onSubmit={(event) => {
              event.preventDefault();
              void submitMfa();
            }}
          >
            <div className="field">
              <label className="field__label" htmlFor="login-totp">
                Kode MFA
              </label>
              <input
                className="field__input"
                id="login-totp"
                inputMode="numeric"
                autoComplete="one-time-code"
                required
                value={totpCode}
                onChange={(event) => setTotpCode(event.target.value)}
              />
              <span className="field__hint">Enam angka dari aplikasi autentikator Anda.</span>
            </div>
            <button className="btn btn--primary" type="submit" disabled={submitting}>
              {submitting ? 'Memverifikasi…' : 'Verifikasi'}
            </button>
            <button className="btn btn--secondary" type="button" onClick={() => setStep('recovery')}>
              Pakai kode pemulihan
            </button>
          </form>
        )}

        {step === 'recovery' && (
          <form
            className="form"
            onSubmit={(event) => {
              event.preventDefault();
              void submitRecovery();
            }}
          >
            <div className="field">
              <label className="field__label" htmlFor="login-recovery">
                Kode pemulihan
              </label>
              <input
                className="field__input"
                id="login-recovery"
                autoComplete="off"
                required
                value={recoveryCode}
                onChange={(event) => setRecoveryCode(event.target.value)}
              />
              <span className="field__hint">Satu kode sekali pakai dari daftar yang Anda simpan saat enrolment.</span>
            </div>
            <button className="btn btn--primary" type="submit" disabled={submitting}>
              {submitting ? 'Memproses…' : 'Gunakan kode'}
            </button>
            <button className="btn btn--secondary" type="button" onClick={() => setStep('mfa')}>
              Kembali ke kode MFA
            </button>
          </form>
        )}
      </div>

      <StateView state={state} />
    </section>
  );
}
