/**
 * Aturan persetujuan di browser nyata (kontrak R1a `17` §3, §4; AT-ANL-01, 02, 04 [K]).
 *
 * Server storefront sungguhan, API tiruan yang menyimpan catatan consent, dan skrip platform tiruan
 * yang melaporkan persis apa yang dapat mereka baca: alamat, judul, dan cookie. Tidak ada permintaan
 * keluar. Prasyarat: `pnpm build` dan Google Chrome (`CHROME_PATH`, default google-chrome).
 */
/* global process, URL, document, window, sessionStorage, localStorage, innerHeight, setTimeout */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { UNSAFE_createFetchRequestListener } from '@react-router/node';
import { chromium } from 'playwright-core';
import { createStorefrontHandler } from '../dist-server/server/server.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const SKU = '0192f0a0-0000-7000-8000-0000000000bb';
const SKU_B = '0192f0a0-0000-7000-8000-0000000000cc';
const TOKEN = 'c'.repeat(43);
const LABELS = { GA4: 'Google', META: 'Meta', TIKTOK: 'TikTok' };
const IDS = { GA4: 'G-AAAA1111', META: '1234567890', TIKTOK: 'CABCDEF1234567' };

const GTAG = `(function () {
  var id = new URL(document.currentScript.src).searchParams.get('id');
  var q = window.solvaGtag, set = {}, cfg = {};
  function run(a) {
    a = [].slice.call(a);
    if (a[0] === 'set') Object.assign(set, a[1]);
    if (a[0] === 'config') {
      cfg = a[2];
      if (!window['ga-disable-' + id]) document.cookie = '_ga=1; path=/' + (cfg.cookie_domain === 'none' ? '' : '; domain=induk.test');
    }
    if (a[0] === 'event' && !window['ga-disable-' + id]) {
      document.cookie = '_ga=1; path=/' + (cfg.cookie_domain === 'none' ? '' : '; domain=induk.test');
      navigator.sendBeacon('https://www.google-analytics.com/g/collect', JSON.stringify({ name: a[1], params: a[2], set: set, cfg: cfg }));
    }
  }
  var old = q.slice(); q.push = function (a) { run(a); return 0; }; old.forEach(run);
})();`;
const FBQ = `(function () {
  var n = window.fbq, auto = true, id = '';
  n.callMethod = function () {
    var a = arguments;
    if (a[0] === 'set' && a[1] === 'autoConfig') auto = a[2];
    if (a[0] === 'init') { id = a[1]; if (a[2]) auto = 'matching'; }
    if (a[0] === 'track') {
      var form = null; try { form = parent.document.title; } catch (e) { form = 'tertutup'; }
      new Image().src = 'https://www.facebook.com/tr/?' + new URLSearchParams({ d: JSON.stringify({ name: a[1], params: a[2], eid: a[3].eventID, id: id, dl: location.href, rl: document.referrer, auto: auto, push: n.disablePushState, form: form }) });
    }
  };
  n.queue.splice(0).forEach(function (a) { n.callMethod.apply(n, a); });
})();`;
const TTQ = `(function () {
  var q = window.ttq;
  function run(a) {
    if (a[0] !== 'track') return;
    navigator.sendBeacon('https://analytics.tiktok.com/api/v2/pixel', JSON.stringify({ name: a[1], params: a[2], eid: a[3].event_id, dl: location.href, rl: document.referrer }));
  }
  var old = q.splice(0); q.push = function (a) { run(a); return 0; }; old.forEach(run);
})();`;

const product = {
  id: 'p1',
  name: 'Kopi Gayo',
  slug: 'kopi-gayo',
  description: null,
  seoTitle: null,
  seoDescription: null,
  brandName: null,
  primaryCategory: null,
  media: [],
  offers: [
    {
      skuId: SKU,
      code: 'KG-250',
      name: '250 g',
      gtin13: null,
      price: '50000.0000',
      availability: 'IN_STOCK',
    },
    {
      skuId: SKU_B,
      code: 'KG-500',
      name: '500 g',
      gtin13: null,
      price: '90000.0000',
      availability: 'IN_STOCK',
    },
  ],
  price: '50000.0000',
  availability: 'IN_STOCK',
  updatedAt: '2026-12-01T00:00:00.000Z',
};
const card = {
  id: 'p1',
  name: 'Kopi Gayo',
  slug: 'kopi-gayo',
  image: null,
  price: '50000.0000',
  skuCode: 'KG-250',
  availability: 'IN_STOCK',
};

/** API tiruan dengan aturan `consent_records` yang sama dengan domain. */
function fakeApi() {
  const s = {
    active: ['GA4', 'META'],
    version: 1,
    records: new Map(),
    down: false,
    hold: null,
    qty: 0,
    gone: false,
    /** Subjek order yang sedang dibuka; `null` = tanpa persetujuan. */
    order: null,
    log: [],
  };
  const recipients = (c) =>
    s.active.filter((d) => (d === 'GA4' ? c.analytics || c.marketing : c.marketing));
  const hash = () => String(s.version).padStart(64, '0');
  const line = () => ({
    skuId: SKU,
    productId: 'p1',
    productName: 'Kopi Gayo',
    productSlug: 'kopi-gayo',
    skuCode: 'KG-250',
    skuName: '250 g',
    image: null,
    qty: s.qty,
    unitPrice: '50000.0000',
    lineTotal: `${s.qty * 50000}.0000`,
    sellable: true,
    availability: 'IN_STOCK',
  });
  const cart = () => ({
    lines: s.qty > 0 ? [line()] : [],
    subtotal: `${s.qty * 50000}.0000`,
    hasUnsellable: false,
    expiresAt: null,
  });
  const ok = (data) => ({ ok: true, data });
  const api = {
    s,
    async call(host, procedure, input = {}) {
      if (procedure.startsWith('consent.') && procedure !== 'consent.settings') {
        if (s.hold !== null) await s.hold;
        if (s.down) return { ok: false, status: 502, code: 'BAD_GATEWAY' };
      }
      switch (procedure) {
        case 'context.get':
          return ok({ storefrontId: host, name: 'Toko', primaryDomain: null, isPrimaryHost: true });
        case 'consent.settings':
          if (s.active.length === 0) return ok({ enabled: false });
          return ok({
            enabled: true,
            policyVersion: `1.${s.version}`,
            noticeHash: hash(),
            notice: {
              title: 'Privasi Anda',
              intro: 'Uji.',
              necessary: { label: 'Diperlukan', purpose: 'Selalu.' },
              categories: [
                { key: 'analytics', label: 'Analytics', purpose: 'Ukur.', recipients: ['Google'] },
                {
                  key: 'marketing',
                  label: 'Pemasaran',
                  purpose: 'Iklan.',
                  recipients: s.active.map((d) => LABELS[d]),
                },
              ],
              change: 'Dapat diubah.',
              privacyPolicyUrl: 'https://toko.example/privasi',
            },
            tags: s.active.map((destination) => ({ destination, publicId: IDS[destination] })),
          });
        case 'consent.check':
          return ok({ categories: s.records.get(input.subjectRef)?.categories ?? null });
        case 'consent.withdrawForOrder': {
          const r = s.records.get(s.order);
          r.categories = { analytics: false, marketing: false };
          s.withdrawn = true;
          return ok({ withdrawn: true });
        }
        case 'consent.record': {
          const old = s.records.get(input.subjectRef);
          const want = input.categories;
          const out = (subjectRef, r) =>
            ok({
              subjectRef,
              categories: r.categories,
              policyVersion: r.version,
              grantedAt: new Date().toISOString(),
            });
          const none = ok({
            subjectRef: null,
            categories: { analytics: false, marketing: false },
            policyVersion: null,
            grantedAt: null,
          });
          const fresh = input.reduceOnly !== true && input.noticeHash === hash();
          let next;
          if (fresh)
            next = { categories: want, recipients: recipients(want), version: `1.${s.version}` };
          else if (old !== undefined) {
            const c = {
              analytics: old.categories.analytics && want.analytics,
              marketing: old.categories.marketing && want.marketing,
            };
            next = { ...old, categories: c };
          } else if (input.reduceOnly === true || !(want.analytics || want.marketing)) return none;
          else
            return {
              ok: false,
              status: 409,
              code: 'CONFLICT',
              details: { reason: 'NOTICE_OUTDATED' },
            };
          const subject = old === undefined ? randomUUID() : input.subjectRef;
          s.records.set(subject, next);
          s.log.push(next);
          return out(subject, next);
        }
        case 'account.accessInfo':
          return ok({ requestId: 'r1', email: 'ani@contoh.test', purpose: 'ACTIVATE' });
        case 'catalog.product':
          return ok(s.gone ? { kind: 'NOT_FOUND' } : { kind: 'FOUND', product });
        case 'catalog.home':
          return ok({ categories: [], products: [card] });
        case 'catalog.search':
          return ok({ products: [card], total: 1, page: 1, pageSize: 24 });
        case 'catalog.liveOffer':
          return ok(
            input.skuIds.map((skuId) => ({ skuId, price: '50000.0000', status: 'IN_STOCK' })),
          );
        case 'cart.get':
          return ok(cart());
        case 'cart.setLine':
          s.qty = input.qty;
          return ok({ cartToken: TOKEN, cart: cart() });
        case 'checkout.options':
          return ok({
            guestCheckoutEnabled: true,
            captchaMode: 'OFF',
            captchaSiteKey: null,
            transferReady: true,
            shippingMethods: [
              {
                id: 'm1',
                code: 'AMBIL',
                name: 'Ambil',
                methodType: 'PICKUP',
                fee: '0.0000',
                pickupNote: null,
                requiresAddress: false,
              },
            ],
            maxQtyPerSku: 10,
            paymentDeadlineHours: 24,
            cart: cart(),
          });
        case 'order.checkout':
          return ok({ orderId: 'o1', orderNumber: 'SO-2026-000001', orderToken: 'o'.repeat(43) });
        case 'order.view':
          return ok({
            orderId: 'o1',
            orderNumber: 'SO-2026-000001',
            status: 'PLACED',
            placedAt: null,
            paymentDeadlineAt: null,
            customer: { email: 'b***@contoh.test', phone: '081***7890', fullName: 'Budi S.' },
            shipping: {
              name: 'Ambil',
              methodType: 'PICKUP',
              fee: '0.0000',
              pickupNote: null,
              city: null,
              province: null,
            },
            lines: [
              {
                skuCode: 'KG-250',
                productName: 'Kopi Gayo',
                skuName: '250 g',
                qty: s.qty,
                unitPrice: '50000.0000',
                lineTotal: `${s.qty * 50000}.0000`,
              },
            ],
            totals: {
              subtotal: `${s.qty * 50000}.0000`,
              shipping: '15000.0000',
              tax: '11000.0000',
              total: '0.0000',
              pricesIncludeTax: false,
            },
            payment: null,
            trackingConsent: s.order === null ? null : s.withdrawn ? 'WITHDRAWN' : 'GRANTED',
          });
        default:
          return { ok: false, status: 404, code: 'NOT_FOUND' };
      }
    },
  };
  return api;
}

describe('S11 persetujuan di browser', () => {
  let build;
  let browser;
  let server;
  let api;
  let ctx;
  let sent;
  let scripts;
  let errors;
  let clock;
  let A;
  let B;

  before(async () => {
    build = await import(join(root, 'build', 'server', 'index.js'));
    browser = await chromium.launch({
      executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome',
      // Default Playwright mematikan bfcache, padahal BRW-07 memerlukannya.
      ignoreDefaultArgs: ['--disable-back-forward-cache'],
      args: ['--no-sandbox', '--host-resolver-rules=MAP *.induk.test 127.0.0.1'],
    });
  });
  after(async () => {
    await browser?.close();
  });

  beforeEach(async () => {
    api = fakeApi();
    clock = 0;
    const handler = createStorefrontHandler({
      build,
      api,
      cache: null,
      assetsDir: join(root, 'build', 'client'),
      cdnBaseUrl: 'http://cdn.induk.test',
      production: false,
      scheme: 'http',
      log: () => {},
      now: () => Date.now() + clock,
    });
    server = createServer(UNSAFE_createFetchRequestListener(handler));
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address();
    A = `http://toko-a.induk.test:${port}`;
    B = `http://toko-b.induk.test:${port}`;
    [sent, scripts, errors] = [[], [], []];
    ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    await ctx.route('**/*', async (route) => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.hostname.startsWith('toko-')) return route.continue();
      const js = (body) => {
        scripts.push(url.hostname);
        return route.fulfill({ contentType: 'text/javascript', body });
      };
      if (url.pathname === '/gtag/js') return js(GTAG);
      if (url.pathname.endsWith('/fbevents.js')) return js(FBQ);
      if (url.pathname.endsWith('/pixel/events.js')) return js(TTQ);
      const data = url.searchParams.get('d') ?? req.postData();
      const to = {
        'www.google-analytics.com': 'GA4',
        'www.facebook.com': 'META',
        'analytics.tiktok.com': 'TIKTOK',
      }[url.hostname];
      if (to !== undefined)
        sent.push({ to, ...JSON.parse(data), referer: req.headers()['referer'] });
      return route.fulfill({ status: 204, body: '' });
    });
  });
  afterEach(async () => {
    await ctx.close();
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    assert.deepEqual(errors, []);
  });

  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const settle = () => wait(400);
  async function open(path, base = A) {
    const page = await ctx.newPage();
    page.setDefaultTimeout(8000);
    page.on('pageerror', (e) => errors.push(String(e)));
    await page.goto(base + path);
    return page;
  }
  const button = (page, name) => page.getByRole('button', { name, exact: true });
  const banner = (page) => page.getByRole('heading', { name: 'Privasi Anda' });
  const status = (page) => page.locator('footer [role=status]').innerText();
  const names = (to) => sent.filter((e) => e.to === to).map((e) => e.name);
  const cookies = async () =>
    Object.fromEntries((await ctx.cookies()).map((c) => [`${c.name}@${c.domain}`, c.value]));
  const reload = async (page) => {
    await page.reload();
    await settle();
  };
  async function accept(page, name = 'Terima semua') {
    await banner(page).waitFor();
    await button(page, name).click();
    await banner(page).waitFor({ state: 'detached' });
    await settle();
  }
  /** Ubah pilihan lewat "Atur"; menunggu lewat dari batas klik ganda. */
  async function customize(page, choice) {
    if ((await banner(page).count()) === 0) await button(page, 'Pengaturan privasi').click();
    await button(page, 'Atur').click();
    await page.getByLabel('Analytics').setChecked(choice.analytics);
    await page.getByLabel('Pemasaran').setChecked(choice.marketing);
    await wait(650);
    await button(page, 'Simpan pilihan').click();
  }

  it('BRW-01 [K]: sebelum memilih, menutup, dan menolak: tidak ada pelacakan', async () => {
    const page = await open('/produk/kopi-gayo?utm_source=ig&fbclid=K1');
    await banner(page).waitFor();
    await settle();
    const quiet = async (label) => {
      assert.deepEqual([sent, scripts], [[], []], label);
      assert.equal(await page.evaluate(() => typeof window.dataLayer), 'undefined', label);
    };
    await quiet('sebelum memilih');
    assert.deepEqual(await cookies(), {});
    const looks = await page.locator('.consent-actions button').evaluateAll((all) =>
      all.map((b) => {
        const c = window.getComputedStyle(b);
        return [c.backgroundColor, c.color, c.fontSize, c.fontWeight, b.offsetWidth].join();
      }),
    );
    assert.deepEqual([looks.length, new Set(looks).size], [3, 1], 'ketiga tombol setara');
    await button(page, 'Atur').click();
    for (const box of await page.getByRole('checkbox').all())
      assert.equal(await box.isChecked(), false);
    await button(page, 'Tutup tanpa memilih').click();
    await reload(page);
    await banner(page).waitFor();
    await quiet('menutup bukan persetujuan');
    await accept(page, 'Tolak semua');
    for (const path of ['/', '/cari?q=kopi', '/keranjang']) {
      await page.goto(A + path);
      await settle();
      assert.equal(await banner(page).count(), 0);
      await quiet(path);
    }
    assert.deepEqual(Object.keys(await cookies()), ['solva_consent@toko-a.induk.test']);
    assert.equal(await page.evaluate(() => sessionStorage.getItem('solva_landing')), null);
  });

  it('BRW-02 [K]: alur belanja: setiap event sekali, tanpa query, judul, atau data pribadi', async () => {
    api.s.active = ['GA4', 'META', 'TIKTOK'];
    const page = await open('/produk/kopi-gayo?utm_source=ig&fbclid=K1&q=RAHASIA');
    await accept(page);
    assert.deepEqual(names('GA4'), ['page_view', 'view_item']);
    await page.getByLabel('500 g').check();
    await settle();
    assert.equal(names('GA4').filter((n) => n === 'view_item').length, 2, 'ganti varian');
    await page.locator('#q').fill('0812-3456-7890');
    await button(page, 'Cari').click();
    await page.waitForURL('**/cari?**');
    await settle();
    await page.getByRole('link', { name: /Kopi Gayo/ }).click();
    await page.waitForURL('**/produk/**');
    await page.locator('#add-qty').fill('2');
    await button(page, 'Tambah ke keranjang').click();
    await page.waitForURL('**/keranjang');
    await settle();
    await reload(page);
    await page.locator('input[name=qty]').fill('1');
    await button(page, 'Ubah').click();
    await settle();
    await page.getByRole('link', { name: 'Lanjut ke checkout' }).click();
    await page.waitForURL('**/checkout');
    await settle();
    await reload(page);
    await page.getByLabel('Email').fill('budi@contoh.test');
    await page.getByLabel('Nama lengkap').fill('Budi Santoso');
    await page.getByLabel('Nomor HP').fill('081234567890');
    await button(page, 'Buat pesanan').click();
    await page.waitForURL('**/pesanan');
    await settle();
    await reload(page);

    const count = (to, name) => names(to).filter((n) => n === name).length;
    for (const [ga, pixel] of [
      ['add_to_cart', 'AddToCart'],
      ['begin_checkout', 'InitiateCheckout'],
      ['order_placed', 'AddPaymentInfo'],
      ['search', 'Search'],
    ])
      assert.deepEqual(
        [count('GA4', ga), count('META', pixel), count('TIKTOK', pixel)],
        [1, 1, 1],
        ga,
      );
    assert.equal(count('GA4', 'view_item_list'), 1);
    const added = sent.find((e) => e.name === 'add_to_cart').params;
    assert.deepEqual(
      [added.value, added.items[0].quantity, added.items[0].item_id],
      [100000, 2, 'KG-250'],
    );
    const placed = sent.find((e) => e.name === 'order_placed').params;
    assert.deepEqual([placed.value, placed.event_id], [61000, 'order_placed:o1']);
    assert.equal(placed.order_id, 'o1');
    assert.doesNotMatch(JSON.stringify(sent), /SO-2026/, 'nomor pesanan tidak dikirim');

    const all = decodeURIComponent(JSON.stringify(sent));
    for (const secret of ['RAHASIA', '0812', 'budi@', 'Budi', 'urchase', TOKEN, 'Hasil pencarian'])
      assert.equal(all.includes(secret), false, secret);
    assert.ok(all.includes('[disembunyikan]'));
    for (const e of sent) {
      if (e.to === 'GA4') {
        assert.doesNotMatch(e.set.page_location, /[?&](?!utm_|gclid)/);
        assert.equal(e.cfg.cookie_domain, 'none');
        assert.ok([undefined, `${A}/`].includes(e.referer), e.referer);
      } else {
        const own = e.to === 'META' ? '?fbclid=K1' : '';
        // Click ID bertahan sesudah halaman pertama, dan hanya milik platformnya.
        assert.equal(e.dl, `${A}/privasi/tag${own}`);
        assert.equal(e.rl, '');
        assert.equal(e.referer, undefined);
      }
      if (e.to === 'META') assert.deepEqual([e.auto, e.push, e.form], [false, true, 'tertutup']);
    }
    assert.ok(Object.keys(await cookies()).every((k) => k.endsWith('@toko-a.induk.test')));
  });

  it('BRW-03 [K]: setuju sebagian, penarikan per kategori, dan toko lain di domain induk', async () => {
    const page = await open('/');
    await customize(page, { analytics: false, marketing: true });
    await settle();
    assert.deepEqual([...new Set(scripts)], ['connect.facebook.net']);
    await customize(page, { analytics: true, marketing: false });
    await settle();
    assert.equal(await page.locator('iframe[src*="/privasi/tag"]').count(), 0);
    await page.goto(`${A}/produk/kopi-gayo`);
    await settle();
    assert.equal(names('META').filter((n) => n === 'ViewContent').length, 0);
    assert.ok(names('GA4').includes('view_item'));
    const other = await open('/', B);
    await banner(other).waitFor();
    assert.equal(await other.evaluate(() => document.cookie), '');
    await button(page, 'Pengaturan privasi').click();
    await button(page, 'Tolak semua').click();
    await settle();
    assert.match(await status(page), /Pelacakan sudah dihentikan/);
    assert.deepEqual(Object.keys(await cookies()), ['solva_consent@toko-a.induk.test']);
    const n = sent.length;
    await page.goto(`${A}/produk/kopi-gayo`);
    await settle();
    assert.equal(sent.length, n);
  });

  it('BRW-04 [K]: tag dimuat hanya sesudah tercatat', async () => {
    api.s.down = true;
    const page = await open('/');
    await banner(page).waitFor();
    await button(page, 'Terima semua').click();
    await settle();
    assert.match(await page.getByRole('alert').innerText(), /belum tersimpan/);
    assert.deepEqual([sent, scripts], [[], []]);
    let release;
    api.s.down = false;
    api.s.hold = new Promise((r) => (release = r));
    await button(page, 'Terima semua').click();
    await settle();
    assert.deepEqual([sent, scripts], [[], []], 'selagi menunggu jawaban');
    api.s.hold = null;
    release();
    await banner(page).waitFor({ state: 'detached' });
    await settle();
    assert.equal(new Set(scripts).size, 2);
  });

  it('BRW-05 [K]: penarikan yang gagal tetap berlaku, lalu dicatat tanpa menambah penerima', async () => {
    const page = await open('/');
    await accept(page);
    api.s.down = true;
    await customize(page, { analytics: false, marketing: true });
    await settle();
    assert.match(await status(page), /Belum tercatat/);
    // Penerima baru ditambahkan sebelum penarikan itu tercatat.
    api.s.active = ['GA4', 'META', 'TIKTOK'];
    api.s.version = 2;
    clock = 60_000;
    let n = sent.length;
    await page.goto(`${A}/produk/kopi-gayo`);
    await settle();
    assert.equal(sent.length, n, 'tertahan sampai tercatat');
    api.s.down = false;
    await reload(page);
    await banner(page).waitFor();
    assert.deepEqual(
      api.s.log.at(-1).recipients,
      ['GA4', 'META'],
      'tidak pernah menyetujui TikTok',
    );
    assert.deepEqual(api.s.log.at(-1).categories, { analytics: false, marketing: true });
    n = sent.length;
    await settle();
    assert.equal(sent.length, n, 'versi baru belum disetujui');
    assert.equal(scripts.includes('analytics.tiktok.com'), false);
  });

  it('BRW-06 [K]: menarik lalu menutup tab sebelum tercatat', async () => {
    const page = await open('/');
    await accept(page);
    let release;
    api.s.hold = new Promise((r) => (release = r));
    // Permintaan tidak pernah sampai ke server.
    await page.route('**/privasi/consent', () => {});
    await button(page, 'Pengaturan privasi').click();
    await button(page, 'Tolak semua').click();
    await settle();
    assert.match(await status(page), /Menyimpan/);
    // Berhenti seketika, sebelum server menjawab.
    assert.equal(await page.locator('iframe').count(), 0);
    assert.equal((await cookies())['_ga@toko-a.induk.test'], undefined);
    await page.close();
    api.s.hold = null;
    release();
    const n = sent.length;
    await open('/produk/kopi-gayo');
    await settle();
    await settle();
    assert.equal(sent.length, n);
    assert.deepEqual(api.s.log.at(-1).categories, { analytics: false, marketing: false });
  });

  it('BRW-07 [K]: penarikan menghentikan tab lain dan halaman dari tombol Kembali', async () => {
    const one = await open('/');
    await accept(one);
    const two = await open('/');
    await settle();
    let release;
    api.s.hold = new Promise((r) => (release = r));
    await button(one, 'Pengaturan privasi').click();
    await button(one, 'Tolak semua').click();
    await settle();
    assert.equal(await two.locator('iframe').count(), 0, 'tab lain berhenti sebelum tercatat');
    api.s.hold = null;
    release();
    await settle();
    let n = sent.length;
    await two.getByRole('link', { name: /Kopi Gayo/ }).click();
    await two.waitForURL('**/produk/**');
    await settle();
    assert.equal(sent.length, n, 'tab lain');
    assert.equal((await cookies())['_ga@toko-a.induk.test'], undefined);
    await one.close();

    await button(two, 'Pengaturan privasi').click();
    await accept(two);
    await two.goto(`${A}/`);
    await settle();
    await two.evaluate(() => {
      window.addEventListener('pageshow', (e) => {
        document.documentElement.dataset.persisted = String(e.persisted);
      });
    });
    assert.equal(await two.locator('iframe').count(), 1);
    await two.goto(`${A}/keranjang`);
    await settle();
    // Ditarik di perangkat lain, jadi tidak ada event `storage` yang membantu.
    for (const r of api.s.records.values()) r.categories = { analytics: false, marketing: false };
    n = sent.length;
    // Halaman dari bfcache tidak memicu `load` lagi.
    await two.goBack({ waitUntil: 'commit' });
    await settle();
    assert.equal(
      await two.evaluate(() => document.documentElement.dataset.persisted),
      'true',
      'halaman dari bfcache',
    );
    assert.equal(sent.length, n, 'tombol Kembali');
    assert.equal(await two.locator('iframe').count(), 0);
    await two.getByRole('link', { name: /Kopi Gayo/ }).click();
    await two.getByRole('heading', { name: 'Kopi Gayo', level: 1 }).waitFor();
    await settle();
    assert.equal(sent.length, n);
  });

  it('BRW-08 [K]: penarikan di perangkat lain menghentikan browser ini', async () => {
    const page = await open('/');
    await accept(page);
    for (const r of api.s.records.values()) r.categories = { analytics: false, marketing: false };
    const n = sent.length;
    await reload(page);
    assert.equal(sent.length, n);
    assert.equal(await banner(page).count(), 0);
    assert.deepEqual(Object.keys(await cookies()), ['solva_consent@toko-a.induk.test']);
    api.s.records.clear();
    await ctx.addCookies([
      {
        name: 'solva_consent',
        url: A,
        value: `1~${randomUUID()}~1.1~11~${Math.floor(Date.now() / 1000)}~-`,
      },
    ]);
    await reload(page);
    await banner(page).waitFor();
    assert.equal(sent.length, n, 'cookie karangan');
  });

  it('BRW-09 [K]: penerima bertambah saat halaman terbuka: ditanya lagi, menolak langsung berlaku', async () => {
    const page = await open('/');
    await banner(page).waitFor();
    api.s.active = ['GA4', 'META', 'TIKTOK'];
    api.s.version = 2;
    await button(page, 'Terima semua').click();
    await page.getByText('baru berubah').waitFor();
    assert.deepEqual([sent, scripts], [[], []]);
    assert.match(await page.locator('.consent').innerText(), /TikTok/);
    await accept(page);
    assert.ok(names('TIKTOK').length === 0 && scripts.includes('analytics.tiktok.com'));

    const other = await open('/', B);
    await banner(other).waitFor();
    api.s.version = 3;
    await accept(other, 'Tolak semua');
    assert.equal(await other.getByRole('alert').count(), 0);
  });

  it('BRW-10 [K]: tidak ada tag atau banner di halaman galat dan tautan bertoken', async () => {
    const page = await open('/');
    await accept(page);
    const n = [sent.length, scripts.length];
    const bad = await open(`/pesanan/akses/${'x'.repeat(43)}`);
    await settle();
    assert.equal(await bad.getByText('Pengaturan privasi').count(), 0);
    await bad.goto(`${A}/tidak-ada`);
    await settle();
    assert.deepEqual([sent.length, scripts.length], n);
    // Galat lewat navigasi klien: dokumen yang sama, jadi tag harus dihentikan.
    api.s.gone = true;
    await page.getByRole('link', { name: /Kopi Gayo/ }).click();
    await page.getByRole('heading', { name: 'Halaman tidak ditemukan' }).waitFor();
    await settle();
    assert.equal(await page.locator('iframe').count(), 0);
    assert.deepEqual([sent.length, scripts.length], n);
    assert.equal(await page.evaluate(() => window['ga-disable-G-AAAA1111']), true);
  });

  it('BRW-15 [K]: halaman password akun tanpa tag, dan keluar memuat dokumen baru', async () => {
    const page = await open('/');
    await accept(page);
    await settle();
    const n = [sent.length, scripts.length];
    const form = await open(`/akun/akses/${'a'.repeat(43)}`);
    await form.getByRole('heading', { name: 'Aktifkan akun' }).waitFor();
    await settle();
    assert.equal(new URL(form.url()).pathname, '/akun/password');
    assert.equal(await form.getByText('Pengaturan privasi').count(), 0);
    assert.equal(await form.locator('iframe').count(), 0);
    assert.deepEqual([sent.length, scripts.length], n);
    // Pencarian di header biasanya navigasi klien; dari halaman ini harus dokumen baru.
    await form.evaluate(() => (window.halamanPassword = true));
    await form.getByRole('searchbox').fill('kopi');
    await form.getByRole('button', { name: 'Cari' }).click();
    await form.waitForURL(/\/cari\?q=kopi/);
    assert.equal(await form.evaluate(() => window.halamanPassword), undefined);
  });

  it('BRW-14 [K]: menarik dari /pesanan menghentikan semua tab browser yang sama', async () => {
    const page = await open('/');
    await accept(page);
    const other = await open('/');
    await settle();
    assert.equal(await other.locator('iframe').count(), 1);
    api.s.order = [...api.s.records.keys()][0];
    await ctx.addCookies([{ name: 'solva_order', value: 'o'.repeat(43), url: A }]);
    await page.goto(`${A}/pesanan`);
    await settle();
    await button(page, 'Pengaturan privasi').click();
    await page.getByRole('link', { name: 'Persetujuan untuk pesanan ini' }).click();
    assert.equal(await banner(page).count(), 0);

    // Gagal dicatat: pesan tampil dan persetujuannya tetap tertulis berlaku.
    api.s.down = true;
    await button(page, 'Tarik persetujuan').click();
    await page.getByRole('alert').filter({ hasText: 'Penarikan belum tercatat' }).waitFor();
    api.s.down = false;
    await button(page, 'Tarik persetujuan').click();
    await page.getByText('Persetujuan pelacakan sudah ditarik').waitFor();
    await settle();
    const n = sent.length;
    assert.equal(await page.locator('iframe').count(), 0);
    assert.equal(await other.locator('iframe').count(), 0, 'tab lain');
    await other.getByRole('link', { name: /Kopi Gayo/ }).click();
    await other.getByRole('heading', { name: 'Kopi Gayo', level: 1 }).waitFor();
    await settle();
    assert.equal(sent.length, n);
    const left = Object.keys(await cookies()).filter((c) => /^_ga|solva_attr/.test(c));
    assert.deepEqual(left, []);
    assert.equal(await banner(page).count(), 0, 'tidak ditanya lagi');
  });

  it('BRW-14 [K]: tab lain juga berhenti bila tujuannya sudah mati atau catatannya hilang', async () => {
    for (const change of [() => (api.s.active = []), () => api.s.records.clear()]) {
      api.s.active = ['GA4', 'META'];
      clock += 31_000; // lewat dari memo pengaturan
      const page = await open('/');
      if ((await cookies())['solva_consent@toko-a.induk.test'] === undefined) await accept(page);
      const other = await open('/');
      await settle();
      assert.equal(await other.locator('iframe').count(), 1);
      change();
      clock += 31_000;
      await reload(page);
      const n = sent.length;
      assert.equal(await other.locator('iframe').count(), 0);
      await other.getByRole('link', { name: /Kopi Gayo/ }).click();
      await other.getByRole('heading', { name: 'Kopi Gayo', level: 1 }).waitFor();
      await settle();
      assert.equal(sent.length, n);
      await Promise.all([page.close(), other.close()]);
    }
  });

  it('BRW-13 [K]: bingkai Pixel hanya menerima pesan dari halaman toko', async () => {
    const page = await open('/');
    await accept(page);
    const frame = page.locator('iframe[src*="/privasi/tag"]');
    assert.equal(await frame.getAttribute('sandbox'), 'allow-scripts');
    const n = sent.length;
    await page.evaluate(() => {
      const f = document.createElement('iframe');
      f.srcdoc = `<script>
        for (let i = 0; i < parent.frames.length; i += 1)
          parent.frames[i].postMessage({ event: { name: 'Palsu', id: 'x', params: {} } }, '*');
      </script>`;
      document.body.append(f);
    });
    await settle();
    assert.equal(sent.length, n);
  });

  it('BRW-11: begin_checkout sesudah persetujuan datang belakangan; klik ganda "Atur"', async () => {
    api.s.qty = 1;
    await ctx.addCookies([{ name: 'solva_cart', value: TOKEN, url: A }]);
    const page = await open('/checkout');
    await banner(page).waitFor();
    await page.getByRole('link', { name: 'Kembali ke keranjang' }).click();
    await page.waitForURL('**/keranjang');
    await button(page, 'Atur').dblclick();
    await settle();
    assert.equal(await banner(page).count(), 1, 'klik kedua tidak menyimpan');
    assert.equal(api.s.log.length, 0);
    await accept(page);
    await page.getByRole('link', { name: 'Lanjut ke checkout' }).click();
    await page.waitForURL('**/checkout');
    await settle();
    assert.equal(names('GA4').filter((x) => x === 'begin_checkout').length, 1);
  });

  it('BRW-12: layar kecil, fokus, dan tujuan yang dimatikan semua', async () => {
    api.s.qty = 1;
    await ctx.addCookies([{ name: 'solva_cart', value: TOKEN, url: A }]);
    const page = await open('/checkout');
    await page.setViewportSize({ width: 360, height: 640 });
    await banner(page).waitFor();
    const top = () =>
      page.evaluate(() => document.querySelector('.consent').getBoundingClientRect().top);
    const submit = button(page, 'Buat pesanan');
    await submit.focus();
    const box = await submit.boundingBox();
    assert.ok(box.y + box.height <= (await top()), 'tombol yang difokus tidak tertutup banner');
    assert.ok(
      await page
        .locator('.consent-actions button')
        .evaluateAll((all) => all.every((b) => b.getBoundingClientRect().bottom <= innerHeight)),
      'ketiga tombol terlihat tanpa menggulir',
    );
    await accept(page);
    assert.equal(
      await page.evaluate(() => document.activeElement.textContent),
      'Pengaturan privasi',
    );
    api.s.active = [];
    clock = 60_000;
    const n = sent.length;
    await reload(page);
    assert.equal(sent.length, n);
    assert.deepEqual(Object.keys(await cookies()), ['solva_cart@toko-a.induk.test']);
    assert.equal(await page.evaluate(() => localStorage.length), 0);
  });

  it('BRW-15: gambar produk tampil 1:1 walau atribut ukurannya lebih besar dari layar', async () => {
    const page = await open('/');
    await page.setViewportSize({ width: 390, height: 800 });
    const sizes = await page.evaluate(() =>
      [480, 960].map((n) => {
        const img = document.createElement('img');
        Object.assign(img, { className: 'media', width: n, height: n });
        document.querySelector('main').append(img);
        return [img.offsetWidth, img.offsetHeight];
      }),
    );
    for (const [w, h] of sizes) {
      assert.ok(w > 0 && w <= 390, String(w));
      assert.equal(h, w);
    }
  });
});
