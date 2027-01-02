/**
 * SCR-031 "CMS" — halaman, artikel, dan pengaturan SEO toko (kontrak R1a `20` §5; FR-130,
 * FR-132). Aturan ditegakkan server; layar menyembunyikan aksi yang pasti ditolak.
 */
import { useState } from 'react';
import type { FormEvent } from 'react';
import {
  KIND_LABEL,
  ROLE_LABEL,
  contentPath,
  missingRoles,
  statusLabel,
} from '../lib/contracts-cms.js';
import type { ContentKind, ContentList, SeoSettings } from '../lib/contracts-cms.js';
import { useSession } from '../lib/session.js';
import { useMutationProcedure, useQueryProcedure } from '../lib/use-procedure.js';
import { AsyncBoundary, Badge, Banner } from '../components/states.js';
import { Field, FormError, SubmitButton } from '../components/form.js';
import { ContentEditor } from './cms-editor.js';

type Open = { readonly id: string } | { readonly kind: ContentKind } | null;

export function CmsScreen(): JSX.Element {
  const { hasPermission } = useSession();
  const [storefrontId, setStorefrontId] = useState('');
  const [open, setOpen] = useState<Open>(null);
  const list = useQueryProcedure<ContentList>(
    'cms.content.list',
    storefrontId === '' ? {} : { storefrontId },
  );
  const current = list.data?.storefrontId ?? '';

  if (open !== null && current !== '') {
    return (
      <ContentEditor
        storefrontId={current}
        {...('id' in open ? { contentId: open.id } : { kind: open.kind })}
        onClose={() => {
          setOpen(null);
          list.reload();
        }}
      />
    );
  }

  const items = list.data?.items ?? [];
  const missing = missingRoles(items);
  return (
    <div className="stack">
      <header className="page-head">
        <div>
          <h1 className="page-title">Konten toko</h1>
          <p className="page-subtitle">Halaman, artikel, dan pengaturan SEO.</p>
        </div>
        <button type="button" className="btn btn-sm" onClick={list.reload}>
          Muat ulang
        </button>
      </header>
      <AsyncBoundary
        loading={list.loading && list.data === null}
        error={list.error}
        isEmpty={(list.data?.storefronts ?? []).length === 0}
        emptyTitle="Belum ada storefront"
        emptyText="Storefront dibuat saat company disiapkan."
        onRetry={list.reload}
      >
        {(list.data?.storefronts.length ?? 0) > 1 && (
          <Field id="cms-storefront" label="Toko">
            <select
              id="cms-storefront"
              value={current}
              onChange={(e) => setStorefrontId(e.target.value)}
            >
              {list.data?.storefronts.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          </Field>
        )}
        {missing.length > 0 && (
          <Banner tone="warning" title="Halaman kebijakan belum lengkap">
            <p>{`Belum terbit: ${missing.map((r) => ROLE_LABEL[r]).join(', ')}.`}</p>
          </Banner>
        )}
        <section className="card">
          <div className="card-head">
            <h2 className="card-title">Halaman dan artikel</h2>
            {hasPermission('cms.manage') && (
              <div className="row">
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => setOpen({ kind: 'PAGE' })}
                >
                  Halaman baru
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => setOpen({ kind: 'ARTICLE' })}
                >
                  Artikel baru
                </button>
              </div>
            )}
          </div>
          <div className="card-body">
            {items.length === 0 ? (
              <p className="muted">Belum ada konten.</p>
            ) : (
              <ul className="stack-sm" style={{ listStyle: 'none', margin: 0, padding: 0 }}>
                {items.map((item) => (
                  <li key={item.id} className="row" style={{ flexWrap: 'wrap' }}>
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => setOpen({ id: item.id })}
                    >
                      {item.title}
                    </button>
                    <Badge tone={item.status === 'PUBLISHED' ? 'success' : 'neutral'}>
                      {statusLabel(item.status, item.hasDraft)}
                    </Badge>
                    <span className="small muted" style={{ overflowWrap: 'anywhere' }}>
                      {`${KIND_LABEL[item.kind]} · ${contentPath(item.kind, item.slug)}`}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </section>
        {hasPermission('storefront.read') && current !== '' && (
          <SeoCard key={current} storefrontId={current} />
        )}
      </AsyncBoundary>
    </div>
  );
}

function SeoCard({ storefrontId }: { readonly storefrontId: string }): JSX.Element {
  const seo = useQueryProcedure<SeoSettings>('cms.seo.get', { storefrontId });
  return (
    <section className="card">
      <div className="card-head">
        <h2 className="card-title">Pengaturan SEO</h2>
      </div>
      <div className="card-body">
        <AsyncBoundary
          loading={seo.loading && seo.data === null}
          error={seo.error}
          isEmpty={false}
          emptyTitle=""
          emptyText=""
          onRetry={seo.reload}
        >
          {seo.data !== null && <SeoForm storefrontId={storefrontId} initial={seo.data} />}
        </AsyncBoundary>
      </div>
    </section>
  );
}

function SeoForm({
  storefrontId,
  initial,
}: {
  readonly storefrontId: string;
  readonly initial: SeoSettings;
}): JSX.Element {
  const canManage = useSession().hasPermission('storefront.manage');
  const [title, setTitle] = useState(initial.homeTitle ?? '');
  const [description, setDescription] = useState(initial.homeDescription ?? '');
  const [block, setBlock] = useState(initial.blockAiCrawlers);
  const [saved, setSaved] = useState(false);
  const save = useMutationProcedure<SeoSettings & { storefrontId: string }, SeoSettings>(
    'cms.seo.save',
    { idempotent: true },
  );
  const changed = (): void => {
    setSaved(false);
    save.resetKey();
    save.clearError();
  };
  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    const result = await save.run({
      storefrontId,
      homeTitle: title,
      homeDescription: description,
      blockAiCrawlers: block,
    });
    if (result !== null) setSaved(true);
  };
  return (
    <form onSubmit={(e) => void submit(e)}>
      <fieldset className="stack-sm" disabled={save.pending} style={{ border: 0, padding: 0 }}>
        <Field id="seo-seoTitle" label="Judul beranda" error={save.error}>
          <input
            id="seo-seoTitle"
            value={title}
            maxLength={200}
            disabled={!canManage}
            onChange={(e) => {
              setTitle(e.target.value);
              changed();
            }}
          />
        </Field>
        <Field id="seo-seoDescription" label="Deskripsi beranda" error={save.error}>
          <textarea
            id="seo-seoDescription"
            rows={3}
            value={description}
            maxLength={320}
            disabled={!canManage}
            onChange={(e) => {
              setDescription(e.target.value);
              changed();
            }}
          />
        </Field>
        <label className="row">
          <input
            type="checkbox"
            checked={block}
            disabled={!canManage}
            onChange={(e) => {
              setBlock(e.target.checked);
              changed();
            }}
          />
          <span>Larang crawler AI membaca toko</span>
        </label>
        <FormError error={save.error} fields={['seoTitle', 'seoDescription']} />
        {saved && <p role="status">Tersimpan.</p>}
        {canManage && (
          <div>
            <SubmitButton pending={save.pending} label="Simpan" pendingLabel="Menyimpan…" />
          </div>
        )}
      </fieldset>
    </form>
  );
}
