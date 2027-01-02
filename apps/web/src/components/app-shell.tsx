/**
 * Kerangka Admin SPA: sidebar, topbar, dan pemilihan layar.
 *
 * Routing memakai state, bukan router library: repo belum memuat react-router
 * dan tiga layar R0 tidak sepadan dengan dependensi baru. URL tidak berubah
 * antar layar — itu batasan yang disadari, dicatat di laporan.
 */
import { useCallback, useState } from 'react';
import type { ReactNode } from 'react';
import { useSession } from '../lib/session.js';
import { describeError, isApiError, isPermissionError } from '../lib/errors.js';
import { Badge, Banner, ErrorState, LoadingState, PermissionState, Spinner } from './states.js';
import { LoginScreen } from '../screens/login.js';
import { MfaGateScreen } from '../screens/mfa-gate.js';
import { DashboardScreen } from '../screens/dashboard.js';
import { UsersScreen } from '../screens/users.js';
import { CatalogScreen } from '../screens/catalog.js';
import { CmsScreen } from '../screens/cms.js';
import { confirmLeave } from '../lib/unsaved.js';
import { PricingScreen } from '../screens/pricing.js';
import { InventoryScreen } from '../screens/inventory.js';
import { PurchasingScreen } from '../screens/purchasing.js';
import { AccountingScreen } from '../screens/accounting.js';
import { OrdersScreen } from '../screens/orders.js';
import { AnalyticsScreen } from '../screens/analytics.js';
import { AuditDataScreen } from '../screens/audit-data.js';
import { DomainsScreen } from '../screens/domains.js';

type ScreenKey =
  | 'dashboard'
  | 'users'
  | 'domains'
  | 'catalog'
  | 'cms'
  | 'pricing'
  | 'inventory'
  | 'orders'
  | 'purchasing'
  | 'accounting'
  | 'analytics'
  | 'audit';

interface NavItem {
  readonly key: ScreenKey;
  readonly label: string;
  /** Satu izin, atau salah satu dari beberapa. */
  readonly permission: string | readonly string[] | null;
}

const NAV_ITEMS: readonly NavItem[] = [
  { key: 'dashboard', label: 'Dashboard', permission: null },
  { key: 'users', label: 'Pengguna & role', permission: 'membership.read' },
  { key: 'catalog', label: 'Katalog & SKU', permission: 'catalog.read' },
  { key: 'pricing', label: 'Price list', permission: 'pricing.read' },
  // Akses stok dihitung server per gudang (P-05): pemegang scope WAREHOUSE/BRANCH
  // tidak membawa `inventory.read` di `context.me`, jadi menu tidak dikunci di
  // sini; layar menampilkan state "tanpa izin" dari jawaban server.
  { key: 'inventory', label: 'Stok & gudang', permission: null },
  // Seperti stok: `order.read` scope gudang tidak tampil di `context.me`; server yang menentukan.
  { key: 'orders', label: 'Pesanan', permission: null },
  // Operator gudang hanya memegang `purchasing.receipt.post` scope gudang (kontrak `13` §4).
  { key: 'purchasing', label: 'Pembelian', permission: null },
  { key: 'accounting', label: 'Akuntansi', permission: 'accounting.read' },
  { key: 'cms', label: 'Konten toko', permission: 'cms.read' },
  { key: 'domains', label: 'Storefront & domain', permission: 'storefront.read' },
  { key: 'analytics', label: 'Analytics', permission: 'analytics.read' },
  { key: 'audit', label: 'Audit & data', permission: ['audit.read', 'export.create'] },
];

export function AppShell(): JSX.Element {
  const { status, me, error, refresh, logout } = useSession();
  const [screen, setScreen] = useState<ScreenKey>('dashboard');
  const [loggingOut, setLoggingOut] = useState(false);
  const [logoutError, setLogoutError] = useState<unknown>(null);

  const handleLogout = useCallback(async (): Promise<void> => {
    setLoggingOut(true);
    setLogoutError(null);
    try {
      await logout();
    } catch (caught) {
      setLogoutError(caught);
    } finally {
      setLoggingOut(false);
    }
  }, [logout]);

  if (status === 'loading') {
    return (
      <div className="auth-shell">
        <div className="auth-card">
          <LoadingState label="Memeriksa sesi…" />
        </div>
      </div>
    );
  }

  if (status === 'anonymous') {
    return <LoginScreen onAuthenticated={() => void refresh()} />;
  }

  if (status === 'error' || me === null) {
    // FORBIDDEN pada `context.me` berarti akun ini tidak punya akses ke tenant
    // mana pun. Itu state "tanpa izin", bukan kegagalan teknis — dan DoR §17.5
    // butir 9 menuntut state itu ada, bukan disamarkan jadi error generik.
    return (
      <div className="auth-shell">
        <div className="auth-card">
          {isPermissionError(error) ? (
            <PermissionState error={error} onRetry={() => void refresh()} />
          ) : (
            <ErrorState
              error={error}
              title="Tidak dapat memuat konteks akun"
              onRetry={() => void refresh()}
            />
          )}
        </div>
      </div>
    );
  }

  if (me.mfaRequired && !me.mfaSatisfied) {
    return (
      <MfaGateScreen
        me={me}
        onDone={() => void refresh()}
        onLogout={() => void handleLogout()}
        logoutError={logoutError}
        loggingOut={loggingOut}
      />
    );
  }

  const activeCompany = me.companies.find((company) => company.id === me.activeCompanyId) ?? null;

  return (
    <div className="app-shell">
      <aside className="app-sidebar">
        <div className="app-brand">
          <span className="app-brand-mark" aria-hidden="true">
            S
          </span>
          Solva Admin
        </div>

        <nav className="app-nav" aria-label="Navigasi utama">
          <p className="app-nav-label">Operasional</p>
          {NAV_ITEMS.map((item) => {
            const needed = item.permission === null ? [] : [item.permission].flat();
            const allowed = needed.length === 0 || needed.some((p) => me.permissions.includes(p));
            return (
              <button
                key={item.key}
                type="button"
                className="app-nav-item"
                aria-current={screen === item.key ? 'page' : undefined}
                onClick={() => {
                  if (confirmLeave()) setScreen(item.key);
                }}
                disabled={!allowed}
                title={allowed ? undefined : `Butuh permission ${needed.join(' atau ')}`}
              >
                <span>{item.label}</span>
                {!allowed && <span className="subtle small">terkunci</span>}
              </button>
            );
          })}
        </nav>

        <div style={{ marginTop: 'auto' }} className="stack-sm">
          <hr className="divider" />
          <div className="small">
            <div style={{ fontWeight: 600 }}>{me.user.displayName}</div>
            <div className="subtle">{me.user.email}</div>
          </div>
          <button
            type="button"
            className="btn btn-sm btn-block"
            onClick={() => {
              if (confirmLeave()) void handleLogout();
            }}
            disabled={loggingOut}
          >
            {loggingOut ? <Spinner /> : null}
            {loggingOut ? 'Keluar…' : 'Keluar'}
          </button>
        </div>
      </aside>

      <div className="app-main">
        <header className="app-topbar">
          <div className="row">
            <span className="small muted">Tenant</span>
            <strong className="small">{me.tenant.name}</strong>
            <span className="subtle small">·</span>
            <span className="small muted">Company</span>
            <strong className="small">{activeCompany?.displayName ?? '—'}</strong>
          </div>
          <div className="row">
            <Badge tone={me.mfaSatisfied ? 'success' : 'warning'}>
              {me.mfaSatisfied ? 'MFA aktif' : 'MFA belum'}
            </Badge>
            <Badge tone={me.tenant.status === 'ACTIVE' ? 'success' : 'warning'}>
              {me.tenant.status}
            </Badge>
          </div>
        </header>

        <main className="app-content">
          {logoutError !== null && (
            <div style={{ marginBottom: 'var(--s4)' }}>
              <Banner tone="danger" title="Gagal keluar">
                <p>{describeError(logoutError)}</p>
                {isApiError(logoutError) && (
                  <p className="state-meta" style={{ marginTop: 'var(--s2)' }}>
                    correlationId: {logoutError.correlationId}
                  </p>
                )}
              </Banner>
            </div>
          )}

          {/* key: ganti company memuat ulang layar dari nol (data company lama tidak tersisa). */}
          <ScreenBoundary key={me.activeCompanyId ?? 'none'} screen={screen} />
        </main>
      </div>
    </div>
  );
}

function ScreenBoundary({ screen }: { readonly screen: ScreenKey }): ReactNode {
  switch (screen) {
    case 'dashboard':
      return <DashboardScreen />;
    case 'users':
      return <UsersScreen />;
    case 'domains':
      return <DomainsScreen />;
    case 'cms':
      return <CmsScreen />;
    case 'catalog':
      return <CatalogScreen />;
    case 'pricing':
      return <PricingScreen />;
    case 'inventory':
      return <InventoryScreen />;
    case 'orders':
      return <OrdersScreen />;
    case 'purchasing':
      return <PurchasingScreen />;
    case 'accounting':
      return <AccountingScreen />;
    case 'analytics':
      return <AnalyticsScreen />;
    case 'audit':
      return <AuditDataScreen />;
    default:
      return null;
  }
}
