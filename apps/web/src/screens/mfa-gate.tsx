/**
 * SCR-001 — sesi yang tertahan karena MFA wajib (ADR-0049 §8).
 *
 * Hanya dua hal yang bisa dilakukan: mendaftarkan MFA atau keluar. Secret, kode QR, dan recovery
 * code hanya hidup di state layar ini; QR digambar di browser, tidak lewat layanan lain.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import qrcode from 'qrcode-generator';
import { callProcedure } from '../lib/trpc.js';
import { R0_12_PROCEDURES } from '../lib/contracts.js';
import type { ContextMe, MfaConfirmResult, MfaEnrollResult } from '../lib/contracts.js';
import { describeError, isApiError } from '../lib/errors.js';
import { Banner, Spinner } from '../components/states.js';

const QUIET_ZONE = 4;

function QrCode({ value }: { readonly value: string }): JSX.Element {
  const { size, path } = useMemo(() => {
    const qr = qrcode(0, 'M');
    qr.addData(value);
    qr.make();
    const count = qr.getModuleCount();
    let d = '';
    for (let row = 0; row < count; row += 1)
      for (let col = 0; col < count; col += 1)
        if (qr.isDark(row, col))
          d += `M${String(col + QUIET_ZONE)} ${String(row + QUIET_ZONE)}h1v1h-1z`;
    return { size: count + QUIET_ZONE * 2, path: d };
  }, [value]);
  return (
    <svg
      role="img"
      aria-label="Kode QR untuk aplikasi autentikator"
      viewBox={`0 0 ${String(size)} ${String(size)}`}
      width={208}
      height={208}
      shapeRendering="crispEdges"
      style={{ display: 'block', margin: '0 auto' }}
    >
      <rect width={size} height={size} fill="#fff" />
      <path d={path} fill="#000" />
    </svg>
  );
}

/** Kunci dikelompokkan empat huruf supaya mudah diketik. */
function secretOf(otpauthUri: string): string {
  const secret = new URL(otpauthUri).searchParams.get('secret') ?? '';
  return secret.replace(/(.{4})(?=.)/g, '$1 ');
}

export function MfaGateScreen({
  me,
  onDone,
  onLogout,
  logoutError,
  loggingOut,
}: {
  readonly me: ContextMe;
  readonly onDone: () => void;
  readonly onLogout: () => void;
  readonly logoutError: unknown;
  readonly loggingOut: boolean;
}): JSX.Element {
  const [password, setPassword] = useState('');
  const [enrolled, setEnrolled] = useState<MfaEnrollResult | null>(null);
  const [saved, setSaved] = useState(false);
  const [totpCode, setTotpCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  // Tombol yang difokuskan hilang saat langkah berganti; pindahkan fokus ke judul langkah baru.
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (enrolled !== null) heading.current?.focus();
  }, [enrolled]);

  const run = async (event: FormEvent, action: () => Promise<void>): Promise<void> => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (caught) {
      setError(caught);
    } finally {
      setBusy(false);
    }
  };

  const start = (event: FormEvent): void =>
    void run(event, async () => {
      setEnrolled(
        await callProcedure<MfaEnrollResult>(R0_12_PROCEDURES.mfaEnroll, {
          currentPassword: password,
        }),
      );
      setPassword('');
    });

  const confirm = (event: FormEvent): void =>
    void run(event, async () => {
      await callProcedure<MfaConfirmResult>(R0_12_PROCEDURES.mfaConfirm, { totpCode });
      onDone();
    });

  const wrong = isApiError(error) && error.code === 'UNAUTHORIZED';

  return (
    <div className="auth-shell">
      <main className="auth-card">
        <div className="auth-brand">
          <span className="app-brand-mark" aria-hidden="true">
            S
          </span>
          Solva Admin
        </div>

        {me.mfaEnrolled ? (
          <>
            <h1 className="auth-title">Masuk ulang dengan MFA</h1>
            <p className="auth-sub">
              MFA akun ini sudah aktif, tetapi sesi ini dibuat tanpa kode autentikator. Keluar, lalu
              masuk kembali.
            </p>
          </>
        ) : enrolled === null ? (
          <>
            <h1 className="auth-title">Aktifkan MFA</h1>
            <p className="auth-sub">
              Role Anda mewajibkan verifikasi dua langkah. Siapkan aplikasi autentikator di ponsel,
              lalu masukkan kata sandi untuk mulai.
            </p>
            <form className="stack" onSubmit={start} noValidate>
              <input
                type="email"
                autoComplete="username"
                value={me.user.email}
                readOnly
                hidden
                aria-hidden="true"
              />
              <div className="field">
                <label className="label" htmlFor="mfa-password">
                  Kata sandi
                </label>
                <input
                  id="mfa-password"
                  className="input"
                  type="password"
                  autoComplete="current-password"
                  required
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
                  disabled={busy}
                />
              </div>
              <button
                type="submit"
                className="btn btn-primary btn-block"
                disabled={busy || password === ''}
              >
                {busy ? <Spinner /> : null}
                {busy ? 'Menyiapkan…' : 'Lanjut'}
              </button>
            </form>
          </>
        ) : (
          <>
            <h1 className="auth-title" ref={heading} tabIndex={-1}>
              Hubungkan autentikator
            </h1>
            <form className="stack" onSubmit={confirm} noValidate>
              <div className="stack-sm">
                <p className="label">1. Pindai kode QR di aplikasi autentikator</p>
                <QrCode value={enrolled.otpauthUri} />
                <p className="small muted">
                  Tidak bisa memindai? Ketik kunci ini:{' '}
                  <span className="mono" style={{ overflowWrap: 'anywhere' }}>
                    {secretOf(enrolled.otpauthUri)}
                  </span>
                </p>
              </div>

              <div className="stack-sm">
                <p className="label">2. Simpan 10 recovery code</p>
                <p className="small muted">
                  Hanya tampil sekali. Tanpa autentikator dan tanpa kode ini, Anda tidak bisa masuk.
                  Kode berlaku setelah langkah 3 selesai.
                </p>
                <ul
                  className="mono small"
                  aria-label="Recovery code"
                  style={{ margin: 0, paddingLeft: 'var(--s5)' }}
                >
                  {enrolled.recoveryCodes.map((code) => (
                    <li key={code}>{code}</li>
                  ))}
                </ul>
                <label className="checkbox-row">
                  <input
                    type="checkbox"
                    checked={saved}
                    onChange={(event) => setSaved(event.target.checked)}
                    disabled={busy}
                  />
                  <span>Recovery code sudah saya simpan di tempat aman</span>
                </label>
              </div>

              <div className="field">
                <label className="label" htmlFor="mfa-confirm-code">
                  3. Masukkan 6 digit dari aplikasi
                </label>
                <input
                  id="mfa-confirm-code"
                  className="input input-mono"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  maxLength={6}
                  required
                  value={totpCode}
                  onChange={(event) => setTotpCode(event.target.value.replace(/\D/g, ''))}
                  disabled={busy}
                />
              </div>

              <button
                type="submit"
                className="btn btn-primary btn-block"
                disabled={busy || !saved || totpCode.length !== 6}
              >
                {busy ? <Spinner /> : null}
                {busy ? 'Memeriksa…' : 'Aktifkan MFA'}
              </button>
            </form>
          </>
        )}

        {error !== null && (
          <div style={{ marginTop: 'var(--s4)' }}>
            <Banner tone="danger" title="Tidak dapat melanjutkan">
              <p>
                {!wrong
                  ? describeError(error)
                  : enrolled === null
                    ? 'Kata sandi salah, atau sesi sudah berakhir.'
                    : 'Kode tidak cocok atau pendaftaran sudah lewat 15 menit. Coba kode terbaru, atau muat ulang halaman: bila MFA sudah aktif Anda diminta masuk ulang, bila belum pendaftaran dimulai lagi dengan QR dan recovery code baru.'}
              </p>
              {isApiError(error) && (
                <p className="state-meta" style={{ marginTop: 'var(--s2)' }}>
                  correlationId: {error.correlationId}
                </p>
              )}
            </Banner>
          </div>
        )}
        {logoutError !== null && (
          <div style={{ marginTop: 'var(--s4)' }}>
            <Banner tone="danger" title="Gagal keluar">
              <p>{describeError(logoutError)}</p>
            </Banner>
          </div>
        )}

        <button
          type="button"
          className={`btn btn-block ${me.mfaEnrolled ? 'btn-primary' : 'btn-ghost'}`}
          style={{ marginTop: 'var(--s4)' }}
          onClick={onLogout}
          disabled={loggingOut}
        >
          {loggingOut ? 'Keluar…' : 'Keluar'}
        </button>
        <p className="auth-foot">Masuk sebagai {me.user.email}</p>
      </main>
    </div>
  );
}
