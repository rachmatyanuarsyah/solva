import {
  Form,
  Links,
  Meta,
  Outlet,
  Scripts,
  ScrollRestoration,
  isRouteErrorResponse,
  useLocation,
  useRouteError,
  useRouteLoaderData,
} from 'react-router';
import type { ReactNode } from 'react';
import { Privacy } from './privacy';
import type { PolicyLink } from './lib/types';
import type { Route } from './+types/root';
import './app.css';

export async function loader({ context }: Route.LoaderArgs) {
  // Footer tidak boleh menggagalkan halaman.
  const shell = await context.api
    .call<{ policies: PolicyLink[] }>(context.host, 'content.shell')
    .catch(() => null);
  if (shell === null || (!shell.ok && shell.code !== 'NOT_FOUND')) context.markDegraded?.();
  return {
    policies: shell?.ok === true ? shell.data.policies : [],
    name: context.site.name,
    origin: context.origin,
    cdnBaseUrl: context.cdnBaseUrl,
    noindex: context.noindex,
  };
}

export type RootData = Awaited<ReturnType<typeof loader>>;

export function Layout({ children }: { children: ReactNode }) {
  const root = useRouteLoaderData<RootData>('root');
  // 503 (tenant ditangguhkan): halaman generik tanpa nama toko (3.1.3.1).
  const error = useRouteError();
  const suspended = isRouteErrorResponse(error) && error.status === 503;
  // Halaman password dan tautan bertoken: tanpa pelacak, dan keluar dari sana selalu memuat
  // dokumen baru (kontrak R1a 18 §8) [K].
  const path = useLocation().pathname.toLowerCase();
  const untracked = path.startsWith('/akun/password') || path.startsWith('/akun/akses');
  const brand = suspended ? 'Toko' : (root?.name ?? 'Toko');
  return (
    <html lang="id">
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        {root?.noindex === true && <meta name="robots" content="noindex" />}
        {/* Favicon per toko menyusul (S2d); tanpa ini browser meminta /favicon.ico yang 404. */}
        <link rel="icon" href="data:," />
        <Meta />
        <Links />
      </head>
      <body>
        <header className="site-header">
          <a className="brand" href="/">
            {brand}
          </a>
          <Form
            method="get"
            action="/cari"
            role="search"
            className="search"
            reloadDocument={untracked}
          >
            <label htmlFor="q" className="sr-only">
              Cari produk
            </label>
            <input
              id="q"
              name="q"
              type="search"
              placeholder="Cari produk"
              maxLength={100}
              required
            />
            <button type="submit">Cari</button>
          </Form>
          {/* Satu tautan untuk semua: HTML publik tidak memuat keadaan masuk (18 §4.2) [K]. */}
          <a href="/akun">Akun</a>
        </header>
        <main>{children}</main>
        {!suspended && (root?.policies.length ?? 0) > 0 && (
          <footer className="site-footer">
            <nav aria-label="Kebijakan toko">
              {root?.policies.map((p) => (
                <a key={p.role} href={`/halaman/${p.slug}`}>
                  {p.title}
                </a>
              ))}
            </nav>
          </footer>
        )}
        {/* Halaman galat tanpa tag: alamatnya dapat memuat token pesanan (17 §4.1) [K]. */}
        {(error === undefined || error === null) && !untracked ? <Privacy /> : null}
        <ScrollRestoration />
        <Scripts />
      </body>
    </html>
  );
}

export default function App() {
  return <Outlet />;
}

const STATUS_TEXT: Record<number, { title: string; body: string }> = {
  404: { title: 'Halaman tidak ditemukan', body: 'Alamat yang Anda buka tidak ada di toko ini.' },
  410: { title: 'Produk tidak tersedia lagi', body: 'Produk ini sudah tidak dijual.' },
  503: { title: 'Toko sedang tidak tersedia', body: 'Silakan coba lagi nanti.' },
};

/** 410 konten (arsip) tidak menyebut produk. */
function statusText(status: number, path: string): { title: string; body: string } | undefined {
  if (status === 410 && /^\/(blog|halaman)\//i.test(path)) {
    return { title: 'Halaman tidak tersedia lagi', body: 'Halaman ini sudah tidak diterbitkan.' };
  }
  return STATUS_TEXT[status];
}

export function meta({ error, location }: Route.MetaArgs) {
  if (error === undefined) return [];
  const status = isRouteErrorResponse(error) ? error.status : 500;
  return [
    { title: statusText(status, location.pathname)?.title ?? 'Terjadi gangguan' },
    { name: 'robots', content: 'noindex' },
  ];
}

export function ErrorBoundary({ error }: Route.ErrorBoundaryProps) {
  const status = isRouteErrorResponse(error) ? error.status : 500;
  const text = statusText(status, useLocation().pathname) ?? {
    title: 'Terjadi gangguan',
    body: 'Halaman belum dapat ditampilkan. Silakan coba lagi.',
  };
  return (
    <section className="status-page">
      <h1>{text.title}</h1>
      <p>{text.body}</p>
      <p>
        <a href="/">Kembali ke beranda</a>
      </p>
    </section>
  );
}
