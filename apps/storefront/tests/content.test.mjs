/**
 * Halaman konten storefront — kontrak R1a `20` §4 (AT-CMS-02, AT-SEO-02), terhadap server
 * storefront sungguhan dengan API tiruan. Prasyarat: `pnpm build`.
 */
/* global Request */
import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createStorefrontHandler } from '../dist-server/server/server.js';
import { parseHtml, robotsAllows } from '../scripts/seo-qa.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
let build;
before(async () => {
  build = await import(join(root, 'build', 'server', 'index.js'));
});

const ASSET = '01890000-0000-7000-8000-000000000001';
const media = (name) => ({
  objectKey: `media/${name}-960.webp`,
  altText: 'Judul',
  skuId: null,
  renditions: [
    { format: 'avif', width: 960, height: 540, objectKey: `media/${name}-960.avif` },
    { format: 'webp', width: 960, height: 540, objectKey: `media/${name}-960.webp` },
  ],
});
const article = {
  slug: 'seduh',
  title: 'Cara Seduh',
  summary: 'Ringkasan artikel.',
  categoryLabel: 'Panduan',
  authorName: 'Rina',
  publishedAt: '2026-12-01T03:00:00.000Z',
  modifiedAt: '2026-12-02T03:00:00.000Z',
  cover: media('sampul'),
  body: [
    '## Langkah',
    '<script>alert(1)</script> <img src=x onerror=alert(2)>',
    '[jahat](javascript:alert(3)) [luar](https://contoh.test/x) [dalam](/produk/a)',
    `![Foto isi](media:${ASSET})`,
    '![hilang](media:01890000-0000-7000-8000-000000000002)',
  ].join('\n\n'),
  seoTitle: null,
  seoDescription: null,
  images: { [ASSET]: media('isi') },
};
const POLICIES = [
  { role: 'RETURN', slug: 'retur', title: 'Kebijakan Retur' },
  { role: 'SHIPPING', slug: 'kirim', title: 'Info Pengiriman' },
];
const product = {
  id: 'p',
  name: 'Kopi',
  slug: 'kopi',
  description: 'Kopi.',
  seoTitle: null,
  seoDescription: null,
  brandName: null,
  primaryCategory: null,
  media: [],
  offers: [
    {
      skuId: 's',
      code: 'S',
      name: '250 g',
      gtin13: null,
      price: '50000.0000',
      availability: 'IN_STOCK',
    },
  ],
  price: '50000.0000',
  availability: 'IN_STOCK',
  updatedAt: '2026-12-01T00:00:00.000Z',
};
const ok = (data) => ({ ok: true, data });

function handler({
  blockAiCrawlers = false,
  shellFails = false,
  shellThrows = false,
  production = true,
  cache = null,
} = {}) {
  const api = {
    async call(_host, procedure, input = {}) {
      switch (procedure) {
        case 'context.get':
          return ok({
            storefrontId: 's',
            name: 'Toko A',
            primaryDomain: 'a.test',
            isPrimaryHost: true,
          });
        case 'content.shell':
          if (shellThrows) throw new Error('timeout');
          return shellFails
            ? { ok: false, status: 500, code: 'INTERNAL' }
            : ok({ policies: POLICIES, blockAiCrawlers });
        case 'content.articles':
          return ok({
            articles: input.page === 1 ? [article] : [],
            total: 1,
            page: input.page,
            pageSize: 24,
          });
        case 'content.article':
          if (input.slug === 'lama') return ok({ kind: 'REDIRECT', to: '/blog/seduh' });
          if (input.slug === 'arsip') return ok({ kind: 'GONE' });
          return ok(
            input.slug === 'seduh' ? { kind: 'FOUND', content: article } : { kind: 'NOT_FOUND' },
          );
        case 'content.page':
          return ok({
            kind: 'FOUND',
            content: { ...article, slug: input.slug, cover: null, summary: null },
          });
        case 'catalog.product':
          return ok({
            kind: 'FOUND',
            product,
            shipping: [
              { name: 'Reguler', methodType: 'FLAT_RATE', fee: '15000.0000' },
              { name: 'Ambil di toko', methodType: 'PICKUP', fee: '0.0000' },
            ],
          });
        case 'catalog.home':
          return ok({
            categories: [],
            products: [],
            seo: { title: 'Judul beranda khusus', description: 'Deskripsi beranda.' },
          });
        default:
          return { ok: false, status: 404, code: 'NOT_FOUND' };
      }
    },
  };
  return createStorefrontHandler({
    build,
    api,
    cache,
    assetsDir: join(root, 'build', 'client'),
    cdnBaseUrl: 'https://cdn.test',
    production,
    scheme: 'https',
    log: () => {},
  });
}

async function get(path, options) {
  const res = await handler(options)(
    new Request(`https://a.test${path}`, { headers: { host: 'a.test' } }),
  );
  return { status: res.status, headers: res.headers, html: await res.text() };
}
const visible = (html) => html.replace(/<script\b[\s\S]*?<\/script>/gi, ' ');

describe('konten storefront', () => {
  it('AT-CMS-02: HTML mentah dan javascript: tidak dapat dieksekusi', async () => {
    const { status, html } = await get('/blog/seduh');
    assert.equal(status, 200);
    const body = visible(html);
    assert.ok(body.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
    assert.ok(!html.includes('<script>alert('));
    assert.ok(!/<img[^>]*\sonerror=/i.test(body));
    assert.ok(!/href="\s*javascript:/i.test(body));
    assert.match(body, /<a href="https:\/\/contoh\.test\/x" rel="noopener noreferrer">luar<\/a>/);
    assert.match(body, /<a href="\/produk\/a">dalam<\/a>/);
  });

  it('AT-SEO-02: artikel punya Article, breadcrumb, canonical, dan gambar responsif', async () => {
    const { html } = await get('/blog/seduh');
    const page = parseHtml(html);
    assert.deepEqual(page.titles, ['Cara Seduh | Toko A']);
    assert.deepEqual(page.canonicals, ['https://a.test/blog/seduh']);
    assert.deepEqual(page.meta('description'), ['Ringkasan artikel.']);
    assert.deepEqual(page.meta('og:image'), ['https://cdn.test/media/sampul-960.webp']);
    const ld = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map(
      (m) => JSON.parse(m[1]),
    );
    const found = ld.flat().find((x) => x['@type'] === 'Article');
    assert.equal(found.headline, 'Cara Seduh');
    assert.equal(found.datePublished, article.publishedAt);
    assert.equal(found.dateModified, article.modifiedAt);
    assert.deepEqual(found.author, { '@type': 'Person', name: 'Rina' });
    assert.deepEqual(found.image, ['https://cdn.test/media/sampul-960.webp']);
    assert.ok(ld.flat().some((x) => x['@type'] === 'BreadcrumbList'));
    // Sampul didahulukan; gambar isi lazy; gambar yang tidak tersedia tidak dirender.
    const imgs = [...visible(html).matchAll(/<img [^>]*>/g)].map((m) => m[0]);
    assert.equal(imgs.length, 2);
    assert.match(imgs[0], /fetchpriority="high"/i);
    assert.match(imgs[1], /loading="lazy"/);
    assert.match(imgs[1], /alt="Foto isi"/);
    assert.match(html, /<source type="image\/avif"/);
  });

  it('daftar blog, halaman statis, 301, dan 410', async () => {
    const list = await get('/blog');
    assert.equal(list.status, 200);
    assert.match(list.html, /href="\/blog\/seduh"/);
    assert.deepEqual(parseHtml(list.html).canonicals, ['https://a.test/blog']);
    assert.equal((await get('/blog?page=2')).status, 404);
    assert.equal((await get('/halaman/retur')).status, 200);
    const moved = await get('/blog/lama');
    assert.equal(moved.status, 301);
    assert.equal(moved.headers.get('location'), '/blog/seduh');
    const gone = await get('/blog/arsip');
    assert.equal(gone.status, 410);
    assert.match(gone.html, /Halaman tidak tersedia lagi/);
    assert.ok(!gone.html.includes('Produk tidak tersedia'));
    assert.equal((await get('/blog/tidak-ada')).status, 404);
  });

  it('AT-SEO-02: pengiriman, ongkir, dan retur ada di HTML awal halaman produk', async () => {
    const { html } = await get('/produk/kopi');
    const body = visible(html);
    assert.match(body, /Reguler(<!-- -->)?: (<!-- -->)?Rp\s?15\.000/);
    assert.match(body, /Ambil di toko(<!-- -->)?: (<!-- -->)?gratis/);
    assert.ok(body.includes('href="/halaman/retur"'));
    assert.ok(body.includes('href="/halaman/kirim"'));
    assert.match(body, /<footer[\s\S]*Kebijakan Retur[\s\S]*<\/footer>/);
  });

  it('beranda memakai judul dan deskripsi dari pengaturan SEO', async () => {
    const page = parseHtml((await get('/')).html);
    assert.deepEqual(page.titles, ['Judul beranda khusus']);
    assert.deepEqual(page.meta('description'), ['Deskripsi beranda.']);
  });

  it('AT-SEO-02: robots memblokir crawler AI hanya bila tenant memilihnya', async () => {
    const open = (await get('/robots.txt')).html;
    const blocked = (await get('/robots.txt', { blockAiCrawlers: true })).html;
    for (const bot of ['GPTBot', 'ClaudeBot', 'PerplexityBot', 'Google-Extended', 'CCBot']) {
      assert.equal(robotsAllows(open, bot, '/'), true, bot);
      assert.equal(robotsAllows(blocked, bot, '/produk/x'), false, bot);
    }
    for (const bot of ['Googlebot', 'bingbot']) {
      assert.equal(robotsAllows(blocked, bot, '/produk/x'), true, bot);
      assert.equal(robotsAllows(blocked, bot, '/akun/x'), false, bot);
    }
    assert.equal((await get('/robots.txt', { shellFails: true })).status, 503);
    // Footer gagal tidak menggagalkan halaman.
    assert.equal((await get('/halaman/retur', { shellFails: true })).status, 200);
  });

  it('render tanpa tautan kebijakan tidak masuk cache', async () => {
    for (const options of [{}, { shellFails: true }, { shellThrows: true }]) {
      const stored = [];
      const cache = {
        get: async () => null,
        set: async (key) => stored.push(key),
        lock: async () => true,
      };
      const res = await get('/halaman/retur', { ...options, cache });
      assert.equal(res.status, 200);
      assert.equal(
        stored.length,
        Object.keys(options).length === 0 ? 1 : 0,
        JSON.stringify(options),
      );
    }
    assert.equal((await get('/robots.txt', { shellThrows: true })).status, 503);
    for (const page of ['01', '1.0', '1e0']) {
      assert.equal((await get(`/blog?page=${page}`)).status, 404, page);
    }
  });
});
