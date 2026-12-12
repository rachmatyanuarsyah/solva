/**
 * Komponen state layar (docs/design-system.md §14.1).
 *
 * Setiap layar wajib punya state: loading, kosong, error, tanpa izin
 * (DoR §17.5 nomor 9). `belum tersedia` dipakai ketika endpoint belum ada di
 * server — bukan data palsu, bukan mock.
 *
 * Gaya memakai token design system (variabel CSS di `styles/tokens.css`),
 * bukan nilai literal yang tersebar.
 */
import type { ReactNode } from 'react';

export type ScreenState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'empty'; readonly title: string; readonly description: string; readonly action?: ReactNode }
  | { readonly kind: 'error'; readonly message: string; readonly correlationId?: string; readonly onRetry?: () => void }
  | { readonly kind: 'denied'; readonly message: string }
  | { readonly kind: 'unavailable'; readonly message: string; readonly endpoints: readonly string[] }
  | { readonly kind: 'ready'; readonly children: ReactNode };

interface StateViewProps {
  readonly state: ScreenState;
}

export function StateView({ state }: StateViewProps): JSX.Element {
  switch (state.kind) {
    case 'loading':
      return (
        <div className="state state--loading" role="status" aria-live="polite">
          <span className="spinner" aria-hidden="true" />
          <p className="state__text">Memuat data…</p>
        </div>
      );

    case 'empty':
      return (
        <div className="state state--empty" role="status">
          <h2 className="state__title">{state.title}</h2>
          <p className="state__text">{state.description}</p>
          {state.action !== undefined && <div className="state__action">{state.action}</div>}
        </div>
      );

    case 'error':
      return (
        <div className="state state--error" role="alert">
          <h2 className="state__title">Gagal memuat</h2>
          <p className="state__text">{state.message}</p>
          {state.correlationId !== undefined && (
            <p className="state__meta">
              Kode korelasi: <code>{state.correlationId}</code>
            </p>
          )}
          {state.onRetry !== undefined && (
            <button type="button" className="btn btn--secondary" onClick={state.onRetry}>
              Coba lagi
            </button>
          )}
        </div>
      );

    case 'denied':
      return (
        <div className="state state--denied" role="alert">
          <h2 className="state__title">Tidak berhak</h2>
          <p className="state__text">{state.message}</p>
          <p className="state__meta">Hubungi administrator tenant bila Anda merasa ini keliru.</p>
        </div>
      );

    case 'unavailable':
      return (
        <div className="state state--unavailable" role="status">
          <h2 className="state__title">Belum tersedia</h2>
          <p className="state__text">{state.message}</p>
          <p className="state__meta">Endpoint yang dibutuhkan:</p>
          <ul className="state__list">
            {state.endpoints.map((endpoint) => (
              <li key={endpoint}>
                <code>{endpoint}</code>
              </li>
            ))}
          </ul>
        </div>
      );

    case 'ready':
      return <>{state.children}</>;
  }
}
