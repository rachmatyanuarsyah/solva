/**
 * QA SEO (seo.md 15.5, kontrak R1a `17` §7.1, AT-SEO-01): `runSeoQa` yang sama dengan `pnpm seo:qa`,
 * terhadap server storefront sungguhan dengan API tiruan. Prasyarat: `pnpm build`.
 *
 *   SEO-01  Toko lengkap lulus di production (boleh di-index) dan di luar production (noindex).
 *   SEO-02  Setiap pelanggaran tertangkap, termasuk sitemap, slug, stok 0, dan produk dihapus.
 *   SEO-03  Aturan robots.txt per crawler.
 *   SEO-04  Perintahnya: keluar 0, 1, dan 2; sitemap berindeks; --max.
 *   SEO-06  DEPLOYMENT_ENV yang salah atau kosong menolak start.
 *   SEO-05  Satu gambar kandidat LCP per halaman didahulukan; sisanya lazy.
 */
/* global Headers, URL, Request, Response, process */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { isProduction, publicScheme } from '../dist-server/server/env.js';
import { createStorefrontHandler } from '../dist-server/server/server.js';
import { parseHtml, robotsAllows, runSeoQa } from '../scripts/seo-qa.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const ORIGIN = 'https://a.test';
let build;
before(async () => {
  build = await import(join(root, 'build', 'server', 'index.js'));
});

const kopi = {
  id: 'c1',
  name: 'Kopi & Teh',
  slug: 'kopi',
  description: 'Kopi dan teh pilihan dari petani lokal.',
  parentId: 'c0',
  ancestors: [{ id: 'c0', name: 'Minuman', slug: 'minuman' }],
};
const product = (slug, name, availability = 'IN_STOCK') => ({
  id: slug,
  name,
  slug,
  description: `${name} disangrai setiap minggu.`,
  seoTitle: null,
  seoDescription: null,
  brandName: 'Nusantara',
  primaryCategory: kopi,
  media: [{ objectKey: `media/${slug}.webp`, altText: name, skuId: null }],
  offers: ['250 g', '1 kg'].map((size, i) => ({
    skuId: `${slug}-${i}`,
    code: `${slug}-${i}`,
    name: size,
    gtin13: null,
    price: `${(i + 1) * 50000}.0000`,
    availability,
  })),
  price: '50000.0000',
  availability,
  updatedAt: '2026-12-01T00:00:00.000Z',
});
const products = {
  'kopi-gayo': product('kopi-gayo', 'Kopi "Gayo" & Teh'),
  'teh-habis': product('teh-habis', 'Teh Habis', 'OUT_OF_STOCK'),
};
const card = (p) => ({
  id: p.id,
  name: p.name,
  slug: p.slug,
  image: p.media[0] ?? null,
  price: p.price,
  skuCode: p.offers[0].code,
  availability: p.availability,
});
const PATHS = ['/', '/kategori/kopi', '/produk/kopi-gayo', '/produk/teh-habis'];
const ok = (data) => ({ ok: true, data });

function fakeApi({ host = 'a.test', indexed = false } = {}) {
  const listing = { products: Object.values(products).map(card), total: 2, page: 1, pageSize: 24 };
  return {
    async call(at, procedure, input = {}) {
      if (at !== host) return { ok: false, status: 404, code: 'NOT_FOUND' };
      switch (procedure) {
        case 'context.get':
          return ok({
            storefrontId: 's',
            name: 'Toko A',
            primaryDomain: host,
            isPrimaryHost: true,
          });
        case 'catalog.home':
          return ok({ categories: [kopi], products: listing.products });
        case 'catalog.category':
          return ok(
            input.slug === 'kopi'
              ? { kind: 'FOUND', category: kopi, ...listing }
              : { kind: 'NOT_FOUND' },
          );
        case 'catalog.search':
          return ok(listing);
        case 'catalog.product':
          if (input.slug === 'lama') return ok({ kind: 'REDIRECT', to: '/produk/kopi-gayo' });
          if (input.slug === 'dihapus') return ok({ kind: 'REDIRECT', to: '/kategori/kopi' });
          if (input.slug === 'hilang') return ok({ kind: 'GONE' });
          return ok(
            products[input.slug] === undefined
              ? { kind: 'NOT_FOUND' }
              : { kind: 'FOUND', product: products[input.slug] },
          );
        case 'catalog.sitemap':
          if (indexed && input.page === undefined) return ok({ kind: 'INDEX', pages: 2 });
          return ok({
            kind: 'URLS',
            entries: (indexed ? PATHS.slice(input.page * 2 - 2, input.page * 2) : PATHS).map(
              (path) => ({ path, updatedAt: path === '/' ? null : '2026-12-01T00:00:00.000Z' }),
            ),
          });
        default:
          return { ok: false, status: 404, code: 'NOT_FOUND' };
      }
    },
  };
}

function handler(production, { scheme = 'https', ...api } = {}) {
  return createStorefrontHandler({
    build,
    api: fakeApi(api),
    cache: null,
    assetsDir: join(root, 'build', 'client'),
    cdnBaseUrl: 'https://cdn.test',
    production,
    scheme,
    log: () => {},
  });
}
const EXAMPLES = {
  outOfStock: ['/produk/teh-habis'],
  moved: [['/produk/lama', '/produk/kopi-gayo']],
  gone: ['/produk/dihapus', '/produk/hilang'],
};

/** Jalankan dengan jawaban `path` yang diubah `change`. */
async function qa({ production = true, path, change, ...options } = {}) {
  const h = handler(production);
  return runSeoQa(ORIGIN, {
    production,
    ...EXAMPLES,
    ...options,
    fetch: async (url, init) => {
      const res = await h(new Request(url, init));
      const { pathname } = new URL(url);
      if (change === undefined || pathname !== path) return res;
      const body = await res.text();
      const next = change({ status: res.status, headers: new Headers(res.headers), body });
      assert.notDeepEqual(
        [next.status, [...next.headers], next.body],
        [res.status, [...res.headers], body],
        'perubahan uji tidak berpengaruh',
      );
      return new Response(next.status === 301 ? null : next.body, next);
    },
  });
}
const replace = (a, b) => (r) => ({ ...r, body: r.body.replaceAll(a, b) });
const header = (name, value) => (r) => {
  if (value === null) r.headers.delete(name);
  else r.headers.set(name, value);
  return r;
};

describe('SEO-01 toko lengkap', () => {
  for (const production of [true, false])
    it(production ? 'production: boleh di-index' : 'di luar production: noindex', async () => {
      const report = await qa({ production });
      assert.deepEqual(report.failures, []);
      assert.equal(report.pages, 4);
      // Deskripsi beranda baru dapat diisi di S2d (kontrak R1a 08).
      assert.deepEqual(
        report.warnings.map((w) => [w.check, w.url]),
        [['deskripsi', `${ORIGIN}/`]],
      );
    });

  it('header noindex di luar production ada di semua jawaban, dan tidak ada di production', async () => {
    for (const path of ['/', '/robots.txt', '/sitemap.xml', '/produk/lama', '/x', '/api/x']) {
      const url = `${ORIGIN}${path}`;
      const dev = await handler(false)(new Request(url));
      assert.equal(dev.headers.get('x-robots-tag'), 'noindex', path);
      const prod = await handler(true)(new Request(url));
      assert.equal(prod.headers.get('x-robots-tag'), null, path);
    }
    const unknown = await handler(false)(new Request('https://lain.test/'));
    assert.equal(unknown.headers.get('x-robots-tag'), 'noindex');
  });
});

describe('SEO-02 pelanggaran tertangkap', () => {
  const GAYO = '/produk/kopi-gayo';
  const KAT = '/kategori/kopi';
  for (const [name, check, path, change, options] of [
    ['noindex di production', 'index', GAYO, header('x-robots-tag', 'noindex')],
    [
      'staging tanpa header noindex',
      'index',
      GAYO,
      header('x-robots-tag', null),
      { production: false },
    ],
    ['tanpa title', 'title', GAYO, replace(/<title>.*?<\/title>/g, '')],
    ['canonical ke halaman lain', 'canonical', GAYO, replace(`${GAYO}"/>`, '/produk/lain"/>')],
    ['tanpa open graph', 'open graph', KAT, replace('og:title', 'og:x')],
    ['bahasa', 'bahasa', '/', replace('lang="id"', 'lang="en"')],
    ['dua h1', 'isi', KAT, replace('</h1>', '</h1><h1>x</h1>')],
    ['gambar tanpa alt', 'gambar', GAYO, replace(/ alt="[^"]*"/g, '')],
    ['gambar tanpa ukuran', 'gambar', KAT, replace(/ width="480"/g, '')],
    ['json-ld rusak', 'json-ld', GAYO, replace('"@type":"Product"', '"@type":"Product')],
    ['tanpa mata uang', 'json-ld', GAYO, replace('"priceCurrency":"IDR"', '"x":1')],
    ['harga kosong', 'json-ld', GAYO, replace('"price":"50000"', '"price":""')],
    ['harga di layar berawalan sama', 'isi', GAYO, replace('>Rp 50.000<', '>Rp 50.000.000<')],
    [
      'ketersediaan tidak dikenal',
      'json-ld',
      GAYO,
      replace('schema.org/InStock', 'schema.org/Ada'),
    ],
    ['tanpa remah roti', 'json-ld', KAT, replace('BreadcrumbList', 'ItemList')],
    ['urutan remah roti', 'json-ld', GAYO, replace('"position":2', '"position":5')],
    ['tanpa pencarian situs', 'json-ld', '/', replace('SearchAction', 'Action')],
    ['harga hanya lewat JavaScript', 'isi', GAYO, replace('data-testid="price">', 'hidden><!--')],
    ['stok di HTML berbeda', 'isi', GAYO, replace('Stok tersedia', 'Stok habis')],
    [
      'nama hanya di head',
      'isi',
      GAYO,
      (r) => ({ ...r, body: r.body.replace(/<body>[\s\S]*<\/body>/, '<body><h1>x</h1></body>') }),
    ],
    ['robots melarang crawler', 'robots.txt', '/robots.txt', replace('Allow: /', 'Disallow: /')],
    ['robots tanpa sitemap', 'robots.txt', '/robots.txt', replace('Sitemap:', 'X:')],
    [
      'staging boleh dirayapi',
      'robots.txt',
      '/robots.txt',
      replace('Disallow: /', 'Allow: /'),
      { production: false },
    ],
    ['sitemap: URL 301', 'sitemap', '/sitemap.xml', replace('teh-habis', 'lama')],
    ['sitemap: URL 404', 'sitemap', '/sitemap.xml', replace('teh-habis', 'tidak-ada')],
    ['sitemap: noindex', 'index', '/sitemap.xml', replace('/produk/teh-habis', '/cari')],
    ['sitemap: berparameter', 'sitemap', '/sitemap.xml', replace('teh-habis', 'teh-habis?x=1')],
    ['sitemap: host lain', 'sitemap', '/sitemap.xml', replace('a.test/produk', 'b.test/produk')],
    ['sitemap: ganda', 'sitemap', '/sitemap.xml', replace('teh-habis', 'kopi-gayo')],
    ['sitemap: lastmod', 'sitemap', '/sitemap.xml', replace('2026-12-01T', 'kemarin')],
    ['pencarian tanpa noindex', 'noindex', '/cari', replace('noindex, follow', 'follow')],
    ['pesanan tanpa noindex', 'noindex', '/pesanan', replace('noindex', 'index')],
    [
      'staging: meta pencarian hilang di balik header',
      'noindex',
      '/cari',
      replace('noindex, follow', 'index'),
      { production: false },
    ],
    [
      'staging: sitemap tanpa header noindex',
      'index',
      '/sitemap.xml',
      header('x-robots-tag', null),
      { production: false },
    ],
    ['pencarian galat', 'status', '/cari', (r) => ({ ...r, status: 502 })],
    [
      'dihapus ke kategori yang hilang',
      'hapus',
      '/produk/dihapus',
      header('location', '/kategori/x'),
    ],
    ['halaman hilang 200', 'status', '/seo-qa-tidak-ada', (r) => ({ ...r, status: 200 })],
    [
      'stok 0 tertulis tersedia',
      'stok habis',
      '/produk/teh-habis',
      replace('OutOfStock', 'InStock'),
    ],
    ['slug lama 302', 'pindah', '/produk/lama', (r) => ({ ...r, status: 302 })],
    ['slug lama lewat rantai', 'pindah', '/produk/lama', header('location', '/produk/dihapus')],
    ['dihapus menjadi 404', 'hapus', '/produk/hilang', (r) => ({ ...r, status: 404 })],
    ['dihapus ke beranda', 'hapus', '/produk/dihapus', header('location', '/')],
  ])
    it(name, async () => {
      const { failures } = await qa({ path, change, ...options });
      assert.ok(
        failures.some((f) => f.check === check),
        JSON.stringify(failures),
      );
    });

  it('parameter yang mengubah canonical, crawler yang diblokir, dan rantai redirect', async () => {
    const h = handler(true);
    const run = (intercept, options = {}) =>
      runSeoQa(ORIGIN, {
        production: true,
        ...options,
        fetch: async (url, init) =>
          (await intercept(new URL(url), init)) ?? h(new Request(url, init)),
      }).then((r) => r.failures.map((f) => f.check));
    const withQuery = async (url, init) => {
      if (!url.searchParams.has('utm_source') || !url.pathname.startsWith('/kategori/'))
        return null;
      const res = await h(new Request(url, init));
      const body = (await res.text()).replaceAll(`${url.pathname}"/>`, `${url.pathname}?x"/>`);
      return new Response(body, res);
    };
    assert.deepEqual(await run(withQuery), ['canonical']);
    assert.deepEqual(
      await run((url, init) =>
        init.headers['user-agent'].includes('GPTBot') ? new Response('', { status: 403 }) : null,
      ),
      ['crawler'],
    );
    const chain = (url) =>
      url.pathname === '/produk/lama-sekali'
        ? new Response(null, { status: 301, headers: { location: '/produk/lama' } })
        : null;
    assert.deepEqual(await run(chain, { moved: [['/produk/lama-sekali', '/produk/lama']] }), [
      'pindah',
    ]);
    const down = () => {
      throw new Error('putus');
    };
    assert.ok((await run(down)).includes('permintaan'));
  });
});

describe('SEO-06 lingkungan', () => {
  it('DEPLOYMENT_ENV yang salah menolak start, bukan diam-diam noindex', () => {
    assert.equal(isProduction({ DEPLOYMENT_ENV: 'production', NODE_ENV: 'production' }), true);
    assert.equal(isProduction({ DEPLOYMENT_ENV: ' production ' }), true);
    for (const v of ['staging', 'development', 'test'])
      assert.equal(isProduction({ DEPLOYMENT_ENV: v, NODE_ENV: 'production' }), false);
    assert.equal(isProduction({}), false);
    for (const v of ['prod', 'Production', 'live'])
      assert.throws(() => isProduction({ DEPLOYMENT_ENV: v }), /tidak dikenal/);
    for (const v of [undefined, '', ' '])
      assert.throws(() => isProduction({ DEPLOYMENT_ENV: v, NODE_ENV: 'production' }), /wajib/);
    assert.equal(publicScheme({ DEPLOYMENT_ENV: 'production' }), 'https');
    assert.equal(publicScheme({}), 'http');
    assert.equal(
      publicScheme({ DEPLOYMENT_ENV: 'staging', STOREFRONT_PUBLIC_SCHEME: 'https' }),
      'https',
    );
    assert.throws(() =>
      publicScheme({ DEPLOYMENT_ENV: 'production', STOREFRONT_PUBLIC_SCHEME: 'http' }),
    );
  });
});

describe('SEO-03 robots.txt', () => {
  it('kelompok sendiri menggantikan *, aturan terpanjang menang', () => {
    const txt =
      'User-agent: *\nDisallow: /akun\nAllow: /akun/bantuan\n\nUser-agent: GPTBot\nUser-agent: ClaudeBot\nDisallow: / # semua\n';
    assert.equal(robotsAllows(txt, 'Googlebot', '/produk/x'), true);
    assert.equal(robotsAllows(txt, 'Googlebot', '/akun/saya'), false);
    assert.equal(robotsAllows(txt, 'Googlebot', '/akun/bantuan/1'), true);
    assert.equal(robotsAllows(txt, 'GPTBot', '/'), false);
    assert.equal(robotsAllows(txt, 'claudebot', '/produk/x'), false);
    assert.equal(robotsAllows('User-agent: *\nDisallow:\n', 'x', '/'), true);
    assert.equal(robotsAllows('User-agent: *\nDisallow: /*.pdf$\n', 'x', '/a.pdf'), false);
    assert.equal(robotsAllows('User-agent: *\nDisallow: /*.pdf$\n', 'x', '/a.pdfx'), true);
  });
});

describe('SEO-05 gambar', () => {
  it('produk pertama tanpa foto: gambar berikutnya yang didahulukan; harga pecahan tetap cocok', async () => {
    const media = products['kopi-gayo'].media;
    const { price } = products['teh-habis'].offers[0];
    products['kopi-gayo'].media = [];
    products['teh-habis'].offers[0].price = '50000.4999';
    try {
      const html = await (await handler(true)(new Request(`${ORIGIN}/`))).text();
      assert.deepEqual(
        parseHtml(html).images.map((i) => [i.alt, i.loading]),
        [['Teh Habis', 'eager']],
      );
      assert.deepEqual((await qa()).failures, []);
    } finally {
      products['kopi-gayo'].media = media;
      products['teh-habis'].offers[0].price = price;
    }
  });

  it('hanya gambar pertama yang didahulukan, dan preload produk berprioritas tinggi', async () => {
    const h = handler(true);
    const read = async (path) => (await h(new Request(`${ORIGIN}${path}`))).text();
    for (const path of ['/', '/kategori/kopi']) {
      const { images } = parseHtml(await read(path));
      assert.deepEqual(
        images.map((i) => [i.loading, i.fetchpriority]),
        [
          ['eager', 'high'],
          ['lazy', undefined],
        ],
        path,
      );
    }
    const html = await read('/produk/kopi-gayo');
    assert.match(html, /<link rel="preload" as="image" [^>]*fetchpriority="high"/);
    assert.deepEqual(
      parseHtml(html).images.map((i) => [i.loading, i.fetchpriority]),
      [['eager', 'high']],
    );
  });

  it('AT-MED-03: rendition menjadi srcset AVIF dan WebP dengan ukuran asli, juga di preload', async () => {
    const media = products['kopi-gayo'].media;
    const before_ = media[0];
    media[0] = {
      ...before_,
      objectKey: 'media/a/640.webp',
      renditions: ['avif', 'webp'].flatMap((format) =>
        [320, 640].map((width) => ({
          format,
          width,
          height: width / 2,
          objectKey: `media/a/${width}.${format}`,
        })),
      ),
    };
    try {
      const h = handler(true);
      const html = await (await h(new Request(`${ORIGIN}/produk/kopi-gayo`))).text();
      const srcset = (format) =>
        new RegExp(`\\S+/media/a/320\\.${format} 320w, \\S+/media/a/640\\.${format} 640w`);
      const source = html.match(/<source type="image\/avif" srcSet="([^"]+)" sizes="[^"]+"/);
      assert.match(source?.[1] ?? '', srcset('avif'));
      const img = html.match(/<img class="media"[^>]*>/)?.[0] ?? '';
      assert.match(img, srcset('webp'));
      assert.match(img, /width="640" height="320"/);
      assert.match(img, /alt="Kopi/);
      const preload = html.match(/<link rel="preload" as="image"[^>]*>/)?.[0] ?? '';
      assert.match(preload, /type="image\/avif"/);
      // Gambar 2:1 di kotak persegi `cover`: sumber dua kali lebar kotak, sama di preload.
      assert.match(preload, /imageSizes="[^"]*calc\(\(34rem\) \* 2\)"/);
      assert.match(img, /sizes="[^"]*calc\(\(34rem\) \* 2\)"/);
      assert.match(preload, srcset('avif'));
      assert.doesNotMatch(preload, / href=/);
    } finally {
      media[0] = before_;
    }
  });
});

describe('SEO-04 perintah', () => {
  const run = (args) =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, [join(root, 'scripts', 'seo-qa.mjs'), ...args]);
      let out = '';
      child.stdout.on('data', (d) => (out += d));
      child.stderr.on('data', (d) => (out += d));
      child.on('close', (code) => resolve([code, out]));
    });

  it('keluar 0 di staging, 1 bila gagal, 2 bila salah pakai', async () => {
    const methods = new Set();
    let h;
    const server = createServer(async (req, res) => {
      methods.add(`${req.method} ${req.headers.cookie ?? ''}`);
      // Alamat publik tanpa port, seperti di belakang Caddy.
      const out = await h(new Request(`http://127.0.0.1${req.url}`, { headers: req.headers }));
      res.writeHead(out.status, Object.fromEntries(out.headers));
      res.end((await out.text()).replaceAll('http://127.0.0.1/', `${origin}/`));
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const origin = `http://127.0.0.1:${server.address().port}`;
    const at = { host: '127.0.0.1', scheme: 'http', indexed: true };
    try {
      h = handler(false, at);
      const examples = [
        '--stok-habis=/produk/teh-habis',
        '--pindah=/produk/lama=/produk/kopi-gayo',
        '--hapus=/produk/dihapus',
        '--hapus=/produk/hilang',
      ];
      const [code, out] = await run([origin, ...examples]);
      assert.equal(code, 0, out);
      assert.match(out, /4 halaman diperiksa \(bukan production, noindex\): 0 gagal/);
      assert.deepEqual([...methods], ['GET '], 'hanya membaca, tanpa cookie');
      assert.match((await run([origin, '--max=1']))[1], /1 dari 4 URL diperiksa/);
      const [failed, why] = await run([origin, '--production']);
      assert.equal(failed, 1);
      assert.match(why, /GAGAL \[index\]/);
      h = handler(true, at);
      assert.equal((await run([origin, '--production']))[0], 0);
    } finally {
      server.close();
    }
    for (const args of [
      [],
      ['toko'],
      [origin, '--prod'],
      [origin, '--max=0'],
      [origin, '--pindah=/a'],
    ])
      assert.equal((await run(args))[0], 2, args.join(' '));
  });
});
