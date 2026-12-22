/**
 * Storefront SSR + cache HTML (kontrak R1a 08 §3–§6), dengan API tiruan dan cache tiruan.
 * Prasyarat: `pnpm build` (build/server + dist-server).
 *
 *   SSR-01  HTML awal tanpa JS memuat title, description, canonical absolut, OG, JSON-LD
 *           (AT-SF-03 sisi SSR); harga dan status stok; tidak ada cost.
 *   SSR-02  301/410/404 dari API diteruskan; 404 tidak di-cache.
 *   SSR-03  Host tak dikenal → 404; tenant ditangguhkan → 503; domain non-primer → 301
 *           ke primer (AT-SF-02 sisi SSR).
 *   SSR-04  Cache: MISS → HIT; query pelacakan dibuang dari kunci; basi → STALE + render
 *           ulang di latar; Redis gagal → tetap melayani (AT-SF-07 sisi SSR).
 *   SSR-05  robots.txt / sitemap.xml; staging noindex + Disallow: / (AT-SF-06 sisi SSR).
 *   SSR-06  X-Forwarded-Host diabaikan (AT-SF-08); JSON-LD tidak dapat menutup <script>.
 *   SSR-07  Proxy liveOffer hanya POST JSON, meneruskan Host; aset tidak dapat keluar dari
 *           build/client.
 */
/* global Request, setTimeout, Blob */
import assert from 'node:assert/strict';
import { createServer, request as httpRequest } from 'node:http';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { before, describe, it } from 'node:test';
import { UNSAFE_createFetchRequestListener } from '@react-router/node';
import { createStorefrontHandler } from '../dist-server/server/server.js';
import { storefrontApi } from '../dist-server/app/lib/api.server.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
let build;

const SF_A = '0192f0a0-0000-7000-8000-00000000000a';
const product = (over = {}) => ({
  id: 'p1',
  name: 'Kopi Gayo',
  slug: 'kopi-gayo',
  description: 'Kopi arabika dari dataran tinggi Gayo dengan rasa cokelat.',
  seoTitle: null,
  seoDescription: null,
  brandName: 'Nusantara',
  primaryCategory: {
    id: 'c1',
    name: 'Kopi',
    slug: 'kopi',
    description: null,
    parentId: null,
    ancestors: [],
  },
  media: [{ objectKey: 'media/gayo.webp', altText: 'Kopi Gayo', skuId: null }],
  offers: [
    {
      skuId: 's1',
      code: 'KG-250',
      name: '250 g',
      gtin13: '8991234567891',
      price: '50000.0000',
      availability: 'IN_STOCK',
    },
  ],
  price: '50000.0000',
  availability: 'IN_STOCK',
  updatedAt: '2026-12-01T00:00:00.000Z',
  ...over,
});

function fakeApi(overrides = {}) {
  const calls = [];
  const sites = {
    'a.test': { storefrontId: SF_A, name: 'Toko A', primaryDomain: 'a.test', isPrimaryHost: true },
    'alias.test': {
      storefrontId: SF_A,
      name: 'Toko A',
      primaryDomain: 'a.test',
      isPrimaryHost: false,
    },
  };
  const products = {
    'kopi-gayo': { kind: 'FOUND', product: product() },
    pindah: { kind: 'REDIRECT', to: '/produk/kopi-gayo' },
    hilang: { kind: 'GONE' },
    jahat: {
      kind: 'FOUND',
      product: product({ name: 'Kopi</script><script>alert(1)</script>', slug: 'jahat' }),
    },
  };
  return {
    calls,
    async call(host, procedure, input = {}) {
      calls.push({ host, procedure, input });
      if (overrides[procedure]) return overrides[procedure](host, input);
      if (host === 'suspended.test') return { ok: false, status: 403, code: 'TENANT_SUSPENDED' };
      const site = sites[host];
      if (site === undefined) return { ok: false, status: 404, code: 'NOT_FOUND' };
      switch (procedure) {
        case 'context.get':
          return { ok: true, data: site };
        case 'catalog.home':
          return {
            ok: true,
            data: { categories: [{ id: 'c1', name: 'Kopi', slug: 'kopi' }], products: [] },
          };
        case 'catalog.product':
          return { ok: true, data: products[input.slug] ?? { kind: 'NOT_FOUND' } };
        case 'catalog.sitemap':
          return {
            ok: true,
            data: {
              kind: 'URLS',
              entries: [
                { path: '/', updatedAt: null },
                { path: '/produk/kopi-gayo', updatedAt: '2026-12-01T00:00:00.000Z' },
              ],
            },
          };
        case 'catalog.search':
          return { ok: true, data: { products: [], total: 0, page: 1, pageSize: 24 } };
        case 'catalog.liveOffer':
          return { ok: true, data: [{ skuId: 's1', price: '45000.0000', status: 'OUT_OF_STOCK' }] };
        default:
          return { ok: false, status: 404, code: 'NOT_FOUND' };
      }
    },
  };
}

function fakeCache() {
  const map = new Map();
  return {
    map,
    async get(k) {
      return map.get(k) ?? null;
    },
    async set(k, v) {
      map.set(k, v);
    },
    async setIfAbsent(k, v) {
      if (map.has(k)) return false;
      map.set(k, v);
      return true;
    },
  };
}

function handlerWith({ api = fakeApi(), cache = fakeCache(), production = true, now } = {}) {
  const h = createStorefrontHandler({
    build,
    api,
    cache,
    assetsDir: join(root, 'build', 'client'),
    cdnBaseUrl: 'https://cdn.test',
    production,
    log: () => {},
    ...(now ? { now } : {}),
  });
  return { h, api, cache };
}

const get = (h, url, init = {}) => h(new Request(url, init));

before(async () => {
  build = await import(join(root, 'build', 'server', 'index.js'));
});

describe('storefront SSR', () => {
  it('SSR-01: HTML awal produk lengkap untuk SEO', async () => {
    const { h } = handlerWith();
    const res = await get(h, 'http://a.test/produk/kopi-gayo?utm_source=x&varian=s1');
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.match(html, /<title>Kopi Gayo – Rp 50\.000 \| Toko A<\/title>/);
    assert.match(html, /<link rel="canonical" href="https:\/\/a\.test\/produk\/kopi-gayo"\/>/);
    assert.match(html, /<meta name="description" content="Kopi arabika dari dataran tinggi Gayo/);
    assert.match(html, /property="og:image" content="https:\/\/cdn\.test\/media\/gayo\.webp"/);
    assert.match(html, /"@type":"Product"/);
    assert.match(html, /"availability":"https:\/\/schema\.org\/InStock"/);
    assert.match(html, /"priceCurrency":"IDR"/);
    assert.match(html, /"gtin13":"8991234567891"/);
    assert.match(html, /Stok tersedia/);
    assert.doesNotMatch(html, /name="robots"/, 'produksi: tanpa noindex di halaman produk');
    assert.doesNotMatch(html, /cost/i);
  });

  it('SSR-02: 301/410/404 dari API', async () => {
    const { h, cache } = handlerWith();
    const r301 = await get(h, 'http://a.test/produk/pindah');
    assert.equal(r301.status, 301);
    assert.equal(r301.headers.get('location'), '/produk/kopi-gayo');
    const r410 = await get(h, 'http://a.test/produk/hilang');
    assert.equal(r410.status, 410);
    assert.match(await r410.text(), /Produk tidak tersedia lagi/);
    const r404 = await get(h, 'http://a.test/produk/tidak-ada');
    assert.equal(r404.status, 404);
    assert.equal(r404.headers.get('x-cache'), 'BYPASS');
    assert.equal((await get(h, 'http://a.test/keranjang')).status, 404);
    const keys = [...cache.map.keys()];
    assert.ok(keys.some((k) => k.endsWith('/produk/pindah?')));
    assert.ok(keys.some((k) => k.endsWith('/produk/hilang?')));
    assert.ok(!keys.some((k) => k.includes('tidak-ada')), '404 tidak di-cache');
  });

  it('SSR-03: host tak dikenal, tenant ditangguhkan, domain non-primer', async () => {
    const { h } = handlerWith();
    assert.equal((await get(h, 'http://lain.test/')).status, 404);
    const s = await get(h, 'http://suspended.test/');
    assert.equal(s.status, 503);
    assert.doesNotMatch(await s.text(), /Toko A/);
    const alias = await get(h, 'http://alias.test/produk/kopi-gayo?x=1');
    assert.equal(alias.status, 301);
    assert.equal(alias.headers.get('location'), 'https://a.test/produk/kopi-gayo?x=1');
  });

  it('SSR-04: cache MISS → HIT, query pelacakan, STALE + render ulang, Redis gagal', async () => {
    let t = 1_000_000;
    const { h, api, cache } = handlerWith({ now: () => t });
    const first = await get(h, 'http://a.test/produk/kopi-gayo?utm_campaign=a');
    assert.equal(first.headers.get('x-cache'), 'MISS');
    const second = await get(h, 'http://a.test/produk/kopi-gayo?gclid=zz');
    assert.equal(second.headers.get('x-cache'), 'HIT');
    assert.equal(await second.text(), await first.text());
    assert.ok([...cache.map.keys()].includes(`html:${SF_A}:a.test:/produk/kopi-gayo?`));
    const productCalls = () => api.calls.filter((c) => c.procedure === 'catalog.product').length;
    assert.equal(productCalls(), 1);

    t += 61_000;
    const stale = await get(h, 'http://a.test/produk/kopi-gayo');
    assert.equal(stale.headers.get('x-cache'), 'STALE');
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(productCalls(), 2, 'render ulang di latar');
    const again = await get(h, 'http://a.test/produk/kopi-gayo');
    assert.equal(again.headers.get('x-cache'), 'HIT');

    t += 61_000 + 600_000;
    const expired = await get(h, 'http://a.test/produk/kopi-gayo');
    assert.equal(expired.headers.get('x-cache'), 'MISS');

    const broken = {
      async get() {
        throw new Error('redis mati');
      },
      async set() {
        throw new Error('redis mati');
      },
      async setIfAbsent() {
        throw new Error('redis mati');
      },
    };
    const { h: h2 } = handlerWith({ cache: broken });
    const ok = await get(h2, 'http://a.test/produk/kopi-gayo');
    assert.equal(ok.status, 200);
    assert.match(await ok.text(), /Kopi Gayo/);
  });

  it('SSR-05: robots, sitemap, noindex staging', async () => {
    const { h } = handlerWith();
    const robots = await (await get(h, 'http://a.test/robots.txt')).text();
    assert.match(robots, /Disallow: \/checkout/);
    assert.doesNotMatch(robots, /Disallow: \/cari/);
    assert.match(robots, /Sitemap: https:\/\/a\.test\/sitemap\.xml/);
    const sm = await get(h, 'http://a.test/sitemap.xml');
    assert.match(sm.headers.get('content-type'), /application\/xml/);
    const xml = await sm.text();
    assert.match(
      xml,
      /<loc>https:\/\/a\.test\/produk\/kopi-gayo<\/loc><lastmod>2026-12-01T00:00:00.000Z<\/lastmod>/,
    );
    assert.match(xml, /<url><loc>https:\/\/a\.test\/<\/loc><\/url>/);
    assert.equal((await get(h, 'http://a.test/sitemaps/sitemap-x.xml')).status, 404);

    const { h: staging } = handlerWith({ production: false });
    assert.equal(
      await (await get(staging, 'http://a.test/robots.txt')).text(),
      'User-agent: *\nDisallow: /\n',
    );
    assert.match(
      await (await get(staging, 'http://a.test/produk/kopi-gayo')).text(),
      /<meta name="robots" content="noindex"/,
    );
    const search = await (await get(h, 'http://a.test/cari?q=kopi')).text();
    assert.match(search, /<meta name="robots" content="noindex, follow"/);
  });

  it('SSR-06: X-Forwarded-Host diabaikan; JSON-LD aman', async () => {
    const { h, api } = handlerWith();
    const server = createServer(UNSAFE_createFetchRequestListener(h));
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address();
    const status = await new Promise((resolve, reject) => {
      const req = httpRequest(
        {
          host: '127.0.0.1',
          port,
          path: '/',
          headers: { host: 'lain.test', 'x-forwarded-host': 'a.test' },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode);
        },
      );
      req.on('error', reject);
      req.end();
    });
    server.close();
    assert.equal(status, 404);
    assert.ok(api.calls.every((c) => c.host !== 'a.test'));

    const html = await (await get(h, 'http://a.test/produk/jahat')).text();
    assert.doesNotMatch(html, /<\/script><script>alert/);
  });

  it('SSR-07: proxy liveOffer dan aset', async () => {
    const { h, api } = handlerWith();
    const live = await get(h, 'http://a.test/api/trpc/storefront.catalog.liveOffer', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ json: { skuIds: ['s1'] } }),
    });
    assert.equal(live.status, 200);
    assert.equal(live.headers.get('cache-control'), 'no-store');
    assert.deepEqual((await live.json()).result.data.json[0].status, 'OUT_OF_STOCK');
    const call = api.calls.find((c) => c.procedure === 'catalog.liveOffer');
    assert.equal(call.host, 'a.test');
    assert.deepEqual(call.input, { skuIds: ['s1'] });
    assert.equal((await get(h, 'http://a.test/api/trpc/storefront.catalog.liveOffer')).status, 405);
    assert.equal(
      (
        await get(h, 'http://a.test/api/trpc/storefront.catalog.liveOffer', {
          method: 'POST',
          body: 'x',
        })
      ).status,
      415,
    );
    assert.equal(
      (await get(h, 'http://a.test/api/trpc/auth.login', { method: 'POST' })).status,
      404,
    );
    assert.equal((await get(h, 'http://a.test/assets/%2e%2e/%2e%2e/package.json')).status, 404);
    assert.equal((await get(h, 'http://a.test/assets/tidak-ada.js')).status, 404);
  });
  it('SSR-08: ketahanan cache, memo, timeout', async () => {
    // Query acak / tidak dikenal tidak mengubah kunci (allowlist per halaman).
    const { h, api, cache } = handlerWith();
    await get(h, 'http://a.test/produk/kopi-gayo');
    const r = await get(h, 'http://a.test/produk/kopi-gayo?x=1&page=9&utm_source=y');
    assert.equal(r.headers.get('x-cache'), 'HIT');
    assert.equal([...cache.map.keys()].filter((k) => k.includes('/produk/kopi-gayo')).length, 1);

    // Miss bersamaan untuk kunci yang sama → satu render.
    const { h: hc, api: apiC } = handlerWith();
    const results = await Promise.all(
      Array.from({ length: 5 }, () => get(hc, 'http://a.test/produk/kopi-gayo')),
    );
    assert.ok(results.every((x) => x.status === 200));
    assert.equal(apiC.calls.filter((c) => c.procedure === 'catalog.product').length, 1);

    // Host tak dikenal di-memo: request kedua tanpa panggilan API.
    const before = api.calls.length;
    await get(h, 'http://acak-1.test/');
    await get(h, 'http://acak-1.test/');
    assert.equal(api.calls.length - before, 1);

    // Redis lambat (tidak pernah menjawab) → tetap dilayani.
    const slow = {
      get: () => new Promise(() => {}),
      set: () => new Promise(() => {}),
      setIfAbsent: () => new Promise(() => {}),
    };
    const { h: hs } = handlerWith({ cache: slow });
    const started = Date.now();
    const sr = await get(hs, 'http://a.test/produk/kopi-gayo');
    assert.equal(sr.status, 200);
    assert.ok(Date.now() - started < 2000, 'tidak menunggu Redis');

    // 503 dari loader (tenant ditangguhkan setelah memo situs) → tanpa nama toko.
    const { h: h503 } = handlerWith({
      api: fakeApi({
        'catalog.product': () => ({ ok: false, status: 403, code: 'TENANT_SUSPENDED' }),
      }),
    });
    const r503 = await get(h503, 'http://a.test/produk/kopi-gayo');
    assert.equal(r503.status, 503);
    assert.doesNotMatch(await r503.text(), /Toko A/);

    // 301 domain non-primer tidak di-cache browser tanpa batas.
    const alias = await get(h, 'http://alias.test/');
    assert.equal(alias.headers.get('cache-control'), 'public, max-age=3600');

    // Badan liveOffer > 8 KiB ditolak, juga tanpa content-length yang jujur.
    const big = JSON.stringify({ json: { skuIds: ['x'.repeat(9000)] } });
    const r413 = await get(h, 'http://a.test/api/trpc/storefront.catalog.liveOffer', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: new Blob([big]).stream(),
      duplex: 'half',
    });
    assert.equal(r413.status, 413);
  });

  it('SSR-09: klien API tidak menggantung saat respons terputus', async () => {
    const upstream = createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': '1000' });
      res.write('{"result":');
      setTimeout(() => res.destroy(), 20);
    });
    await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
    const client = storefrontApi(`http://127.0.0.1:${upstream.address().port}`, 2000);
    await assert.rejects(client.call('a.test', 'context.get'), /terputus|socket|aborted/i);
    // Upstream diam → batas waktu total.
    const silent = createServer(() => {});
    await new Promise((r) => silent.listen(0, '127.0.0.1', r));
    const c2 = storefrontApi(`http://127.0.0.1:${silent.address().port}`, 200);
    await assert.rejects(c2.call('a.test', 'context.get'), /timeout/);
    upstream.close();
    silent.closeAllConnections();
    silent.close();
  });
});
