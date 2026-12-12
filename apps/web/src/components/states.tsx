/**
 * Komponen state layar.
 *
 * DoR §17.5 butir 9 mewajibkan SETIAP layar punya loading, kosong, error, dan
 * tanpa izin. Komponen ini adalah satu-satunya cara layar menampilkan keempat
 * state itu, supaya tidak ada layar yang "lupa" salah satunya.
 */
import type { ReactNode } from 'react';
import { describeError, isApiError, isPermissionError, isUnavailableError } from '../lib/errors.js';

export function LoadingState({ label = 'Memuat data…' }: { readonly label?: string }): JSX.Element {
  return (
    <div className="state-block" role="status" aria-live="polite">
      <div className="state-icon" aria-hidden="true">
        <Spinner />
      </div>
      <p className="state-title">{label}</p>
      <p className="state-text">
        Menunggu jawaban server. Tidak ada data yang ditampilkan sebelum tiba.
      </p>
    </div>
  );
}

export function TableSkeleton({ rows = 4 }: { readonly rows?: number }): JSX.Element {
  return (
    <div role="status" aria-live="polite" aria-label="Memuat tabel">
      {Array.from({ length: rows }, (_, index) => (
        <div className="skeleton-row" key={index}>
          <div className="skeleton" style={{ width: '70%' }} />
          <div className="skeleton" style={{ width: '50%' }} />
          <div className="skeleton" style={{ width: '40%' }} />
        </div>
      ))}
    </div>
  );
}

export function EmptyState({
  title,
  text,
  action,
}: {
  readonly title: string;
  readonly text: string;
  readonly action?: ReactNode;
}): JSX.Element {
  return (
    <div className="state-block">
      <div className="state-icon" aria-hidden="true">
        ∅
      </div>
      <p className="state-title">{title}</p>
      <p className="state-text">{text}</p>
      {action}
    </div>
  );
}

export function ErrorState({
  error,
  onRetry,
  title = 'Gagal memuat data',
}: {
  readonly error: unknown;
  readonly onRetry?: () => void;
  readonly title?: string;
}): JSX.Element {
  const correlationId = isApiError(error) ? error.correlationId : 'tidak-ada';
  const unavailable = isUnavailableError(error);

  return (
    <div className="state-block" role="alert">
      <div className="state-icon state-icon-danger" aria-hidden="true">
        !
      </div>
      <p className="state-title">{unavailable ? 'Endpoint belum tersedia' : title}</p>
      <p className="state-text">{describeError(error)}</p>
      {unavailable && (
        <p className="state-text">
          Layar ini tidak menampilkan data contoh. Data akan muncul setelah procedure tRPC-nya
          tersedia di server.
        </p>
      )}
      <p className="state-meta">correlationId: {correlationId}</p>
      {onRetry !== undefined && (
        <button type="button" className="btn" onClick={onRetry}>
          Coba lagi
        </button>
      )}
    </div>
  );
}

export function PermissionState({
  error,
  onRetry,
}: {
  readonly error?: unknown;
  readonly onRetry?: () => void;
}): JSX.Element {
  const correlationId = isApiError(error) ? error.correlationId : 'tidak-ada';
  return (
    <div className="state-block" role="alert">
      <div className="state-icon state-icon-warning" aria-hidden="true">
        ⛔
      </div>
      <p className="state-title">Tidak berhak mengakses layar ini</p>
      <p className="state-text">
        Akun Anda tidak memiliki permission yang dibutuhkan pada scope ini. Hubungi Tenant
        Administrator bila akses memang diperlukan.
      </p>
      <p className="state-meta">correlationId: {correlationId}</p>
      {onRetry !== undefined && (
        <button type="button" className="btn" onClick={onRetry}>
          Periksa ulang akses
        </button>
      )}
    </div>
  );
}

/**
 * Pemilih state otomatis: satu tempat yang memutuskan mana dari empat state
 * yang tampil. Layar tidak boleh menebak sendiri.
 */
export function AsyncBoundary({
  loading,
  error,
  isEmpty,
  emptyTitle,
  emptyText,
  emptyAction,
  onRetry,
  children,
}: {
  readonly loading: boolean;
  readonly error: unknown;
  readonly isEmpty: boolean;
  readonly emptyTitle: string;
  readonly emptyText: string;
  readonly emptyAction?: ReactNode;
  readonly onRetry?: () => void;
  readonly children: ReactNode;
}): JSX.Element {
  if (loading) {
    return <LoadingState />;
  }
  if (error !== null && error !== undefined) {
    if (isPermissionError(error)) {
      return <PermissionState error={error} {...(onRetry === undefined ? {} : { onRetry })} />;
    }
    return <ErrorState error={error} {...(onRetry === undefined ? {} : { onRetry })} />;
  }
  if (isEmpty) {
    return (
      <EmptyState
        title={emptyTitle}
        text={emptyText}
        {...(emptyAction === undefined ? {} : { action: emptyAction })}
      />
    );
  }
  return <>{children}</>;
}

export function Spinner(): JSX.Element {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <circle cx="12" cy="12" r="9" stroke="currentColor" strokeOpacity="0.25" strokeWidth="3" />
      <path d="M21 12a9 9 0 0 0-9-9" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
      <animateTransform
        attributeName="transform"
        type="rotate"
        from="0 12 12"
        to="360 12 12"
        dur="0.9s"
        repeatCount="indefinite"
      />
    </svg>
  );
}

export function Badge({
  tone = 'neutral',
  children,
}: {
  readonly tone?: 'neutral' | 'success' | 'warning' | 'danger' | 'info';
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <span className={`badge badge-${tone}`}>
      <span className="badge-dot" aria-hidden="true" />
      {children}
    </span>
  );
}

export function Banner({
  tone = 'info',
  title,
  children,
}: {
  readonly tone?: 'info' | 'warning' | 'danger';
  readonly title: string;
  readonly children?: ReactNode;
}): JSX.Element {
  return (
    <div className={`banner banner-${tone}`} role={tone === 'danger' ? 'alert' : 'status'}>
      <div>
        <p className="banner-title">{title}</p>
        {children !== undefined && <div>{children}</div>}
      </div>
    </div>
  );
}
