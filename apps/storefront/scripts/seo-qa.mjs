/**
 * Pemeriksaan SEO storefront (seo.md 15.5, kontrak R1a `17` §7.1, AT-SEO-01).
 *
 *   pnpm seo:qa <origin> [--production] [--max=500]
 *       [--stok-habis=/produk/x] [--pindah=/produk/lama=/produk/baru] [--hapus=/produk/y]
 *
 * Hanya GET tanpa JavaScript dan tanpa cookie, jadi tidak menulis data. Tanpa `--production` toko
 * WAJIB `noindex`; dengan `--production` WAJIB boleh di-index. Keluar 1 bila ada yang gagal.
 * Uji CI menjalankan `runSeoQa` yang sama terhadap server storefront dengan API tiruan.
 */
/* global AbortSignal, URL, fetch */
import { realpathSync } from 'node:fs';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

const CRAWLERS = ['Googlebot', 'bingbot', 'GPTBot', 'ClaudeBot', 'PerplexityBot'];
const SITEMAP_MAX_URLS = 10_000;
const TRACKING = 'utm_source=seo-qa&gclid=x&fbclid=x&ttclid=x';
const AVAILABILITY = {
  'https://schema.org/InStock': 'Stok tersedia',
  'https://schema.org/OutOfStock': 'Stok habis',
};
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
const decode = (s) =>
  s.replace(/&(?:#x([0-9a-f]+)|#(\d+)|([a-z]+));/gi, (all, hex, dec, name) =>
    hex !== undefined
      ? String.fromCodePoint(parseInt(hex, 16))
      : dec !== undefined
        ? String.fromCodePoint(Number(dec))
        : (ENTITIES[name] ?? all),
  );
const squash = (s) => s.replace(/[\s\u00a0]+/g, ' ').trim();

/** Isi HTML awal; cukup untuk keluaran React, bukan parser HTML umum. */
export function parseHtml(html) {
  const source = html.replace(/<!--[\s\S]*?-->/g, '');
  const jsonLd = [
    ...source.matchAll(/<script[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi),
  ];
  const visible = source.replace(/<(script|style|head)\b[\s\S]*?<\/\1>/gi, ' ');
  const tags = (name, from = source.replace(/<script\b[\s\S]*?<\/script>/gi, ' ')) =>
    [...from.matchAll(new RegExp(`<${name}\\b((?:"[^"]*"|'[^']*'|[^>"'])*)>`, 'gi'))].map((m) =>
      Object.fromEntries(
        [...m[1].matchAll(/([^\s=/"']+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g)].map(
          (a) => [a[1].toLowerCase(), decode(a[2] ?? a[3] ?? a[4] ?? '')],
        ),
      ),
    );
  const metas = tags('meta');
  const meta = (key) =>
    metas.filter((m) => m.name === key || m.property === key).map((m) => m.content ?? '');
  return {
    titles: [...source.matchAll(/<title[^>]*>([\s\S]*?)<\/title>/gi)].map((m) =>
      squash(decode(m[1])),
    ),
    meta,
    canonicals: tags('link')
      .filter((l) => l.rel === 'canonical')
      .map((l) => l.href),
    lang: tags('html')[0]?.lang,
    headings: tags('h1', visible).length,
    images: tags('img', visible),
    /** Teks elemen `data-testid`, atau `null`. */
    field: (id) => {
      const m = new RegExp(`<(\\w+)[^>]*data-testid="${id}"[^>]*>([\\s\\S]*?)</\\1>`).exec(visible);
      return m === null ? null : squash(decode(m[2].replace(/<[^>]+>/g, ' ')));
    },
    text: squash(decode(visible.replace(/<[^>]+>/g, ' '))),
    jsonLd: jsonLd.map((m) => {
      try {
        return JSON.parse(m[1]);
      } catch {
        return null;
      }
    }),
  };
}

/** Aturan robots.txt untuk satu crawler: kelompoknya sendiri, atau `*`; aturan terpanjang menang. */
export function robotsAllows(txt, agent, path) {
  const groups = [];
  let open = false;
  for (const raw of txt.split(/\r?\n/)) {
    const m = /^\s*([a-z-]+)\s*:\s*([^#]*)/i.exec(raw);
    if (m === null) continue;
    const [key, value] = [m[1].toLowerCase(), m[2].trim()];
    if (key === 'user-agent') {
      if (!open) groups.push({ agents: [], rules: [] });
      groups.at(-1).agents.push(value.toLowerCase());
      open = true;
    } else if (key === 'allow' || key === 'disallow') {
      open = false;
      if (value !== '') groups.at(-1)?.rules.push({ allow: key === 'allow', path: value });
    }
  }
  const own = groups.filter((g) => g.agents.includes(agent.toLowerCase()));
  const rules = (own.length > 0 ? own : groups.filter((g) => g.agents.includes('*'))).flatMap(
    (g) => g.rules,
  );
  const hits = rules.filter((r) =>
    new RegExp(
      `^${r.path.replace(/[.+?^{}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}`.replace(
        /\$(?!$)/g,
        '\\$',
      ),
    ).test(path),
  );
  hits.sort((a, b) => b.path.length - a.path.length || Number(b.allow) - Number(a.allow));
  return hits[0]?.allow ?? true;
}

/**
 * @returns {Promise<{pages: number, failures: {check: string, url: string, detail: string}[],
 *   warnings: {check: string, url: string, detail: string}[]}>}
 */
export async function runSeoQa(originInput, options = {}) {
  const origin = new URL(originInput).origin;
  const { production = false, max = 500, outOfStock = [], moved = [], gone = [] } = options;
  const doFetch = options.fetch ?? fetch;
  const failures = [];
  const warnings = [];
  const fail = (check, url, detail) => failures.push({ check, url, detail: String(detail) });
  const warn = (check, url, detail) => warnings.push({ check, url, detail: String(detail) });

  const get = async (path, agent) => {
    const url = new URL(path, origin).href;
    try {
      const res = await doFetch(url, {
        redirect: 'manual',
        headers: { 'user-agent': agent ?? 'solva-seo-qa', accept: 'text/html,*/*' },
        signal: AbortSignal.timeout(20_000),
      });
      // Setiap jawaban, juga robots, sitemap, dan redirect (13.6).
      if (!production && !/\bnoindex\b/.test(res.headers.get('x-robots-tag') ?? ''))
        fail('index', url, 'tanpa X-Robots-Tag: noindex di luar production');
      return { url, status: res.status, headers: res.headers, body: await res.text() };
    } catch (error) {
      fail('permintaan', url, error instanceof Error ? error.message : error);
      return null;
    }
  };
  const directives = (res, html) =>
    [res.headers.get('x-robots-tag') ?? '', ...html.meta('robots')].join(',').toLowerCase();

  function nodes(html, url) {
    if (html.jsonLd.includes(null)) fail('json-ld', url, 'bukan JSON yang sah');
    return html.jsonLd.filter((x) => x !== null).flatMap((x) => x['@graph'] ?? x);
  }

  function breadcrumb(all, url) {
    const list = all.find((n) => n['@type'] === 'BreadcrumbList')?.itemListElement;
    if (!Array.isArray(list) || list.length === 0)
      return fail('json-ld', url, 'tanpa BreadcrumbList');
    list.forEach((x, i) => {
      // `item` hanya boleh kosong di butir terakhir.
      if (
        x['@type'] !== 'ListItem' ||
        x.position !== i + 1 ||
        !x.name ||
        (i < list.length - 1 && !x.item) ||
        (x.item && !String(x.item).startsWith(`${origin}/`))
      )
        fail('json-ld', url, `BreadcrumbList butir ${i + 1} tidak lengkap`);
    });
  }

  function product(all, html, url) {
    const p = all.find((n) => n['@type'] === 'Product');
    if (p === undefined) return fail('json-ld', url, 'tanpa Product');
    if (!p.name) fail('json-ld', url, 'Product tanpa name');
    else if (!html.text.includes(squash(p.name))) fail('isi', url, 'nama produk tidak ada di HTML');
    if (!p.image?.length) warn('gambar', url, 'produk tanpa gambar; Google mensyaratkannya');
    const offers = [p.offers ?? []].flat();
    if (offers.length === 0) fail('json-ld', url, 'Product tanpa Offer');
    for (const o of offers) {
      if (!/^\d+(\.\d+)?$/.test(String(o.price)))
        fail('json-ld', url, `price "${o.price}" tidak sah`);
      if (o.priceCurrency !== 'IDR') fail('json-ld', url, `priceCurrency "${o.priceCurrency}"`);
      if (AVAILABILITY[o.availability] === undefined)
        fail('json-ld', url, `availability "${o.availability}"`);
    }
    // Varian pertama yang ditampilkan tanpa JavaScript.
    const first = offers[0];
    if (first !== undefined) {
      // Layar membulatkan ke rupiah; JSON-LD ke dua desimal.
      const price = html.field('price')?.replace(/\D/g, '') ?? '';
      if (price === '' || Math.abs(Number(price) - Number(first.price)) > 1)
        fail('isi', url, 'harga di HTML tidak sama dengan JSON-LD');
      const stock = AVAILABILITY[first.availability];
      if (stock !== undefined && html.field('availability') !== stock)
        fail('isi', url, 'ketersediaan di HTML tidak sama dengan JSON-LD');
    }
    breadcrumb(all, url);
    return p;
  }

  function home(all, url) {
    const org = all.find((n) => n['@type'] === 'Organization');
    if (!org?.name || org.url !== `${origin}/`) fail('json-ld', url, 'Organization tidak lengkap');
    const action = all.find((n) => n['@type'] === 'WebSite')?.potentialAction;
    if (
      action?.['@type'] !== 'SearchAction' ||
      (action.target?.urlTemplate ?? action.target) !== `${origin}/cari?q={search_term_string}` ||
      action['query-input'] !== 'required name=search_term_string'
    )
      fail('json-ld', url, 'WebSite tanpa SearchAction yang sah');
  }

  const titles = new Map();
  /** Halaman yang ada di sitemap. */
  async function page(url) {
    const res = await get(url);
    if (res === null) return null;
    if (res.status !== 200) return fail('sitemap', url, `status ${res.status}, seharusnya 200`);
    const html = parseHtml(res.body);
    const { pathname } = new URL(url);
    if (production && /\b(noindex|none)\b/.test(directives(res, html)))
      fail('index', url, 'noindex di production');
    if (html.titles.length !== 1 || html.titles[0] === '')
      fail('title', url, `${html.titles.length} title`);
    else if (titles.has(html.titles[0]))
      warn('title', url, `sama dengan ${titles.get(html.titles[0])}`);
    else titles.set(html.titles[0], url);
    const description = html.meta('description');
    if (description.length > 1) fail('deskripsi', url, 'lebih dari satu');
    else if (!description[0]) warn('deskripsi', url, 'kosong');
    if (html.canonicals.length !== 1 || html.canonicals[0] !== url)
      fail('canonical', url, html.canonicals.join(', ') || 'tidak ada');
    for (const key of ['og:title', 'og:type', 'og:url', 'twitter:card'])
      if (!html.meta(key)[0]) fail('open graph', url, `tanpa ${key}`);
    if (html.lang !== 'id') fail('bahasa', url, `lang "${html.lang ?? ''}"`);
    if (html.headings !== 1) fail('isi', url, `${html.headings} h1`);
    for (const img of html.images)
      if (!img.alt?.trim() || !(Number(img.width) > 0) || !(Number(img.height) > 0))
        fail('gambar', url, `${img.src ?? '?'} tanpa alt atau ukuran`);
    const all = nodes(html, url);
    if (pathname === '/') home(all, url);
    else if (pathname.startsWith('/produk/')) product(all, html, url);
    else if (pathname.startsWith('/kategori/')) breadcrumb(all, url);
    return null;
  }

  // --- robots.txt
  const robots = await get('/robots.txt');
  if (robots !== null) {
    if (robots.status !== 200) fail('robots.txt', robots.url, `status ${robots.status}`);
    for (const agent of CRAWLERS)
      for (const path of ['/', '/kategori/x', '/produk/x', '/cari?q=x'])
        if (robotsAllows(robots.body, agent, path) !== production)
          fail('robots.txt', robots.url, `${agent} ${production ? 'dilarang' : 'boleh'} ${path}`);
    if (production && !robots.body.split(/\r?\n/).includes(`Sitemap: ${origin}/sitemap.xml`))
      fail('robots.txt', robots.url, 'tanpa baris Sitemap');
  }

  // --- sitemap.xml
  const urls = [];
  async function sitemap(path, nested) {
    const res = await get(path);
    if (res === null) return;
    if (res.status !== 200 || !/xml/.test(res.headers.get('content-type') ?? ''))
      return fail('sitemap', res.url, `status ${res.status} atau bukan XML`);
    const locs = [...res.body.matchAll(/<loc>([^<]*)<\/loc>/g)].map((m) => decode(m[1]));
    if (/<sitemapindex\b/.test(res.body) && !nested) {
      for (const loc of locs) await sitemap(loc, true);
      return;
    }
    if (!/<urlset\b/.test(res.body)) fail('sitemap', res.url, 'tanpa urlset');
    if (locs.length > SITEMAP_MAX_URLS) fail('sitemap', res.url, `${locs.length} URL`);
    for (const m of res.body.matchAll(/<lastmod>([^<]*)<\/lastmod>/g))
      if (Number.isNaN(Date.parse(m[1]))) fail('sitemap', res.url, `lastmod "${m[1]}"`);
    urls.push(...locs);
  }
  await sitemap('/sitemap.xml', false);
  for (const url of urls)
    if (!URL.canParse(url) || new URL(url).origin !== origin || /[?#]/.test(url))
      fail('sitemap', url, 'bukan URL kanonis toko ini');
  if (new Set(urls).size !== urls.length) fail('sitemap', origin, 'ada URL ganda');
  if (!urls.includes(`${origin}/`)) fail('sitemap', origin, 'tanpa beranda');
  const own = [...new Set(urls)].filter((u) => URL.canParse(u) && new URL(u).origin === origin);
  const checked = own.slice(0, max);
  if (checked.length < own.length)
    warn('sitemap', origin, `${checked.length} dari ${own.length} URL diperiksa (--max)`);
  const queue = [...checked];
  await Promise.all(
    Array.from({ length: 4 }, async () => {
      for (let url = queue.shift(); url !== undefined; url = queue.shift()) await page(url);
    }),
  );

  // --- parameter → URL dasar
  const some = (prefix) => own.find((u) => new URL(u).pathname.startsWith(prefix));
  for (const [base, query] of [
    [`${origin}/`, TRACKING],
    [some('/kategori/'), `sort=nama&page=1&${TRACKING}`],
    [some('/produk/'), `varian=x&${TRACKING}`],
  ]) {
    if (base === undefined) {
      warn('sitemap', origin, 'tidak ada kategori atau produk untuk diperiksa');
      continue;
    }
    const res = await get(`${base}?${query}`);
    if (res !== null && parseHtml(res.body).canonicals.join() !== base)
      fail('canonical', res.url, `status ${res.status}, bukan ${base}`);
  }

  // --- halaman yang tidak boleh di-index
  for (const [path, ...expected] of [
    ['/cari?q=kopi', 200],
    ['/keranjang', 200],
    ['/checkout', 302, 303], // tanpa keranjang
    ['/pesanan', 404], // tanpa cookie pesanan
    ['/seo-qa-tidak-ada', 404],
  ]) {
    const res = await get(path);
    if (res === null) continue;
    if (!expected.includes(res.status))
      fail('status', res.url, `${res.status}, seharusnya ${expected.join(' atau ')}`);
    if (res.status >= 300 && res.status < 400) continue;
    // Di luar production kerangka halaman menambah satu `noindex`; yang diperiksa milik halamannya.
    const own = parseHtml(res.body).meta('robots');
    if (!production) own.splice(own.indexOf('noindex'), own.includes('noindex') ? 1 : 0);
    if (!own.some((v) => /\bnoindex\b/.test(v)))
      fail('noindex', res.url, 'halaman ini tanpa meta noindex sendiri');
  }

  // --- crawler yang diizinkan tidak diblokir proxy
  for (const agent of CRAWLERS) {
    const res = await get('/', `Mozilla/5.0 (compatible; ${agent}/1.0)`);
    if (res !== null && res.status !== 200) fail('crawler', res.url, `${agent}: ${res.status}`);
  }

  // --- contoh yang disebut penguji
  for (const path of outOfStock) {
    const res = await get(path);
    if (res === null) continue;
    const p =
      res.status === 200 &&
      nodes(parseHtml(res.body), res.url).find((n) => n['@type'] === 'Product');
    const offers = p ? [p.offers ?? []].flat() : [];
    if (offers.length === 0 || !offers.every((o) => String(o.availability).endsWith('/OutOfStock')))
      fail('stok habis', res.url, `status ${res.status}, bukan OutOfStock`);
  }
  for (const [from, to] of moved) {
    const res = await get(from);
    if (res === null) continue;
    const target = new URL(res.headers.get('location') ?? '', res.url).href;
    if (res.status !== 301 || target !== new URL(to, origin).href)
      fail('pindah', res.url, `status ${res.status} ke ${target}`);
    else {
      const next = await get(target);
      if (next !== null && next.status !== 200)
        fail('pindah', res.url, `tujuannya ${next.status}, bukan satu langkah`);
    }
  }
  for (const path of gone) {
    const res = await get(path);
    if (res === null) continue;
    const target = new URL(res.headers.get('location') ?? '', res.url).pathname;
    if (res.status === 410) continue;
    if (res.status !== 301 || !target.startsWith('/kategori/')) {
      fail('hapus', res.url, `status ${res.status}`);
      continue;
    }
    const next = await get(target);
    if (next !== null && next.status !== 200)
      fail('hapus', res.url, `kategori tujuannya ${next.status}`);
  }
  return { pages: checked.length, failures, warnings };
}

async function main(argv) {
  const values = (name) =>
    argv.filter((a) => a.startsWith(`--${name}=`)).map((a) => a.slice(name.length + 3));
  const known = /^--(production$|(max|stok-habis|pindah|hapus)=.)/;
  const origins = argv.filter((a) => !a.startsWith('--'));
  const max = Number(values('max')[0] ?? 500);
  const moved = values('pindah').map((v) => v.split('='));
  if (
    origins.length !== 1 ||
    !/^https?:\/\//.test(origins[0]) ||
    !URL.canParse(origins[0]) ||
    argv.some((a) => a.startsWith('--') && !known.test(a)) ||
    !Number.isInteger(max) ||
    max < 1 ||
    moved.some((m) => m.length !== 2)
  ) {
    process.stderr.write(
      'Pakai: pnpm seo:qa <origin> [--production] [--max=500] [--stok-habis=/produk/x] ' +
        '[--pindah=/produk/lama=/produk/baru] [--hapus=/produk/y]\n',
    );
    return 2;
  }
  const production = argv.includes('--production');
  const report = await runSeoQa(origins[0], {
    production,
    max,
    moved,
    outOfStock: values('stok-habis'),
    gone: values('hapus'),
  });
  const print = (label, rows) =>
    rows.forEach((r) => process.stdout.write(`${label} [${r.check}] ${r.url}: ${r.detail}\n`));
  print('PERINGATAN', report.warnings);
  print('GAGAL', report.failures);
  process.stdout.write(
    `${report.pages} halaman diperiksa (${production ? 'production, boleh di-index' : 'bukan production, noindex'}): ` +
      `${report.failures.length} gagal, ${report.warnings.length} peringatan\n`,
  );
  return report.failures.length > 0 ? 1 : 0;
}

if (
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href
)
  process.exitCode = await main(process.argv.slice(2));
