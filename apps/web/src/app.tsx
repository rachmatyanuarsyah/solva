/**
 * Kerangka Admin SPA — routing sederhana berbasis state (tanpa dependensi baru).
 *
 * Layar R0-12: SCR-001 (login/MFA/recovery), SCR-002 (dashboard + company
 * switcher), SCR-003 (pengguna, role, scope).
 *
 * Tidak ada autentikasi palsu: layar memanggil procedure tRPC yang
 * terdokumentasi dan menampilkan state "belum tersedia" bila endpoint belum ada.
 * Tidak ada PII maupun token di localStorage/sessionStorage.
 */
import { useState } from 'react';
import { DashboardScreen } from './screens/Dashboard.js';
import { LoginScreen } from './screens/Login.js';
import { UsersScreen } from './screens/Users.js';

type Route = 'login' | 'dashboard' | 'users';

const NAV: readonly { readonly route: Route; readonly label: string }[] = [
  { route: 'login', label: 'Masuk' },
  { route: 'dashboard', label: 'Dashboard' },
  { route: 'users', label: 'Pengguna' },
];

export function App(): JSX.Element {
  const [route, setRoute] = useState<Route>('login');

  return (
    <div className="app">
      <header className="app__header">
        <span className="app__brand">Solva · Admin</span>
        <nav className="app__nav" aria-label="Navigasi utama">
          {NAV.map((item) => (
            <button
              key={item.route}
              type="button"
              className="app__nav-link"
              aria-current={route === item.route ? 'page' : undefined}
              onClick={() => setRoute(item.route)}
            >
              {item.label}
            </button>
          ))}
        </nav>
      </header>

      <main className="app__main">
        {route === 'login' && <LoginScreen />}
        {route === 'dashboard' && <DashboardScreen />}
        {route === 'users' && <UsersScreen />}
      </main>
    </div>
  );
}
