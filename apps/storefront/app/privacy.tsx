/** SCR-032 — banner persetujuan dan "Pengaturan privasi" (kontrak R1a `17` §3.2). */
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useLocation } from 'react-router';
import { NO_CHOICE, granted, type Choice } from './lib/consent-cookie';
import {
  pause,
  save,
  serverSnapshot,
  snapshot,
  start,
  subscribe,
  visitPage,
  type SaveResult,
} from './lib/tracker';

/** Klik kedua dari klik ganda "Atur" jatuh di "Simpan pilihan"; abaikan. */
const DOUBLE_CLICK_MS = 600;

const MESSAGES: Readonly<Record<SaveResult, string>> = {
  SAVED: 'Pilihan Anda tersimpan.',
  OUTDATED: 'Pengaturan privasi toko baru berubah. Silakan pilih lagi.',
  LIMITED: 'Terlalu banyak percobaan. Coba lagi beberapa menit lagi.',
  PENDING: 'Pelacakan dihentikan di perangkat ini. Belum tercatat, akan dicoba lagi.',
  FAILED: 'Pilihan belum tersimpan. Silakan coba lagi.',
};

export function Privacy(): React.JSX.Element | null {
  const { notice, choice, unsaved } = useSyncExternalStore(subscribe, snapshot, serverSnapshot);
  const { pathname, search } = useLocation();
  const [reopened, setReopened] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const [custom, setCustom] = useState<Choice | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const opener = useRef<HTMLButtonElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const box = useRef<HTMLElement>(null);
  const customSince = useRef(0);

  useEffect(() => visitPage(), [pathname, search]);
  useEffect(() => {
    const run = (): void => start();
    if (document.readyState === 'complete') run();
    else window.addEventListener('load', run, { once: true });
    return () => {
      window.removeEventListener('load', run);
      // Halaman galat menggantikan halaman ini tanpa memuat ulang dokumen (§4.1) [K].
      pause();
    };
  }, []);

  const open = notice !== null && (reopened || (choice === null && !unsaved && !dismissed));
  useEffect(() => {
    if (reopened) heading.current?.focus();
  }, [reopened]);
  // Ruang di bawah halaman setinggi banner, supaya tombol checkout tetap dapat digulir ke atasnya.
  useEffect(() => {
    const el = box.current;
    if (!open || el === null) return undefined;
    const fit = (): void => {
      const height = `${String(el.offsetHeight)}px`;
      document.body.style.paddingBottom = height;
      // Kontrol yang mendapat fokus digulir ke atas banner, bukan ke baliknya.
      document.documentElement.style.scrollPaddingBottom = height;
    };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(el);
    return () => {
      observer.disconnect();
      document.body.style.paddingBottom = '';
      document.documentElement.style.scrollPaddingBottom = '';
    };
  }, [open]);

  if (notice === null) return null;
  const close = (): void => {
    opener.current?.focus({ preventScroll: true });
    setReopened(false);
    setCustom(null);
  };
  const choose = async (wanted: Choice): Promise<void> => {
    setBusy(true);
    setMessage('');
    const before = choice;
    const result = await save(wanted);
    setBusy(false);
    const withdrawn =
      result === 'SAVED' &&
      before !== null &&
      ((before.analytics && !wanted.analytics) || (before.marketing && !wanted.marketing));
    setMessage(
      withdrawn
        ? 'Pelacakan sudah dihentikan. Data yang sudah terkirim tidak dapat ditarik kembali.'
        : MESSAGES[result],
    );
    if (result === 'SAVED' || result === 'PENDING') close();
    else setCustom(null);
  };
  const offered = (key: 'analytics' | 'marketing'): boolean =>
    notice.categories.some((c) => c.key === key);
  const all: Choice = { analytics: offered('analytics'), marketing: offered('marketing') };

  return (
    <>
      <footer className="site-footer">
        <button
          ref={opener}
          type="button"
          className="link"
          onClick={() => {
            setMessage('');
            setCustom(null);
            setReopened(true);
          }}
        >
          Pengaturan privasi
        </button>
        <span role="status" className="muted">
          {busy ? 'Menyimpan…' : unsaved ? MESSAGES.PENDING : open ? '' : message}
        </span>
      </footer>
      {open && (
        <section ref={box} className="consent" aria-labelledby="consent-title">
          <div className="consent-text">
            <h2 id="consent-title" ref={heading} tabIndex={-1}>
              {notice.title}
            </h2>
            <p>
              {notice.intro}{' '}
              <a href={notice.privacyPolicyUrl} rel="noopener noreferrer" target="_blank">
                Kebijakan privasi
              </a>
            </p>
            <dl>
              <dt>{notice.necessary.label}</dt>
              <dd>{notice.necessary.purpose}</dd>
              {notice.categories.map((c) => (
                <div key={c.key}>
                  <dt>
                    {custom === null ? (
                      c.label
                    ) : (
                      <label>
                        <input
                          type="checkbox"
                          checked={custom[c.key]}
                          disabled={busy}
                          onChange={(e) => setCustom({ ...custom, [c.key]: e.target.checked })}
                        />{' '}
                        {c.label}
                      </label>
                    )}
                  </dt>
                  <dd>
                    {c.purpose} Penerima: {c.recipients.join(', ')}.
                  </dd>
                </div>
              ))}
            </dl>
            <p className="muted">{notice.change}</p>
            {pathname === '/pesanan' && document.getElementById('privasi-pesanan') !== null && (
              <p>
                <a href="#privasi-pesanan" onClick={close}>
                  Persetujuan untuk pesanan ini
                </a>
              </p>
            )}
          </div>
          {message !== '' && <p role="alert">{message}</p>}
          <div className="consent-actions">
            <button type="button" disabled={busy} onClick={() => void choose(NO_CHOICE)}>
              Tolak semua
            </button>
            {custom === null ? (
              <button
                key="custom"
                type="button"
                disabled={busy}
                // Belum pernah memilih: tidak ada yang tercentang [K].
                onClick={() => {
                  customSince.current = performance.now();
                  setCustom(choice !== null && granted(choice) ? choice : NO_CHOICE);
                }}
              >
                Atur
              </button>
            ) : (
              <button
                key="save"
                type="button"
                disabled={busy}
                onClick={() => {
                  if (performance.now() - customSince.current < DOUBLE_CLICK_MS) return;
                  void choose(custom);
                }}
              >
                Simpan pilihan
              </button>
            )}
            <button type="button" disabled={busy} onClick={() => void choose(all)}>
              Terima semua
            </button>
          </div>
          <button
            type="button"
            className="link"
            onClick={() => {
              setDismissed(true);
              close();
            }}
          >
            Tutup tanpa memilih
          </button>
        </section>
      )}
    </>
  );
}
