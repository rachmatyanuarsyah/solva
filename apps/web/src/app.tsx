/**
 * Titik masuk Admin SPA.
 *
 * R0-12 menggantikan scaffold R0-03 (halaman status API) dengan tiga layar
 * R0: SCR-001 login/MFA/recovery, SCR-002 dashboard + company switcher,
 * SCR-003 pengguna/role/scope.
 *
 * Status API tetap bisa diperiksa lewat `/api/health`; ia tidak lagi menjadi
 * isi halaman utama karena halaman utama sekarang adalah aplikasi.
 */
import { SessionProvider } from './lib/session.js';
import { AppShell } from './components/app-shell.js';

export function App(): JSX.Element {
  return (
    <SessionProvider>
      <AppShell />
    </SessionProvider>
  );
}
