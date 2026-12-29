/** SCR-032 — banner persetujuan dan "Pengaturan privasi" (kontrak R1a `17` §3.2). */
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useLocation } from 'react-router';
import { NO_CHOICE, granted, type Choice } from './lib/consent-cookie';
import {
  save,
  serverSnapshot,
  snapshot,
  start,
  subscribe,
  visitPage,
  type SaveResult,
} from './lib/tracker';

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

  useEffect(() => visitPage(), [pathname, search]);
  useEffect(() => {
    const run = (): void => void start();
    if (document.readyState === 'complete') run();
    else window.addEventListener('load', run, { once: true });
    return () => window.removeEventListener('load', run);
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
      document.body.style.paddingBottom = `${String(el.offsetHeight)}px`;
    };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(el);
    return () => {
      observer.disconnect();
      document.body.style.paddingBottom = '';
    };
  }, [open]);

  if (notice === null) return null;
  const close = (): void => {
    if (reopened) opener.current?.focus();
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
          {unsaved ? MESSAGES.PENDING : open ? '' : message}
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
          </div>
          {message !== '' && <p role="alert">{message}</p>}
          <div className="consent-actions">
            <button type="button" disabled={busy} onClick={() => void choose(NO_CHOICE)}>
              Tolak semua
            </button>
            {custom === null ? (
              <button
                type="button"
                disabled={busy}
                // Belum pernah memilih: tidak ada yang tercentang [K].
                onClick={() => setCustom(choice !== null && granted(choice) ? choice : NO_CHOICE)}
              >
                Atur
              </button>
            ) : (
              <button type="button" disabled={busy} onClick={() => void choose(custom)}>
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
