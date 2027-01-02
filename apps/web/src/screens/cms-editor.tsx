/** SCR-031, editor satu konten: simpan draf, pratinjau, terbitkan, arsipkan. */
import { useEffect, useRef, useState } from 'react';
import type { ChangeEvent, FormEvent } from 'react';
import {
  KIND_LABEL,
  ROLE_LABEL,
  contentPath,
  formOf,
  statusLabel,
  toFields,
} from '../lib/contracts-cms.js';
import type {
  ContentForm,
  ContentImage,
  ContentItem,
  ContentKind,
  PageRole,
} from '../lib/contracts-cms.js';
import { describeError } from '../lib/errors.js';
import { newIdempotencyKey } from '../lib/format.js';
import { useSession } from '../lib/session.js';
import { useUnsavedGuard } from '../lib/unsaved.js';
import { uploadContentImage } from '../lib/uploads.js';
import { useMutationProcedure, useQueryProcedure } from '../lib/use-procedure.js';
import { AsyncBoundary, Badge, Banner, Spinner } from '../components/states.js';
import { ConfirmBar, Field, FormError, SubmitButton } from '../components/form.js';
import { MarkdownPreview } from '../components/markdown-preview.js';

const POLL_MS = 5_000;
const MAX_BYTES = 5 * 1024 * 1024;
/** Sama dengan batas server (`CONTENT_LIMITS.bodyBytes`). */
const MAX_BODY_BYTES = 50_000;
const FIELDS = [
  'title',
  'slug',
  'pageRole',
  'summary',
  'body',
  'categoryLabel',
  'authorName',
  'seoTitle',
  'seoDescription',
  'coverAssetId',
];

export function ContentEditor({
  storefrontId,
  contentId,
  kind,
  onClose,
}: {
  readonly storefrontId: string;
  readonly contentId?: string;
  readonly kind?: ContentKind;
  readonly onClose: () => void;
}): JSX.Element {
  const loaded = useQueryProcedure<ContentItem>(
    'cms.content.get',
    { contentId },
    contentId !== undefined,
  );
  if (contentId === undefined) {
    return (
      <Editor storefrontId={storefrontId} kind={kind ?? 'PAGE'} item={null} onClose={onClose} />
    );
  }
  return (
    <AsyncBoundary
      loading={loaded.loading && loaded.data === null}
      error={loaded.error}
      isEmpty={false}
      emptyTitle=""
      emptyText=""
      onRetry={loaded.reload}
    >
      {loaded.data !== null && (
        <Editor
          storefrontId={storefrontId}
          kind={loaded.data.kind}
          item={loaded.data}
          onClose={onClose}
        />
      )}
    </AsyncBoundary>
  );
}

function Editor({
  storefrontId,
  kind,
  item: initial,
  onClose,
}: {
  readonly storefrontId: string;
  readonly kind: ContentKind;
  readonly item: ContentItem | null;
  readonly onClose: () => void;
}): JSX.Element {
  const { hasPermission } = useSession();
  const canManage = hasPermission('cms.manage');
  const canPublish = hasPermission('cms.publish');
  const [item, setItem] = useState(initial);
  const [form, setForm] = useState<ContentForm>(() =>
    formOf(initial?.draft ?? initial?.published ?? null),
  );
  const [dirty, setDirty] = useState(false);
  const [preview, setPreview] = useState(false);
  const [confirm, setConfirm] = useState<'publish' | 'archive' | 'close' | null>(null);
  const images = useQueryProcedure<ContentImage[]>('cms.media.list', {});

  const save = useMutationProcedure<Record<string, unknown>, ContentItem>('cms.content.save', {
    idempotent: true,
  });
  const publish = useMutationProcedure<Record<string, unknown>, ContentItem>(
    'cms.content.publish',
    { idempotent: true },
  );
  const archive = useMutationProcedure<Record<string, unknown>, ContentItem>(
    'cms.content.archive',
    { idempotent: true },
  );

  const set = <K extends keyof ContentForm>(key: K, value: ContentForm[K]): void => {
    setForm((f) => ({ ...f, [key]: value }));
    setDirty(true);
    setConfirm(null);
    save.resetKey();
    save.clearError();
  };

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    const result = await save.run({
      ...toFields(form),
      ...(item === null
        ? { storefrontId, kind }
        : { contentId: item.id, expectedUpdatedAt: item.updatedAt }),
    });
    if (result === null) return;
    setItem(result);
    setForm(formOf(result.draft));
    setDirty(false);
  };

  const transition = async (action: typeof publish): Promise<void> => {
    if (item === null) return;
    const result = await action.run({ contentId: item.id, expectedUpdatedAt: item.updatedAt });
    if (result === null) return;
    setItem(result);
    setForm(formOf(result.draft ?? result.published));
    setConfirm(null);
  };

  const imageUrl = (id: string): string | null =>
    images.data?.find((i) => i.mediaAssetId === id)?.previewUrl ?? null;
  const hasDraft = item !== null && item.draft !== null;
  const publishable = item !== null && (hasDraft || item.status === 'ARCHIVED');
  const oldSlug = item?.status === 'PUBLISHED' ? item.published?.slug : undefined;
  const busy = save.pending || publish.pending || archive.pending;
  const tooLarge = new TextEncoder().encode(JSON.stringify(form.body)).length > MAX_BODY_BYTES;
  useUnsavedGuard(dirty);
  const text = (
    key: Exclude<keyof ContentForm, 'pageRole'>,
    label: string,
    max: number,
    rows?: number,
    hint?: string,
  ): JSX.Element => (
    <Field
      id={`content-${key}`}
      label={label}
      error={save.error}
      {...(hint === undefined ? {} : { hint })}
    >
      {rows === undefined ? (
        <input
          id={`content-${key}`}
          value={form[key]}
          maxLength={max}
          disabled={!canManage}
          onChange={(e) => set(key, e.target.value)}
        />
      ) : (
        <textarea
          id={`content-${key}`}
          rows={rows}
          value={form[key]}
          maxLength={max}
          disabled={!canManage}
          onChange={(e) => set(key, e.target.value)}
        />
      )}
    </Field>
  );

  return (
    <div className="stack">
      <header className="page-head">
        <div>
          <h1 className="page-title">
            {item === null ? `${KIND_LABEL[kind]} baru` : `Ubah ${KIND_LABEL[kind].toLowerCase()}`}
          </h1>
          {item !== null && (
            <Badge tone={item.status === 'PUBLISHED' ? 'success' : 'neutral'}>
              {statusLabel(item.status, hasDraft)}
            </Badge>
          )}
        </div>
        <button
          type="button"
          className="btn btn-sm"
          onClick={() => (dirty ? setConfirm('close') : onClose())}
        >
          Kembali
        </button>
      </header>
      {confirm === 'close' && (
        <ConfirmBar
          title="Tinggalkan tanpa menyimpan?"
          impact={['Perubahan yang belum disimpan akan hilang.']}
          confirmLabel="Tinggalkan"
          pendingLabel="Tinggalkan"
          pending={false}
          error={null}
          tone="danger"
          focusOnMount
          onConfirm={onClose}
          onCancel={() => setConfirm(null)}
        />
      )}

      <div className="row">
        <button type="button" className="btn btn-sm" onClick={() => setPreview((p) => !p)}>
          {preview ? 'Kembali menyunting' : 'Pratinjau'}
        </button>
      </div>

      {preview ? (
        <section className="card">
          <div className="card-body stack-sm">
            <h1>{form.title}</h1>
            {imageUrl(form.coverAssetId) !== null && (
              <img
                src={imageUrl(form.coverAssetId) as string}
                alt=""
                style={{ maxWidth: '100%', height: 'auto' }}
              />
            )}
            <MarkdownPreview source={form.body} imageUrl={imageUrl} />
          </div>
        </section>
      ) : (
        <form className="card" onSubmit={(e) => void submit(e)}>
          {/* Terkunci selama permintaan berjalan: jawabannya mengganti isian. */}
          <fieldset className="card-body stack-sm" disabled={busy} style={{ border: 0, margin: 0 }}>
            {text('title', 'Judul', 200)}
            {text(
              'slug',
              'Alamat (slug)',
              120,
              undefined,
              'Huruf kecil, angka, tanda hubung. Kosong = dari judul.',
            )}
            {kind === 'PAGE' && (
              <Field id="content-pageRole" label="Peran halaman" error={save.error}>
                <select
                  id="content-pageRole"
                  value={form.pageRole}
                  disabled={!canManage}
                  onChange={(e) => set('pageRole', e.target.value as ContentForm['pageRole'])}
                >
                  <option value="">Halaman biasa</option>
                  {(Object.keys(ROLE_LABEL) as PageRole[]).map((role) => (
                    <option key={role} value={role}>
                      {ROLE_LABEL[role]}
                    </option>
                  ))}
                </select>
              </Field>
            )}
            {kind === 'ARTICLE' && text('categoryLabel', 'Kategori', 60)}
            {kind === 'ARTICLE' && text('authorName', 'Nama penulis', 100)}
            {text('summary', 'Ringkasan', 500, 3)}
            {text(
              'body',
              'Isi',
              40_000,
              14,
              '## Judul, **tebal**, *miring*, - daftar, > kutipan, [tautan](https://…)',
            )}
            <Images
              list={images.data ?? []}
              loading={images.loading}
              error={images.error}
              reload={images.reload}
              coverId={form.coverAssetId}
              canManage={canManage}
              onInsert={(id, alt) =>
                set('body', `${form.body}${form.body === '' ? '' : '\n\n'}![${alt}](media:${id})`)
              }
              onCover={(id) => set('coverAssetId', id)}
            />
            {text('seoTitle', 'Judul SEO', 200)}
            {text('seoDescription', 'Deskripsi SEO', 320, 3)}
            {tooLarge && (
              <Banner tone="danger" title="Isi terlalu besar untuk disimpan. Persingkat isinya." />
            )}
            <FormError error={save.error} fields={FIELDS} />
            {canManage && (
              <div>
                <SubmitButton
                  pending={save.pending}
                  disabled={busy || !dirty || tooLarge}
                  label="Simpan draf"
                  pendingLabel="Menyimpan…"
                />
              </div>
            )}
          </fieldset>
        </form>
      )}

      {canPublish && item !== null && (
        <div className="stack-sm">
          {dirty && <p className="muted">Simpan draf dulu sebelum menerbitkan.</p>}
          {confirm === null && (
            <div className="row">
              {publishable && (
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={dirty || busy}
                  onClick={() => {
                    publish.clearError();
                    publish.resetKey();
                    setConfirm('publish');
                  }}
                >
                  Terbitkan
                </button>
              )}
              {item.status === 'PUBLISHED' && (
                <button
                  type="button"
                  className="btn btn-danger"
                  disabled={dirty || busy}
                  onClick={() => {
                    archive.clearError();
                    archive.resetKey();
                    setConfirm('archive');
                  }}
                >
                  Arsipkan
                </button>
              )}
            </div>
          )}
          {confirm === 'publish' && (
            <ConfirmBar
              title="Terbitkan konten ini?"
              impact={[
                `Tampil untuk pengunjung di ${contentPath(kind, form.slug)}.`,
                ...(oldSlug !== undefined && oldSlug !== form.slug
                  ? [`Alamat lama ${contentPath(kind, oldSlug)} diarahkan ke alamat baru.`]
                  : []),
              ]}
              confirmLabel="Terbitkan"
              pendingLabel="Menerbitkan…"
              pending={publish.pending}
              error={publish.error}
              focusOnMount
              onConfirm={() => void transition(publish)}
              onCancel={() => setConfirm(null)}
            />
          )}
          {confirm === 'archive' && (
            <ConfirmBar
              title="Arsipkan konten ini?"
              impact={['Tidak tampil lagi di toko. Alamatnya menjawab “sudah dihapus”.']}
              confirmLabel="Arsipkan"
              pendingLabel="Mengarsipkan…"
              pending={archive.pending}
              error={archive.error}
              tone="danger"
              focusOnMount
              onConfirm={() => void transition(archive)}
              onCancel={() => setConfirm(null)}
            />
          )}
        </div>
      )}
    </div>
  );
}

const STATUS = { PENDING: 'Sedang diolah', READY: 'Siap', FAILED: 'Gagal diolah' } as const;

function Images({
  list,
  loading,
  error,
  reload,
  coverId,
  canManage,
  onInsert,
  onCover,
}: {
  readonly list: readonly ContentImage[];
  readonly loading: boolean;
  readonly error: unknown;
  readonly reload: () => void;
  readonly coverId: string;
  readonly canManage: boolean;
  readonly onInsert: (id: string, alt: string) => void;
  readonly onCover: (id: string) => void;
}): JSX.Element | null {
  const [alt, setAlt] = useState('');
  const [uploading, setUploading] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const pending = list.some((i) => i.status === 'PENDING');

  useEffect(() => {
    if (!pending || loading) return undefined;
    const timer = window.setTimeout(reload, POLL_MS);
    return () => window.clearTimeout(timer);
  }, [pending, loading, reload]);

  const onFile = async (event: ChangeEvent<HTMLInputElement>): Promise<void> => {
    const file = event.target.files?.[0];
    if (file === undefined) return;
    setFailure(null);
    if (file.size > MAX_BYTES) {
      setFailure('Gambar lebih besar dari 5 MB');
    } else {
      setUploading(true);
      try {
        await uploadContentImage(file, newIdempotencyKey());
        reload();
      } catch (e) {
        setFailure(describeError(e));
      }
      setUploading(false);
    }
    if (fileRef.current !== null) fileRef.current.value = '';
  };

  if (!canManage) return null;
  const safeAlt = alt.replace(/[[\]\n]/g, ' ').trim();
  return (
    <fieldset className="stack-sm">
      <legend>Gambar</legend>
      <label className="field">
        <span>Unggah (JPG, PNG, atau WebP, paling besar 5 MB)</span>
        <input
          ref={fileRef}
          type="file"
          accept="image/jpeg,image/png,image/webp"
          disabled={uploading}
          onChange={(e) => void onFile(e)}
        />
      </label>
      {uploading && (
        <div className="row" role="status">
          <Spinner />
          <span className="small">Mengunggah…</span>
        </div>
      )}
      {failure !== null && <Banner tone="danger" title={failure} />}
      {error !== null && error !== undefined && (
        <Banner tone="danger" title={describeError(error)} />
      )}
      {list.length > 0 && (
        <>
          <label className="field">
            <span>Teks alternatif (wajib untuk menyisipkan)</span>
            <input value={alt} maxLength={200} onChange={(e) => setAlt(e.target.value)} />
          </label>
          <ul
            className="stack-sm"
            style={{ listStyle: 'none', margin: 0, padding: 0, maxHeight: 280, overflow: 'auto' }}
          >
            {list.map((image, index) => (
              <li key={image.mediaAssetId} className="row" style={{ flexWrap: 'wrap' }}>
                {image.previewUrl !== null ? (
                  <img src={image.previewUrl} alt="" width={64} />
                ) : (
                  <span className="small">{`Gambar ${String(index + 1)}`}</span>
                )}
                <span className="small muted">{STATUS[image.status]}</span>
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={safeAlt === '' || image.status === 'FAILED'}
                  onClick={() => {
                    onInsert(image.mediaAssetId, safeAlt);
                    setAlt('');
                  }}
                >
                  Sisipkan
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  aria-pressed={coverId === image.mediaAssetId}
                  disabled={image.status === 'FAILED'}
                  onClick={() => onCover(coverId === image.mediaAssetId ? '' : image.mediaAssetId)}
                >
                  {coverId === image.mediaAssetId ? 'Sampul ✓' : 'Jadikan sampul'}
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
    </fieldset>
  );
}
