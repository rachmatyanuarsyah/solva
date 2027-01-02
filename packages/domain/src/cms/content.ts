/**
 * Konten CMS dan pengaturan SEO — kontrak R1a `20` §3 dan §5 (FR-130, FR-132, SCR-031).
 *
 * Isi selalu disimpan sebagai revisi baru. Alamat publik (slug) dan peran halaman hanya berubah
 * saat diterbitkan, sehingga `cms.manage` saja tidak dapat mengubah yang tampil di toko [K].
 */
import type { PoolClient } from 'pg';
import { AppError, uuidv7 } from '@solva/shared';
import { markdownImageIds } from '@solva/shared/markdown';
import { writeAudit } from '../audit/audit.js';
import {
  checkInstant,
  checkUuid,
  FieldErrors,
  isSlug,
  iso,
  NEXT_VERSION,
  runMutation,
  runQuery,
  slugify,
} from '../catalog/mutation.js';
import type { CompanyScope, DomainCall } from '../catalog/mutation.js';
import { recordContentArchived, recordContentPublished } from '../seo/redirects.js';
import { listCompanyStorefronts } from '../storefront/sites.js';

export type ContentKind = 'PAGE' | 'ARTICLE';
export type ContentStatus = 'DRAFT' | 'PUBLISHED' | 'ARCHIVED';
export type PageRole = 'PRIVACY' | 'RETURN' | 'SHIPPING';

const KINDS: readonly string[] = ['PAGE', 'ARTICLE'];
const ROLES: readonly string[] = ['PRIVACY', 'RETURN', 'SHIPPING'];

/** Batas panjang (karakter), kecuali `bodyBytes`. */
export const CONTENT_LIMITS = {
  slug: 120,
  title: 200,
  summary: 500,
  body: 40_000,
  /** Isi sebagai JSON; menjaga seluruh permintaan di bawah batas badan 64 KiB. */
  bodyBytes: 50_000,
  categoryLabel: 60,
  authorName: 100,
  seoTitle: 200,
  seoDescription: 320,
} as const;

export interface ContentFields {
  readonly title: string;
  readonly body: string;
  readonly slug?: string | null;
  readonly pageRole?: PageRole | null;
  readonly summary?: string | null;
  readonly categoryLabel?: string | null;
  readonly authorName?: string | null;
  readonly seoTitle?: string | null;
  readonly seoDescription?: string | null;
  readonly coverAssetId?: string | null;
}

export interface ContentRevision {
  readonly id: string;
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
  readonly slug: string | null;
  readonly pageRole: PageRole | null;
  readonly firstPublishedAt: string | null;
  readonly updatedAt: string;
  /** Perubahan yang belum diterbitkan. */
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
  readonly updatedAt: string;
}

interface ItemRow {
  id: string;
  storefront_id: string;
  kind: ContentKind;
  status: ContentStatus;
  slug: string | null;
  page_role: PageRole | null;
  draft_revision_id: string | null;
  published_revision_id: string | null;
  first_published_at: Date | null;
  updated_at: Date;
}

const ITEM_COLUMNS = `id, storefront_id, kind, status, slug, page_role, draft_revision_id,
  published_revision_id, first_published_at, updated_at`;

const REVISION_COLUMNS = `id, slug, page_role AS "pageRole", title, summary, body,
  category_label AS "categoryLabel", author_name AS "authorName", seo_title AS "seoTitle",
  seo_description AS "seoDescription", cover_asset_id AS "coverAssetId"`;

const PATH: Record<ContentKind, string> = { PAGE: '/halaman/', ARTICLE: '/blog/' };

function invalid(scope: CompanyScope, field: string, message: string, reason: string): AppError {
  return new AppError('VALIDATION_FAILED', message, scope.correlationId, {
    fieldErrors: { [field]: [message] },
    reason,
  });
}

function notFound(scope: CompanyScope, what: string): AppError {
  return new AppError('NOT_FOUND', `${what} tidak ditemukan`, scope.correlationId);
}

/** Hanya storefront publik milik company; order manual tidak punya halaman. */
async function requireStorefront(
  tx: PoolClient,
  scope: CompanyScope,
  storefrontId: string,
): Promise<void> {
  const found = (await listCompanyStorefronts(tx)).some(
    (s) => s.id === storefrontId && s.kind === 'PUBLIC',
  );
  if (!found) throw notFound(scope, 'Toko');
}

async function loadItem(
  tx: PoolClient,
  scope: CompanyScope,
  contentId: string,
  lock = false,
): Promise<ItemRow> {
  const { rows } = await tx.query<ItemRow>(
    `SELECT ${ITEM_COLUMNS} FROM content_items WHERE company_id = $1 AND id = $2
     ${lock ? 'FOR UPDATE' : ''}`,
    [scope.companyId, contentId],
  );
  const row = rows[0];
  if (row === undefined) throw notFound(scope, 'Konten');
  return row;
}

async function loadRevision(
  tx: PoolClient,
  scope: CompanyScope,
  revisionId: string | null,
): Promise<ContentRevision | null> {
  if (revisionId === null) return null;
  const { rows } = await tx.query<ContentRevision>(
    `SELECT ${REVISION_COLUMNS} FROM content_revisions WHERE company_id = $1 AND id = $2`,
    [scope.companyId, revisionId],
  );
  return rows[0] ?? null;
}

async function toItem(tx: PoolClient, scope: CompanyScope, row: ItemRow): Promise<ContentItem> {
  return {
    id: row.id,
    storefrontId: row.storefront_id,
    kind: row.kind,
    status: row.status,
    slug: row.slug,
    pageRole: row.page_role,
    firstPublishedAt: iso(row.first_published_at),
    updatedAt: iso(row.updated_at) as string,
    draft: await loadRevision(tx, scope, row.draft_revision_id),
    published: await loadRevision(tx, scope, row.published_revision_id),
  };
}

function assertUnchanged(scope: CompanyScope, row: ItemRow, expectedUpdatedAt: string): void {
  if (row.updated_at.toISOString() !== new Date(expectedUpdatedAt).toISOString()) {
    throw new AppError(
      'CONFLICT',
      'Konten sudah diubah pengguna lain; muat ulang',
      scope.correlationId,
    );
  }
}

/** Setiap gambar yang dirujuk harus gambar konten milik company ini. */
async function checkImages(
  tx: PoolClient,
  scope: CompanyScope,
  fields: { readonly body: string; readonly coverAssetId: string | null },
  requireReady: boolean,
): Promise<void> {
  const ids = markdownImageIds(fields.body);
  if (fields.coverAssetId !== null) ids.push(fields.coverAssetId.toLowerCase());
  if (ids.length === 0) return;
  const { rows } = await tx.query<{ id: string; status: string }>(
    `SELECT id, status FROM media_assets
      WHERE company_id = $1 AND purpose = 'CONTENT' AND id = ANY($2::uuid[])`,
    [scope.companyId, ids],
  );
  const known = new Map(rows.map((r) => [r.id, r.status]));
  if (ids.some((id) => !known.has(id))) {
    throw invalid(scope, 'body', 'Gambar tidak ditemukan', 'IMAGE_NOT_FOUND');
  }
  if (requireReady && ids.some((id) => known.get(id) !== 'READY')) {
    throw invalid(scope, 'body', 'Ada gambar yang belum selesai diolah', 'IMAGE_NOT_READY');
  }
}

function optional(
  errors: FieldErrors,
  field: keyof typeof CONTENT_LIMITS,
  value: unknown,
): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || value.length > CONTENT_LIMITS[field]) {
    errors.add(field, `Paling banyak ${CONTENT_LIMITS[field]} karakter`);
    return null;
  }
  return value.trim() === '' ? null : value.trim();
}

function normalize(errors: FieldErrors, kind: ContentKind, input: ContentFields) {
  const title = typeof input.title === 'string' ? input.title.trim() : '';
  if (title === '' || title.length > CONTENT_LIMITS.title) {
    errors.add('title', `Wajib, paling banyak ${CONTENT_LIMITS.title} karakter`);
  }
  const body = typeof input.body === 'string' ? input.body : '';
  if (typeof input.body !== 'string' || body.length > CONTENT_LIMITS.body) {
    errors.add('body', `Paling banyak ${CONTENT_LIMITS.body} karakter`);
  } else if (Buffer.byteLength(JSON.stringify(body)) > CONTENT_LIMITS.bodyBytes) {
    errors.add('body', 'Isi terlalu besar untuk sekali simpan; persingkat atau pecah halaman');
  }
  const slug = optional(errors, 'slug', input.slug) ?? slugify(title);
  if (!isSlug(slug)) errors.add('slug', 'Huruf kecil, angka, dan tanda hubung');
  const pageRole = input.pageRole ?? null;
  if (pageRole !== null && (kind !== 'PAGE' || !ROLES.includes(pageRole))) {
    errors.add('pageRole', 'Peran hanya untuk halaman: privasi, pengembalian, atau pengiriman');
  }
  const coverAssetId = input.coverAssetId ?? null;
  checkUuid(errors, 'coverAssetId', coverAssetId, true);
  const article = kind === 'ARTICLE';
  return {
    slug,
    pageRole,
    title,
    summary: optional(errors, 'summary', input.summary),
    body,
    categoryLabel: article ? optional(errors, 'categoryLabel', input.categoryLabel) : null,
    authorName: article ? optional(errors, 'authorName', input.authorName) : null,
    seoTitle: optional(errors, 'seoTitle', input.seoTitle),
    seoDescription: optional(errors, 'seoDescription', input.seoDescription),
    coverAssetId,
  };
}

export async function listContent(
  call: DomainCall,
  input: { storefrontId?: string },
): Promise<{
  storefronts: { id: string; name: string }[];
  storefrontId: string | null;
  items: ContentSummary[];
}> {
  return runQuery(
    call,
    'cms.read',
    async (tx, scope) => {
      const storefronts = (await listCompanyStorefronts(tx))
        .filter((s) => s.kind === 'PUBLIC')
        .map((s) => ({ id: s.id, name: s.name }));
      const storefrontId = input.storefrontId ?? storefronts[0]?.id ?? null;
      if (storefrontId === null) return { storefronts, storefrontId, items: [] };
      await requireStorefront(tx, scope, storefrontId);
      const { rows } = await tx.query<
        ItemRow & { title: string; revision_slug: string; revision_role: PageRole | null }
      >(
        `SELECT i.id, i.kind, i.status, i.draft_revision_id, i.updated_at,
                r.title, r.slug AS revision_slug, r.page_role AS revision_role
           FROM content_items i
           JOIN content_revisions r ON r.company_id = i.company_id
            AND r.id = coalesce(i.draft_revision_id, i.published_revision_id)
          WHERE i.company_id = $1 AND i.storefront_id = $2
          ORDER BY i.updated_at DESC, i.id`,
        [scope.companyId, storefrontId],
      );
      return {
        storefronts,
        storefrontId,
        items: rows.map((r) => ({
          id: r.id,
          kind: r.kind,
          status: r.status,
          title: r.title,
          slug: r.revision_slug,
          pageRole: r.revision_role,
          hasDraft: r.draft_revision_id !== null,
          updatedAt: iso(r.updated_at) as string,
        })),
      };
    },
    (errors) => checkUuid(errors, 'storefrontId', input.storefrontId, true),
  );
}

export async function getContent(
  call: DomainCall,
  input: { contentId: string },
): Promise<ContentItem> {
  return runQuery(
    call,
    'cms.read',
    async (tx, scope) => toItem(tx, scope, await loadItem(tx, scope, input.contentId)),
    (errors) => checkUuid(errors, 'contentId', input.contentId),
  );
}

export type SaveContentInput = ContentFields & {
  readonly idempotencyKey: string;
} & (
    | { readonly contentId: string; readonly expectedUpdatedAt: string }
    | { readonly contentId?: undefined; readonly storefrontId: string; readonly kind: ContentKind }
  );

/** Buat konten baru, atau simpan revisi draf baru. */
export async function saveContent(call: DomainCall, input: SaveContentInput): Promise<ContentItem> {
  const { idempotencyKey, ...payload } = input;
  return runMutation(
    call,
    {
      operation: 'cms.content.save',
      permission: 'cms.manage',
      idempotencyKey,
      payload,
      validate: (errors) => {
        if (input.contentId !== undefined) {
          checkUuid(errors, 'contentId', input.contentId);
          checkInstant(errors, 'expectedUpdatedAt', input.expectedUpdatedAt);
        } else {
          checkUuid(errors, 'storefrontId', input.storefrontId);
          if (!KINDS.includes(input.kind)) errors.add('kind', 'Halaman atau artikel');
        }
      },
    },
    async (tx, scope) => {
      let row: ItemRow | null = null;
      let kind: ContentKind;
      if (input.contentId !== undefined) {
        row = await loadItem(tx, scope, input.contentId, true);
        assertUnchanged(scope, row, input.expectedUpdatedAt);
        kind = row.kind;
      } else {
        await requireStorefront(tx, scope, input.storefrontId);
        kind = input.kind;
      }
      // Aturan isi bergantung pada jenis, yang untuk konten lama baru diketahui di sini.
      const errors = new FieldErrors();
      const fields = normalize(errors, kind, input);
      errors.throwIfAny(scope.correlationId);
      await checkImages(tx, scope, fields, false);

      const contentId = row?.id ?? uuidv7();
      if (input.contentId === undefined) {
        await tx.query(
          `INSERT INTO content_items (id, tenant_id, company_id, storefront_id, kind, created_by)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [contentId, scope.tenantId, scope.companyId, input.storefrontId, kind, scope.userId],
        );
      }
      const revisionId = uuidv7();
      await tx.query(
        `INSERT INTO content_revisions (id, tenant_id, company_id, content_item_id, slug,
            page_role, title, summary, body, category_label, author_name, seo_title,
            seo_description, cover_asset_id, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
        [
          revisionId,
          scope.tenantId,
          scope.companyId,
          contentId,
          fields.slug,
          fields.pageRole,
          fields.title,
          fields.summary,
          fields.body,
          fields.categoryLabel,
          fields.authorName,
          fields.seoTitle,
          fields.seoDescription,
          fields.coverAssetId,
          scope.userId,
        ],
      );
      const { rows } = await tx.query<ItemRow>(
        `UPDATE content_items SET draft_revision_id = $3, updated_at = ${NEXT_VERSION}
          WHERE company_id = $1 AND id = $2 RETURNING ${ITEM_COLUMNS}`,
        [scope.companyId, contentId, revisionId],
      );
      const saved = await toItem(tx, scope, rows[0] as ItemRow);
      await writeAudit(tx, {
        tenantId: scope.tenantId,
        companyId: scope.companyId,
        actorType: 'USER',
        actorId: scope.userId,
        action: 'cms.content.save',
        resourceType: 'content_item',
        resourceId: contentId,
        after: { kind, status: saved.status, slug: fields.slug },
        correlationId: scope.correlationId,
      });
      return { result: saved };
    },
  );
}

export interface ContentTransitionInput {
  readonly contentId: string;
  readonly expectedUpdatedAt: string;
  readonly idempotencyKey: string;
}

function validateTransition(input: ContentTransitionInput) {
  return (errors: FieldErrors): void => {
    checkUuid(errors, 'contentId', input.contentId);
    checkInstant(errors, 'expectedUpdatedAt', input.expectedUpdatedAt);
  };
}

async function lockStorefront(tx: PoolClient, storefrontId: string): Promise<void> {
  await tx.query(`SELECT pg_advisory_xact_lock(hashtextextended('cms:' || $1, 0))`, [storefrontId]);
}

/** Slug atau peran yang sedang dipakai konten terbit lain di storefront yang sama. */
async function publishedElsewhere(
  tx: PoolClient,
  row: ItemRow,
  column: 'slug' | 'page_role',
  value: string,
): Promise<boolean> {
  const { rows } = await tx.query(
    `SELECT 1 FROM content_items
      WHERE storefront_id = $1 AND id <> $2 AND status = 'PUBLISHED' AND ${column} = $3`,
    [row.storefront_id, row.id, value],
  );
  return rows.length > 0;
}

export async function publishContent(
  call: DomainCall,
  input: ContentTransitionInput,
): Promise<ContentItem> {
  return runMutation(
    call,
    {
      operation: 'cms.content.publish',
      permission: 'cms.publish',
      idempotencyKey: input.idempotencyKey,
      payload: { contentId: input.contentId, expectedUpdatedAt: input.expectedUpdatedAt },
      validate: validateTransition(input),
    },
    async (tx, scope) => {
      const row = await loadItem(tx, scope, input.contentId, true);
      assertUnchanged(scope, row, input.expectedUpdatedAt);
      await lockStorefront(tx, row.storefront_id);
      const revisionId =
        row.draft_revision_id ?? (row.status === 'ARCHIVED' ? row.published_revision_id : null);
      const revision = await loadRevision(tx, scope, revisionId);
      if (revision === null) {
        throw invalid(scope, 'contentId', 'Tidak ada perubahan untuk diterbitkan', 'NO_CHANGES');
      }
      await checkImages(tx, scope, revision, true);
      if (await publishedElsewhere(tx, row, 'slug', revision.slug)) {
        throw invalid(scope, 'slug', 'Alamat ini sudah dipakai konten lain', 'SLUG_TAKEN');
      }
      if (
        revision.pageRole !== null &&
        (await publishedElsewhere(tx, row, 'page_role', revision.pageRole))
      ) {
        throw invalid(
          scope,
          'pageRole',
          'Halaman lain di toko ini sudah memegang peran tersebut',
          'ROLE_TAKEN',
        );
      }
      const { rows } = await tx.query<ItemRow>(
        `UPDATE content_items SET status = 'PUBLISHED', slug = $3, page_role = $4,
            published_revision_id = $5, draft_revision_id = NULL,
            first_published_at = coalesce(first_published_at, now()), updated_at = ${NEXT_VERSION}
          WHERE company_id = $1 AND id = $2 RETURNING ${ITEM_COLUMNS}`,
        [scope.companyId, row.id, revision.slug, revision.pageRole, revision.id],
      );
      await recordContentPublished(
        tx,
        { storefrontId: row.storefront_id, contentItemId: row.id },
        {
          path: `${PATH[row.kind]}${revision.slug}`,
          // Alamat yang diarsipkan tidak lagi tayang; redirect-nya sudah tercatat milik konten ini.
          previousPath:
            row.status === 'PUBLISHED' && row.slug !== null ? `${PATH[row.kind]}${row.slug}` : null,
        },
      );
      const item = await toItem(tx, scope, rows[0] as ItemRow);
      await writeAudit(tx, {
        tenantId: scope.tenantId,
        companyId: scope.companyId,
        actorType: 'USER',
        actorId: scope.userId,
        action: 'cms.content.publish',
        resourceType: 'content_item',
        resourceId: row.id,
        before: { status: row.status, slug: row.slug },
        after: { kind: row.kind, status: 'PUBLISHED', slug: revision.slug },
        correlationId: scope.correlationId,
      });
      return {
        result: item,
        events: [
          {
            eventName: 'content.published',
            aggregateType: 'content_item',
            aggregateId: row.id,
            payload: { contentId: row.id, storefrontId: row.storefront_id },
          },
        ],
      };
    },
  );
}

export async function archiveContent(
  call: DomainCall,
  input: ContentTransitionInput,
): Promise<ContentItem> {
  return runMutation(
    call,
    {
      operation: 'cms.content.archive',
      permission: 'cms.publish',
      idempotencyKey: input.idempotencyKey,
      payload: { contentId: input.contentId, expectedUpdatedAt: input.expectedUpdatedAt },
      validate: validateTransition(input),
    },
    async (tx, scope) => {
      const row = await loadItem(tx, scope, input.contentId, true);
      assertUnchanged(scope, row, input.expectedUpdatedAt);
      if (row.status !== 'PUBLISHED' || row.slug === null) {
        throw invalid(
          scope,
          'contentId',
          'Hanya konten terbit yang dapat diarsipkan',
          'NOT_PUBLISHED',
        );
      }
      await lockStorefront(tx, row.storefront_id);
      const { rows } = await tx.query<ItemRow>(
        `UPDATE content_items SET status = 'ARCHIVED', updated_at = ${NEXT_VERSION}
          WHERE company_id = $1 AND id = $2 RETURNING ${ITEM_COLUMNS}`,
        [scope.companyId, row.id],
      );
      await recordContentArchived(
        tx,
        { storefrontId: row.storefront_id, contentItemId: row.id },
        `${PATH[row.kind]}${row.slug}`,
      );
      const item = await toItem(tx, scope, rows[0] as ItemRow);
      await writeAudit(tx, {
        tenantId: scope.tenantId,
        companyId: scope.companyId,
        actorType: 'USER',
        actorId: scope.userId,
        action: 'cms.content.archive',
        resourceType: 'content_item',
        resourceId: row.id,
        before: { status: row.status },
        after: { kind: row.kind, status: 'ARCHIVED', slug: row.slug },
        correlationId: scope.correlationId,
      });
      return {
        result: item,
        events: [
          {
            eventName: 'content.archived',
            aggregateType: 'content_item',
            aggregateId: row.id,
            payload: { contentId: row.id, storefrontId: row.storefront_id },
          },
        ],
      };
    },
  );
}

export interface SeoSettings {
  readonly homeTitle: string | null;
  readonly homeDescription: string | null;
  readonly blockAiCrawlers: boolean;
}

async function loadSeo(
  tx: PoolClient,
  scope: CompanyScope,
  storefrontId: string,
): Promise<SeoSettings> {
  const { rows } = await tx.query<SeoSettings>(
    `SELECT home_title AS "homeTitle", home_description AS "homeDescription",
            block_ai_crawlers AS "blockAiCrawlers"
       FROM storefront_seo_settings WHERE company_id = $1 AND storefront_id = $2`,
    [scope.companyId, storefrontId],
  );
  return rows[0] ?? { homeTitle: null, homeDescription: null, blockAiCrawlers: false };
}

export async function getSeoSettings(
  call: DomainCall,
  input: { storefrontId: string },
): Promise<SeoSettings> {
  return runQuery(
    call,
    'storefront.read',
    async (tx, scope) => {
      await requireStorefront(tx, scope, input.storefrontId);
      return loadSeo(tx, scope, input.storefrontId);
    },
    (errors) => checkUuid(errors, 'storefrontId', input.storefrontId),
  );
}

export async function saveSeoSettings(
  call: DomainCall,
  input: SeoSettings & { readonly storefrontId: string; readonly idempotencyKey: string },
): Promise<SeoSettings> {
  const { idempotencyKey, ...payload } = input;
  const errors = new FieldErrors();
  return runMutation(
    call,
    {
      operation: 'cms.seo.save',
      permission: 'storefront.manage',
      idempotencyKey,
      payload,
      validate: (e) => {
        checkUuid(e, 'storefrontId', input.storefrontId);
        optional(e, 'seoTitle', input.homeTitle);
        optional(e, 'seoDescription', input.homeDescription);
        if (typeof input.blockAiCrawlers !== 'boolean') e.add('blockAiCrawlers', 'Ya atau tidak');
      },
    },
    async (tx, scope) => {
      await requireStorefront(tx, scope, input.storefrontId);
      const before = await loadSeo(tx, scope, input.storefrontId);
      const next: SeoSettings = {
        homeTitle: optional(errors, 'seoTitle', input.homeTitle),
        homeDescription: optional(errors, 'seoDescription', input.homeDescription),
        blockAiCrawlers: input.blockAiCrawlers,
      };
      const changed = (Object.keys(next) as (keyof SeoSettings)[]).filter(
        (key) => next[key] !== before[key],
      );
      if (changed.length === 0) return { result: before };
      await tx.query(
        `INSERT INTO storefront_seo_settings (id, tenant_id, company_id, storefront_id,
            home_title, home_description, block_ai_crawlers, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (tenant_id, company_id, storefront_id) DO UPDATE
            SET home_title = EXCLUDED.home_title,
                home_description = EXCLUDED.home_description,
                block_ai_crawlers = EXCLUDED.block_ai_crawlers, updated_at = now()`,
        [
          uuidv7(),
          scope.tenantId,
          scope.companyId,
          input.storefrontId,
          next.homeTitle,
          next.homeDescription,
          next.blockAiCrawlers,
          scope.userId,
        ],
      );
      await writeAudit(tx, {
        tenantId: scope.tenantId,
        companyId: scope.companyId,
        actorType: 'USER',
        actorId: scope.userId,
        action: 'cms.seo.save',
        resourceType: 'storefront',
        resourceId: input.storefrontId,
        after: { changed },
        correlationId: scope.correlationId,
      });
      return {
        result: next,
        events: [
          {
            eventName: 'storefront.seo_updated',
            aggregateType: 'storefront',
            aggregateId: input.storefrontId,
            payload: { storefrontId: input.storefrontId },
          },
        ],
      };
    },
  );
}

export interface ContentImage {
  readonly mediaAssetId: string;
  readonly status: 'PENDING' | 'READY' | 'FAILED';
  readonly previewKey: string | null;
}

/** Pemilih gambar di editor: 100 unggahan konten terbaru. */
export async function listContentMedia(call: DomainCall): Promise<ContentImage[]> {
  return runQuery(call, 'cms.read', async (tx, scope) => {
    const { rows } = await tx.query<ContentImage>(
      `SELECT a.id AS "mediaAssetId", a.status,
              (SELECT r.object_key FROM media_renditions r
                WHERE r.company_id = a.company_id AND r.asset_id = a.id AND r.format = 'webp'
                  AND a.status = 'READY'
                ORDER BY r.width LIMIT 1) AS "previewKey"
         FROM media_assets a
        WHERE a.company_id = $1 AND a.purpose = 'CONTENT'
          AND a.failure_reason IS DISTINCT FROM 'TAKEDOWN'
        ORDER BY a.created_at DESC, a.id
        LIMIT 100`,
      [scope.companyId],
    );
    return rows;
  });
}
