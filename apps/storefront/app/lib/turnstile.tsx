/**
 * Widget Cloudflare Turnstile untuk `/checkout` dan halaman akun — kontrak R1a `10` §10 (DEC-R1A-28).
 *
 * Render eksplisit (`?render=explicit`) agar widget juga muncul setelah navigasi klien
 * (render implisit hanya memindai DOM saat script pertama dimuat). Token masuk ke input
 * tersembunyi `captchaToken` di form. Token sekali pakai: widget di-reset setiap kali
 * `resetKey` berubah (mis. setelah action gagal). Tanpa JavaScript, checkout yang wajib
 * captcha tidak dapat dikirim; `<noscript>` memberi tahu pembeli (`10` §10).
 */
import { useEffect, useRef } from 'react';

export const TURNSTILE_SCRIPT_URL =
  'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';

interface TurnstileApi {
  render(el: HTMLElement, opts: Record<string, unknown>): string | undefined;
  reset(id: string): void;
  remove(id: string): void;
}

declare global {
  interface Window {
    turnstile?: TurnstileApi;
  }
}

let loading: Promise<TurnstileApi> | null = null;

function loadTurnstile(): Promise<TurnstileApi> {
  if (window.turnstile !== undefined) return Promise.resolve(window.turnstile);
  if (loading !== null) return loading;
  loading = new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = TURNSTILE_SCRIPT_URL;
    s.async = true;
    s.defer = true;
    s.onload = () => {
      if (window.turnstile === undefined) {
        loading = null; // percobaan berikutnya memuat ulang script
        reject(new Error('turnstile tidak tersedia'));
        return;
      }
      resolve(window.turnstile);
    };
    s.onerror = () => {
      loading = null;
      reject(new Error('script turnstile gagal dimuat'));
    };
    document.head.appendChild(s);
  });
  return loading;
}

export function TurnstileWidget({
  siteKey,
  resetKey,
  action = 'checkout',
  noscript = 'Aktifkan JavaScript untuk melanjutkan checkout.',
}: {
  readonly siteKey: string;
  readonly resetKey: string;
  readonly action?: 'checkout' | 'account';
  readonly noscript?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let id: string | undefined;
    let cancelled = false;
    loadTurnstile()
      .then((api) => {
        if (cancelled || ref.current === null) return;
        id = api.render(ref.current, {
          sitekey: siteKey,
          action,
          'response-field-name': 'captchaToken',
          language: 'id',
        });
      })
      .catch(() => {
        // Tanpa widget, server menolak dengan field captchaToken; pesan tampil di form.
      });
    return () => {
      cancelled = true;
      if (id !== undefined) window.turnstile?.remove(id);
    };
  }, [siteKey, resetKey, action]);
  return (
    <div className="captcha">
      <div ref={ref} />
      <noscript>
        <p className="alert">{noscript}</p>
      </noscript>
    </div>
  );
}
