/**
 * SCR-016, bagian gambar produk (kontrak R1a `20` §5; FR-133): unggah, urutkan, teks alternatif,
 * dan status pengolahan. Gambar tampil di toko sesudah worker selesai membuat rendition.
 */
import { useEffect, useRef, useState } from 'react';
import type { ChangeEvent } from 'react';
import type { Sku } from '../lib/contracts-r1a.js';
import { AsyncBoundary, Badge, Banner, Spinner } from '../components/states.js';
import { FormError } from '../components/form.js';
import { describeError } from '../lib/errors.js';
import { newIdempotencyKey } from '../lib/format.js';
import { useSession } from '../lib/session.js';
import { callProcedure } from '../lib/trpc.js';
import { uploadProductImage } from '../lib/uploads.js';
import { useMutationProcedure, useQueryProcedure } from '../lib/use-procedure.js';

interface MediaItem {
  readonly id: string;
  readonly skuId: string | null;
  readonly altText: string;
  readonly status: 'PENDING' | 'READY' | 'FAILED';
  readonly takenDown: boolean;
  readonly previewUrl: string | null;
}

const STATUS = {
  PENDING: { tone: 'warning', label: 'Sedang diolah' },
  READY: { tone: 'success', label: 'Siap tampil' },
  FAILED: { tone: 'danger', label: 'Gagal diolah' },
} as const;

const MAX_IMAGES = 20;
const MAX_BYTES = 5 * 1024 * 1024;
const POLL_MS = 5_000;

export function ProductMediaCard({
  productId,
  skus,
}: {
  readonly productId: string;
  readonly skus: readonly Sku[];
}): JSX.Element {
  const canManage = useSession().hasPermission('catalog.media.manage');
  const media = useQueryProcedure<MediaItem[]>('catalog.media.list', { productId });
  const reorder = useMutationProcedure<{ productId: string; mediaIds: string[] }, unknown>(
    'catalog.media.reorder',
    { idempotent: true },
  );
  const [uploading, setUploading] = useState<string | null>(null);
  const [failures, setFailures] = useState<readonly string[]>([]);
  const [skuId, setSkuId] = useState('');
  const fileRef = useRef<HTMLInputElement>(null);
  // Galat saat memeriksa status tidak mengosongkan daftar yang sudah tampil.
  const last = useRef<MediaItem[] | null>(null);
  if (media.data !== null) last.current = media.data;
  const items = media.data ?? last.current ?? [];
  const pending = items.some((m) => m.status === 'PENDING');
  const { reload } = media;

  // Status diperbarui sendiri selama masih ada yang diolah.
  // Dijadwalkan sesudah jawaban sebelumnya, agar jaringan lambat tidak saling membatalkan.
  useEffect(() => {
    if (!pending || media.loading) return undefined;
    const timer = window.setTimeout(reload, POLL_MS);
    return () => window.clearTimeout(timer);
  }, [pending, media.loading, reload]);

  const onFiles = async (event: ChangeEvent<HTMLInputElement>): Promise<void> => {
    const files = [...(event.target.files ?? [])];
    const failed: string[] = [];
    setFailures([]);
    for (const [i, file] of files.entries()) {
      setUploading(`Mengunggah ${String(i + 1)} dari ${String(files.length)}…`);
      // Tidak diunggah bila tidak akan muat, agar tidak ada gambar yang tertinggal tanpa produk.
      if (items.length + i - failed.length >= MAX_IMAGES) {
        failed.push(`${file.name}: paling banyak ${String(MAX_IMAGES)} gambar per produk`);
        continue;
      }
      if (file.size > MAX_BYTES) {
        failed.push(`${file.name}: lebih besar dari 5 MB`);
        continue;
      }
      try {
        const { mediaAssetId } = await uploadProductImage(file, newIdempotencyKey());
        await callProcedure(
          'catalog.media.attach',
          { productId, mediaAssetId, ...(skuId === '' ? {} : { skuId }) },
          { idempotencyKey: newIdempotencyKey() },
        );
      } catch (error) {
        failed.push(`${file.name}: ${describeError(error)}`);
      }
    }
    setUploading(null);
    setFailures(failed);
    if (fileRef.current !== null) fileRef.current.value = '';
    reload();
  };

  const move = async (index: number, delta: -1 | 1): Promise<void> => {
    const mediaIds = items.map((m) => m.id);
    const [id] = mediaIds.splice(index, 1);
    mediaIds.splice(index + delta, 0, id as string);
    if ((await reorder.run({ productId, mediaIds })) !== null) reload();
  };

  return (
    <section className="card">
      <div className="card-head">
        <h2 className="card-title">Gambar</h2>
        <Badge tone="neutral">{`${String(items.length)} gambar`}</Badge>
      </div>
      <div className="card-body stack">
        <AsyncBoundary
          loading={media.loading && last.current === null}
          error={last.current === null ? media.error : null}
          isEmpty={items.length === 0}
          emptyTitle="Belum ada gambar"
          emptyText="Produk tanpa gambar tampil dengan kotak kosong di toko."
          onRetry={reload}
        >
          <ul className="stack" style={{ listStyle: 'none', margin: 0, padding: 0 }}>
            {items.map((m, index) => (
              <MediaRow
                key={m.id}
                item={m}
                position={index}
                count={items.length}
                skuName={skus.find((s) => s.id === m.skuId)?.name ?? null}
                canManage={canManage}
                busy={reorder.pending || uploading !== null}
                onMove={(delta) => void move(index, delta)}
                onChanged={reload}
              />
            ))}
          </ul>
        </AsyncBoundary>
        <FormError error={reorder.error} fields={[]} />

        {canManage && (
          <div className="stack-sm">
            {skus.length > 0 && (
              <label className="field">
                <span>Gambar baru untuk</span>
                <select value={skuId} onChange={(e) => setSkuId(e.target.value)}>
                  <option value="">Semua SKU</option>
                  {skus.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <label className="field">
              <span>Unggah gambar (JPG, PNG, atau WebP, paling besar 5 MB)</span>
              <input
                ref={fileRef}
                type="file"
                accept="image/jpeg,image/png,image/webp"
                multiple
                disabled={uploading !== null}
                onChange={(e) => void onFiles(e)}
              />
            </label>
            {uploading !== null && (
              <div className="row" role="status">
                <Spinner />
                <span className="small">{uploading}</span>
              </div>
            )}
            {failures.length > 0 && (
              <Banner tone="danger" title="Sebagian gambar tidak terunggah">
                <ul>
                  {failures.map((f) => (
                    <li key={f}>{f}</li>
                  ))}
                </ul>
              </Banner>
            )}
          </div>
        )}
      </div>
    </section>
  );
}

function MediaRow({
  item,
  position,
  count,
  skuName,
  canManage,
  busy,
  onMove,
  onChanged,
}: {
  readonly item: MediaItem;
  readonly position: number;
  readonly count: number;
  readonly skuName: string | null;
  readonly canManage: boolean;
  readonly busy: boolean;
  readonly onMove: (delta: -1 | 1) => void;
  readonly onChanged: () => void;
}): JSX.Element {
  const [alt, setAlt] = useState(item.altText);
  const [confirming, setConfirming] = useState(false);
  const update = useMutationProcedure<{ mediaId: string; altText: string }, unknown>(
    'catalog.media.update',
    { idempotent: true },
  );
  const remove = useMutationProcedure<{ mediaId: string }, unknown>('catalog.media.remove', {
    idempotent: true,
  });
  const status = item.takenDown
    ? ({ tone: 'danger', label: 'Dicabut dari toko' } as const)
    : STATUS[item.status];
  const inputId = `media-alt-${item.id}`;

  return (
    <li className="row">
      {item.previewUrl !== null && (
        <img src={item.previewUrl} alt={item.altText} width={80} height={80} loading="lazy" />
      )}
      <div className="stack-sm">
        <div className="row">
          <Badge tone={status.tone}>{status.label}</Badge>
          <span className="small muted">{skuName ?? 'Semua SKU'}</span>
        </div>
        {item.status === 'FAILED' && !item.takenDown && (
          <span className="small">Lepas gambar ini lalu unggah ulang.</span>
        )}
        <label className="field" htmlFor={inputId}>
          <span>Teks alternatif</span>
          <input
            id={inputId}
            value={alt}
            maxLength={300}
            readOnly={!canManage}
            onChange={(e) => setAlt(e.target.value)}
          />
        </label>
        {canManage && (
          <div className="row">
            <button
              type="button"
              className="btn btn-sm"
              disabled={update.pending || alt.trim() === '' || alt.trim() === item.altText}
              onClick={() =>
                void update.run({ mediaId: item.id, altText: alt.trim() }).then((r) => {
                  if (r !== null) onChanged();
                })
              }
            >
              Simpan teks
            </button>
            <button
              type="button"
              className="btn btn-sm"
              disabled={busy || position === 0}
              aria-label={`Naikkan gambar ${String(position + 1)}`}
              onClick={() => onMove(-1)}
            >
              ↑
            </button>
            <button
              type="button"
              className="btn btn-sm"
              disabled={busy || position === count - 1}
              aria-label={`Turunkan gambar ${String(position + 1)}`}
              onClick={() => onMove(1)}
            >
              ↓
            </button>
            <button
              type="button"
              className="btn btn-danger btn-sm"
              disabled={remove.pending}
              onClick={() => {
                if (!confirming) {
                  setConfirming(true);
                  return;
                }
                void remove.run({ mediaId: item.id }).then((r) => {
                  if (r !== null) onChanged();
                });
              }}
            >
              {confirming ? 'Ya, lepas dari produk' : 'Lepas'}
            </button>
          </div>
        )}
        <FormError error={update.error ?? remove.error} fields={[]} />
      </div>
    </li>
  );
}
