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
 *   SSR-10  Keranjang (S4b, 09 §5.2): tambah dari halaman produk → cookie cart httpOnly,
 *           X-Forwarded-For = rantai masuk + alamat socket (ADR-0046); halaman keranjang
 *           no-store dan tidak di-cache; POST dari origin lain → 403.
 *   SSR-11  Checkout: tanpa cart → ke /keranjang; PRICE_CHANGED → ringkasan server + key
 *           sama; sukses → cookie order (Path=/pesanan), cart dihapus, 303 ke /pesanan.
 *   SSR-12  /pesanan: token hanya dari cookie; tidak ada/tidak dikenal → 404; no-store.
 *   SSR-15  Captcha Turnstile (kontrak R1a 10 §10): widget + <noscript> bila mode bukan OFF;
 *           `captchaToken` diteruskan (kosong → null), tidak dipantulkan di HTML; pesan
 *           field captcha tampil.
 *   SSR-16  Batal pesanan di /pesanan (kontrak R1a 10 §6.3): konfirmasi wajib, token + XFF ke
 *           API, ORDER_NOT_CANCELLABLE dipetakan; status kedaluwarsa + jendela late payment +
 *           pengembalian dana tampil.
 *   SSR-17  Tautan email /pesanan/akses/:token (kontrak R1a 10 §7.2): sah → cookie order
 *           (Path=/) + 303 ke /pesanan; tidak sah/format salah → 404 yang sama; no-store +
 *           no-referrer; token + XFF ke order.redeemLink; RATE_LIMITED → 429.
 *   SSR-18  Akun (kontrak R1a 18): tautan email → cookie + 303; masuk, aktivasi, keluar; cookie
 *           `__Host-`; `?lanjut=` ke luar ditolak; sesi tidak sah menghapus cookie; cart akun;
 *           `/akun` no-store dan noindex; HTML ter-cache sama untuk semua pengunjung.
 *   SSR-14  Unggah bukti (kontrak R1a 10 §4.1): form multipart ke route API dengan token dari
 *           cookie + X-Forwarded-For; ukuran > 5 MiB (dengan/tanpa Content-Length) ditolak
 *           tanpa memanggil API; alasan error + RATE_LIMITED dipetakan; tanpa cookie → 404;
 *           status bukti tampil.
 */
/* global Request, setTimeout, Blob, URLSearchParams, FormData, Buffer */
import { createHash } from 'node:crypto';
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
    async uploadProof(host, input, options = {}) {
      calls.push({ host, procedure: 'uploadProof', input, options });
      const h = overrides.uploadProof;
      return h
        ? h(host, input)
        : { ok: true, data: { proofId: 'p1', paymentStatus: 'UNDER_REVIEW' } };
    },
    async call(host, procedure, input = {}, options = {}) {
      calls.push({ host, procedure, input, options });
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
    assert.equal((await get(h, 'http://a.test/blog')).status, 404);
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
    // Render ulang berjalan di latar dan lamanya tergantung mesin: tunggu hasilnya tersimpan,
    // bukan jeda tetap.
    let again = await get(h, 'http://a.test/produk/kopi-gayo');
    for (let i = 0; i < 200 && again.headers.get('x-cache') !== 'HIT'; i++) {
      await new Promise((r) => setTimeout(r, 10));
      again = await get(h, 'http://a.test/produk/kopi-gayo');
    }
    assert.equal(again.headers.get('x-cache'), 'HIT');
    assert.equal(productCalls(), 2, 'render ulang di latar');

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

    // 301 antar-domain tidak disimpan browser (kontrak r1a 19 §5, AT-DOM-06): domain utama
    // bisa diganti atau dicabut kapan saja.
    const alias = await get(h, 'http://alias.test/');
    assert.equal(alias.headers.get('cache-control'), 'no-store');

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

  const CART_TOKEN = 'c'.repeat(43);
  const ORDER_TOKEN = 'o'.repeat(43);
  const SKU = '0192f0a0-0000-7000-8000-0000000000b1';
  const PICKUP = '0192f0a0-0000-7000-8000-0000000000d1';
  const cartView = (qty = 2) => ({
    lines:
      qty === 0
        ? []
        : [
            {
              skuId: SKU,
              productId: 'p1',
              productName: 'Kopi Gayo',
              productSlug: 'kopi-gayo',
              skuCode: 'KG-250',
              skuName: '250 g',
              image: null,
              qty,
              unitPrice: '50000.0000',
              lineTotal: `${String(50000 * qty)}.0000`,
              sellable: true,
              availability: 'IN_STOCK',
            },
          ],
    subtotal: `${String(50000 * qty)}.0000`,
    hasUnsellable: false,
    expiresAt: null,
  });
  const checkoutApi = (extra = {}) =>
    fakeApi({
      'cart.get': (_h, input) =>
        input.cartToken === CART_TOKEN
          ? { ok: true, data: cartView() }
          : { ok: true, data: cartView(0) },
      'cart.setLine': (_h, input) => ({
        ok: true,
        data: { cartToken: CART_TOKEN, cart: cartView(input.qty) },
      }),
      'checkout.options': () => ({
        ok: true,
        data: {
          guestCheckoutEnabled: true,
          captchaMode: 'OFF',
          transferReady: true,
          shippingMethods: [
            {
              id: PICKUP,
              code: 'AMBIL',
              name: 'Ambil di toko',
              methodType: 'PICKUP',
              fee: '0.0000',
              pickupNote: 'Jl. Contoh 1',
              requiresAddress: false,
            },
          ],
          maxQtyPerSku: 10,
          paymentDeadlineHours: 24,
          cart: cartView(),
        },
      }),
      ...extra,
    });
  const form = (fields) => new URLSearchParams(fields).toString();
  const post = (h, url, fields, headers = {}) =>
    h(
      new Request(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          origin: 'https://a.test',
          ...headers,
        },
        body: form(fields),
      }),
    );

  it('SSR-10: keranjang, cookie, X-Forwarded-For, tanpa cache', async () => {
    const { h, api, cache } = handlerWith({ api: checkoutApi() });
    const added = await post(
      h,
      'http://a.test/keranjang',
      { intent: 'add', skuId: SKU, qty: '2' },
      { 'x-forwarded-for': '203.0.113.9', 'x-solva-client-addr': '10.0.0.2' },
    );
    assert.equal(added.status, 303);
    assert.equal(added.headers.get('location'), '/keranjang');
    const cookie = added.headers.get('set-cookie');
    assert.match(cookie, new RegExp(`^solva_cart=${CART_TOKEN};`));
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /SameSite=Lax/);
    assert.match(cookie, /Secure/);
    const setLine = api.calls.find((c) => c.procedure === 'cart.setLine');
    assert.deepEqual(setLine.input, { skuId: SKU, qty: 2 });
    assert.equal(setLine.options.forwardedFor, '203.0.113.9, 10.0.0.2');
    assert.equal(added.headers.get('cache-control'), 'no-store');

    const page = await get(h, 'http://a.test/keranjang', {
      headers: { cookie: `solva_cart=${CART_TOKEN}` },
    });
    assert.equal(page.status, 200);
    assert.equal(page.headers.get('cache-control'), 'no-store');
    assert.equal(page.headers.get('x-cache'), 'BYPASS');
    const html = await page.text();
    assert.match(html, /Kopi Gayo/);
    assert.match(html, /Lanjut ke checkout/);
    assert.ok(![...cache.map.keys()].some((k) => k.includes('keranjang')), 'tidak di-cache');
    // Rute tidak peka huruf besar / percent-encoding: tetap tidak masuk cache bersama.
    for (const variant of ['/Keranjang', '/KERANJANG', '/%6Beranjang']) {
      const r = await get(h, `http://a.test${variant}`, {
        headers: { cookie: `solva_cart=${CART_TOKEN}` },
      });
      assert.equal(r.headers.get('cache-control'), 'no-store', variant);
    }
    assert.ok(
      ![...cache.map.keys()].some((k) => /keranjang|%6b/i.test(k)),
      'varian path tidak di-cache',
    );

    const evil = await post(
      h,
      'http://a.test/keranjang',
      { intent: 'add', skuId: SKU, qty: '1' },
      { origin: 'https://evil.test' },
    );
    assert.equal(evil.status, 403);
    // Halaman produk (di-cache) memuat form tambah ke keranjang tanpa data per pengunjung.
    const product = await (await get(h, 'http://a.test/produk/kopi-gayo')).text();
    assert.match(product, /action="\/keranjang"/);
  });

  it('SSR-11: checkout, PRICE_CHANGED, sukses → /pesanan', async () => {
    let attempt = 0;
    const { h, api } = handlerWith({
      api: checkoutApi({
        'order.checkout': () => {
          attempt += 1;
          if (attempt === 1) {
            return {
              ok: false,
              status: 409,
              code: 'PRICE_CHANGED',
              details: {
                lines: [{ skuId: SKU, unitPrice: '50000.0000', qty: 2 }],
                subtotal: '100000.0000',
                shipping: '0.0000',
                tax: '11000.0000',
                total: '111000.0000',
                pricesIncludeTax: false,
              },
            };
          }
          return {
            ok: true,
            data: { orderId: 'o1', orderNumber: 'SO-2026-000001', orderToken: ORDER_TOKEN },
          };
        },
      }),
    });
    const noCart = await get(h, 'http://a.test/checkout');
    assert.equal(noCart.status, 303);
    assert.equal(noCart.headers.get('location'), '/keranjang');

    const cookie = `solva_cart=${CART_TOKEN}`;
    const page = await get(h, 'http://a.test/checkout', { headers: { cookie } });
    assert.equal(page.status, 200);
    assert.equal(page.headers.get('cache-control'), 'no-store');
    const html = await page.text();
    const key = /name="idempotencyKey" value="([0-9a-f-]{36})"/.exec(html)?.[1];
    assert.ok(key, 'idempotencyKey ada di form');
    const expected = /name="expected" value="([^"]+)"/.exec(html)?.[1].replace(/&quot;/g, '"');
    assert.ok(expected);
    const fields = {
      idempotencyKey: key,
      expected,
      'customer.email': 'rina@contoh.test',
      'customer.fullName': 'Rina Anggraini',
      'customer.phone': '081234567890',
      shippingMethodId: PICKUP,
    };
    const first = await post(h, 'http://a.test/checkout', fields, { cookie });
    assert.equal(first.status, 409);
    const firstHtml = await first.text();
    assert.match(firstHtml, /Harga atau ongkir berubah/);
    assert.match(firstHtml, /Konfirmasi total/);
    assert.match(firstHtml, /111\.000/);
    assert.match(firstHtml, new RegExp(`value="${key}"`), 'key sama dipakai ulang');
    const call1 = api.calls.find((c) => c.procedure === 'order.checkout');
    assert.deepEqual(call1.input.expected, {
      lines: [{ skuId: SKU, unitPrice: '50000.0000' }],
      shippingAmount: '0.0000',
      total: '100000.0000',
    });
    assert.equal(call1.input.address, null);
    assert.equal(call1.input.captchaToken, null);
    assert.match(call1.input.deviceId, /^[0-9a-f-]{36}$/);

    const expected2 = /name="expected" value="([^"]+)"/
      .exec(firstHtml)?.[1]
      .replace(/&quot;/g, '"');
    const second = await post(
      h,
      'http://a.test/checkout',
      { ...fields, expected: expected2 },
      { cookie: `${cookie}; solva_device=${call1.input.deviceId}` },
    );
    assert.equal(second.status, 303);
    assert.equal(second.headers.get('location'), '/pesanan');
    const cookies = second.headers.getSetCookie();
    // Path=/ (bukan /pesanan): navigasi klien mengambil /pesanan.data (RFC 6265 path-match).
    assert.ok(
      cookies.some((c) => c.startsWith(`solva_order=${ORDER_TOKEN};`) && /Path=\/;/.test(c)),
    );
    assert.ok(cookies.some((c) => c.startsWith('solva_cart=;') && /Max-Age=0/.test(c)));
    assert.ok(!cookies.some((c) => c.startsWith('solva_device=')), 'perangkat lama dipakai');
    const call2 = api.calls.filter((c) => c.procedure === 'order.checkout')[1];
    assert.equal(call2.input.expected.total, '111000.0000');
    assert.equal(call2.input.idempotencyKey, key);
    assert.equal(call2.input.deviceId, call1.input.deviceId);
    assert.ok(!(second.headers.get('location') ?? '').includes(ORDER_TOKEN), 'token tidak di URL');
  });

  it('SSR-15: captcha Turnstile di checkout', async () => {
    const baseOptions = (await checkoutApi().call('a.test', 'checkout.options', {})).data;
    let reply = {
      ok: false,
      status: 422,
      code: 'VALIDATION_FAILED',
      details: { fieldErrors: { captchaToken: ['Verifikasi captcha gagal; ulangi'] } },
    };
    const { h, api } = handlerWith({
      api: checkoutApi({
        'checkout.options': () => ({
          ok: true,
          data: { ...baseOptions, captchaMode: 'ADAPTIVE', captchaSiteKey: 'site-key-publik' },
        }),
        'order.checkout': () => reply,
      }),
    });
    const cookie = `solva_cart=${CART_TOKEN}`;
    const html = await (await get(h, 'http://a.test/checkout', { headers: { cookie } })).text();
    assert.match(html, /<legend>Verifikasi<\/legend>/);
    assert.match(html, /Aktifkan JavaScript untuk melanjutkan checkout/);
    const key = /name="idempotencyKey" value="([0-9a-f-]{36})"/.exec(html)?.[1];
    const expected = /name="expected" value="([^"]+)"/.exec(html)?.[1].replace(/&quot;/g, '"');
    const fields = {
      idempotencyKey: key,
      expected,
      'customer.email': 'rina@contoh.test',
      'customer.fullName': 'Rina Anggraini',
      'customer.phone': '081234567890',
      shippingMethodId: PICKUP,
      captchaToken: 'token-rahasia-sekali-pakai',
    };
    const bad = await post(h, 'http://a.test/checkout', fields, { cookie });
    assert.equal(bad.status, 422);
    const badHtml = await bad.text();
    assert.match(badHtml, /Verifikasi captcha gagal; ulangi/);
    assert.doesNotMatch(badHtml, /token-rahasia-sekali-pakai/, 'token tidak dipantulkan');
    const call = api.calls.find((c) => c.procedure === 'order.checkout');
    assert.equal(call.input.captchaToken, 'token-rahasia-sekali-pakai');
    // Tanpa token (widget gagal dimuat) → null, server yang memutuskan.
    reply = { ok: true, data: { orderId: 'o1', orderNumber: 'SO-1', orderToken: ORDER_TOKEN } };
    const noToken = { ...fields };
    delete noToken.captchaToken;
    const ok = await post(h, 'http://a.test/checkout', noToken, { cookie });
    assert.equal(ok.status, 303);
    assert.equal(
      api.calls.filter((c) => c.procedure === 'order.checkout')[1].input.captchaToken,
      null,
    );
  });

  it('SSR-12: /pesanan dari cookie, 404 tanpa token', async () => {
    const { h } = handlerWith({
      api: fakeApi({
        'order.view': (_h, input) =>
          input.orderToken === ORDER_TOKEN
            ? {
                ok: true,
                data: {
                  orderNumber: 'SO-2026-000001',
                  status: 'PLACED',
                  placedAt: '2026-12-23T03:00:00.000Z',
                  paymentDeadlineAt: '2026-12-24T03:00:00.000Z',
                  customer: {
                    email: 'ri***@contoh.test',
                    phone: '+62***7890',
                    fullName: 'Rina A.',
                  },
                  shipping: {
                    name: 'Ambil di toko',
                    methodType: 'PICKUP',
                    fee: '0.0000',
                    pickupNote: 'Jl. Contoh 1',
                    city: null,
                    province: null,
                  },
                  lines: [
                    {
                      productName: 'Kopi Gayo',
                      skuName: '250 g',
                      qty: 2,
                      unitPrice: '50000.0000',
                      lineTotal: '100000.0000',
                    },
                  ],
                  totals: {
                    subtotal: '100000.0000',
                    shipping: '0.0000',
                    tax: '0.0000',
                    total: '100000.0000',
                    pricesIncludeTax: true,
                  },
                  payment: {
                    status: 'PENDING',
                    amountDue: '100000.0000',
                    deadlineAt: '2026-12-24T03:00:00.000Z',
                    reference: 'SO-2026-000001',
                    accounts: [
                      {
                        bankName: 'Bank Contoh',
                        accountNumber: '1234567890',
                        accountHolder: 'PT Contoh',
                      },
                    ],
                  },
                },
              }
            : { ok: false, status: 404, code: 'NOT_FOUND' },
      }),
    });
    assert.equal((await get(h, 'http://a.test/pesanan')).status, 404);
    assert.equal(
      (
        await get(h, 'http://a.test/pesanan', {
          headers: { cookie: `solva_order=${'x'.repeat(43)}` },
        })
      ).status,
      404,
    );
    const ok = await get(h, 'http://a.test/pesanan', {
      headers: { cookie: `solva_order=${ORDER_TOKEN}` },
    });
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get('cache-control'), 'no-store');
    const html = await ok.text();
    assert.match(html, /SO-2026-000001/);
    assert.match(html, /Menunggu pembayaran/);
    assert.match(html, /1234567890/);
    assert.match(html, /ri\*\*\*@contoh\.test/);
    assert.match(html, /24 Des 2026/);
  });

  it('SSR-13: skema http, Origin null, alamat FLAT_RATE, alur .data, cart.get gagal', async () => {
    const FLAT = '0192f0a0-0000-7000-8000-0000000000d2';
    const api = checkoutApi({
      'checkout.options': () => ({
        ok: true,
        data: {
          guestCheckoutEnabled: true,
          captchaMode: 'OFF',
          transferReady: true,
          shippingMethods: [
            {
              id: FLAT,
              code: 'KURIR',
              name: 'Kurir',
              methodType: 'FLAT_RATE',
              fee: '15000.0000',
              pickupNote: null,
              requiresAddress: true,
            },
          ],
          maxQtyPerSku: 10,
          paymentDeadlineHours: 24,
          cart: cartView(),
        },
      }),
      'order.checkout': () => ({
        ok: true,
        data: { orderId: 'o1', orderNumber: 'SO-2026-000002', orderToken: ORDER_TOKEN },
      }),
    });
    // Dev compose: http di :8081. Origin http cocok, cookie tanpa Secure.
    const http = createStorefrontHandler({
      build,
      api,
      cache: fakeCache(),
      assetsDir: join(root, 'build', 'client'),
      cdnBaseUrl: 'https://cdn.test',
      production: false,
      scheme: 'http',
      log: () => {},
    });
    const added = await post(
      http,
      'http://a.test:8081/keranjang',
      { intent: 'add', skuId: SKU, qty: '1' },
      { origin: 'http://a.test:8081' },
    );
    assert.equal(added.status, 303);
    assert.doesNotMatch(added.headers.get('set-cookie'), /Secure/);
    const wrongScheme = await post(
      http,
      'http://a.test:8081/keranjang',
      { intent: 'add', skuId: SKU, qty: '1' },
      { origin: 'https://a.test:8081' },
    );
    assert.equal(wrongScheme.status, 403);

    const { h } = handlerWith({ api });
    const nullOrigin = await post(
      h,
      'http://a.test/keranjang',
      { intent: 'add', skuId: SKU, qty: '1' },
      { origin: 'null' },
    );
    assert.equal(nullOrigin.status, 403);

    // Alur dengan JS (.data): redirect ke /pesanan, cookie order Path=/ terkirim ke /pesanan.data.
    const cookie = `solva_cart=${CART_TOKEN}`;
    const html = await (await get(h, 'http://a.test/checkout', { headers: { cookie } })).text();
    const key = /name="idempotencyKey" value="([0-9a-f-]{36})"/.exec(html)?.[1];
    const expected = /name="expected" value="([^"]+)"/.exec(html)?.[1].replace(/&quot;/g, '"');
    const res = await post(
      h,
      'http://a.test/checkout.data',
      {
        idempotencyKey: key,
        expected,
        'customer.email': 'rina@contoh.test',
        'customer.fullName': 'Rina Anggraini',
        'customer.phone': '081234567890',
        shippingMethodId: FLAT,
        requiresAddress: FLAT,
        'address.recipientName': 'Rina',
        'address.phone': '081234567890',
        'address.line1': 'Jl. Contoh 1',
        'address.line2': '',
        'address.district': 'Kec. Contoh',
        'address.city': 'Kota Contoh',
        'address.province': 'Jawa Barat',
        'address.postalCode': '40111',
        'address.note': '',
      },
      { cookie },
    );
    assert.match(await res.text(), /\/pesanan/);
    assert.ok(res.headers.getSetCookie().some((c) => /^solva_order=.*Path=\/;/.test(c)));
    const call = api.calls.find((c) => c.procedure === 'order.checkout');
    assert.deepEqual(call.input.address, {
      recipientName: 'Rina',
      phone: '081234567890',
      line1: 'Jl. Contoh 1',
      line2: null,
      district: 'Kec. Contoh',
      city: 'Kota Contoh',
      province: 'Jawa Barat',
      postalCode: '40111',
      note: null,
    });
    assert.deepEqual(call.input.expected, {
      lines: [{ skuId: SKU, unitPrice: '50000.0000' }],
      shippingAmount: '15000.0000',
      total: '115000.0000',
    });

    // cart.get gagal saat menambah → error, setLine tidak dipanggil (jumlah tidak turun).
    const failing = handlerWith({
      api: checkoutApi({ 'cart.get': () => ({ ok: false, status: 500, code: 'INTERNAL_ERROR' }) }),
    });
    const r = await post(
      failing.h,
      'http://a.test/keranjang',
      { intent: 'add', skuId: SKU, qty: '1' },
      {
        cookie,
      },
    );
    assert.equal(r.status, 502);
    assert.ok(!failing.api.calls.some((c) => c.procedure === 'cart.setLine'));
  });

  it('SSR-18: pengiriman dan status lanjutan di /pesanan (kontrak R1a 11 §8.8)', async () => {
    const ship = (over) => ({
      courier: 'JNE',
      trackingNumber: 'JNE0001',
      status: 'BOOKED',
      bookedAt: '2026-12-24T03:00:00.000Z',
      deliveredOn: null,
      deliveryBasis: null,
      ...over,
    });
    const base = {
      orderNumber: 'SO-2026-000011',
      status: 'FULFILLED',
      placedAt: '2026-12-23T03:00:00.000Z',
      paymentDeadlineAt: '2026-12-24T03:00:00.000Z',
      customer: { email: 'ri***@contoh.test', phone: '+62***7890', fullName: 'Rina A.' },
      shipping: {
        name: 'Kurir',
        methodType: 'FLAT_RATE',
        fee: '15000.0000',
        pickupNote: null,
        city: 'Bandung',
        province: 'Jawa Barat',
      },
      lines: [],
      totals: {
        subtotal: '50000.0000',
        shipping: '15000.0000',
        tax: '0.0000',
        total: '65000.0000',
        pricesIncludeTax: true,
      },
      payment: null,
      canCancel: false,
    };
    const page = async (over) => {
      const { h } = handlerWith({
        api: fakeApi({ 'order.view': () => ({ ok: true, data: { ...base, ...over } }) }),
      });
      const res = await get(h, 'http://a.test/pesanan', {
        headers: { cookie: `solva_order=${ORDER_TOKEN}` },
      });
      return (await res.text()).replaceAll('<!-- -->', '');
    };
    const html = await page({
      shipments: [
        ship({}),
        ship({
          trackingNumber: 'A1B',
          status: 'DELIVERED',
          deliveredOn: '2026-12-25',
          deliveryBasis: 'ACTUAL',
        }),
        ship({
          trackingNumber: 'A2B',
          status: 'DELIVERED',
          deliveredOn: '2026-12-25',
          deliveryBasis: 'ASSUMED',
        }),
        ship({ trackingNumber: 'A3B', status: 'FAILED' }),
        ship({ courier: 'Diantar toko', trackingNumber: null, status: 'RETURN_TO_SENDER' }),
      ],
    });
    assert.match(html, /Status: <strong>Dikirim<\/strong>/);
    for (const li of [
      'JNE — resi <strong>JNE0001</strong> — Dalam pengiriman',
      'JNE — resi <strong>A1B</strong> — Sudah sampai 25 Des 2026',
      'JNE — resi <strong>A2B</strong> — Diperkirakan sudah sampai',
      'JNE — resi <strong>A3B</strong> — Pengiriman gagal',
      'Diantar toko — Kembali ke penjual',
    ]) {
      assert.ok(html.includes(`<li>${li}</li>`), li);
    }
    assert.match(await page({ status: 'COMPLETED' }), /Status: <strong>Selesai<\/strong>/);
    const pickup = await page({
      status: 'FULFILLED',
      shipping: { ...base.shipping, methodType: 'PICKUP' },
      shipments: [],
    });
    assert.match(pickup, /Status: <strong>Sudah diambil<\/strong>/);
    assert.equal(pickup.includes('<h2>Pengiriman</h2>'), false);
  });

  it('SSR-16: batal pesanan, status kedaluwarsa, pengembalian dana di /pesanan', async () => {
    const base = {
      orderNumber: 'SO-2026-000010',
      status: 'PLACED',
      placedAt: '2026-12-23T03:00:00.000Z',
      paymentDeadlineAt: '2026-12-24T03:00:00.000Z',
      customer: { email: 'ri***@contoh.test', phone: '+62***7890', fullName: 'Rina A.' },
      shipping: {
        name: 'Ambil',
        methodType: 'PICKUP',
        fee: '0.0000',
        pickupNote: null,
        city: null,
        province: null,
      },
      lines: [],
      totals: {
        subtotal: '50000.0000',
        shipping: '0.0000',
        tax: '0.0000',
        total: '50000.0000',
        pricesIncludeTax: true,
      },
      payment: {
        status: 'PENDING',
        amountDue: '50000.0000',
        deadlineAt: '2026-12-24T03:00:00.000Z',
        reference: 'SO-2026-000010',
        accounts: [],
        proofs: [],
        canUploadProof: true,
        partiallyReceived: false,
        amountReceived: '0.0000',
        latePaymentOpen: false,
        refunds: [],
      },
      canCancel: true,
    };
    let view = base;
    let cancelReply = { ok: true, data: { orderId: 'o1', orderStatus: 'CANCELLED' } };
    const { h, api } = handlerWith({
      api: fakeApi({
        'order.view': () => ({ ok: true, data: view }),
        'order.cancel': () => cancelReply,
      }),
    });
    const cookie = `solva_order=${ORDER_TOKEN}`;
    const page = await (await get(h, 'http://a.test/pesanan', { headers: { cookie } })).text();
    assert.match(page, /Batalkan pesanan/);
    assert.match(page, /name="intent" value="cancel"/);

    const noConfirm = await post(h, 'http://a.test/pesanan', { intent: 'cancel' }, { cookie });
    assert.equal(noConfirm.status, 422);
    assert.match(await noConfirm.text(), /Centang konfirmasi/);
    assert.equal(api.calls.filter((c) => c.procedure === 'order.cancel').length, 0);

    const ok = await post(
      h,
      'http://a.test/pesanan',
      { intent: 'cancel', confirm: 'yes' },
      { cookie, 'x-forwarded-for': '203.0.113.9', 'x-solva-client-addr': '10.0.0.2' },
    );
    assert.equal(ok.status, 303);
    const call = api.calls.find((c) => c.procedure === 'order.cancel');
    assert.equal(call.input.orderToken, ORDER_TOKEN);
    assert.equal(call.options.forwardedFor, '203.0.113.9, 10.0.0.2');

    // Body multipart tanpa intent (unggahan) tidak memanggil order.cancel.
    const before = api.calls.filter((c) => c.procedure === 'order.cancel').length;
    const fd = new FormData();
    fd.set('confirm', 'yes');
    const mp = new Request('http://a.test/pesanan', { method: 'POST', body: fd });
    const noIntent = await h(
      new Request(mp, {
        headers: { ...Object.fromEntries(mp.headers), origin: 'https://a.test', cookie },
      }),
    );
    assert.equal(noIntent.status, 422);
    assert.equal(api.calls.filter((c) => c.procedure === 'order.cancel').length, before);

    cancelReply = { ok: false, status: 429, code: 'RATE_LIMITED', details: {} };
    const limited = await post(
      h,
      'http://a.test/pesanan',
      { intent: 'cancel', confirm: 'yes' },
      { cookie },
    );
    assert.equal(limited.status, 429);
    const limitedHtml = await limited.text();
    assert.match(limitedHtml, /Terlalu banyak percobaan/);
    assert.match(limitedHtml, /id="cancel-error"/, 'pesan di form batal, bukan form unggah');

    cancelReply = {
      ok: false,
      status: 422,
      code: 'INVALID_STATE_TRANSITION',
      details: { reason: 'ORDER_NOT_CANCELLABLE' },
    };
    const late = await post(
      h,
      'http://a.test/pesanan',
      { intent: 'cancel', confirm: 'yes' },
      { cookie },
    );
    assert.equal(late.status, 422);
    assert.match(await late.text(), /tidak dapat dibatalkan lagi/);

    // Kedaluwarsa + jendela late payment + refund; tombol batal tidak tampil.
    view = {
      ...base,
      status: 'EXPIRED',
      canCancel: false,
      payment: {
        ...base.payment,
        status: 'EXPIRED',
        latePaymentOpen: true,
        refunds: [
          {
            amount: '10000.0000',
            reason: 'LATE_PAYMENT_OUT_OF_WINDOW',
            status: 'PROCESSING',
            transferredOn: null,
          },
          {
            amount: '5000.0000',
            reason: 'OVERPAYMENT',
            status: 'PAID',
            transferredOn: '2026-12-25',
          },
        ],
        partiallyReceived: true,
        amountReceived: '10000.0000',
        canUploadProof: false,
      },
    };
    const exp = await (await get(h, 'http://a.test/pesanan', { headers: { cookie } })).text();
    assert.match(exp, /Batas waktu pembayaran sudah lewat/);
    assert.match(exp, /unggah bukti di bawah/);
    assert.match(exp, /Pengembalian dana/);
    assert.match(exp, /pembayaran lewat batas waktu/);
    assert.match(exp, /pembayaran lewat batas waktu[^]*?Sedang diproses/);
    assert.match(exp, /kelebihan bayar[^]*?Sudah ditransfer 25 Des 2026/);
    assert.doesNotMatch(exp, /Transfer sisanya/);
    assert.doesNotMatch(exp, /name="intent" value="cancel"/);
  });

  it('SSR-17: tautan email /pesanan/akses → cookie + 303, tidak sah → 404', async () => {
    let reply = { ok: true, data: { valid: true } };
    const { h, api } = handlerWith({
      api: fakeApi({ 'order.redeemLink': () => reply }),
    });
    const ok = await get(h, `http://a.test/pesanan/akses/${ORDER_TOKEN}`, {
      headers: { 'x-forwarded-for': '203.0.113.9', 'x-solva-client-addr': '10.0.0.2' },
    });
    assert.equal(ok.status, 303);
    assert.equal(ok.headers.get('location'), '/pesanan');
    assert.equal(ok.headers.get('cache-control'), 'no-store');
    assert.equal(ok.headers.get('referrer-policy'), 'no-referrer');
    const cookie = ok.headers.get('set-cookie');
    assert.match(cookie, new RegExp(`solva_order=${ORDER_TOKEN}`));
    assert.match(cookie, /Path=\//);
    assert.match(cookie, /HttpOnly/);
    const call = api.calls.find((c) => c.procedure === 'order.redeemLink');
    assert.equal(call.input.orderToken, ORDER_TOKEN);
    assert.equal(call.options.forwardedFor, '203.0.113.9, 10.0.0.2');

    reply = { ok: true, data: { valid: false } };
    const bad = await get(h, `http://a.test/pesanan/akses/${ORDER_TOKEN}`);
    assert.equal(bad.status, 404);
    assert.equal(bad.headers.get('cache-control'), 'no-store');
    assert.equal(bad.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(bad.headers.get('set-cookie'), null);
    const before = api.calls.filter((c) => c.procedure === 'order.redeemLink').length;
    const malformed = await get(h, 'http://a.test/pesanan/akses/pendek');
    assert.equal(malformed.status, 404);
    assert.equal(api.calls.filter((c) => c.procedure === 'order.redeemLink').length, before);

    reply = { ok: false, status: 429, code: 'RATE_LIMITED' };
    assert.equal((await get(h, `http://a.test/pesanan/akses/${ORDER_TOKEN}`)).status, 429);
    reply = { ok: false, status: 503, code: 'TENANT_SUSPENDED' };
    assert.equal((await get(h, `http://a.test/pesanan/akses/${ORDER_TOKEN}`)).status, 503);
    reply = { ok: false, status: 500, code: 'INTERNAL_ERROR' };
    assert.equal((await get(h, `http://a.test/pesanan/akses/${ORDER_TOKEN}`)).status, 502);

    // Bentuk non-kanonik dan metode lain: 404 seragam, tanpa API, tanpa token di body.
    const count = () => api.calls.filter((c) => c.procedure === 'order.redeemLink').length;
    const n = count();
    for (const path of [
      `/pesanan/%61kses/${ORDER_TOKEN}`,
      `/pesanan/akses/${ORDER_TOKEN.slice(0, 10)}%41${ORDER_TOKEN.slice(13)}`,
    ]) {
      const r = await get(h, `http://a.test${path}`);
      assert.equal(r.status, 404, path);
      assert.equal(r.headers.get('referrer-policy'), 'no-referrer', path);
      assert.ok(!(await r.text()).includes(ORDER_TOKEN.slice(0, 20)), path);
    }
    const p = await post(h, `http://a.test/pesanan/akses/${ORDER_TOKEN}`, {}, {});
    assert.equal(p.status, 404);
    assert.ok(!(await p.text()).includes(ORDER_TOKEN));
    assert.equal(count(), n);
  });

  it('SSR-17b: cookie tautan Secure; 301 alias tanpa cache + no-referrer', async () => {
    const { h, api } = handlerWith({
      api: fakeApi({ 'order.redeemLink': () => ({ ok: true, data: { valid: true } }) }),
    });
    const ok = await get(h, `https://a.test/pesanan/akses/${ORDER_TOKEN}`);
    assert.equal(ok.status, 303);
    const cookie = ok.headers.get('set-cookie');
    assert.match(cookie, /Secure/);
    assert.match(cookie, /SameSite=Lax/);
    assert.match(cookie, /Max-Age=2592000/);
    const alias = await get(h, `https://alias.test/pesanan/akses/${ORDER_TOKEN}`);
    assert.equal(alias.status, 301);
    assert.equal(alias.headers.get('cache-control'), 'no-store');
    assert.equal(alias.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(alias.headers.get('location'), `https://a.test/pesanan/akses/${ORDER_TOKEN}`);
    assert.equal(
      api.calls.filter((c) => c.procedure === 'order.redeemLink' && c.host === 'alias.test').length,
      0,
    );
  });

  it('SSR-14: unggah bukti dari /pesanan', async () => {
    const viewData = (over = {}) => ({
      orderNumber: 'SO-2026-000009',
      status: 'PLACED',
      placedAt: '2026-12-23T03:00:00.000Z',
      paymentDeadlineAt: '2026-12-24T03:00:00.000Z',
      customer: { email: 'ri***@contoh.test', phone: '+62***7890', fullName: 'Rina A.' },
      shipping: {
        name: 'Ambil',
        methodType: 'PICKUP',
        fee: '0.0000',
        pickupNote: null,
        city: null,
        province: null,
      },
      lines: [],
      totals: {
        subtotal: '50000.0000',
        shipping: '0.0000',
        tax: '0.0000',
        total: '50000.0000',
        pricesIncludeTax: true,
      },
      payment: {
        status: 'PENDING',
        amountDue: '50000.0000',
        deadlineAt: '2026-12-24T03:00:00.000Z',
        reference: 'SO-2026-000009',
        accounts: [],
        proofs: [
          {
            status: 'REJECTED',
            uploadedAt: '2026-12-23T04:00:00.000Z',
            rejectReason: 'Foto buram',
          },
        ],
        canUploadProof: true,
        partiallyReceived: false,
        amountReceived: '0.0000',
        ...over,
      },
    });
    let uploadResult = { ok: true, data: { proofId: 'p1', paymentStatus: 'UNDER_REVIEW' } };
    const { h, api } = handlerWith({
      api: fakeApi({
        'order.view': () => ({ ok: true, data: viewData() }),
        uploadProof: () => uploadResult,
      }),
    });
    const cookie = `solva_order=${ORDER_TOKEN}`;
    const page = await (await get(h, 'http://a.test/pesanan', { headers: { cookie } })).text();
    assert.match(page, /encType="multipart\/form-data"/);
    assert.match(page, /Foto buram/);
    const key = /name="idempotencyKey" value="([0-9a-f-]{36})"/.exec(page)?.[1];
    assert.ok(key);

    const send = (bytes, headers = {}) => {
      const fd = new FormData();
      fd.set('idempotencyKey', key);
      fd.set('proof', new Blob([bytes], { type: 'image/jpeg' }), 'bukti.jpg');
      const req = new Request('http://a.test/pesanan', { method: 'POST', body: fd });
      return h(
        new Request(req, {
          headers: {
            ...Object.fromEntries(req.headers),
            origin: 'https://a.test',
            cookie,
            'content-length': String(bytes.length + 400),
            'x-forwarded-for': '203.0.113.7',
            'x-solva-client-addr': '10.0.0.2',
            ...headers,
          },
        }),
      );
    };
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
    const ok = await send(jpeg);
    assert.equal(ok.status, 303);
    assert.equal(ok.headers.get('location'), '/pesanan');
    const up = api.calls.find((c) => c.procedure === 'uploadProof');
    assert.equal(up.input.orderToken, ORDER_TOKEN);
    assert.equal(up.input.idempotencyKey, key);
    assert.deepEqual([...up.input.bytes], [...jpeg]);
    assert.equal(up.options.forwardedFor, '203.0.113.7, 10.0.0.2');

    uploadResult = {
      ok: false,
      status: 422,
      code: 'VALIDATION_FAILED',
      details: { reason: 'FILE_TYPE' },
    };
    const bad = await send(jpeg);
    assert.equal(bad.status, 422);
    assert.match(await bad.text(), /JPG, PNG, atau PDF/);

    const before = api.calls.filter((c) => c.procedure === 'uploadProof').length;
    const big = await send(jpeg, { 'content-length': String(6 * 1024 * 1024) });
    assert.equal(big.status, 413);
    assert.equal(
      api.calls.filter((c) => c.procedure === 'uploadProof').length,
      before,
      'API tidak dipanggil untuk body terlalu besar',
    );
    // File sedikit di atas 5 MiB (body nyata, tanpa Content-Length) → 413 tanpa API.
    const overFile = Buffer.alloc(5 * 1024 * 1024 + 10, 1);
    const over = await send(overFile, { 'content-length': '' });
    assert.equal(over.status, 413);
    assert.equal(api.calls.filter((c) => c.procedure === 'uploadProof').length, before);
    // Tanpa Content-Length, file kecil tetap diterima.
    uploadResult = { ok: true, data: { proofId: 'p2', paymentStatus: 'UNDER_REVIEW' } };
    const chunked = await send(jpeg, { 'content-length': '' });
    assert.equal(chunked.status, 303);
    // RATE_LIMITED dipetakan ke pesan sendiri.
    uploadResult = { ok: false, status: 429, code: 'RATE_LIMITED', details: {} };
    const limited = await send(jpeg);
    assert.equal(limited.status, 429);
    assert.match(await limited.text(), /Terlalu banyak percobaan/);
    // Tanpa cookie token → 404.
    const noCookie = await send(jpeg, { cookie: '' });
    assert.equal(noCookie.status, 404);
  });

  const SESSION = 's'.repeat(43);
  const ACCESS = 'a'.repeat(43);
  const CUST = `__Host-solva_cust=${SESSION}`;
  const signedIn = { ok: true, data: { sessionToken: SESSION, cartDropped: 0 } };
  const accountApi = (overrides = {}) =>
    fakeApi({
      'account.login': () => signedIn,
      'account.setPassword': () => signedIn,
      'account.logout': () => ({ ok: true, data: { loggedOut: true } }),
      'account.requestAccess': () => ({ ok: true, data: { sent: true } }),
      'account.accessInfo': () => ({
        ok: true,
        data: { requestId: 'r1', email: 'ani@contoh.test', purpose: 'ACTIVATE' },
      }),
      'account.me': () => ({
        ok: true,
        data: { email: 'ani@contoh.test', fullName: 'Ani Lestari', phone: '+6281234567890' },
      }),
      'account.updateProfile': () => ({ ok: true, data: {} }),
      'account.address.list': () => ({ ok: true, data: [] }),
      'account.address.save': () => ({ ok: true, data: [] }),
      'cart.get': () => ({ ok: true, data: cartView() }),
      'cart.setLine': () => ({ ok: true, data: { cartToken: null, cart: cartView() } }),
      ...overrides,
    });
  const cookiesOf = (res) => res.headers.getSetCookie();
  const callsTo = (api, procedure) => api.calls.filter((c) => c.procedure === procedure);

  it('SSR-18a: halaman akun privat; HTML publik sama dengan atau tanpa sesi', async () => {
    const { h, api } = handlerWith({ api: accountApi() });
    const anonymous = await get(h, 'https://a.test/akun');
    assert.equal(anonymous.status, 303);
    assert.equal(anonymous.headers.get('location'), '/akun/masuk');
    const mine = await get(h, 'https://a.test/akun', { headers: { cookie: CUST } });
    assert.equal(mine.status, 200);
    assert.equal(mine.headers.get('cache-control'), 'no-store');
    const html = await mine.text();
    assert.match(html, /Ani Lestari/);
    assert.match(html, /name="robots" content="noindex"/);
    assert.equal(callsTo(api, 'account.me')[0].options.authorization, `Bearer ${SESSION}`);

    const home = await get(h, 'https://a.test/', { headers: { cookie: CUST } });
    const body = await home.text();
    assert.match(body, /<a href="\/akun">Akun<\/a>/);
    assert.doesNotMatch(body, /Ani Lestari/);
    assert.equal(callsTo(api, 'catalog.home')[0].options.authorization, undefined);
  });

  it('SSR-18b: tautan /akun/akses → cookie terbatas + 303; salah → 404 yang sama', async () => {
    let reply = { ok: true, data: { requestId: 'r1', email: 'a@b.co', purpose: 'ACTIVATE' } };
    const { h, api } = handlerWith({ api: accountApi({ 'account.accessInfo': () => reply }) });
    const ok = await get(h, `https://a.test/akun/akses/${ACCESS}`);
    assert.equal(ok.status, 303);
    assert.equal(ok.headers.get('location'), '/akun/password');
    assert.equal(ok.headers.get('cache-control'), 'no-store');
    assert.equal(ok.headers.get('referrer-policy'), 'no-referrer');
    const [cookie] = cookiesOf(ok);
    assert.match(cookie, new RegExp(`^solva_akses=${ACCESS}; Path=/akun; Max-Age=3600`));
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /Secure/);

    reply = { ok: false, status: 404, code: 'NOT_FOUND' };
    const gone = await get(h, `https://a.test/akun/akses/${ACCESS}`);
    assert.equal(gone.status, 404);
    assert.equal(gone.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(cookiesOf(gone).length, 0);
    assert.match(await gone.text(), /href="\/akun\/lupa-password"/);

    const before = callsTo(api, 'account.accessInfo').length;
    for (const path of [
      '/akun/akses/pendek',
      `/akun/%61kses/${ACCESS}`,
      `/akun/akses/${ACCESS.slice(0, 10)}%41${ACCESS.slice(13)}`,
    ]) {
      const bad = await get(h, `https://a.test${path}`);
      assert.equal(bad.status, 404, path);
      assert.equal(bad.headers.get('referrer-policy'), 'no-referrer', path);
    }
    assert.equal(callsTo(api, 'account.accessInfo').length, before);
    const alias = await get(h, `https://alias.test/akun/akses/${ACCESS}`);
    assert.equal(alias.status, 301);
    assert.equal(alias.headers.get('cache-control'), 'no-store');
    assert.equal(alias.headers.get('referrer-policy'), 'no-referrer');
  });

  it('SSR-18c: aktivasi dari cookie akses memasang sesi dan membuang token', async () => {
    const { h, api } = handlerWith({ api: accountApi() });
    const cookie = `solva_akses=${ACCESS}; solva_cart=${CART_TOKEN}`;
    const page = await get(h, 'https://a.test/akun/password', { headers: { cookie } });
    assert.equal(page.status, 200);
    assert.equal(page.headers.get('cache-control'), 'no-store');
    assert.equal(page.headers.get('referrer-policy'), 'same-origin');
    const html = await page.text();
    assert.match(html, /name="fullName"/);
    assert.match(html, /name="phone"/);
    assert.match(html, /name="requestId" value="r1"/);
    assert.ok(!html.includes(ACCESS), 'token tidak di HTML');

    const done = await post(
      h,
      'https://a.test/akun/password',
      { requestId: 'r1', fullName: 'Ani', phone: '0812345678', password: 'kuda-laut-biru-42' },
      { cookie },
    );
    assert.equal(done.status, 303);
    assert.equal(done.headers.get('location'), '/akun');
    const set = cookiesOf(done);
    assert.ok(set.some((c) => c.startsWith(`${CUST}; Path=/; Max-Age=2592000`)));
    assert.ok(set.every((c) => !/Domain=/i.test(c)));
    assert.ok(set.some((c) => c.startsWith('solva_cart=; ')));
    assert.ok(set.some((c) => c.startsWith('solva_akses=; Path=/akun; Max-Age=0')));
    const [call] = callsTo(api, 'account.setPassword');
    assert.equal(call.input.token, ACCESS);
    assert.equal(call.input.cartToken, CART_TOKEN);
    assert.equal(call.options.authorization, undefined);
    assert.equal((await get(h, 'https://a.test/akun/password')).status, 404);
  });

  it('SSR-18d: masuk — lanjut hanya dari daftar tetap, galat tanpa cookie, captcha', async () => {
    let reply = signedIn;
    const { h, api } = handlerWith({ api: accountApi({ 'account.login': () => reply }) });
    const fields = { email: 'ani@contoh.test', password: 'kuda-laut-biru-42' };
    for (const [next, expected] of [
      ['/keranjang', '/keranjang'],
      ['https://jahat.test', '/akun'],
      ['//jahat.test', '/akun'],
      ['/produk/x', '/akun'],
    ]) {
      const res = await post(
        h,
        `https://a.test/akun/masuk?lanjut=${encodeURIComponent(next)}`,
        fields,
      );
      assert.equal(res.status, 303, next);
      assert.equal(res.headers.get('location'), expected, next);
    }
    assert.equal(callsTo(api, 'account.login')[0].options.authorization, undefined);
    const other = await post(h, 'https://a.test/akun/masuk', fields, {
      origin: 'https://jahat.test',
    });
    assert.equal(other.status, 403);

    reply = { ok: false, status: 401, code: 'UNAUTHORIZED' };
    const wrong = await post(h, 'https://a.test/akun/masuk', fields);
    assert.equal(wrong.status, 401);
    assert.equal(cookiesOf(wrong).length, 0);
    const html = await wrong.text();
    assert.match(html, /Email atau kata sandi salah\./);
    assert.ok(!html.includes(fields.password), 'password tidak dipantulkan');

    reply = {
      ok: false,
      status: 422,
      code: 'VALIDATION_FAILED',
      details: { fieldErrors: { captchaToken: ['x'] }, captchaSiteKey: 'kunci-uji' },
    };
    const captcha = await (await post(h, 'https://a.test/akun/masuk', fields)).text();
    assert.match(captcha, /name="captchaSiteKey" value="kunci-uji"/);
    assert.match(captcha, /<noscript>[^]*Aktifkan JavaScript untuk mengirim formulir ini\./);

    const sent = await post(h, 'https://a.test/akun/daftar', { email: 'x@contoh.test' });
    assert.equal(sent.status, 200);
    assert.match(await sent.text(), /Kami mengirim tautan ke email itu/);
  });

  it('SSR-18e: cart akun memakai sesi; sesi tidak sah menghapus cookie', async () => {
    let cart = { ok: true, data: cartView() };
    const { h, api } = handlerWith({ api: accountApi({ 'cart.get': () => cart }) });
    const cookie = `${CUST}; solva_cart=${CART_TOKEN}`;
    const page = await get(h, 'https://a.test/keranjang', { headers: { cookie } });
    assert.equal(page.status, 200);
    const added = await post(
      h,
      'https://a.test/keranjang',
      { intent: 'add', skuId: SKU, qty: '1' },
      { cookie },
    );
    assert.equal(added.status, 303);
    assert.ok(cookiesOf(added).every((c) => !c.startsWith('solva_cart=')));
    for (const call of [...callsTo(api, 'cart.get'), ...callsTo(api, 'cart.setLine')]) {
      assert.equal(call.options.authorization, `Bearer ${SESSION}`);
      assert.equal(call.input.cartToken, undefined);
    }

    cart = { ok: false, status: 401, code: 'UNAUTHORIZED' };
    const stale = await get(h, 'https://a.test/keranjang', { headers: { cookie } });
    assert.equal(stale.status, 303);
    assert.equal(stale.headers.get('location'), '/akun/masuk?lanjut=%2Fkeranjang');
    assert.ok(cookiesOf(stale).some((c) => c.startsWith('__Host-solva_cust=; ')));
  });

  it('SSR-18f: keluar menutup pesanan di perangkat; profil dan alamat memakai sesi', async () => {
    let logout = { ok: true, data: { loggedOut: true } };
    const { h, api } = handlerWith({ api: accountApi({ 'account.logout': () => logout }) });
    const out = await post(h, 'https://a.test/akun', {}, { cookie: CUST });
    assert.equal(out.status, 303);
    assert.ok(cookiesOf(out).some((c) => c.startsWith('__Host-solva_cust=; ')));
    assert.ok(cookiesOf(out).some((c) => c.startsWith('solva_order=; ')));
    const stale = await post(h, 'https://a.test/akun', {}, { cookie: 'solva_order=x' });
    assert.equal(stale.status, 303);
    assert.ok(cookiesOf(stale).some((c) => c.startsWith('solva_order=; ')));
    assert.equal(callsTo(api, 'account.logout').length, 1);
    logout = { ok: false, status: 500, code: 'INTERNAL_ERROR' };
    const failed = await post(h, 'https://a.test/akun', {}, { cookie: CUST });
    assert.equal(failed.status, 502);
    assert.equal(cookiesOf(failed).length, 0);

    for (const path of ['/akun/profil', '/akun/alamat']) {
      const res = await get(h, `https://a.test${path}`, { headers: { cookie: CUST } });
      assert.equal(res.status, 200, path);
    }
    const saved = await post(
      h,
      'https://a.test/akun/alamat',
      { label: 'Rumah', 'address.city': 'Bandung' },
      { cookie: CUST },
    );
    assert.equal(saved.status, 303);
    const [call] = callsTo(api, 'account.address.save');
    assert.equal(call.input.address.city, 'Bandung');
    assert.equal(call.input.isDefault, false);
    assert.equal(call.options.authorization, `Bearer ${SESSION}`);
  });

  const ME_HASH = createHash('sha256').update('ani@contoh.test').digest('hex').slice(0, 16);
  const accountOrder = {
    orderNumber: 'ORD-2026-000009',
    status: 'PLACED',
    placedAt: '2026-12-30T01:00:00.000Z',
    paymentDeadlineAt: '2026-12-31T01:00:00.000Z',
    customer: { email: 'a***@contoh.test', phone: '*********890', fullName: 'A*** L***' },
    shipping: {
      name: 'Ambil di toko',
      methodType: 'PICKUP',
      fee: '0.0000',
      pickupNote: 'Jl. Contoh 1',
      city: null,
      province: null,
    },
    lines: [],
    totals: {
      subtotal: '50000.0000',
      shipping: '0.0000',
      tax: '0.0000',
      total: '50000.0000',
      pricesIncludeTax: true,
    },
    payment: null,
    canCancel: true,
    trackingConsent: null,
  };
  const orderForm = (extra = {}) => ({
    idempotencyKey: '0192f0a0-0000-7000-8000-000000000001',
    buyer: ME_HASH,
    'customer.fullName': 'Ani Lestari',
    'customer.phone': '081234567890',
    shippingMethodId: PICKUP,
    expected: JSON.stringify({
      lines: [{ skuId: SKU, qty: 2, unitPrice: '50000.0000' }],
      shippingAmount: '0.0000',
      total: '100000.0000',
    }),
    ...extra,
  });
  const orderingApi = (extra = {}) =>
    accountApi({
      'checkout.options': () => checkoutApi().call('a.test', 'checkout.options', {}),
      'order.checkout': () => ({
        ok: true,
        data: {
          orderId: 'o1',
          orderNumber: 'ORD-2026-000009',
          orderToken: '',
          addressSaved: false,
        },
      }),
      'account.order.view': () => ({ ok: true, data: accountOrder }),
      'account.order.list': () => ({
        ok: true,
        data: {
          orders: [
            {
              orderNumber: 'ORD-2026-000009',
              status: 'PLACED',
              methodType: 'PICKUP',
              placedAt: '2026-12-30T01:00:00.000Z',
              total: '50000.0000',
            },
          ],
          page: 1,
          hasNext: true,
        },
      }),
      'account.order.claimable': () => ({
        ok: true,
        data: [
          {
            orderNumber: 'ORD-2026-000001',
            status: 'PLACED',
            methodType: 'PICKUP',
            placedAt: '2026-12-01T01:00:00.000Z',
            total: '25000.0000',
          },
        ],
      }),
      'account.order.claim': () => ({ ok: true, data: { claimed: 1 } }),
      'account.order.cancel': () => ({ ok: true, data: {} }),
      ...extra,
    });

  it('SSR-18g: checkout customer memakai sesi, email akun, dan tanpa cookie order', async () => {
    const { h, api } = handlerWith({ api: orderingApi() });
    const page = await get(h, 'https://a.test/checkout', { headers: { cookie: CUST } });
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /Email: <strong>ani@contoh\.test<\/strong>/);
    assert.match(html, new RegExp(`name="buyer" value="${ME_HASH}"`));
    assert.match(html, /value="Ani Lestari"/);
    const sent = await post(h, 'https://a.test/checkout', orderForm(), { cookie: CUST });
    assert.equal(sent.status, 303);
    assert.equal(sent.headers.get('location'), '/akun/pesanan/ORD-2026-000009');
    assert.ok(cookiesOf(sent).every((c) => !c.startsWith('solva_order=')));
    assert.ok(cookiesOf(sent).some((c) => c.startsWith('solva_addr_full=1')));
    const [call] = callsTo(api, 'order.checkout');
    assert.equal(call.options.authorization, `Bearer ${SESSION}`);
    assert.equal(call.input.cartToken, undefined);
  });

  it('SSR-18h: pembeli berubah sejak form dibuat → tidak ada order [K]', async () => {
    const { h, api } = handlerWith({ api: orderingApi() });
    const cases = [
      [orderForm({ buyer: 'guest' }), { cookie: CUST }],
      [orderForm({ buyer: '0'.repeat(16) }), { cookie: CUST }],
      [orderForm(), { cookie: `solva_cart=${CART_TOKEN}` }],
    ];
    for (const [fields, headers] of cases) {
      const res = await post(h, 'https://a.test/checkout', fields, headers);
      assert.equal(res.status, 303);
      assert.equal(res.headers.get('location'), '/checkout?berubah=1');
    }
    // Penjelasan tampil di form, dan tetap ada bila pembeli beralih ke keranjang.
    const form = await get(h, 'https://a.test/checkout?berubah=1', { headers: { cookie: CUST } });
    assert.match(await form.text(), /Keadaan masuk Anda berubah/);
    const gone = await get(h, 'https://a.test/checkout?berubah=1');
    assert.equal(gone.headers.get('location'), '/keranjang?berubah=1');
    const cart = await get(h, 'https://a.test/keranjang?berubah=1');
    assert.match(await cart.text(), /Keadaan masuk Anda berubah/);
    assert.equal(callsTo(api, 'order.checkout').length, 0);
  });

  it('SSR-18i: daftar, klaim, rincian, dan batal pesanan akun', async () => {
    let view = { ok: true, data: accountOrder };
    const { h, api } = handlerWith({ api: orderingApi({ 'account.order.view': () => view }) });
    const anonymous = await get(h, 'https://a.test/akun/pesanan');
    assert.equal(anonymous.headers.get('location'), '/akun/masuk?lanjut=%2Fakun%2Fpesanan');
    const list = await get(h, 'https://a.test/akun/pesanan', { headers: { cookie: CUST } });
    assert.equal(list.headers.get('cache-control'), 'no-store');
    const html = await list.text();
    assert.match(html, /href="\/akun\/pesanan\/ORD-2026-000009"/);
    assert.match(html, /href="\/akun\/pesanan\?halaman=2"/);
    assert.match(html, /name="orderNumber" value="ORD-2026-000001"/);
    const claimed = await post(
      h,
      'https://a.test/akun/pesanan',
      { orderNumber: 'ORD-2026-000001' },
      { cookie: CUST },
    );
    assert.equal(claimed.status, 303);
    assert.deepEqual(callsTo(api, 'account.order.claim')[0].input, {
      orderNumbers: ['ORD-2026-000001'],
    });

    const url = 'https://a.test/akun/pesanan/ORD-2026-000009';
    const page = await get(h, url, { headers: { cookie: CUST } });
    assert.equal(page.status, 200);
    const body = await page.text();
    assert.match(body, /Batalkan pesanan/);
    assert.doesNotMatch(body, /peramban yang sama/);
    const cancelled = await post(h, url, { intent: 'cancel', confirm: 'yes' }, { cookie: CUST });
    assert.equal(cancelled.status, 303);
    assert.equal(cancelled.headers.get('location'), '/akun/pesanan/ORD-2026-000009');
    const [cancel] = callsTo(api, 'account.order.cancel');
    assert.equal(cancel.options.authorization, `Bearer ${SESSION}`);
    assert.deepEqual(cancel.input, { orderNumber: 'ORD-2026-000009' });

    view = { ok: false, status: 404, code: 'NOT_FOUND' };
    const other = await get(h, url, { headers: { cookie: CUST } });
    assert.equal(other.status, 404);
  });

  it('SSR-18j: sign_up ditandai sekali, hanya sesudah aktivasi yang disetujui', async () => {
    let activated = true;
    const { h } = handlerWith({
      api: accountApi({
        'account.setPassword': () => ({
          ok: true,
          data: { sessionToken: SESSION, cartDropped: 0, activated },
        }),
      }),
    });
    const fields = {
      password: 'rahasia-panjang-sekali',
      passwordConfirm: 'rahasia-panjang-sekali',
      fullName: 'Ani',
      phone: '081234567890',
    };
    const set = async (cookie) =>
      cookiesOf(await post(h, 'https://a.test/akun/password', fields, { cookie })).filter((c) =>
        c.startsWith('solva_event='),
      );
    const access = `solva_akses=${ACCESS}`;
    const now = Math.floor(Date.now() / 1000);
    const consent = `solva_consent=1~0192f0a0-0000-7000-8000-0000000000c1~1.1~10~${now}~-`;

    assert.equal((await set(access)).length, 0);
    const [event] = await set(`${access}; ${consent}`);
    assert.match(event, /^solva_event=u;/);
    activated = false;
    assert.equal((await set(`${access}; ${consent}`)).length, 0);
  });
});
