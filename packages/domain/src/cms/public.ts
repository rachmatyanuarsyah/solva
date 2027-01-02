/**
 * Konten publik storefront — kontrak R1a `20` §4 (FR-130–FR-132).
 *
 * Hanya yang berstatus `PUBLISHED` milik storefront itu, dari revisi terbit; draf tidak pernah
 * dibaca [K]. Dipanggil di transaksi berkonteks storefront (RLS company aktif).
 */
import type { PoolClient } from 'pg';
import { markdownImageIds } from '@solva/shared/markdown';
import type { PublicMedia, PublicRendition, SitemapEntry } from '../catalog/public.js';
import type { ContentKind, PageRole } from './content.js';

export interface PublicContentCard {
  readonly slug: string;
  readonly title: string;
  readonly summary: string | null;
  readonly categoryLabel: string | null;
  readonly authorName: string | null;
  readonly publishedAt: string;
  readonly cover: PublicMedia | null;
}

export interface PublicContent extends PublicContentCard {
  readonly body: string;
  readonly seoTitle: string | null;
  readonly seoDescription: string | null;
  readonly modifiedAt: string;
  /** Gambar yang dirujuk isi, per id asset; yang belum siap atau dicabut tidak ada. */
  readonly images: Readonly<Record<string, PublicMedia>>;
}

export interface PolicyLink {
  readonly role: PageRole;
  readonly slug: string;
  readonly title: string;
}

export interface PublicSeo {
  readonly homeTitle: string | null;
  readonly homeDescription: string | null;
  readonly blockAiCrawlers: boolean;
}

const PUBLISHED = `content_items i
  JOIN content_revisions r ON r.tenant_id = i.tenant_id AND r.company_id = i.company_id
   AND r.id = i.published_revision_id
 WHERE i.storefront_id = $1 AND i.status = 'PUBLISHED' AND i.kind = $2`;

const CARD = `i.slug, r.title, r.summary, r.category_label AS "categoryLabel",
  r.author_name AS "authorName", i.first_published_at AS "publishedAt",
  r.cover_asset_id AS "coverAssetId"`;

interface CardRow {
  slug: string;
  title: string;
  summary: string | null;
  categoryLabel: string | null;
  authorName: string | null;
  publishedAt: Date;
  coverAssetId: string | null;
}

/** Asset `READY` → gambar dengan rendition; `objectKey` = WebP terlebar. */
async function loadImages(
  tx: PoolClient,
  ids: readonly string[],
): Promise<Map<string, PublicMedia>> {
  const out = new Map<string, PublicMedia>();
  if (ids.length === 0) return out;
  const { rows } = await tx.query<{ id: string; renditions: PublicRendition[] }>(
    `SELECT a.id, json_agg(json_build_object('format', r.format, 'width', r.width,
              'height', r.height, 'objectKey', r.object_key) ORDER BY r.format, r.width)
              AS renditions
       FROM media_assets a
       JOIN media_renditions r ON r.tenant_id = a.tenant_id AND r.company_id = a.company_id
        AND r.asset_id = a.id
      WHERE a.id = ANY($1::uuid[]) AND a.purpose = 'CONTENT' AND a.status = 'READY'
      GROUP BY a.id`,
    [ids],
  );
  for (const row of rows) {
    const webp = row.renditions.filter((r) => r.format === 'webp').pop();
    if (webp === undefined) continue;
    out.set(row.id, {
      objectKey: webp.objectKey,
      altText: '',
      skuId: null,
      renditions: row.renditions,
    });
  }
  return out;
}

function toCard(row: CardRow, images: ReadonlyMap<string, PublicMedia>): PublicContentCard {
  const cover = row.coverAssetId === null ? undefined : images.get(row.coverAssetId);
  return {
    slug: row.slug,
    title: row.title,
    summary: row.summary,
    categoryLabel: row.categoryLabel,
    authorName: row.authorName,
    publishedAt: row.publishedAt.toISOString(),
    cover: cover === undefined ? null : { ...cover, altText: row.title },
  };
}

export async function listPublicArticles(
  tx: PoolClient,
  input: { storefrontId: string; offset: number; limit: number },
): Promise<{ items: PublicContentCard[]; total: number }> {
  const { rows } = await tx.query<CardRow>(
    `SELECT ${CARD} FROM ${PUBLISHED}
      ORDER BY i.first_published_at DESC, i.id LIMIT $3 OFFSET $4`,
    [input.storefrontId, 'ARTICLE', input.limit, input.offset],
  );
  const { rows: count } = await tx.query<{ n: string }>(`SELECT count(*) AS n FROM ${PUBLISHED}`, [
    input.storefrontId,
    'ARTICLE',
  ]);
  const images = await loadImages(
    tx,
    rows.flatMap((r) => (r.coverAssetId === null ? [] : [r.coverAssetId])),
  );
  return { items: rows.map((r) => toCard(r, images)), total: Number(count[0]?.n ?? 0) };
}

export async function findPublicContent(
  tx: PoolClient,
  input: { storefrontId: string; kind: ContentKind; slug: string },
): Promise<PublicContent | null> {
  const { rows } = await tx.query<
    CardRow & {
      body: string;
      seoTitle: string | null;
      seoDescription: string | null;
      modifiedAt: Date;
    }
  >(
    `SELECT ${CARD}, r.body, r.seo_title AS "seoTitle", r.seo_description AS "seoDescription",
            r.created_at AS "modifiedAt"
       FROM ${PUBLISHED} AND i.slug = $3`,
    [input.storefrontId, input.kind, input.slug],
  );
  const row = rows[0];
  if (row === undefined) return null;
  const ids = markdownImageIds(row.body);
  if (row.coverAssetId !== null) ids.push(row.coverAssetId);
  const images = await loadImages(tx, ids);
  return {
    ...toCard(row, images),
    body: row.body,
    seoTitle: row.seoTitle,
    seoDescription: row.seoDescription,
    // Tidak pernah lebih awal dari tanggal terbit (revisi dibuat sebelum terbit pertama).
    modifiedAt: new Date(
      Math.max(row.modifiedAt.getTime(), row.publishedAt.getTime()),
    ).toISOString(),
    images: Object.fromEntries(images),
  };
}

/** Halaman kebijakan terbit, untuk footer dan halaman produk. */
export async function listPolicyLinks(tx: PoolClient, storefrontId: string): Promise<PolicyLink[]> {
  const { rows } = await tx.query<PolicyLink>(
    `SELECT i.page_role AS role, i.slug, r.title FROM ${PUBLISHED} AND i.page_role IS NOT NULL
      ORDER BY i.page_role`,
    [storefrontId, 'PAGE'],
  );
  return rows;
}

/** Slug halaman berperan yang sedang terbit; `null` bila tidak ada. */
export async function findPublishedRoleSlug(
  tx: PoolClient,
  storefrontId: string,
  role: PageRole,
): Promise<string | null> {
  const { rows } = await tx.query<{ slug: string }>(
    `SELECT slug FROM content_items
      WHERE storefront_id = $1 AND status = 'PUBLISHED' AND kind = 'PAGE' AND page_role = $2`,
    [storefrontId, role],
  );
  return rows[0]?.slug ?? null;
}

export async function readPublicSeo(tx: PoolClient, storefrontId: string): Promise<PublicSeo> {
  const { rows } = await tx.query<PublicSeo>(
    `SELECT home_title AS "homeTitle", home_description AS "homeDescription",
            block_ai_crawlers AS "blockAiCrawlers"
       FROM storefront_seo_settings WHERE storefront_id = $1`,
    [storefrontId],
  );
  return rows[0] ?? { homeTitle: null, homeDescription: null, blockAiCrawlers: false };
}

/** Daftar artikel (bila ada), lalu artikel dan halaman terbit; urutan stabil. */
export async function listContentSitemapEntries(
  tx: PoolClient,
  input: { storefrontId: string; offset: number; limit: number },
): Promise<{ items: SitemapEntry[]; total: number }> {
  const entries = `
    WITH published AS (
      -- lastmod dari revisi terbit: menyimpan draf tidak mengubah yang dilihat publik.
      SELECT i.kind, i.slug, GREATEST(i.first_published_at, r.created_at) AS updated_at
        FROM content_items i
        JOIN content_revisions r ON r.tenant_id = i.tenant_id AND r.company_id = i.company_id
         AND r.id = i.published_revision_id
       WHERE i.storefront_id = $1 AND i.status = 'PUBLISHED'
    ), entries AS (
      SELECT 0 AS ord, '/blog' AS path, max(updated_at) AS updated_at
        FROM published WHERE kind = 'ARTICLE' HAVING count(*) > 0
      UNION ALL
      SELECT 1, CASE kind WHEN 'PAGE' THEN '/halaman/' ELSE '/blog/' END || slug, updated_at
        FROM published
    )`;
  const { rows } = await tx.query<{ path: string; updated_at: Date }>(
    `${entries} SELECT path, updated_at FROM entries ORDER BY ord, path LIMIT $2 OFFSET $3`,
    [input.storefrontId, input.limit, input.offset],
  );
  const { rows: count } = await tx.query<{ n: string }>(
    `${entries} SELECT count(*) AS n FROM entries`,
    [input.storefrontId],
  );
  return {
    items: rows.map((r) => ({ path: r.path, updatedAt: r.updated_at.toISOString() })),
    total: Number(count[0]?.n ?? 0),
  };
}
