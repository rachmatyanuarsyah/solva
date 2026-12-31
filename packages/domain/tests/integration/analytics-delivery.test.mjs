/**
 * R1a S11 — pengiriman `purchase` dan `refund` dari server (kontrak
 * docs/contracts/r1a/17-kontrak-analytics.md §5, §6).
 *
 *   AT-ANL-06 [K]  Satu kali per tujuan; nilai, ongkir, dan item benar; order belum dibayar, manual,
 *                  dan saldo awal tidak dikirim.
 *   AT-ANL-07 [K]  Tanpa persetujuan, sesudah penarikan, dan sesudah 180 hari tidak dikirim; payload
 *                  tanpa data pribadi mentah.
 *   AT-ANL-08 [K]  Ulang, jeda, kedaluwarsa, galat di badan respons, token ditolak, platform diam.
 *   AT-ANL-09 [K]  Lingkungan lain, kode uji, dan "Uji kirim".
 *   AT-ANL-10      Refund menunggu, dilewati, terbuka lagi, dan tidak diulang sesudah habis waktu.
 *
 * Platform = server HTTP lokal; tidak ada panggilan keluar. Data sintetis.
 * Prasyarat: migration 0001…0034, role app_rw.
 */
/* global setTimeout, URL */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { after, before, describe, it } from 'node:test';
import {
  classifyResponse,
  handleAnalyticsEvent,
  listAnalyticsDeliveries,
  retryAnalyticsDeliveries,
  runAnalyticsDeliveries,
  runIdentityErasureJob,
  setAnalyticsServerModule,
  testSendAnalytics,
  withdrawConsentForOrder,
} from '../../dist/index.js';
import {
  ADS,
  GA4,
  KEY,
  META,
  SOURCE,
  TIKTOK,
  TRACKING,
  admin,
  as,
  choose,
  closeFixture,
  force,
  key,
  openFixture,
  order,
  pool,
  q,
  rejectsCode,
  rejectsField,
  save,
  secondStore,
  shop,
  staff,
  visitor,
} from './analytics-fixture.mjs';

const sha = (s) => createHash('sha256').update(s).digest('hex');
const TOKENS = { GA4: 'rahasia-ga4-uji', META: 'rahasia-meta-uji', TIKTOK: 'rahasia-tiktok-uji' };
const OK = {
  GA4: [204, ''],
  META: [200, { events_received: 1 }],
  TIKTOK: [200, { code: 0, message: 'OK' }],
};

/** Permintaan yang diterima dan jawaban berikutnya per id publik. */
const seen = [];
const answers = new Map();
let server;
let endpoints;

before(async () => {
  await openFixture();
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', async () => {
      const url = new URL(req.url, 'http://x');
      const destination = url.pathname.includes('/mp/collect')
        ? 'GA4'
        : url.pathname.startsWith('/meta')
          ? 'META'
          : 'TIKTOK';
      const body = JSON.parse(raw);
      const account =
        url.searchParams.get('measurement_id') ??
        body.event_source_id ??
        url.pathname.split('/')[2];
      seen.push({ destination, account, url, headers: req.headers, body, raw });
      const next = answers.get(account);
      const answer = Array.isArray(next?.[0]) ? next.shift() : next;
      const [status, reply] = answer ?? OK[destination];
      if (status === 'DIAM') return;
      if (status === 'PUTUS') return req.socket.destroy();
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(typeof reply === 'string' ? reply : JSON.stringify(reply));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  endpoints = { ga4: base, meta: `${base}/meta`, tiktok: `${base}/tiktok` };
});
after(async () => {
  server?.closeAllConnections();
  server?.close();
  await closeFixture();
});

let ids = 1_000_000;
/** Toko dengan pengiriman server aktif; id publik unik supaya permintaan antar-uji terpisah. */
async function store(destinations = [GA4, META, TIKTOK]) {
  const t = await shop(destinations);
  const o = await as(t);
  ids += 1;
  const accounts = {
    GA4: `G-T${ids}`,
    META: `9${ids}`,
    TIKTOK: `CUJI${ids}ABC`,
  };
  await save(
    o,
    t,
    destinations.map((d) => ({
      ...d,
      publicId: accounts[d.destination],
      secret: TOKENS[d.destination],
      serverEnabled: true,
    })),
  );
  await setAnalyticsServerModule(o, { active: true, idempotencyKey: key() });
  return { ...t, accounts, call: o, v: visitor(t) };
}

/** Kiriman milik toko ini. */
const sentTo = (t, destination) =>
  seen.filter((s) => s.account === t.accounts[destination]).map((s) => s.body);

const tracking = (t, subjectRef) => ({
  ...TRACKING,
  subjectRef,
  cookies: {
    ...TRACKING.cookies,
    [`_ga_${t.accounts.GA4.slice(2)}`]: 'GS2.1.s1747136532$o1$g0$t1747136532$j60$l0$h0',
  },
});

const pay = (orderId, ago = '1 minute') =>
  force(
    `UPDATE payments SET status = 'PAID', amount_received = amount_due,
            paid_at = now() - $2::interval WHERE order_id = $1`,
    [orderId, ago],
  );
const envelope = (t, name, payload) => ({
  event_id: key(),
  event_name: name,
  tenant_id: t.tenantId,
  company_id: t.companyId,
  payload,
});
const CONFIG = { environment: 'test', secretKey: KEY };
const enqueue = (t, name, payload, config = CONFIG) =>
  handleAnalyticsEvent(pool, config, envelope(t, name, payload));

/** Order dibayar dan diantre. */
async function purchase(t, { analytics = true, marketing = true, ago } = {}) {
  const { subjectRef } = await choose(t.v, analytics, marketing);
  const o = await order(t, tracking(t, subjectRef));
  await pay(o.orderId, ago);
  await enqueue(t, 'payment.paid', { orderId: o.orderId });
  return { ...o, subjectRef };
}

async function refund(t, orderId, { reason = 'ORDER_CANCELLED', amount = 25000, ship = 0 } = {}) {
  const id = key();
  await force(
    `INSERT INTO refunds (id, tenant_id, company_id, order_id, payment_id, amount, reason, status,
        source_receipt_id, created_actor_type, shipping_amount, destination_id, approved_by,
        approved_at, approval_journal_id, deposit_amount, cash_bank_account_id, transferred_on,
        proof_id, paid_by, paid_at, payment_journal_id)
     SELECT $1, $2, $3, $4, p.id, $5, $6, 'PAID', CASE WHEN $6 = 'OVERPAYMENT' THEN $1::uuid END,
            'SYSTEM', $7, $1, $1, now(), $1, 0, $1, current_date, $1, $1, now(), $1
       FROM payments p WHERE p.order_id = $4`,
    [id, t.tenantId, t.companyId, orderId, amount, reason, ship],
  );
  await enqueue(t, 'refund.paid', { orderId, refundId: id });
  return id;
}

const run = (over = {}) =>
  runAnalyticsDeliveries(pool, {
    config: CONFIG,
    endpoints,
    publicScheme: 'https',
    timeoutMs: 400,
    onError: (c, e) => {
      // Kunci uji acak per proses: sisa antrean dari proses sebelumnya tidak dapat dibuka.
      if (!e.message.endsWith('SECRET_UNUSABLE')) throw e;
    },
    ...over,
  });

const rowsOf = async (orderId) =>
  (
    await q(
      `SELECT * FROM analytics_deliveries WHERE order_id = $1 ORDER BY event_name, destination`,
      [orderId],
    )
  ).rows;
/** `TUJUAN: status[/alasan atau galat]` untuk satu event. */
const states = async (orderId, event = 'purchase') =>
  Object.fromEntries(
    (await rowsOf(orderId))
      .filter((r) => r.event_name === event)
      .map((r) => [
        r.destination,
        [r.status, r.skip_reason ?? (r.status === 'SENT' ? null : r.last_error)]
          .filter((x) => x !== null)
          .join('/'),
      ]),
  );
const dueNow = (orderId) =>
  force(`UPDATE analytics_deliveries SET next_attempt_at = now() WHERE order_id = $1`, [orderId]);
const destinationOf = async (t, destination) =>
  (
    await q(
      `SELECT consecutive_failures AS n, paused_until > now() AS paused, problem
         FROM analytics_destinations WHERE storefront_id = $1 AND destination = $2`,
      [t.storefrontId, destination],
    )
  ).rows[0];
const unpause = (t) =>
  force(`UPDATE analytics_destinations SET paused_until = NULL WHERE storefront_id = $1`, [
    t.storefrontId,
  ]);

const ALL = (s) => ({ GA4: s, META: s, TIKTOK: s });

describe('S11 pengiriman purchase', () => {
  it('AT-ANL-06: isi permintaan per platform, tanpa data pribadi mentah atau secret di badan', async () => {
    const t = await store();
    const o = await purchase(t);
    // Ongkir, kode unik, kelebihan bayar, dan pembatalan baris tidak mengubah nilai barang.
    await force(
      `UPDATE orders SET shipping_amount = 12000, unique_code_amount = 0, total_amount = 37000
        WHERE id = $1`,
      [o.orderId],
    );
    await force(`UPDATE order_lines SET qty_cancelled = 1 WHERE order_id = $1`, [o.orderId]);
    await force(
      `UPDATE payments SET amount_due = 37123, amount_received = 99000, unique_code_mode = 'ADD_1_999',
              unique_code = 123 WHERE order_id = $1`,
      [o.orderId],
    );
    await run();
    assert.deepEqual(await states(o.orderId), ALL('SENT'));

    const { rows } = await q(
      `SELECT o.order_number AS no, extract(epoch FROM p.paid_at) AS paid, l.sku_code AS sku,
              l.product_name || ' ' || l.sku_name AS name, o.snapshot #>> '{customer,email}' AS email,
              (SELECT domain FROM storefront_domains d WHERE d.storefront_id = o.storefront_id
                AND d.status = 'ACTIVE' ORDER BY is_primary DESC, domain LIMIT 1) AS host,
              extract(epoch FROM date_trunc('milliseconds', a.created_at)) * 1000 AS clicked
         FROM orders o JOIN payments p ON p.order_id = o.id JOIN order_lines l ON l.order_id = o.id
         JOIN order_attributions a ON a.order_id = o.id
        WHERE o.id = $1`,
      [o.orderId],
    );
    const { no, sku, name, email, host } = rows[0];
    const paid = Number(rows[0].paid);

    const [ga] = sentTo(t, 'GA4');
    assert.ok(Math.abs(ga.timestamp_micros / 1e6 - paid) < 0.01, 'waktu = paid_at');
    assert.deepEqual(ga.consent, { ad_user_data: 'GRANTED', ad_personalization: 'GRANTED' });
    assert.equal(ga.client_id, '123456789.1700000000');
    assert.deepEqual(ga.events, [
      {
        name: 'purchase',
        params: {
          transaction_id: o.orderId,
          event_id: `purchase:${o.orderId}`,
          value: 25000,
          tax: 0,
          shipping: 12000,
          items: [{ item_id: sku, item_name: name, price: 25000, quantity: 1 }],
          currency: 'IDR',
          engagement_time_msec: 1,
          session_id: '1747136532',
        },
      },
    ]);

    const [meta] = sentTo(t, 'META');
    assert.equal(meta.test_event_code, 'TEST123');
    assert.equal(meta.data.length, 1);
    const { event_time, ...event } = meta.data[0];
    assert.equal(event_time, Math.floor(paid));
    assert.deepEqual(event, {
      event_name: 'Purchase',
      event_id: `purchase:${o.orderId}`,
      action_source: 'website',
      event_source_url: `https://${host}/`,
      user_data: {
        em: [sha(email)],
        ph: [sha('6281234567890')],
        client_user_agent: ADS.user_agent,
        fbp: ADS.fbp,
        fbc: ADS.fbc,
      },
      custom_data: {
        currency: 'IDR',
        value: 25000,
        order_id: o.orderId,
        content_type: 'product',
        contents: [{ id: sku, quantity: 1, item_price: 25000 }],
      },
    });

    // Nomor pesanan tidak ada di kiriman mana pun (DEC-R1A-158) [K].
    assert.ok(!JSON.stringify(['GA4', 'META', 'TIKTOK'].map((d) => sentTo(t, d))).includes(no));
    const [tiktok] = sentTo(t, 'TIKTOK');
    assert.equal(tiktok.test_event_code, 'TEST9');
    assert.equal(tiktok.event_source, 'web');
    assert.deepEqual(tiktok.data[0].user, {
      email: sha(email),
      phone: sha('+6281234567890'),
      user_agent: ADS.user_agent,
      ttclid: ADS.ttclid,
      ttp: ADS.ttp,
    });
    assert.equal(tiktok.data[0].event, 'Purchase');
    assert.equal(tiktok.data[0].properties.value, 25000);
    assert.deepEqual(tiktok.data[0].page, { url: `https://${host}/` });

    const mine = seen.filter((s) => Object.values(t.accounts).includes(s.account));
    assert.equal(mine.length, 3);
    for (const m of mine) {
      for (const raw of ['Budi', 'Santoso', email, '81234567890', SOURCE.utm_campaign])
        assert.equal(m.raw.includes(raw), false, `${m.destination}: ${raw}`);
      for (const s of Object.values(TOKENS)) assert.equal(m.raw.includes(s), false);
      // Token hanya di header, kecuali GA4 yang memang hanya menerima query.
      assert.equal(m.url.search.includes('rahasia'), m.destination === 'GA4');
    }
    assert.equal(
      mine.find((m) => m.destination === 'META').headers.authorization,
      `Bearer ${TOKENS.META}`,
    );
    assert.equal(
      mine.find((m) => m.destination === 'TIKTOK').headers['access-token'],
      TOKENS.TIKTOK,
    );
  });

  it('AT-ANL-06: tanpa cookie _fbc, click ID Meta dikirim sebagai fbc; qty pecahan jadi satu item', async () => {
    const t = await store([META]);
    const { subjectRef } = await choose(t.v, false, true);
    const { _fbc, ...cookies } = TRACKING.cookies;
    assert.ok(_fbc);
    const o = await order(t, { ...TRACKING, cookies, subjectRef });
    await pay(o.orderId);
    await force(
      `UPDATE order_lines SET qty = 1.5, unit_price = 20000, line_gross_amount = 30000,
              line_net_amount = 30000 WHERE order_id = $1`,
      [o.orderId],
    );
    await enqueue(t, 'payment.paid', { orderId: o.orderId });
    await run();
    const [{ data }] = sentTo(t, 'META');
    assert.match(data[0].user_data.fbc, /^fb\.1\.\d{13}\.IwAR0-klik$/);
    assert.deepEqual(
      data[0].custom_data.contents.map((c) => [c.quantity, c.item_price]),
      [[1, 30000]],
    );
  });

  it('AT-ANL-06: event yang diulang dan dua worker tetap mengirim sekali per tujuan', async () => {
    const t = await store();
    const o = await purchase(t);
    assert.equal(await enqueue(t, 'payment.paid', { orderId: o.orderId }), 0);
    await Promise.all([run(), run(), run()]);
    await run();
    for (const d of ['GA4', 'META', 'TIKTOK']) assert.equal(sentTo(t, d).length, 1, d);
    assert.deepEqual(await states(o.orderId), ALL('SENT'));
  });

  it('AT-ANL-06: baris yang sedang diklaim worker lain dilewati, bukan dikirim dua kali', async () => {
    const t = await store([GA4]);
    const o = await purchase(t);
    const c = await admin.connect();
    try {
      await c.query('BEGIN');
      await c.query(`SELECT 1 FROM analytics_deliveries WHERE order_id = $1 FOR UPDATE`, [
        o.orderId,
      ]);
      const passed = run().then(() => 'selesai');
      const late = new Promise((r) => setTimeout(r, 5000, 'menunggu kunci'));
      assert.equal(await Promise.race([passed, late]), 'selesai');
      assert.equal(sentTo(t, 'GA4').length, 0);
    } finally {
      await c.query('ROLLBACK');
      c.release();
    }
    await run();
    assert.equal(sentTo(t, 'GA4').length, 1);
  });

  it('AT-ANL-06: belum dibayar, order manual, dan modul nonaktif tidak dikirim', async () => {
    const t = await store();
    const { subjectRef } = await choose(t.v, true, true);
    const unpaid = await order(t, tracking(t, subjectRef));
    await enqueue(t, 'payment.paid', { orderId: unpaid.orderId });
    await run();
    assert.deepEqual(await states(unpaid.orderId), ALL('SKIPPED/NOT_APPLICABLE'));

    const manual = await order(t, tracking(t, subjectRef));
    await force(`UPDATE orders SET storefront_id = $2 WHERE id = $1`, [manual.orderId, t.manualId]);
    await pay(manual.orderId);
    assert.equal(await enqueue(t, 'payment.paid', { orderId: manual.orderId }), 0);

    // Mengantre lalu dimatikan: yang tersisa dilewati, yang baru tidak diantre.
    const queued = await purchase(t);
    await setAnalyticsServerModule(t.call, { active: false, idempotencyKey: key() });
    await run();
    assert.deepEqual(await states(queued.orderId), ALL('SKIPPED/DISABLED'));
    const later = await purchase(t);
    assert.deepEqual(await rowsOf(later.orderId), []);
    for (const d of ['GA4', 'META', 'TIKTOK']) assert.equal(sentTo(t, d).length, 0);
    // Event tanpa id lengkap tidak diulang selamanya.
    await assert.rejects(enqueue(t, 'refund.paid', { orderId: later.orderId }), {
      name: 'PoisonEventError',
    });
    assert.equal(await enqueue(t, 'order.placed', { orderId: later.orderId }), 0);
  });
});

describe('S11 persetujuan saat mengirim', () => {
  it('AT-ANL-07: hanya kategori yang disetujui, dan sinyal iklan Google mengikuti Pemasaran', async () => {
    const t = await store();
    const ga = await purchase(t, { marketing: false });
    const ads = await purchase(t, { analytics: false });
    const none = await purchase(t, { analytics: false, marketing: false });
    await run();
    assert.deepEqual(await states(ga.orderId), {
      GA4: 'SENT',
      META: 'SKIPPED/NO_CONSENT',
      TIKTOK: 'SKIPPED/NO_CONSENT',
    });
    assert.deepEqual(await states(ads.orderId), {
      GA4: 'SKIPPED/NO_CONSENT',
      META: 'SENT',
      TIKTOK: 'SENT',
    });
    assert.deepEqual(await states(none.orderId), ALL('SKIPPED/NO_CONSENT'));
    assert.deepEqual(
      sentTo(t, 'GA4').map((b) => b.consent),
      [{ ad_user_data: 'DENIED', ad_personalization: 'DENIED' }],
    );
  });

  it('AT-ANL-07: penarikan sesudah diantre, juga oleh staf, dan menyetujui lagi tidak mengirim', async () => {
    const t = await store();
    const browser = await purchase(t);
    await choose(t.v, true, false, browser.subjectRef);
    const byStaff = await purchase(t);
    await withdrawConsentForOrder(t.call, {
      orderId: byStaff.orderId,
      reason: 'diminta customer',
      idempotencyKey: key(),
    });
    await choose(t.v, true, true, byStaff.subjectRef);
    await run();
    assert.deepEqual(await states(browser.orderId), {
      GA4: 'SENT',
      META: 'SKIPPED/WITHDRAWN',
      TIKTOK: 'SKIPPED/WITHDRAWN',
    });
    assert.deepEqual(await states(byStaff.orderId), ALL('SKIPPED/WITHDRAWN'));
    assert.equal(sentTo(t, 'META').length, 0);
  });

  it('AT-ANL-07: tujuan yang ditambahkan sesudah persetujuan tidak menerima order itu', async () => {
    const t = await store([GA4, META]);
    const { subjectRef } = await choose(t.v, true, true);
    const o = await order(t, tracking(t, subjectRef));
    await save(await as(t), t, [
      {
        ...TIKTOK,
        publicId: t.accounts.TIKTOK,
        secret: TOKENS.TIKTOK,
        serverEnabled: true,
      },
    ]);
    await pay(o.orderId);
    await enqueue(t, 'payment.paid', { orderId: o.orderId });
    await run();
    assert.deepEqual(await states(o.orderId), {
      GA4: 'SENT',
      META: 'SENT',
      TIKTOK: 'SKIPPED/NO_CONSENT',
    });
  });

  it('AT-ANL-07: menyetujui lagi sesudah tujuan ditambahkan mencakup order yang belum dikirim', async () => {
    const t = await store([GA4]);
    const { subjectRef } = await choose(t.v, true, true);
    const o = await order(t, tracking(t, subjectRef));
    await save(await as(t), t, [
      { ...TIKTOK, publicId: t.accounts.TIKTOK, secret: TOKENS.TIKTOK, serverEnabled: true },
    ]);
    await choose(t.v, true, true, subjectRef);
    await pay(o.orderId);
    await enqueue(t, 'payment.paid', { orderId: o.orderId });
    await run();
    assert.deepEqual(await states(o.orderId), { GA4: 'SENT', TIKTOK: 'SENT' });
  });

  it('AT-ANL-07: identitas dikosongkan 180 hari sesudah order; sumber kunjungan tetap', async () => {
    const t = await store();
    const old = await purchase(t);
    const recent = await purchase(t);
    const age = (o, days) =>
      force(
        `UPDATE order_attributions SET created_at = now() - make_interval(days => $2)
          WHERE order_id = $1`,
        [o.orderId, days],
      );
    await age(old, 181);
    await age(recent, 179);
    const report = await runIdentityErasureJob(pool, {
      onError: (c, e) => {
        throw e;
      },
    });
    assert.ok(report.processed >= 1);
    const identity = async (o) =>
      (
        await q(
          `SELECT num_nonnulls(ga_client_id, ga_session_id, gclid, fbclid, ttclid, fbp, fbc, ttp,
                  user_agent) AS n, utm_source, landing_path, referrer
             FROM order_attributions WHERE order_id = $1`,
          [o.orderId],
        )
      ).rows[0];
    assert.deepEqual(await identity(old), {
      n: 0,
      utm_source: SOURCE.utm_source,
      landing_path: SOURCE.landing_path,
      referrer: SOURCE.referrer,
    });
    assert.equal((await identity(recent)).n, 9);
    await run();
    assert.deepEqual(await states(old.orderId), ALL('SKIPPED/NO_IDENTIFIER'));
    assert.deepEqual(await states(recent.orderId), ALL('SENT'));

    // Juga bila job penghapusannya belum sempat berjalan.
    const late = await purchase(t);
    await age(late, 181);
    await run();
    assert.equal((await identity(late)).n, 9);
    assert.deepEqual(await states(late.orderId), ALL('SKIPPED/NO_IDENTIFIER'));
  });
});

describe('S11 kegagalan pengiriman', () => {
  it('AT-ANL-08: jawaban platform dinilai dari status dan badan', () => {
    const c = (d, status, body) => {
      const r = classifyResponse(d, status, body);
      return r.kind === 'SENT' ? 'SENT' : `${r.kind} ${r.code}`;
    };
    const meta = (code, extra) => ({ error: { code, message: 'rahasia', ...extra } });
    for (const [args, expected] of [
      [['GA4', 204, null], 'SENT'],
      [['GA4', 500, null], 'RETRY HTTP_500'],
      [['GA4', 400, null], 'FAILED HTTP_400'],
      [['META', 200, { events_received: 1 }], 'SENT'],
      [['META', 200, { events_received: 0 }], 'RETRY NO_CONFIRMATION'],
      [['META', 200, null], 'RETRY NO_CONFIRMATION'],
      [['META', 200, meta(100)], 'FAILED META_100'],
      [['META', 400, meta(100, { is_transient: true })], 'RETRY META_100'],
      [['META', 400, meta(100, { error_subcode: 33 })], 'TOKEN META_100_33'],
      [['META', 400, meta(100, { error_subcode: 2804002 })], 'FAILED META_100'],
      [['META', 400, meta(190)], 'TOKEN META_190'],
      [['META', 400, meta(613)], 'RETRY META_613'],
      [['META', 400, meta(-1)], 'RETRY META_N1'],
      [['META', 503, meta(100)], 'RETRY META_100'],
      [['META', 200, { error: 'x' }], 'FAILED META_ERROR'],
      [['META', 429, null], 'RETRY HTTP_429'],
      [['TIKTOK', 200, { code: 0 }], 'SENT'],
      [['TIKTOK', 200, { code: 40002 }], 'FAILED TIKTOK_40002'],
      [['TIKTOK', 200, { code: 40100 }], 'RETRY TIKTOK_40100'],
      [['TIKTOK', 200, { code: 40105 }], 'TOKEN TIKTOK_40105'],
      [['TIKTOK', 200, { code: 50000 }], 'RETRY TIKTOK_50000'],
      [['TIKTOK', 502, { code: 0 }], 'RETRY HTTP_502'],
      [['TIKTOK', 200, {}], 'RETRY NO_CONFIRMATION'],
      [['TIKTOK', 401, null], 'TOKEN HTTP_401'],
      [['TIKTOK', 302, null], 'FAILED HTTP_302'],
    ])
      assert.equal(c(...args), expected, JSON.stringify(args));
  });

  it('AT-ANL-08: ulang 1, 5, 30 menit, 2, 12 jam lalu FAILED; dijeda sesudah 3 kegagalan', async () => {
    const t = await store([GA4]);
    const o = await purchase(t);
    answers.set(t.accounts.GA4, [500, '']);
    const waits = [];
    for (let i = 1; i <= 6; i += 1) {
      await run();
      const [r] = await rowsOf(o.orderId);
      assert.equal(r.attempts, i);
      const { rows } = await q(
        `SELECT round(extract(epoch FROM next_attempt_at - updated_at))::int AS s
           FROM analytics_deliveries WHERE id = $1`,
        [r.id],
      );
      waits.push(rows[0].s);
      const d = await destinationOf(t, 'GA4');
      assert.deepEqual([d.n, d.paused === true], [i, i >= 3]);
      if (i === 3) {
        // Selama dijeda, baris yang jatuh tempo pun tidak dikirim dan tidak menghabiskan percobaan.
        await dueNow(o.orderId);
        await run();
        assert.equal((await rowsOf(o.orderId))[0].attempts, 3);
      }
      await unpause(t);
      if (i < 6) await dueNow(o.orderId);
    }
    assert.deepEqual(waits.slice(0, 5), [60, 300, 1800, 7200, 43200]);
    assert.ok(waits.slice(0, 5).reduce((a, b) => a + b) < 86_400);
    assert.deepEqual(await states(o.orderId), { GA4: 'FAILED/HTTP_500' });
    assert.equal(sentTo(t, 'GA4').length, 6);

    // Berhasil lagi menghapus catatan kegagalan tujuannya.
    answers.delete(t.accounts.GA4);
    const { failures } = await listAnalyticsDeliveries(t.call);
    assert.deepEqual(
      failures.map((f) => [f.orderId, f.error, f.event]),
      [[o.orderId, 'HTTP_500', 'purchase']],
    );
    assert.deepEqual(
      await retryAnalyticsDeliveries(t.call, {
        deliveryIds: [failures[0].id],
        idempotencyKey: key(),
      }),
      { retried: 1 },
    );
    await run();
    assert.deepEqual(await states(o.orderId), { GA4: 'SENT' });
    assert.deepEqual(await destinationOf(t, 'GA4'), { n: 0, paused: null, problem: null });
    // Yang sudah terkirim tidak dapat diulang.
    assert.deepEqual(
      await retryAnalyticsDeliveries(t.call, {
        deliveryIds: [failures[0].id],
        idempotencyKey: key(),
      }),
      { retried: 0 },
    );
  });

  it('AT-ANL-08: token ditolak menandai tujuannya sampai token diganti; isi yang ditolak tidak', async () => {
    const t = await store([META]);
    const a = await purchase(t);
    answers.set(t.accounts.META, [400, { error: { code: 190, message: TOKENS.META } }]);
    await run();
    assert.deepEqual(await states(a.orderId), { META: 'FAILED/META_190' });
    const list = await listAnalyticsDeliveries(t.call);
    assert.equal(list.destinations[0].problem, 'TOKEN_REJECTED');
    const { rows } = await q(
      `SELECT string_agg(v::text, '') AS all FROM analytics_deliveries v WHERE tenant_id = $1`,
      [t.tenantId],
    );
    for (const s of Object.values(TOKENS)) assert.equal(rows[0].all.includes(s), false);

    // Mengubah hal lain tidak menyembunyikan token yang masih ditolak.
    const same = { ...META, publicId: t.accounts.META, serverEnabled: true };
    await save(await as(t), t, [{ ...same, testEventCode: 'LAIN1' }]);
    assert.equal((await destinationOf(t, 'META')).problem, 'TOKEN_REJECTED');

    answers.delete(t.accounts.META);
    await save(await as(t), t, [
      { ...META, publicId: t.accounts.META, secret: `${TOKENS.META}-baru`, serverEnabled: true },
    ]);
    assert.deepEqual(await destinationOf(t, 'META'), { n: 0, paused: null, problem: null });
    const b = await purchase(t);
    answers.set(t.accounts.META, [400, { error: { code: 100 } }]);
    await run();
    assert.deepEqual(await states(b.orderId), { META: 'FAILED/META_100' });
    assert.deepEqual(await destinationOf(t, 'META'), { n: 0, paused: null, problem: null });
  });

  it('AT-ANL-08: melewati batas umur platform menjadi EXPIRED, juga pada percobaan pertama', async () => {
    const t = await store();
    const o = await purchase(t, { ago: '73 hours' });
    const old = await purchase(t, { ago: '169 hours' });
    await run();
    assert.deepEqual(await states(o.orderId), {
      GA4: 'SKIPPED/EXPIRED',
      META: 'SENT',
      TIKTOK: 'SENT',
    });
    assert.deepEqual(await states(old.orderId), ALL('SKIPPED/EXPIRED'));
  });

  it('AT-ANL-08: platform yang diam tidak menahan koneksi, tujuan lain, atau tenant lain', async () => {
    const a = await store();
    const b = await store([GA4]);
    const oa = await purchase(a);
    const ob = await purchase(b);
    answers.set(a.accounts.META, ['DIAM']);
    // Diukur sejak platform yang diam dipanggil: yang lain selesai sebelum panggilannya habis waktu.
    let silentAt = null;
    let healthyAt = null;
    let done = false;
    const watching = (async () => {
      while (!done) {
        if (silentAt === null && sentTo(a, 'META').length === 1) silentAt = Date.now();
        if (healthyAt === null && sentTo(b, 'GA4').length + sentTo(a, 'TIKTOK').length === 2)
          healthyAt = Date.now();
        await new Promise((r) => setTimeout(r, 5));
      }
    })();
    await run({ timeoutMs: 1500 });
    done = true;
    await watching;
    assert.ok(silentAt !== null && healthyAt !== null);
    assert.ok(healthyAt - silentAt < 1200, `sehat ${healthyAt - silentAt} ms kemudian`);
    assert.deepEqual(await states(oa.orderId), {
      GA4: 'SENT',
      META: 'PENDING/TIMEOUT',
      TIKTOK: 'SENT',
    });
    assert.deepEqual(await states(ob.orderId), { GA4: 'SENT' });
    answers.delete(a.accounts.META);
  });

  it('AT-ANL-08: per platform, tujuan yang sedang gagal dikerjakan sesudah yang sehat', async () => {
    const pair = [await store([META]), await store([META])];
    for (const t of pair) await purchase(t);
    // Dua arah, supaya urutan company tidak dapat meluluskannya.
    for (const [bad, good] of [pair, [...pair].reverse()]) {
      const from = seen.length;
      await force(
        `UPDATE analytics_destinations SET consecutive_failures = 1 WHERE storefront_id = $1`,
        [bad.storefrontId],
      );
      await run({ concurrency: 1 });
      const mine = seen
        .slice(from)
        .map((s) => s.account)
        .filter((a) => pair.some((t) => t.accounts.META === a));
      assert.deepEqual(mine, [good.accounts.META, bad.accounts.META]);
      for (const t of pair) await purchase(t);
    }
  });

  it('AT-ANL-08: platform yang diam di semua tempatnya tidak menahan platform lain', async () => {
    const quiet = await store([META]);
    const t = await store([TIKTOK]);
    await purchase(quiet);
    await purchase(t);
    answers.set(quiet.accounts.META, ['DIAM']);
    let silentAt = null;
    let healthyAt = null;
    let done = false;
    const round = run({ concurrency: 1, timeoutMs: 1500 }).finally(() => (done = true));
    while (!done) {
      if (sentTo(quiet, 'META').length === 1) silentAt ??= Date.now();
      if (sentTo(t, 'TIKTOK').length === 1) healthyAt ??= Date.now();
      await new Promise((r) => setTimeout(r, 5));
    }
    assert.ok(silentAt !== null && healthyAt !== null);
    assert.ok(healthyAt - silentAt < 1200, `sehat ${healthyAt - silentAt} ms kemudian`);
    await round;
    answers.delete(quiet.accounts.META);
  });

  it('AT-ANL-08: putaran berhenti sesudah batas waktunya; sisanya di putaran berikut', async () => {
    const pair = [await store([GA4]), await store([GA4])];
    for (const t of pair) for (let i = 0; i < 3; i += 1) await purchase(t);
    const count = () => pair.map((t) => sentTo(t, 'GA4').length);
    await run({ roundMs: 0, concurrency: 1 });
    const [x, y] = count();
    assert.ok(x + y <= 1, `${x} + ${y}`);
    await run();
    assert.deepEqual(count(), [3, 3]);
  });

  it('AT-ANL-08: kunci yang salah membuat antrean menunggu; worker mati di tengah dikirim ulang sesudah sewa', async () => {
    const t = await store([GA4]);
    const o = await purchase(t);
    const second = await purchase(t);
    const errors = [];
    const wrongKey = {
      config: { environment: 'test', secretKey: KEY.map((x) => x ^ 1) },
      onError: (c, e) => c.companyId === t.companyId && errors.push(e.message),
    };
    await run(wrongKey);
    await run(wrongKey);
    // Satu galat untuk pengelola selama jeda; tidak ada percobaan yang terpakai.
    assert.deepEqual(errors, ['GA4: SECRET_UNUSABLE']);
    for (const x of [o, second]) {
      const [r] = await rowsOf(x.orderId);
      assert.deepEqual([r.status, r.attempts], ['PENDING', 0]);
    }
    assert.deepEqual(await destinationOf(t, 'GA4'), {
      n: 0,
      paused: true,
      problem: 'SECRET_UNUSABLE',
    });
    // Kunci dibetulkan: terkirim tanpa campur tangan tenant.
    await unpause(t);
    await run();
    for (const x of [o, second]) assert.deepEqual(await states(x.orderId), { GA4: 'SENT' });
    assert.deepEqual(await destinationOf(t, 'GA4'), { n: 0, paused: null, problem: null });

    const crashed = await purchase(t);
    // Klaim tanpa hasil: seperti proses yang mati saat memanggil platform.
    await force(
      `UPDATE analytics_deliveries SET attempts = 1, next_attempt_at = now() + interval '1 minute'
        WHERE order_id = $1`,
      [crashed.orderId],
    );
    await run();
    assert.equal((await rowsOf(crashed.orderId))[0].status, 'PENDING');
    await dueNow(crashed.orderId);
    await run();
    assert.deepEqual(await states(crashed.orderId), { GA4: 'SENT' });
  });
});

describe('S11 refund ke GA4', () => {
  const only = async (orderId) => (await states(orderId, 'refund')).GA4;

  it('DEC-R1A-158: migration 0036 menulis ulang event_id lama, dua kali, trigger tetap aktif', async () => {
    const t = await store([GA4]);
    const sent = await purchase(t);
    await run();
    const pending = await purchase(t);
    // Bentuk baris sebelum 0036.
    await admin.query(
      `ALTER TABLE analytics_deliveries DROP CONSTRAINT analytics_deliveries_event_ck`,
    );
    await force(
      `UPDATE analytics_deliveries d SET event_id = 'purchase:' || o.order_number
         FROM orders o WHERE o.id = d.order_id AND d.order_id = ANY($1::uuid[])`,
      [[sent.orderId, pending.orderId]],
    );
    const migration = readFileSync(
      new URL('../../../db/migrations/0036_analytics_event_id_order.sql', import.meta.url),
      'utf8',
    ).replace(/^\\set .*$/gm, '');
    await admin.query(migration);
    await admin.query(migration);
    for (const o of [sent, pending]) {
      assert.deepEqual(
        (await rowsOf(o.orderId)).map((r) => r.event_id),
        [`purchase:${o.orderId}`],
      );
    }
    await assert.rejects(
      admin.query(`UPDATE analytics_deliveries SET event_id = 'x' WHERE order_id = $1`, [
        sent.orderId,
      ]),
      /analytics_deliveries/,
    );
  });

  it('AT-ANL-10: hanya GA4, hanya pembatalan, dengan nilai barang tanpa ongkir', async () => {
    const t = await store();
    const o = await purchase(t);
    const id = await refund(t, o.orderId, { amount: 37000, ship: 12000 });
    const over = await refund(t, o.orderId, { reason: 'OVERPAYMENT', amount: 5000 });
    const shipOnly = await refund(t, o.orderId, {
      reason: 'LINE_CANCELLED',
      amount: 9000,
      ship: 9000,
    });
    await run();
    // Dalam satu putaran refund dapat dinilai sebelum pembeliannya tercatat terkirim.
    await dueNow(o.orderId);
    await run();
    const rows = (await rowsOf(o.orderId)).filter((r) => r.event_name === 'refund');
    assert.deepEqual(
      Object.fromEntries(rows.map((r) => [r.refund_id, [r.destination, r.status, r.skip_reason]])),
      {
        [id]: ['GA4', 'SENT', null],
        [over]: ['GA4', 'SKIPPED', 'NOT_APPLICABLE'],
        [shipOnly]: ['GA4', 'SKIPPED', 'NOT_APPLICABLE'],
      },
    );
    const sent = sentTo(t, 'GA4').filter((b) => b.events[0].name === 'refund');
    assert.deepEqual(
      sent.map((b) => b.events[0].params),
      [
        {
          transaction_id: o.orderId,
          event_id: `refund:${id}`,
          value: 25000,
          currency: 'IDR',
          engagement_time_msec: 1,
          session_id: '1747136532',
        },
      ],
    );
  });

  it('AT-ANL-10: menunggu purchase, dilewati bila gagal, dan terbuka lagi bila purchase diulang', async () => {
    const t = await store([GA4]);
    const o = await purchase(t);
    answers.set(t.accounts.GA4, [500, '']);
    await run();
    await refund(t, o.orderId);
    await run();
    assert.equal(await only(o.orderId), 'PENDING');
    assert.equal(
      (await rowsOf(o.orderId)).find((r) => r.event_name === 'refund').attempts,
      0,
      'menunggu tidak menghabiskan percobaan',
    );
    answers.set(t.accounts.GA4, [400, '']);
    await unpause(t);
    await force(
      `UPDATE analytics_deliveries SET next_attempt_at = now()
        WHERE order_id = $1 AND event_name = 'purchase'`,
      [o.orderId],
    );
    await run();
    await dueNow(o.orderId);
    await run();
    assert.deepEqual(
      [(await states(o.orderId)).GA4, await only(o.orderId)],
      ['FAILED/HTTP_400', 'SKIPPED/NOT_APPLICABLE'],
    );
    answers.delete(t.accounts.GA4);
    const failed = (await rowsOf(o.orderId)).find((r) => r.event_name === 'purchase');
    await retryAnalyticsDeliveries(t.call, { deliveryIds: [failed.id], idempotencyKey: key() });
    await run();
    await dueNow(o.orderId);
    await run();
    assert.deepEqual([(await states(o.orderId)).GA4, await only(o.orderId)], ['SENT', 'SENT']);
  });

  it('AT-ANL-10: ulang manual yang bersamaan dengan penilaian refund tidak menghilangkannya', async () => {
    const t = await store([GA4]);
    const o = await purchase(t);
    answers.set(t.accounts.GA4, [400, '']);
    await run();
    answers.delete(t.accounts.GA4);
    await refund(t, o.orderId);
    const id = (await rowsOf(o.orderId)).find((r) => r.event_name === 'purchase').id;
    // Ulang manual sudah mengubah pembelian tetapi belum commit saat worker menilai refund.
    const c = await admin.connect();
    let round;
    try {
      await c.query('BEGIN');
      await c.query(
        `UPDATE analytics_deliveries SET status = 'PENDING', attempts = 0, last_error = NULL,
                next_attempt_at = now() WHERE id = $1`,
        [id],
      );
      round = run();
      for (let waiting = 0; waiting === 0;) {
        const { rows } = await q(
          `SELECT count(*)::int AS n FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock'
              AND query LIKE '%FOR SHARE%'`,
        );
        waiting = rows[0].n;
        if ((await only(o.orderId)) !== 'PENDING') break;
        await new Promise((r) => setTimeout(r, 5));
      }
      await c.query('COMMIT');
    } finally {
      c.release();
    }
    await round;
    await run();
    await dueNow(o.orderId);
    await run();
    assert.deepEqual([(await states(o.orderId)).GA4, await only(o.orderId)], ['SENT', 'SENT']);
  });

  it('AT-ANL-10: habis waktu, sambungan putus, atau worker mati tidak mengulang refund', async () => {
    const t = await store([GA4]);
    for (const cut of ['DIAM', 'PUTUS', null]) {
      const o = await purchase(t);
      await run();
      await refund(t, o.orderId);
      if (cut === null) {
        await force(
          `UPDATE analytics_deliveries SET attempts = 1
            WHERE order_id = $1 AND event_name = 'refund'`,
          [o.orderId],
        );
      } else answers.set(t.accounts.GA4, [cut]);
      const n = sentTo(t, 'GA4').length;
      await run();
      answers.delete(t.accounts.GA4);
      await unpause(t);
      await dueNow(o.orderId);
      await run();
      assert.equal(await only(o.orderId), 'FAILED/MAYBE_RECEIVED', String(cut));
      assert.equal(sentTo(t, 'GA4').length, n + (cut === null ? 0 : 1));
    }
  });
});

describe('S11 status, lingkungan, dan uji kirim', () => {
  it('AT-ANL-09: baris lingkungan lain tidak diantre dan tidak dikirim', async () => {
    const t = await store();
    const o = await purchase(t);
    await run({ config: { environment: 'staging', secretKey: KEY } });
    assert.deepEqual(await states(o.orderId), ALL('SKIPPED/WRONG_ENVIRONMENT'));
    const { subjectRef } = await choose(t.v, true, true);
    const later = await order(t, tracking(t, subjectRef));
    await pay(later.orderId);
    const n = await enqueue(
      t,
      'payment.paid',
      { orderId: later.orderId },
      { environment: 'staging' },
    );
    assert.equal(n, 0);
    assert.equal(seen.filter((s) => Object.values(t.accounts).includes(s.account)).length, 0);
  });

  it('AT-ANL-09: ringkasan dan ulang menurut permission, per tenant', async () => {
    const t = await store([GA4]);
    const other = await store([GA4]);
    const o = await purchase(t);
    await purchase(t, { analytics: false, marketing: false });
    answers.set(t.accounts.GA4, [400, '']);
    await run();
    answers.delete(t.accounts.GA4);
    const list = await listAnalyticsDeliveries(t.call);
    assert.deepEqual(list.destinations, [
      {
        storefrontId: t.storefrontId,
        destination: 'GA4',
        sent: 0,
        pending: 0,
        failed: 1,
        skipped: { NO_CONSENT: 1 },
        problem: null,
        pausedUntil: null,
      },
    ]);
    const { rows } = await q(`SELECT order_number AS no FROM orders WHERE id = $1`, [o.orderId]);
    assert.equal(list.failures[0].orderNumber, rows[0].no);
    assert.deepEqual((await listAnalyticsDeliveries(other.call)).failures, []);

    const retry = (call, over = {}) =>
      retryAnalyticsDeliveries(call, {
        deliveryIds: [list.failures[0].id],
        idempotencyKey: key(),
        ...over,
      });
    assert.deepEqual(await retry(other.call), { retried: 0 });
    const support = await as(t, await staff(t, 'CUSTOMER_SUPPORT'));
    await rejectsCode(listAnalyticsDeliveries(support), 'FORBIDDEN');
    await rejectsCode(retry(support), 'FORBIDDEN');
    await rejectsField(retry(t.call, { deliveryIds: [] }), 'deliveryIds');
    await rejectsField(retry(t.call, { deliveryIds: ['x'] }), 'deliveryIds');
    await setAnalyticsServerModule(t.call, { active: false, idempotencyKey: key() });
    await rejectsCode(retry(t.call), 'CONFLICT', 'MODULE_DISABLED');
    await setAnalyticsServerModule(t.call, { active: true, idempotencyKey: key() });
    assert.deepEqual(await retry(t.call), { retried: 1 });
    const { rows: log } = await q(
      `SELECT after_snapshot AS a FROM audit_logs
        WHERE tenant_id = $1 AND action = 'analytics.delivery.retried'`,
      [t.tenantId],
    );
    assert.deepEqual(
      log.map((r) => r.a),
      [{ rowCount: 1 }],
    );
  });

  it('AT-ANL-09: uji kirim memakai data sintetis, server validasi GA4, dan kode yang diketik', async () => {
    const t = await store();
    const send = (over, call = t.call) =>
      testSendAnalytics(
        call,
        { storefrontId: t.storefrontId, destination: 'GA4', ...over },
        { endpoints, timeoutMs: 400 },
      );
    answers.set(t.accounts.GA4, [200, { validationMessages: [] }]);
    assert.deepEqual(await send(), { ok: true, code: null, findings: [] });
    const last = seen.at(-1);
    assert.equal(last.url.pathname, '/debug/mp/collect');
    assert.equal(last.body.validation_behavior, 'ENFORCE_RECOMMENDATIONS');
    answers.set(t.accounts.GA4, [
      200,
      { validationMessages: [{ fieldPath: 'events', description: 'salah', validationCode: 'X' }] },
    ]);
    assert.deepEqual(await send(), {
      ok: false,
      code: 'VALIDATION',
      findings: ['events: salah'],
    });
    answers.delete(t.accounts.GA4);

    assert.deepEqual(await send({ destination: 'META', testEventCode: 'KETIK1' }), {
      ok: true,
      code: null,
      findings: [],
    });
    assert.equal(seen.at(-1).body.test_event_code, 'KETIK1');
    assert.equal(seen.at(-1).body.data[0].custom_data.order_id, 'UJI-SOLVA');
    answers.set(t.accounts.TIKTOK, [200, { code: 40105, message: TOKENS.TIKTOK }]);
    assert.deepEqual(await send({ destination: 'TIKTOK', testEventCode: 'K' }), {
      ok: false,
      code: 'TIKTOK_40105',
      findings: [],
    });
    const n = seen.length;
    await rejectsField(send({ destination: 'META' }), 'testEventCode');
    await rejectsField(send({ destination: 'LAIN' }), 'destination');
    await rejectsCode(send({}, await as(t, await staff(t, 'CUSTOMER_SUPPORT'))), 'FORBIDDEN');
    const second = await secondStore(t);
    await rejectsCode(send({ storefrontId: second.storefrontId }), 'INTEGRATION_NOT_CONFIGURED');
    await rejectsCode(send({}, (await store([GA4])).call), 'INTEGRATION_NOT_CONFIGURED');
    assert.equal(seen.length, n);
    const { rows } = await q(
      `SELECT count(*)::int AS n FROM analytics_deliveries WHERE tenant_id = $1`,
      [t.tenantId],
    );
    assert.equal(rows[0].n, 0, 'uji kirim tidak menulis antrean');
  });

  it('AT-ANL-06: penjaga database: terkirim final, satu baris per event, isolasi tenant', async () => {
    const t = await store([GA4]);
    const o = await purchase(t);
    await run();
    const [r] = await rowsOf(o.orderId);
    const upd = (set) => q(`UPDATE analytics_deliveries SET ${set} WHERE id = $1`, [r.id]);
    for (const set of [
      `status = 'PENDING', sent_at = NULL`,
      `status = 'FAILED', sent_at = NULL, last_error = 'X'`,
      `destination = 'META'`,
      `last_error = 'https://x?api_secret=1'`,
    ])
      await assert.rejects(upd(set), { code: '23514' }, set);
    await assert.rejects(q(`DELETE FROM analytics_deliveries WHERE id = $1`, [r.id]), {
      code: '23514',
    });
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      const other = await store([GA4]);
      await c.query(`SELECT set_config('app.tenant_id', $1, true)`, [other.tenantId]);
      const { rows } = await c.query(
        `SELECT count(*)::int AS n FROM analytics_deliveries
                                       WHERE id = $1`,
        [r.id],
      );
      assert.equal(rows[0].n, 0);
    } finally {
      await c.query('ROLLBACK');
      c.release();
    }
  });
});
