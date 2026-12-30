/**
 * Consent, sumber kunjungan, dan event browser (kontrak R1a `17` §3, §4, §6), dengan API tiruan.
 * Prasyarat: `pnpm build`. Tag di browser nyata dicoba terpisah dan dicatat di PR.
 *
 *   PRV-01 [K]  /privasi/pengaturan: tanpa cookie baru, pilihan hanya untuk versi yang berlaku.
 *   PRV-02 [K]  /privasi/consent: cookie HttpOnly sesudah tercatat; Origin wajib; versi lama; batas laju.
 *   PRV-03 [K]  API putus: persetujuan tidak berlaku, penarikan berlaku dan ditandai tertunda.
 *   PRV-04 [K]  Atribusi: saringan, path bertoken, izin per kolom, sentuhan terakhir.
 *   PRV-05 [K]  Bingkai Pixel: sandbox tanpa same-origin; HTML toko tidak memuat id atau tag.
 *   PRV-06      Penanda add_to_cart dan order_placed: sekali, dan hanya sesudah persetujuan.
 *   PRV-08 [K]  Checkout meneruskan sumber kunjungan hanya sesudah persetujuan.
 *   PRV-07 [K]  Kamus event: tanpa purchase, istilah disamarkan, padanan platform.
 */
/* global Request, URLSearchParams, Buffer */
import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  decodeAttribution,
  encodeAttribution,
  readLanding,
  restrictAttribution,
  sanitizeAttribution,
} from '../dist-server/app/lib/attribution.js';
import { decodeConsent } from '../dist-server/app/lib/consent-cookie.js';
import * as events from '../dist-server/app/lib/events.js';
import { createStorefrontHandler } from '../dist-server/server/server.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
let build;
before(async () => {
  build = await import(join(root, 'build', 'server', 'index.js'));
});

const SUBJECT = '0192f0a0-0000-4000-8000-0000000000aa';
const SKU = '0192f0a0-0000-7000-8000-0000000000bb';
const TOKEN = 'c'.repeat(43);
const HASH = 'a'.repeat(64);
const NOW = Date.parse('2026-12-29T00:00:00Z');
const SETTINGS = {
  enabled: true,
  policyVersion: '1.2',
  noticeHash: HASH,
  notice: { title: 'Privasi Anda' },
  tags: [{ destination: 'META', publicId: '1234567890' }],
};
const cart = {
  lines: [
    {
      skuId: SKU,
      productId: 'p1',
      productName: 'Kopi',
      productSlug: 'kopi',
      skuCode: 'KG-250',
      skuName: '250 g',
      image: null,
      qty: 3,
      unitPrice: '50000.0000',
      lineTotal: '150000.0000',
      sellable: true,
      availability: 'IN_STOCK',
    },
  ],
  subtotal: '150000.0000',
  hasUnsellable: false,
  expiresAt: null,
};

function setup(over = {}) {
  const calls = [];
  const api = {
    calls,
    async call(host, procedure, input = {}, options = {}) {
      calls.push({ host, procedure, input, options });
      if (over[procedure]) return over[procedure](input);
      switch (procedure) {
        case 'context.get':
          return {
            ok: true,
            data: { storefrontId: 's', name: 'Toko', primaryDomain: 'a.test', isPrimaryHost: true },
          };
        case 'consent.settings':
          return { ok: true, data: SETTINGS };
        case 'consent.record':
          return {
            ok: true,
            data: {
              subjectRef: input.subjectRef ?? SUBJECT,
              categories: input.categories,
              policyVersion: input.policyVersion,
              grantedAt: new Date(NOW).toISOString(),
            },
          };
        case 'consent.check':
          return { ok: true, data: { categories: { analytics: true, marketing: false } } };
        case 'cart.get':
          return { ok: true, data: cart };
        case 'order.checkout':
          return {
            ok: true,
            data: { orderId: 'o1', orderNumber: 'SO-1', orderToken: 'o'.repeat(43) },
          };
        case 'cart.setLine':
          return { ok: true, data: { cartToken: TOKEN, cart } };
        case 'catalog.home':
          return { ok: true, data: { categories: [], products: [] } };
        default:
          return { ok: false, status: 404, code: 'NOT_FOUND' };
      }
    },
  };
  const h = createStorefrontHandler({
    build,
    api,
    cache: null,
    assetsDir: join(root, 'build', 'client'),
    cdnBaseUrl: 'https://cdn.test',
    production: true,
    log: () => {},
    now: () => NOW,
  });
  const cookieHeader = (jar) => ({
    cookie: Object.entries(jar)
      .map(([k, v]) => `${k}=${v}`)
      .join('; '),
  });
  return {
    calls,
    get: (path, jar = {}) => h(new Request(`http://a.test${path}`, { headers: cookieHeader(jar) })),
    post: (path, body, jar = {}, headers = {}) =>
      h(
        new Request(`http://a.test${path}`, {
          method: 'POST',
          headers: {
            origin: 'https://a.test',
            'content-type': 'application/json',
            'x-solva-client-addr': '10.0.0.2',
            ...cookieHeader(jar),
            ...headers,
          },
          body: typeof body === 'string' ? body : JSON.stringify(body),
        }),
      ),
  };
}

/** Cookie yang ditulis respons: nama → { value, attributes }. */
function setCookies(res) {
  return Object.fromEntries(
    res.headers.getSetCookie().map((c) => {
      const [pair, ...attributes] = c.split('; ');
      const eq = pair.indexOf('=');
      return [pair.slice(0, eq), { value: pair.slice(eq + 1), attributes: attributes.join('; ') }];
    }),
  );
}
const consent = (bits, { version = '1.2', at = NOW, subject = SUBJECT, pending = '-' } = {}) =>
  `1~${subject}~${version}~${bits}~${String(Math.floor(at / 1000))}~${pending}`;
const wish = (analytics, marketing, extra = {}) => ({
  categories: { analytics, marketing },
  policyVersion: '1.2',
  noticeHash: HASH,
  ...extra,
});
const LANDING = { utm_source: 'ig', fbclid: 'KLIK', path: '/produk/kopi' };

describe('S11 rute privasi', () => {
  it('PRV-01: pengaturan tanpa cookie baru; pilihan hanya untuk versi yang berlaku', async () => {
    const { get, calls } = setup();
    const choiceWith = async (value) =>
      (await (await get('/privasi/pengaturan', { solva_consent: value })).json()).choice;
    const first = await get('/privasi/pengaturan');
    assert.equal(first.headers.get('cache-control'), 'no-store');
    assert.deepEqual(first.headers.getSetCookie(), []);
    const body = await first.json();
    assert.deepEqual([body.choice, body.pending], [null, null]);
    assert.deepEqual(await choiceWith(consent('10')), { analytics: true, marketing: false });
    assert.deepEqual(await choiceWith(consent('00')), { analytics: false, marketing: false });
    assert.equal(await choiceWith(consent('11', { at: NOW + 86_400_000 })), null, 'masa depan');
    assert.equal(await choiceWith(consent('11', { version: '1.1' })), null, 'penerima bertambah');
    assert.equal(await choiceWith(consent('11', { at: NOW - 366 * 86_400_000 })), null, '12 bulan');
    assert.equal(await choiceWith(consent('11', { pending: 'p' })), null, 'penarikan tertunda');
    assert.equal(await choiceWith('1~rusak'), null);
    assert.equal(calls.filter((c) => c.procedure === 'consent.settings').length, 1, 'memo 30 dtk');
    const off = setup({ 'consent.settings': () => ({ ok: true, data: { enabled: false } }) });
    const jar = { solva_consent: consent('11'), solva_attr: encodeAttribution(LANDING) };
    const none = await off.get('/privasi/pengaturan', jar);
    assert.deepEqual(await none.json(), { enabled: false, reduced: true }, 'tab lain diberi tahu');
    assert.equal((await (await off.get('/privasi/pengaturan')).json()).reduced, false);
    assert.deepEqual(Object.keys(setCookies(none)).sort(), ['solva_attr', 'solva_consent']);
  });

  it('PRV-01: pilihan yang berlaku dari consent_records, bukan cookie', async () => {
    const jar = { solva_consent: consent('11'), solva_attr: encodeAttribution(LANDING) };
    const show = async (categories) => {
      const { get } = setup({ 'consent.check': () => ({ ok: true, data: { categories } }) });
      const res = await get('/privasi/pengaturan', jar);
      return { body: await res.json(), cookies: setCookies(res) };
    };
    // Pemasaran ditarik di perangkat lain.
    const less = await show({ analytics: true, marketing: false });
    assert.deepEqual(less.body.choice, { analytics: true, marketing: false });
    assert.deepEqual(less.body.clicks, {});
    assert.match(less.cookies.solva_consent.value, /~10~/);
    assert.equal(decodeAttribution(less.cookies.solva_attr.value).fbclid, undefined);
    // Subjek karangan atau tidak dikenal.
    const forged = await show(null);
    assert.equal(forged.body.choice, null);
    assert.match(forged.cookies.solva_consent.attributes, /Max-Age=0/);
    const same = await show({ analytics: true, marketing: true });
    assert.deepEqual([same.body.clicks, same.cookies], [{ fbclid: 'KLIK' }, {}]);
    const down = setup({ 'consent.check': () => ({ ok: false, status: 502, code: 'X' }) });
    const r = await down.get('/privasi/pengaturan', jar);
    assert.deepEqual(
      [r.status, r.headers.getSetCookie()],
      [502, []],
      'tidak pasti = tidak dilacak',
    );
  });

  it('PRV-02: jawaban server yang menentukan, bukan permintaan', async () => {
    const { post } = setup({
      'consent.record': () => ({
        ok: true,
        data: {
          subjectRef: SUBJECT,
          categories: { analytics: true, marketing: false },
          policyVersion: '1.1',
          grantedAt: new Date(NOW - 86_400_000).toISOString(),
        },
      }),
    });
    const res = await post('/privasi/consent', wish(true, true, { landing: LANDING }));
    assert.deepEqual((await res.json()).choice, { analytics: true, marketing: false });
    const c = setCookies(res);
    const saved = decodeConsent(c.solva_consent.value, NOW / 1000);
    assert.deepEqual(
      [saved.choice, saved.policyVersion, saved.grantedAt],
      [{ analytics: true, marketing: false }, '1.1', NOW / 1000 - 86_400],
    );
    assert.equal(decodeAttribution(c.solva_attr.value).fbclid, undefined);
  });

  it('PRV-03: kirim ulang hanya mengurangi; versi baru dibaca sesudah ditolak', async () => {
    const plain = setup();
    await plain.post('/privasi/consent', wish(false, false, { retry: true }));
    assert.equal(plain.calls.at(-1).input.reduceOnly, true);
    await plain.post('/privasi/consent', wish(false, false));
    assert.equal(plain.calls.at(-1).input.reduceOnly, undefined);
    const outdated = setup({
      'consent.record': () => ({
        ok: false,
        status: 409,
        code: 'CONFLICT',
        details: { reason: 'NOTICE_OUTDATED' },
      }),
    });
    const reads = () => outdated.calls.filter((c) => c.procedure === 'consent.settings').length;
    await outdated.get('/privasi/pengaturan');
    await outdated.post('/privasi/consent', wish(true, true));
    await outdated.get('/privasi/pengaturan');
    assert.equal(reads(), 2);
  });

  it('PRV-02: pilihan dicatat dulu, lalu cookie HttpOnly', async () => {
    const { post, calls } = setup();
    const res = await post('/privasi/consent', wish(true, true, { landing: LANDING }));
    assert.equal(res.status, 200);
    const c = setCookies(res);
    for (const name of ['solva_consent', 'solva_attr'])
      assert.match(c[name].attributes, /^Path=\/; Max-Age=\d+; HttpOnly; SameSite=Lax; Secure$/);
    assert.deepEqual(decodeConsent(c.solva_consent.value, NOW / 1000), {
      subjectRef: SUBJECT,
      policyVersion: '1.2',
      choice: { analytics: true, marketing: true },
      grantedAt: NOW / 1000,
      pending: false,
    });
    assert.deepEqual(decodeAttribution(c.solva_attr.value), LANDING);
    const call = calls.find((x) => x.procedure === 'consent.record');
    assert.deepEqual([call.input.subjectRef, call.options.forwardedFor], [null, '10.0.0.2']);

    const less = await post('/privasi/consent', wish(true, false), {
      solva_consent: consent('11'),
      solva_attr: encodeAttribution(LANDING),
    });
    assert.equal(calls.at(-1).input.subjectRef, SUBJECT);
    assert.deepEqual(decodeAttribution(setCookies(less).solva_attr.value), {
      utm_source: 'ig',
      path: '/produk/kopi',
    });
    const none = await post('/privasi/consent', wish(false, false), {
      solva_consent: consent('11'),
      solva_attr: encodeAttribution(LANDING),
    });
    assert.match(setCookies(none).solva_attr.attributes, /Max-Age=0/);

    for (const [status, body, headers] of [
      [403, wish(true, true), { origin: 'https://jahat.test' }],
      [403, wish(true, true), { origin: 'http://a.test' }],
      [415, wish(true, true), { 'content-type': 'text/plain' }],
      [400, '{', {}],
      [400, { ...wish(true, true), categories: { analytics: 'ya' } }, {}],
      [400, { ...wish(true, true), noticeHash: 'x' }, {}],
      [413, `{"a":"${'x'.repeat(9000)}"}`, {}],
    ]) {
      const r = await post('/privasi/consent', body, {}, headers);
      assert.equal(r.status, status);
      assert.deepEqual(r.headers.getSetCookie(), []);
    }
    const bare = await setup().get('/privasi/consent');
    assert.equal(bare.status, 405);
  });

  it('PRV-02: teks lama dan batas laju', async () => {
    const outdated = setup({
      'consent.record': () => ({
        ok: false,
        status: 409,
        code: 'CONFLICT',
        details: { reason: 'NOTICE_OUTDATED' },
      }),
    });
    const r = await outdated.post('/privasi/consent', wish(true, true));
    assert.deepEqual([r.status, (await r.json()).reason], [409, 'NOTICE_OUTDATED']);
    assert.deepEqual(r.headers.getSetCookie(), []);
    const limited = setup({
      'consent.record': () => ({ ok: false, status: 429, code: 'RATE_LIMITED' }),
    });
    const yes = await limited.post('/privasi/consent', wish(true, false));
    assert.deepEqual([yes.status, yes.headers.getSetCookie()], [429, []]);
    const no = await limited.post('/privasi/consent', wish(false, false));
    assert.equal(no.status, 200, 'menolak selalu berlaku');
    assert.equal(decodeConsent(setCookies(no).solva_consent.value, NOW / 1000).subjectRef, null);
  });

  it('PRV-03: API putus', async () => {
    for (const fail of [
      () => ({ ok: false, status: 502, code: 'BAD_GATEWAY' }),
      () => {
        throw new Error('timeout');
      },
    ]) {
      const { post } = setup({ 'consent.record': fail });
      const yes = await post('/privasi/consent', wish(true, true));
      assert.deepEqual([yes.status, yes.headers.getSetCookie()], [502, []], 'tidak berlaku');
      const more = await post('/privasi/consent', wish(true, true), {
        solva_consent: consent('10'),
      });
      assert.deepEqual(more.headers.getSetCookie(), [], 'yang lama tidak hilang');
      const swap = await post('/privasi/consent', wish(true, false), {
        solva_consent: consent('01'),
      });
      assert.deepEqual(
        decodeConsent(setCookies(swap).solva_consent.value, NOW / 1000).choice,
        { analytics: false, marketing: false },
        'yang ditambah tidak berlaku',
      );
      const less = await post('/privasi/consent', wish(true, false), {
        solva_consent: consent('11'),
        solva_attr: encodeAttribution(LANDING),
      });
      assert.equal(less.status, 502);
      const c = setCookies(less);
      const saved = decodeConsent(c.solva_consent.value, NOW / 1000);
      assert.deepEqual(
        [saved.choice, saved.pending, saved.subjectRef],
        [{ analytics: true, marketing: false }, true, SUBJECT],
      );
      assert.equal(decodeAttribution(c.solva_attr.value).fbclid, undefined);
    }
  });

  it('PRV-04: atribusi kunjungan berikutnya menurut consent_records', async () => {
    const { post, calls } = setup();
    const visit = (landing, jar) => post('/privasi/atribusi', { landing }, jar);
    const jar = { solva_consent: consent('11'), solva_attr: encodeAttribution(LANDING) };
    const second = await visit({ utm_source: 'tiktok', ttclid: 'K2', path: '/' }, jar);
    // Server menjawab hanya Analytics yang masih disetujui, walau cookie berkata lain.
    assert.deepEqual(decodeAttribution(setCookies(second).solva_attr.value), {
      utm_source: 'tiktok',
      path: '/',
    });
    const asked = calls.filter((c) => c.procedure === 'consent.check').length;
    for (const [landing, j] of [
      [{ path: '/' }, jar],
      [LANDING, {}],
      [LANDING, { solva_consent: consent('00') }],
      [LANDING, { solva_consent: consent('11', { pending: 'p' }) }],
    ])
      assert.deepEqual((await visit(landing, j)).headers.getSetCookie(), []);
    assert.equal(calls.filter((c) => c.procedure === 'consent.check').length, asked);
    const gone = setup({ 'consent.check': () => ({ ok: true, data: { categories: null } }) });
    const cleared = await gone.post('/privasi/atribusi', { landing: LANDING }, jar);
    assert.match(setCookies(cleared).solva_attr.attributes, /Max-Age=0/);
  });

  it('PRV-05: bingkai Pixel terisolasi; HTML toko tanpa tag, id, atau banner', async () => {
    const { get } = setup();
    const frame = await get('/privasi/tag?fbclid=x');
    const csp = frame.headers.get('content-security-policy');
    assert.match(csp, /^sandbox allow-scripts;/);
    assert.doesNotMatch(csp, /allow-same-origin/);
    assert.match(csp, /frame-ancestors 'self'$/);
    assert.equal(frame.headers.get('referrer-policy'), 'no-referrer');
    assert.doesNotMatch(await frame.text(), /1234567890/);
    const home = await get('/');
    const html = await home.text();
    assert.deepEqual(home.headers.getSetCookie(), []);
    assert.doesNotMatch(html, /googletagmanager|facebook|tiktok|1234567890|Privasi Anda/i);
    assert.equal((await get('/privasi/lain')).status, 404);
    assert.match(await (await get('/robots.txt')).text(), /Disallow: \/privasi\//);
  });

  it('PRV-06: penanda event sekali pakai, hanya sesudah persetujuan', async () => {
    const { post, get } = setup();
    const form = (fields, jar) =>
      post('/keranjang', new URLSearchParams(fields).toString(), jar, {
        'content-type': 'application/x-www-form-urlencoded',
      });
    const jar = { solva_cart: TOKEN, solva_consent: consent('10') };
    const add = await form({ intent: 'add', skuId: SKU, qty: '2' }, jar);
    assert.equal(add.status, 303);
    assert.equal(setCookies(add).solva_event.value, `c.${SKU}.2`);
    const up = await form({ intent: 'set', skuId: SKU, qty: '5', before: '3' }, jar);
    assert.equal(setCookies(up).solva_event.value, `c.${SKU}.2`, 'hanya selisihnya');
    const down = await form({ intent: 'set', skuId: SKU, qty: '1', before: '3' }, jar);
    assert.equal(setCookies(down).solva_event, undefined);
    for (const value of [undefined, consent('00'), consent('10', { pending: 'p' })]) {
      const j = { solva_cart: TOKEN, ...(value === undefined ? {} : { solva_consent: value }) };
      const r = await form({ intent: 'add', skuId: SKU, qty: '1' }, j);
      assert.equal(setCookies(r).solva_event, undefined);
    }
    const order = async (j) => {
      const r = await post(
        '/checkout',
        new URLSearchParams({
          expected: JSON.stringify({ lines: [], shippingAmount: '0', total: '0' }),
          idempotencyKey: SUBJECT,
          shippingMethodId: 'm1',
        }).toString(),
        j,
        { 'content-type': 'application/x-www-form-urlencoded' },
      );
      assert.equal(r.status, 303);
      return setCookies(r).solva_event?.value;
    };
    assert.equal(await order(jar), 'o.SO-1');
    assert.equal(await order({ solva_cart: TOKEN }), undefined);
    const shown = await get('/keranjang', { ...jar, solva_event: `c.${SKU}.2` });
    assert.match(setCookies(shown).solva_event.attributes, /Max-Age=0/);
    assert.equal(setCookies(await get('/keranjang', jar)).solva_event, undefined);
  });
});

describe('S11 sumber kunjungan saat checkout', () => {
  it('PRV-08: hanya sesudah persetujuan, tanpa cookie lain, dan di kolom terpisah', async () => {
    const jar = {
      solva_cart: TOKEN,
      solva_order: 'p'.repeat(43),
      solva_attr: encodeAttribution({ utm_source: 'ig', path: '/produk/x', fbclid: 'klik-1' }),
      _ga: 'GA1.1.1.2',
      _ga_ABC1234: 'GS2.1.s1$o1',
      _fbp: 'fb.1.1.2',
      _ttp: 'x'.repeat(601),
      _lain: 'rahasia',
    };
    const place = async (cookies) => {
      const { post, calls } = setup();
      const r = await post(
        '/checkout',
        new URLSearchParams({
          expected: JSON.stringify({ lines: [], shippingAmount: '0', total: '0' }),
          idempotencyKey: SUBJECT,
          shippingMethodId: 'm1',
          tracking: '{"subjectRef":"karangan"}',
        }).toString(),
        cookies,
        { 'content-type': 'application/x-www-form-urlencoded', 'user-agent': 'Uji/1.0' },
      );
      assert.equal(r.status, 303);
      return calls.find((c) => c.procedure === 'order.checkout').input.tracking;
    };
    assert.deepEqual(await place({ ...jar, solva_consent: consent('11') }), {
      subjectRef: SUBJECT,
      attribution: { utm_source: 'ig', path: '/produk/x', fbclid: 'klik-1' },
      cookies: { _ga: 'GA1.1.1.2', _ga_ABC1234: 'GS2.1.s1$o1', _fbp: 'fb.1.1.2' },
      userAgent: 'Uji/1.0',
    });
    for (const value of [undefined, 'rusak', consent('00'), consent('11', { pending: 'p' })]) {
      const c = value === undefined ? jar : { ...jar, solva_consent: value };
      assert.equal(await place(c), null, value);
    }
  });
});

describe('S11 sumber kunjungan dan kamus event', () => {
  it('PRV-04: email, telepon, token, dan nilai rusak tidak pernah tersimpan', () => {
    const land = (path, referrer = '') => readLanding(`https://a.test${path}`, referrer);
    assert.deepEqual(land('/produk/x?utm_source=ig&q=rahasia', 'https://l.instagram.com/?u=1'), {
      attribution: { utm_source: 'ig', path: '/produk/x', referrer: 'l.instagram.com' },
      touch: true,
    });
    assert.equal(land('/', 'https://a.test/x').touch, false);
    assert.equal(land('/', '').touch, false);
    for (const bad of [
      'budi@x.id',
      'budi%2540x.id',
      'budi%40x.id%',
      'budi%40x.id%FF',
      '0812%2D3456%2D7890%',
      '0812\u20133456\u20137890',
      '0812,3456,7890',
      '0812\u200b3456:7890',
      'budi%252525252540x.id',
      '+62 812-3456-7890',
      '081234567890',
      '(0812) 3456 7890',
      '0812_3456_7890',
      'promo ０８１２３４５６７８９０',
      'x'.repeat(151),
      'a\nb',
    ])
      assert.deepEqual(sanitizeAttribution({ utm_campaign: bad }), {}, bad);
    assert.equal(
      sanitizeAttribution({ utm_campaign: '120212345678901234' }).utm_campaign,
      '120212345678901234',
      'id kampanye numerik',
    );
    for (const path of [
      '/pesanan',
      '/Pesanan/akses/abc',
      '/%70esanan/x',
      '/%2570esanan/x',
      '/akun/akses/abc',
      '/AKUN/%61kses/abc',
      'x',
      '/%',
    ])
      assert.equal(sanitizeAttribution({ path }).path, undefined, path);
    assert.deepEqual(
      sanitizeAttribution({ gclid: 'a b', fbclid: '<x>', referrer: 'x/y', lain: 1 }),
      {},
    );
    assert.deepEqual(sanitizeAttribution({ gclid: '081234567890' }), {});
    assert.deepEqual(sanitizeAttribution({ fbclid: '0812-3456-7890' }), {});
    assert.deepEqual(sanitizeAttribution(null), {});
  });

  it('PRV-04: izin per kolom dan batas ukuran cookie', () => {
    const none = { analytics: false, marketing: false };
    assert.deepEqual(restrictAttribution(LANDING, none), {});
    assert.deepEqual(restrictAttribution(LANDING, { ...none, analytics: true }), {
      utm_source: 'ig',
      path: '/produk/kopi',
    });
    assert.deepEqual(restrictAttribution(LANDING, { ...none, marketing: true }), LANDING);
    const big = Object.fromEntries([
      ...['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term'].map((k) => [
        k,
        'é'.repeat(150),
      ]),
      ...['gclid', 'fbclid', 'ttclid'].map((k) => [k, 'x'.repeat(500)]),
    ]);
    const value = encodeAttribution(sanitizeAttribution(big));
    assert.ok(value.length <= 3800);
    assert.equal(decodeAttribution(value).utm_source, big.utm_source);
    assert.deepEqual(decodeAttribution('%%'), {});
    assert.deepEqual(
      decodeAttribution(Buffer.from('{"utm_source":"a@b.c"}').toString('base64url')),
      {},
      'cookie yang diubah klien disaring lagi',
    );
  });

  it('PRV-07: kamus event', () => {
    assert.equal(
      Object.values(events).some((v) => typeof v === 'function' && /purchase/i.test(v.name)),
      false,
    );
    assert.equal(events.maskSearch('kopi 250'), 'kopi 250');
    for (const q of ['a@b.c', 'a%40b.c', 'kopi 0812345', '0812-3456-7890', '(0812)3456 7890'])
      assert.equal(events.maskSearch(q), events.HIDDEN_TERM);
    const i = events.item('KG-250', 'Kopi', '50000.0000', 2);
    const e = events.addToCart(i, 'id-1');
    assert.deepEqual(e.params, { currency: 'IDR', value: 100000, items: [i] });
    assert.deepEqual(events.pixelEvent('META', e), {
      name: 'AddToCart',
      id: 'id-1',
      params: {
        content_type: 'product',
        content_ids: ['KG-250'],
        contents: [{ id: 'KG-250', quantity: 2 }],
        value: 100000,
        currency: 'IDR',
      },
    });
    assert.equal(events.pixelEvent('TIKTOK', events.search('kopi')).params.query, 'kopi');
    assert.equal(events.pixelEvent('META', events.viewItemList('x', [i])), null);
    assert.equal(events.viewItemList('x', Array(60).fill(i)).params.items.length, 50);
    assert.equal(events.orderPlaced('SO-1', 1, [i]).id, 'order_placed:SO-1');
    assert.notEqual(events.viewItem(i).id, events.viewItem(i).id);
  });

  it('PRV-08 (AT-ACC-10) [K]: nomor pesanan akun tidak dilaporkan; sign_up tanpa data', () => {
    assert.equal(events.reportedPath('/akun/pesanan/SO-2026-000001'), '/akun/pesanan/[nomor]');
    assert.equal(events.reportedPath('/akun/pesanan'), '/akun/pesanan');
    assert.equal(events.reportedPath('/produk/kopi'), '/produk/kopi');
    const e = events.signUp();
    assert.deepEqual(e.params, { method: 'email' });
    for (const d of ['META', 'TIKTOK']) {
      assert.deepEqual(events.pixelEvent(d, e), {
        name: 'CompleteRegistration',
        id: e.id,
        params: {},
      });
    }
  });
});
