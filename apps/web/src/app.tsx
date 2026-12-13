import { SOLVA_RELEASE, SOLVA_VERSION, formatMoney } from '@solva/shared';
import { useEffect, useState } from 'react';

type HealthState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'ok'; readonly release: string; readonly version: string }
  | { readonly kind: 'error'; readonly message: string };

export function App(): JSX.Element {
  const [health, setHealth] = useState<HealthState>({ kind: 'loading' });

  useEffect(() => {
    let cancelled = false;

    fetch('/api/health')
      .then((response) =>
        response.ok ? response.json() : Promise.reject(new Error(String(response.status))),
      )
      .then((body: unknown) => {
        if (cancelled) {
          return;
        }
        if (typeof body === 'object' && body !== null && 'release' in body && 'version' in body) {
          const payload = body as { release: string; version: string };
          setHealth({ kind: 'ok', release: payload.release, version: payload.version });
          return;
        }
        setHealth({ kind: 'error', message: 'Bentuk respons /api/health tidak dikenal' });
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setHealth({ kind: 'error', message: error instanceof Error ? error.message : 'gagal' });
        }
      });

    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <main
      style={{
        fontFamily: 'ui-sans-serif, system-ui, sans-serif',
        margin: '0 auto',
        maxWidth: '46rem',
        padding: '4rem 1.5rem',
        lineHeight: 1.6,
      }}
    >
      <p
        style={{
          letterSpacing: '0.14em',
          textTransform: 'uppercase',
          fontSize: '0.75rem',
          opacity: 0.7,
        }}
      >
        Solva · {SOLVA_RELEASE}
      </p>
      <h1 style={{ margin: '0.25rem 0 1rem', fontSize: '2rem' }}>Kerangka admin</h1>
      <p style={{ opacity: 0.8, marginTop: 0 }}>
        Scaffold R0-03. Layar admin, autentikasi, dan RBAC menyusul di R0-12, R0-09, dan R0-10.
      </p>

      <section
        style={{
          marginTop: '2rem',
          padding: '1.25rem 1.5rem',
          border: '1px solid rgba(0,0,0,0.12)',
          borderRadius: '0.75rem',
        }}
      >
        <h2 style={{ fontSize: '1rem', margin: '0 0 0.5rem' }}>Status API</h2>
        {health.kind === 'loading' && (
          <p style={{ margin: 0, opacity: 0.7 }}>Memeriksa /api/health…</p>
        )}
        {health.kind === 'ok' && (
          <p style={{ margin: 0 }}>
            Terhubung · rilis <strong>{health.release}</strong> · versi{' '}
            <strong>{health.version}</strong>
          </p>
        )}
        {health.kind === 'error' && (
          <p style={{ margin: 0, color: '#b42318' }}>
            API belum berjalan ({health.message}). Jalankan{' '}
            <code>pnpm --filter @solva/server start</code>.
          </p>
        )}
      </section>

      <section style={{ marginTop: '1.5rem', opacity: 0.75 }}>
        <h2 style={{ fontSize: '1rem', margin: '0 0 0.5rem' }}>Uji utilitas bersama</h2>
        <p style={{ margin: 0 }}>
          formatMoney(&quot;1250000.0000&quot;) → <strong>{formatMoney('1250000.0000')}</strong>
        </p>
        <p style={{ margin: '0.25rem 0 0' }}>versi paket: {SOLVA_VERSION}</p>
      </section>
    </main>
  );
}
