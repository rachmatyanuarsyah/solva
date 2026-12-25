/**
 * Bukti transfer di layar admin: unggah file dan pratinjau lewat signed URL. Dipakai bukti
 * pembayaran (kontrak R1a `10` §4.2, §7.3) dan bukti refund (`12` §3).
 */
import { useState } from 'react';
import type { FormEvent } from 'react';
import { newIdempotencyKey } from '../lib/format.js';
import { useMutationProcedure } from '../lib/use-procedure.js';
import { Field, FormError, SubmitButton } from './form.js';
import { Banner } from './states.js';

const PROOF_TYPES = ['image/jpeg', 'image/png', 'application/pdf'];
const PROOF_MAX_BYTES = 5 * 1024 * 1024;

export function ProofUploadForm({
  id,
  title,
  hint,
  upload,
  onUploaded,
  onError,
}: {
  readonly id: string;
  readonly title: string;
  readonly hint: string;
  readonly upload: (file: File, idempotencyKey: string) => Promise<unknown>;
  readonly onUploaded: () => void;
  /** Dipanggil bersama tampilnya galat, mis. untuk memuat ulang data yang basi. */
  readonly onError?: (error: unknown) => void;
}): JSX.Element {
  const [file, setFile] = useState<File | null>(null);
  const [key, setKey] = useState(() => newIdempotencyKey());
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>(null);
  // Input file tidak terkendali: `key` baru mengosongkannya setelah sukses.
  const [round, setRound] = useState(0);
  // Sebagian browser melaporkan tipe kosong atau `image/pjpeg`; server memeriksa magic bytes,
  // jadi ekstensi yang dikenal cukup sebagai pemeriksaan awal.
  const typeOk =
    file !== null &&
    (PROOF_TYPES.includes(file.type) ||
      file.type === 'image/pjpeg' ||
      (file.type === '' && /\.(jpe?g|png|pdf)$/i.test(file.name)));
  const sizeOk = file !== null && file.size > 0 && file.size <= PROOF_MAX_BYTES;
  const submit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (file === null || !typeOk || !sizeOk || pending) return;
    setPending(true);
    setError(null);
    try {
      await upload(file, key);
      setFile(null);
      setKey(newIdempotencyKey());
      setRound((n) => n + 1);
      onUploaded();
    } catch (caught) {
      setError(caught);
      onError?.(caught);
    } finally {
      setPending(false);
    }
  };
  return (
    <form className="stack-sm" onSubmit={(e) => void submit(e)} noValidate>
      <h3 className="card-title">{title}</h3>
      <Field id={id} label="File bukti (JPG, PNG, atau PDF, maks. 5 MB)" hint={hint}>
        <input
          key={round}
          id={id}
          className="input"
          type="file"
          accept={[...PROOF_TYPES, '.jpg', '.jpeg', '.png', '.pdf'].join(',')}
          onChange={(e) => {
            setError(null);
            // File baru = niat baru: kunci idempotency baru.
            setKey(newIdempotencyKey());
            setFile(e.target.files?.[0] ?? null);
          }}
        />
      </Field>
      {file !== null && !typeOk && <p className="field-error">File harus JPG, PNG, atau PDF.</p>}
      {file !== null && typeOk && !sizeOk && (
        <p className="field-error">Ukuran file 1 byte – 5 MB.</p>
      )}
      <FormError error={error} fields={[]} />
      <div className="row">
        <SubmitButton
          pending={pending}
          disabled={file === null || !typeOk || !sizeOk}
          label="Unggah bukti"
          pendingLabel="Mengunggah…"
        />
      </div>
    </form>
  );
}

export interface ProofViewer {
  readonly pending: boolean;
  readonly open: (proofId: string) => void;
  /** Galat dan peringatan pop-up; letakkan di atas daftar bukti. */
  readonly notice: JSX.Element;
}

/** Buka bukti di tab baru lewat signed URL 5 menit; setiap pembukaan diaudit server. */
export function useProofViewer(path: string): ProofViewer {
  const view = useMutationProcedure<{ proofId: string }, { url: string; expiresAt: string }>(path, {
    idempotent: false,
  });
  const [blocked, setBlocked] = useState(false);
  const open = async (proofId: string): Promise<void> => {
    // Jendela dibuka sinkron (tidak diblokir popup blocker), lalu diarahkan ke signed URL.
    // Pop-up diblokir → signed URL tidak diminta (tidak ada audit "dilihat" palsu).
    const win = window.open('about:blank', '_blank');
    if (win === null) {
      setBlocked(true);
      return;
    }
    setBlocked(false);
    win.opener = null;
    const r = await view.run({ proofId });
    let safe = false;
    try {
      safe = r !== null && new URL(r.url).protocol === 'https:';
    } catch {
      safe = false;
    }
    if (r === null || !safe) {
      win.close();
      return;
    }
    win.location.href = r.url;
  };
  return {
    pending: view.pending,
    open: (proofId) => void open(proofId),
    notice: (
      <>
        <FormError error={view.error} fields={[]} />
        {blocked && (
          <Banner tone="warning" title="Pop-up diblokir browser">
            <p>Izinkan pop-up untuk halaman admin ini, lalu klik "Lihat bukti" lagi.</p>
          </Banner>
        )}
      </>
    ),
  };
}
