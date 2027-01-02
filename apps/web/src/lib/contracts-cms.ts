/** Bentuk data `cms.*` (kontrak R1a `20` §5) dan logika form editor konten. */
export type ContentKind = 'PAGE' | 'ARTICLE';
export type ContentStatus = 'DRAFT' | 'PUBLISHED' | 'ARCHIVED';
export type PageRole = 'PRIVACY' | 'RETURN' | 'SHIPPING';

export interface ContentRevision {
  readonly slug: string;
  readonly pageRole: PageRole | null;
  readonly title: string;
  readonly summary: string | null;
  readonly body: string;
  readonly categoryLabel: string | null;
  readonly authorName: string | null;
  readonly seoTitle: string | null;
  readonly seoDescription: string | null;
  readonly coverAssetId: string | null;
}

export interface ContentItem {
  readonly id: string;
  readonly storefrontId: string;
  readonly kind: ContentKind;
  readonly status: ContentStatus;
  readonly updatedAt: string;
  readonly draft: ContentRevision | null;
  readonly published: ContentRevision | null;
}

export interface ContentSummary {
  readonly id: string;
  readonly kind: ContentKind;
  readonly status: ContentStatus;
  readonly title: string;
  readonly slug: string;
  readonly pageRole: PageRole | null;
  readonly hasDraft: boolean;
}

export interface ContentList {
  readonly storefronts: readonly { readonly id: string; readonly name: string }[];
  readonly storefrontId: string | null;
  readonly items: readonly ContentSummary[];
}

export interface ContentImage {
  readonly mediaAssetId: string;
  readonly status: 'PENDING' | 'READY' | 'FAILED';
  readonly previewUrl: string | null;
}

export interface SeoSettings {
  readonly homeTitle: string | null;
  readonly homeDescription: string | null;
  readonly blockAiCrawlers: boolean;
}

export const KIND_LABEL: Record<ContentKind, string> = { PAGE: 'Halaman', ARTICLE: 'Artikel' };
export const ROLE_LABEL: Record<PageRole, string> = {
  PRIVACY: 'Kebijakan privasi',
  RETURN: 'Kebijakan pengembalian',
  SHIPPING: 'Kebijakan pengiriman',
};

export const statusLabel = (status: ContentStatus, hasDraft: boolean): string => {
  if (status === 'DRAFT') return 'Draf';
  if (status === 'ARCHIVED') return hasDraft ? 'Diarsipkan, ada draf' : 'Diarsipkan';
  return hasDraft ? 'Terbit, ada perubahan' : 'Terbit';
};

export const contentPath = (kind: ContentKind, slug: string): string =>
  `${kind === 'PAGE' ? '/halaman/' : '/blog/'}${slug}`;

/** Peran kebijakan yang belum punya halaman terbit di toko. */
export function missingRoles(items: readonly ContentSummary[]): PageRole[] {
  return (Object.keys(ROLE_LABEL) as PageRole[]).filter(
    (role) => !items.some((i) => i.status === 'PUBLISHED' && i.pageRole === role),
  );
}

export interface ContentForm {
  title: string;
  slug: string;
  pageRole: '' | PageRole;
  summary: string;
  body: string;
  categoryLabel: string;
  authorName: string;
  seoTitle: string;
  seoDescription: string;
  coverAssetId: string;
}

export function formOf(revision: ContentRevision | null): ContentForm {
  return {
    title: revision?.title ?? '',
    slug: revision?.slug ?? '',
    pageRole: revision?.pageRole ?? '',
    summary: revision?.summary ?? '',
    body: revision?.body ?? '',
    categoryLabel: revision?.categoryLabel ?? '',
    authorName: revision?.authorName ?? '',
    seoTitle: revision?.seoTitle ?? '',
    seoDescription: revision?.seoDescription ?? '',
    coverAssetId: revision?.coverAssetId ?? '',
  };
}

/** Isian kosong dikirim sebagai `null`; slug kosong dibuat server dari judul. */
export function toFields(form: ContentForm): Record<string, string | null> {
  const orNull = (v: string): string | null => (v.trim() === '' ? null : v.trim());
  return {
    title: form.title,
    body: form.body,
    slug: orNull(form.slug),
    pageRole: orNull(form.pageRole),
    summary: orNull(form.summary),
    categoryLabel: orNull(form.categoryLabel),
    authorName: orNull(form.authorName),
    seoTitle: orNull(form.seoTitle),
    seoDescription: orNull(form.seoDescription),
    coverAssetId: orNull(form.coverAssetId),
  };
}
