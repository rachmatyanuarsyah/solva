/**
 * Router tRPC ujung ke ujung lewat HTTP nyata + PostgreSQL nyata.
 *
 * Server dijalankan dengan pool `app_rw` dan `app_auth` (bukan superuser),
 * persis seperti produksi. Klien meniru `apps/web/src/lib/trpc.ts`: POST JSON
 * `{ json: input }`, cookie session, dan membaca `error.json.code`.
 *
 *   RTR-01  Tanpa cookie → 401 `UNAUTHORIZED` dalam bentuk error yang dibaca web.
 *   RTR-02  Login STAFF → cookie httpOnly → `context.me` (user, tenant, company, permission).
 *   RTR-03  `context.switchCompany` ke company tenant lain → 403 `FORBIDDEN`;
 *           ke company sendiri → company aktif + permission tersimpan di session.
 *   RTR-04  Katalog & pricing lewat router: buat UOM, produk, SKU, price list,
 *           aktivasi, resolusi harga — memakai company dari session.
 *   RTR-05  `tenantId`/`companyId` di input dibuang: produk tetap dibuat di company sesi.
 *   RTR-06  Validasi → 422 `VALIDATION_FAILED` dengan `fieldErrors`; error tak
 *           terduga tidak membocorkan pesan internal.
 *   RTR-07  POST bukan JSON → 415 (mitigasi CSRF); logout mencabut session.
 *   RTR-08  Header `X-Company-Id` company lain → 403, walau session sah.
 *   RTR-09  MFA lewat router (ADR-0044): enroll → confirm → login minta MFA →
 *           verify membuat session mfaSatisfied; kode yang sama ditolak; enrol
 *           ulang tanpa kode saat ini ditolak.
 *   RTR-10  Gerbang HTTP: GET → 405, text/plain & tanpa content-type → 415,
 *           semua balasan /trpc `Cache-Control: no-store`.
 *   RTR-11  IDOR lintas tenant: id produk tenant B lewat sesi tenant A → 404.
 *   RTR-12  Anggota tenant tanpa membership company → companyProcedure 403,
 *           tenantProcedure tetap jalan (T-03).
 *   RTR-13  Error tak terduga (database tak terjangkau) → 500 INTERNAL_ERROR
 *           tanpa detail teknis di badan respons.
 *   RTR-14  Throttle per IP tanpa proxy tepercaya: panggilan ke-101 → 429 untuk
 *           login, verify, dan recovery code; XFF palsu tidak membuka bucket.
 *   RTR-15  Dengan proxy tepercaya: bucket per entri paling kanan; entri kiri
 *           tidak dipercaya; CIDR rusak / `/0` / production tanpa daftar gagal start.
 *   RTR-16  `clientAddress` — tabel kasus (IPv6, mapped, berantai, header rusak).
 *   RTR-17  Inventory baca lewat router: gudang hasil provisioning (IN_TRANSIT + MAIN),
 *           lokasi, saldo kosong; gudang tenant lain → 404 (AT-WH-07).
 *   RTR-20  storefront.* (kontrak R1a 08 §3): konteks dari header Host; host tak dikenal
 *           → 404 NOT_FOUND; X-Forwarded-Host diabaikan (AT-SF-08); input tidak sah → 400.
 *   RTR-18  Kelola gudang lewat router (DEC-R1A-04): owner membuat gudang + lokasi,
 *           kode ganda → 409, ubah gudang tenant lain → 404.
 *   RTR-19  Akuntansi S6a lewat router: owner membaca COA dan status kebijakan, mengusulkan
 *           mapping; usulan ke akun tenant lain → 404.
 *   RTR-25  payment.* + POST /uploads/payment-proof (kontrak R1a 10 §4): token salah → 404
 *           JSON no-store; host tak dikenal → 404; batas laju per IP (ADR-0047) + Retry-After.
 *   RTR-27  storefront.order.cancel: token tidak dikenal → 404, 30 / 10 menit per alamat → 429
 *           (ADR-0047); order.cancel dan order.cancelLines lewat router (404, 422).
 *   RTR-31  refund.* dan POST /uploads/refund-proof (kontrak R1a 12 §3): refund tidak dikenal →
 *           404, Origin lain → 403, batas laju per pengguna → 429.
 *   RTR-32  Alur refund lengkap lewat HTTP: dua orang, unggah, replay, > 5 MiB, bayar.
 *   RTR-33  purchasing.* (kontrak R1a 13 §4): setiap procedure terpasang; dokumen tidak dikenal →
 *           404; supplier, validasi PO, dan ekspor lewat HTTP.
 *   RTR-34  purchasing.bill/payment/fulfillment dan laporan S8b (kontrak R1a 13 §6–§8): procedure
 *           terpasang, 200 resi dalam satu panggilan, dokumen tidak dikenal → 404.
 *   RTR-35  accounting.openingBalance.* dan POST /uploads/opening-balance (kontrak R1a 14 §8):
 *           impor sampai pengajuan lewat HTTP; Origin, session, izin, ukuran, dan isi berkas.
 *   RTR-38  MFA wajib (ADR-0049): sesi Owner tanpa MFA ditolak di setiap procedure staf dan route
 *           unggah staf; role diberikan di tengah sesi langsung menahan.
 *   RTR-39  auth.mfa.confirm menerbitkan sesi baru; cookie lama dan sesi lain tanpa MFA → 401.
 *   RTR-40  Ekspor data (kontrak R1a 16 §6): pilihan, permission, dan tanpa bucket.
 *   RTR-42  storefront.account.* (kontrak R1a 18 §8): sesi lewat `Authorization`; sesi tidak sah
 *           → 401 juga di procedure publik; jawaban permintaan tautan sama untuk setiap email;
 *           captcha mulai permintaan ke-5 dan 429 sesudah 10 per alamat.
 *   RTR-26  Object storage: production tanpa env gagal start; env parsial ditolak.
 *   RTR-28  Order manual lewat router (kontrak R1a 10 §7.3): storefront internal hasil
 *           provisioning, metode kirim tidak dikenal → 422, draft tidak dikenal → 404.
 *   RTR-29  Unggah bukti oleh staf (kontrak R1a 10 §7.3): header ganda → 400, Origin lain →
 *           403, tanpa session → 401, order tidak dikenal → 404, 30 / 10 menit per pengguna
 *           lalu 429 (ADR-0048).
 *   RTR-43  storeDomain.* (kontrak R1a 19 §8): setiap procedure terpasang; tanpa konfigurasi tambah
 *           ditolak; domain tidak dikenal → 404; storefront tenant lain tidak terlihat.
 */
/* global process, fetch, setTimeout, URL */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { randomBytes, randomUUID } from 'node:crypto';
import { request } from 'node:http';
import { request as httpRequest } from 'node:http';
import { Buffer } from 'node:buffer';
import { Pool } from 'pg';
import {
  TOTP_PERIOD_SECONDS,
  TotpSecret,
  customerAccessToken,
  hashPassword,
  hashToken,
  provisionTenant,
  seedRegistry,
  totpCodeAt,
} from '@solva/domain';
import { createApiServer } from '../../dist/index.js';
import { appRouter, loadServerDeps } from '../../dist/trpc/app.js';
import { loadObjectStore } from '@solva/domain/storage-s3';
import { clientAddress, parseTrustedProxies } from '../../dist/trpc/client-ip.js';

const ADMIN_URL = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:5432/solva';
const APP_URL = process.env.APP_DATABASE_URL ?? 'postgres://app_rw:app_rw@127.0.0.1:5432/solva';
const AUTH_URL =
  process.env.AUTH_DATABASE_URL ?? 'postgres://app_auth:app_auth@127.0.0.1:5432/solva';
const PASSWORD = 'KataSandiBenar123!';

let admin;
let server;
let deps;
let base;

/**
 * Tunggu bila periode TOTP hampir habis: kode langkah sebelumnya hanya diterima selama periode
 * sekarang, jadi pergantian periode di antara hitung dan kirim membuat uji gagal acak.
 */
async function awayFromTotpBoundary() {
  const period = TOTP_PERIOD_SECONDS * 1000;
  const left = period - (Date.now() % period);
  if (left < 5000) await new Promise((r) => setTimeout(r, left + 50));
}

async function makeOwner(label) {
  const userId = randomUUID();
  const email = `rtr-${label}-${userId.slice(0, 8)}@example.com`;
  await admin.query(
    `INSERT INTO users (id, email_normalized, display_name, status) VALUES ($1, $2, $2, 'ACTIVE')`,
    [userId, email],
  );
  await admin.query(
    `INSERT INTO user_credentials (user_id, password_hash, password_updated_at) VALUES ($1, $2, now())`,
    [userId, await hashPassword(PASSWORD)],
  );
  const { rows } = await admin.query(`SELECT code FROM plans LIMIT 1`);
  const planCode = rows[0]?.code ?? 'R0_TEST';
  const provisioned = await provisionTenant(admin, {
    idempotencyKey: randomUUID(),
    slug: `rtr-${label}-${userId.slice(0, 6)}`,
    tenantName: `RTR ${label}`,
    planCode,
    company: { legalName: `PT RTR ${label} ${userId.slice(0, 6)}`, displayName: `RTR ${label}` },
    owner: { userId },
    storefront: { name: `Toko ${label}`, subdomain: `rtr-${label}-${userId.slice(0, 6)}` },
    correlationId: randomUUID(),
  });
  // Owner butuh membership company ACTIVE untuk companyProcedure (langkah 6).
  await admin.query(`UPDATE company_memberships SET status = 'ACTIVE' WHERE user_id = $1`, [
    userId,
  ]);
  await admin.query(`UPDATE tenant_memberships SET status = 'ACTIVE' WHERE user_id = $1`, [userId]);
  return { userId, email, ...provisioned };
}

/** Klien tRPC minimal setara `apps/web/src/lib/trpc.ts`. */
let ipSeq = 0;
/**
 * Setiap klien uji tampil sebagai alamat berbeda (server uji mempercayai
 * 127.0.0.1 sebagai proxy, ADR-0045), supaya bucket `auth.ip` tidak
 * tercampur antar test.
 *
 * Sesi hasil `auth.login` ditandai memenuhi MFA langsung di database (ADR-0049), supaya setiap uji
 * tidak perlu mendaftar. `client({ mfa: false })` memakai sesi apa adanya.
 */
function client({ mfa = true } = {}) {
  let cookie = null;
  ipSeq += 1;
  // Unik per klien (tanpa modulo); entri kanan = alamat klien yang dipakai bucket.
  const forwardedFor = `198.51.100.7, 10.${String(Math.floor(ipSeq / 250))}.${String(ipSeq % 250)}.1`;
  return {
    get cookie() {
      return cookie;
    },
    async call(path, input = {}, headers = {}) {
      const res = await fetch(`${base}/trpc/${path}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-forwarded-for': forwardedFor,
          ...(cookie === null ? {} : { cookie }),
          ...headers,
        },
        body: JSON.stringify({ json: input }),
      });
      const setCookie = res.headers.get('set-cookie');
      if (setCookie !== null) cookie = setCookie.split(';')[0];
      const body = await res.json();
      if (mfa && res.ok && path === 'auth.login' && cookie !== null)
        await admin.query(`UPDATE sessions SET mfa_satisfied = true WHERE token_hash = $1`, [
          hashToken(decodeURIComponent(cookie.slice(cookie.indexOf('=') + 1))),
        ]);
      if (res.ok) return { status: res.status, data: body.result.data.json, setCookie };
      return { status: res.status, error: body.error.json, setCookie };
    },
  };
}

/** POST tRPC dengan header Host eksplisit (fetch tidak mengizinkan mengubah Host). */
function hostCall(host, path, input = {}, headers = {}) {
  const body = JSON.stringify({ json: input });
  const target = new URL(`${base}/trpc/${path}`);
  return new Promise((resolve, reject) => {
    const req = request(
      {
        hostname: target.hostname,
        port: target.port,
        path: target.pathname,
        method: 'POST',
        headers: {
          host,
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
          ...headers,
        },
      },
      (res) => {
        let raw = '';
        res.on('data', (c) => (raw += c));
        res.on('end', () => {
          const parsed = JSON.parse(raw);
          resolve(
            res.statusCode === 200
              ? { status: 200, data: parsed.result.data.json }
              : { status: res.statusCode, error: parsed.error.json },
          );
        });
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

before(async () => {
  admin = new Pool({ connectionString: ADMIN_URL, max: 2 });
  // Gerbang tenant kedua (DEF-R1A-30): DB uji berisi banyak tenant sintetis, jadi versi
  // kebijakan 1 ditandai sudah direview akuntan (data uji, bukan review sungguhan).
  await admin.query(
    `UPDATE posting_policy_versions
        SET review_status = 'ACCOUNTANT_REVIEWED', accountant_name = 'Akuntan Sintetis (uji)',
            accountant_reviewed_at = coalesce(accountant_reviewed_at, now()),
            accountant_report_ref = 'test-fixture'
      WHERE version_no = 1`,
  );
  // Registry modul/parameter wajib ada sebelum provisioning (idempotent).
  const seedClient = await admin.connect();
  try {
    await seedRegistry(seedClient);
  } finally {
    seedClient.release();
  }
  await admin.query(
    `INSERT INTO plans (id, code, name) VALUES ($1, 'R0_TEST', 'R0 test') ON CONFLICT (code) DO NOTHING`,
    [randomUUID()],
  );
  deps = loadServerDeps({
    APP_DATABASE_URL: APP_URL,
    AUTH_DATABASE_URL: AUTH_URL,
    MFA_SECRET_KEY: randomBytes(32).toString('base64'),
    TRUSTED_PROXY_CIDRS: '127.0.0.1, ::1',
    NODE_ENV: 'test',
  });
  server = createApiServer({ host: '127.0.0.1', port: 0 }, deps);
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await deps.appPool.end();
  await deps.authDeps.authPool.end();
  await admin.end();
});

describe('Router tRPC', () => {
  let a;
  let b;
  let ca;

  before(async () => {
    a = await makeOwner('a');
    b = await makeOwner('b');
    ca = client();
  });

  it('RTR-01: tanpa cookie → 401 UNAUTHORIZED berbentuk error web', async () => {
    const res = await client().call('context.me');
    assert.equal(res.status, 401);
    assert.equal(res.error.code, 'UNAUTHORIZED');
    assert.match(res.error.data.correlationId, /^[0-9a-f-]{36}$/);
  });

  it('RTR-02: login → cookie httpOnly → context.me', async () => {
    const login = await ca.call('auth.login', { email: a.email, password: PASSWORD });
    assert.equal(login.status, 200, JSON.stringify(login.error));
    assert.deepEqual(login.data, { mfaRequired: false });
    assert.match(login.setCookie, /^solva_session=[^;]+; Path=\/; HttpOnly; SameSite=Lax/);

    const me = await ca.call('context.me');
    assert.equal(me.status, 200, JSON.stringify(me.error));
    assert.equal(me.data.user.id, a.userId);
    assert.equal(me.data.tenant.id, a.tenantId);
    assert.ok(me.data.companies.some((c) => c.id === a.companyId));
    assert.ok(
      me.data.permissions.includes('catalog.manage'),
      'Owner harus memegang catalog.manage',
    );
    assert.equal(me.data.singleOwnerWarning, true);
  });

  it('RTR-03: switchCompany ke company tenant lain → FORBIDDEN; ke company sendiri → tersimpan', async () => {
    const foreign = await ca.call('context.switchCompany', { companyId: b.companyId });
    assert.equal(foreign.status, 403);
    assert.equal(foreign.error.code, 'FORBIDDEN');
    const missing = await ca.call('context.switchCompany', { companyId: randomUUID() });
    assert.equal(missing.error.message, foreign.error.message, 'pesan harus identik');

    const own = await ca.call('context.switchCompany', { companyId: a.companyId });
    assert.equal(own.status, 200, JSON.stringify(own.error));
    assert.equal(own.data.companyId, a.companyId);
    const me = await ca.call('context.me');
    assert.equal(me.data.activeCompanyId, a.companyId);
  });

  it('RTR-04/05: katalog & pricing lewat router; tenantId/companyId input dibuang', async () => {
    const uom = await ca.call('catalog.uom.create', {
      code: 'PCS',
      name: 'Pcs',
      idempotencyKey: randomUUID(),
    });
    assert.equal(uom.status, 200, JSON.stringify(uom.error));
    const product = await ca.call('catalog.product.create', {
      name: 'Kopi Robusta 250 g',
      idempotencyKey: randomUUID(),
      tenantId: b.tenantId,
      companyId: b.companyId,
    });
    assert.equal(product.status, 200, JSON.stringify(product.error));
    const { rows } = await admin.query(`SELECT tenant_id, company_id FROM products WHERE id = $1`, [
      product.data.id,
    ]);
    assert.equal(rows[0].company_id, a.companyId, 'companyId dari input dipakai');

    const sku = await ca.call('catalog.sku.create', {
      productId: product.data.id,
      skuCode: 'KOPI-250',
      name: 'Kopi 250 g',
      baseUomId: uom.data.id,
      idempotencyKey: randomUUID(),
    });
    assert.equal(sku.status, 200, JSON.stringify(sku.error));
    const act = await ca.call('catalog.product.activate', {
      productId: product.data.id,
      idempotencyKey: randomUUID(),
    });
    assert.equal(act.data.status, 'ACTIVE');

    const pl = await ca.call('pricing.priceList.create', {
      name: 'Default',
      idempotencyKey: randomUUID(),
    });
    await ca.call('pricing.priceList.setItems', {
      priceListId: pl.data.id,
      items: [{ skuId: sku.data.id, price: '116700', effectiveFrom: '2026-01-01T00:00:00+07:00' }],
      idempotencyKey: randomUUID(),
    });
    await ca.call('pricing.priceList.activate', {
      priceListId: pl.data.id,
      idempotencyKey: randomUUID(),
    });
    const resolved = await ca.call('pricing.resolve', { skuIds: [sku.data.id] });
    assert.equal(resolved.status, 200, JSON.stringify(resolved.error));
    assert.equal(resolved.data[0].price, '116700.0000');
    assert.equal(resolved.data[0].source, 'DEFAULT');

    const list = await ca.call('catalog.product.list', {});
    assert.ok(list.data.items.some((p) => p.id === product.data.id));
  });

  it('RTR-06: validasi → 422 VALIDATION_FAILED dengan fieldErrors; prosedur tak dikenal → NOT_FOUND', async () => {
    const bad = await ca.call('catalog.uom.create', {
      code: 'huruf kecil',
      name: '',
      idempotencyKey: randomUUID(),
    });
    assert.equal(bad.status, 422);
    assert.equal(bad.error.code, 'VALIDATION_FAILED');
    assert.ok(bad.error.data.details.fieldErrors.code);
    const unknown = await ca.call('rbac.role.list');
    assert.equal(unknown.status, 404);
    assert.equal(unknown.error.code, 'NOT_FOUND');
  });

  it('RTR-08: header X-Company-Id company lain → FORBIDDEN', async () => {
    const res = await ca.call('catalog.product.list', {}, { 'x-company-id': b.companyId });
    assert.equal(res.status, 403);
    assert.equal(res.error.code, 'FORBIDDEN');
  });

  it('RTR-07: POST bukan JSON → 415; logout mencabut session', async () => {
    const form = await fetch(`${base}/trpc/auth.logout`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: ca.cookie },
      body: 'a=1',
    });
    assert.equal(form.status, 415);

    const sessionCookie = ca.cookie;
    const out = await ca.call('auth.logout');
    assert.equal(out.status, 200);
    assert.match(out.setCookie, /Max-Age=0/);
    const after = await fetch(`${base}/trpc/context.me`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: sessionCookie },
      body: JSON.stringify({ json: {} }),
    });
    assert.equal(after.status, 401, 'cookie lama masih berlaku setelah logout');
  });
  it('RTR-09: MFA lewat router — enroll, confirm, verify, anti-replay, step-up', async () => {
    const c = await makeOwner('mfa');
    const cc = client({ mfa: false });
    const first = await cc.call('auth.login', { email: c.email, password: PASSWORD });
    assert.deepEqual(first.data, { mfaRequired: false });

    const noPassword = await cc.call('auth.mfa.enroll', {});
    assert.equal(noPassword.status, 401, 'enrolment pertama wajib password (ADR-0045)');
    const enrolled = await cc.call('auth.mfa.enroll', { currentPassword: PASSWORD });
    assert.equal(enrolled.status, 200);
    assert.equal(enrolled.data.recoveryCodes.length, 10);
    const secret = TotpSecret.fromBase32(
      new URL(enrolled.data.otpauthUri).searchParams.get('secret'),
    );
    const now = () => Math.floor(Date.now() / 1000);
    await awayFromTotpBoundary();
    const confirmed = await cc.call('auth.mfa.confirm', {
      totpCode: totpCodeAt(secret, now() - TOTP_PERIOD_SECONDS),
    });
    assert.deepEqual(confirmed.data, { confirmed: true });

    const noStepUp = await cc.call('auth.mfa.enroll', {});
    assert.equal(noStepUp.status, 401);
    assert.equal(noStepUp.error.code, 'UNAUTHORIZED');

    const fresh = client({ mfa: false });
    const challenge = await fresh.call('auth.login', { email: c.email, password: PASSWORD });
    assert.equal(challenge.data.mfaRequired, true);
    const code = totpCodeAt(secret, now());
    const verified = await fresh.call('auth.mfa.verify', {
      challengeToken: challenge.data.challengeToken,
      totpCode: code,
    });
    assert.equal(verified.status, 200);
    assert.match(verified.setCookie ?? '', /HttpOnly/i);
    const me = await fresh.call('context.me', {});
    assert.equal(me.data.mfaSatisfied, true);

    const replayClient = client();
    const again = await replayClient.call('auth.login', { email: c.email, password: PASSWORD });
    const replay = await replayClient.call('auth.mfa.verify', {
      challengeToken: again.data.challengeToken,
      totpCode: code,
    });
    assert.equal(replay.status, 401);
  });
  it('RTR-10: GET 405, text/plain/tanpa content-type 415, no-store di semua balasan', async () => {
    const get = await fetch(`${base}/trpc/context.me`, { headers: { cookie: ca.cookie ?? '' } });
    assert.equal(get.status, 405);
    assert.equal(get.headers.get('cache-control'), 'no-store');
    for (const headers of [{ 'content-type': 'text/plain' }, {}]) {
      const res = await fetch(`${base}/trpc/auth.logout`, { method: 'POST', headers, body: '{}' });
      assert.equal(res.status, 415);
      assert.equal(res.headers.get('cache-control'), 'no-store');
    }
    const ok = await fetch(`${base}/trpc/auth.login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ json: { email: 'x@example.com', password: 'salah' } }),
    });
    assert.equal(ok.headers.get('cache-control'), 'no-store');
  });

  it('RTR-11: id produk tenant lain lewat sesi sendiri → 404, tidak dapat diaktifkan', async () => {
    const cb = client();
    await cb.call('auth.login', { email: b.email, password: PASSWORD });
    const theirs = await cb.call('catalog.product.create', {
      name: 'Milik B',
      idempotencyKey: randomUUID(),
    });
    assert.equal(theirs.status, 200, JSON.stringify(theirs.error));
    const ownA = client();
    await ownA.call('auth.login', { email: a.email, password: PASSWORD });
    const get = await ownA.call('catalog.product.get', { productId: theirs.data.id });
    assert.equal(get.status, 404);
    const act = await ownA.call('catalog.product.activate', {
      productId: theirs.data.id,
      idempotencyKey: randomUUID(),
    });
    assert.equal(act.status, 404);
  });

  it('RTR-17: inventory baca lewat router; gudang tenant lain → 404', async () => {
    const ownA = client();
    await ownA.call('auth.login', { email: a.email, password: PASSWORD });
    const whs = await ownA.call('inventory.warehouse.list', {});
    assert.equal(whs.status, 200, JSON.stringify(whs.error));
    assert.deepEqual(whs.data.map((w) => w.type).sort(), ['IN_TRANSIT', 'PHYSICAL']);
    const main = whs.data.find((w) => w.type === 'PHYSICAL');
    assert.equal(main.isDefault, true);
    const locs = await ownA.call('inventory.location.list', { warehouseId: main.id });
    assert.equal(locs.status, 200, JSON.stringify(locs.error));
    assert.equal(locs.data.length, 1);
    const bal = await ownA.call('inventory.balance.list', {});
    assert.equal(bal.status, 200, JSON.stringify(bal.error));
    assert.deepEqual(bal.data, { items: [], nextCursor: null });

    const cb = client();
    await cb.call('auth.login', { email: b.email, password: PASSWORD });
    const theirs = (await cb.call('inventory.warehouse.list', {})).data.find(
      (w) => w.type === 'PHYSICAL',
    );
    const foreign = await ownA.call('inventory.getBalance', {
      warehouseId: theirs.id,
      skuId: randomUUID(),
    });
    assert.equal(foreign.status, 404);
    assert.equal(foreign.error.code, 'NOT_FOUND');
    const cost = await ownA.call('inventoryCosting.getBalance', {
      warehouseId: main.id,
      skuId: randomUUID(),
    });
    assert.equal(cost.status, 404, JSON.stringify(cost.error));
    const bad = await ownA.call('inventory.movement.list', { limit: 500 });
    assert.equal(bad.status, 422);
    assert.equal(bad.error.code, 'VALIDATION_FAILED');
  });

  it('RTR-20: storefront.* dari header Host', async () => {
    const { rows } = await admin.query(
      `SELECT domain FROM storefront_domains WHERE tenant_id = $1 AND is_primary`,
      [a.tenantId],
    );
    const domainA = rows[0].domain;
    const ok = await hostCall(`${domainA.toUpperCase()}:443`, 'storefront.context.get');
    assert.equal(ok.status, 200, JSON.stringify(ok.error));
    assert.equal(ok.data.primaryDomain, domainA);
    assert.equal(ok.data.isPrimaryHost, true);
    const home = await hostCall(domainA, 'storefront.catalog.home');
    assert.equal(home.status, 200);
    assert.ok(Array.isArray(home.data.products));

    const unknown = await hostCall(
      `tidak-ada-${randomUUID().slice(0, 8)}.solva.id`,
      'storefront.context.get',
    );
    assert.equal(unknown.status, 404);
    assert.equal(unknown.error.code, 'NOT_FOUND');
    // AT-SF-08: X-Forwarded-Host tidak mengubah storefront yang dilayani.
    const spoof = await hostCall(
      'tidak-ada.solva.id',
      'storefront.context.get',
      {},
      {
        'x-forwarded-host': domainA,
      },
    );
    assert.equal(spoof.status, 404);
    const bad = await hostCall(domainA, 'storefront.catalog.product', { slug: '../x' });
    assert.equal(bad.status, 400);
    assert.equal(bad.error.code, 'BAD_REQUEST');
  });

  it('RTR-21: cart storefront, metode kirim, tanda rekening transfer lewat router', async () => {
    const domainOf = async (tenantId) =>
      (
        await admin.query(
          `SELECT domain FROM storefront_domains WHERE tenant_id = $1 AND is_primary`,
          [tenantId],
        )
      ).rows[0].domain;
    const domainA = await domainOf(a.tenantId);
    const domainB = await domainOf(b.tenantId);
    const { rows: sf } = await admin.query(
      `SELECT s.id, s.company_id FROM storefronts s
         JOIN storefront_domains d ON d.storefront_id = s.id WHERE d.domain = $1`,
      [domainA],
    );
    const co = sf[0].company_id;
    const uom = randomUUID();
    const product = randomUUID();
    const skuId = randomUUID();
    await admin.query(
      `INSERT INTO uoms (id, tenant_id, company_id, code, name, created_by)
       VALUES ($1, $2, $3, 'RTRU', 'RTRU', $4)`,
      [uom, a.tenantId, co, a.userId],
    );
    await admin.query(
      `INSERT INTO products (id, tenant_id, company_id, name, slug, status, created_by)
       VALUES ($1, $2, $3, 'Kopi RTR', $4, 'ACTIVE', $5)`,
      [product, a.tenantId, co, `kopi-rtr-${product.slice(0, 6)}`, a.userId],
    );
    await admin.query(
      `INSERT INTO skus (id, tenant_id, company_id, product_id, sku_code, name, base_uom_id,
          base_price, track_inventory, created_by)
       VALUES ($1, $2, $3, $4, $5, 'Kopi', $6, 25000, false, $7)`,
      [skuId, a.tenantId, co, product, `RTR-${skuId.slice(0, 6)}`, uom, a.userId],
    );

    const set = await hostCall(domainA, 'storefront.cart.setLine', { skuId, qty: 2 });
    assert.equal(set.status, 200, JSON.stringify(set.error));
    assert.equal(set.data.cart.subtotal, '50000.0000');
    const token = set.data.cartToken;
    const got = await hostCall(domainA, 'storefront.cart.get', { cartToken: token });
    assert.equal(got.data.lines.length, 1);
    const foreign = await hostCall(domainB, 'storefront.cart.get', { cartToken: token });
    assert.equal(foreign.status, 200);
    assert.deepEqual(foreign.data.lines, [], 'token A tidak terbaca di host B');
    const bad = await hostCall(domainA, 'storefront.cart.setLine', { skuId, qty: 1000 });
    assert.equal(bad.status, 422);

    const ownA = client();
    await ownA.call('auth.login', { email: a.email, password: PASSWORD });
    const m = await ownA.call('shipping.method.create', {
      storefrontId: sf[0].id,
      code: 'KURIR',
      name: 'Kurir',
      methodType: 'FLAT_RATE',
      flatFee: '15000',
      idempotencyKey: randomUUID(),
    });
    assert.equal(m.status, 200, JSON.stringify(m.error));
    const list = await ownA.call('shipping.method.list', { storefrontId: sf[0].id });
    assert.deepEqual(
      list.data.map((x) => x.code),
      ['KURIR'],
    );
    const upd = await ownA.call('shipping.method.update', {
      shippingMethodId: m.data.id,
      flatFee: '20000',
      expectedUpdatedAt: m.data.updatedAt,
      idempotencyKey: randomUUID(),
    });
    assert.equal(upd.data.flatFee, '20000.0000');
    const cb = client();
    await cb.call('auth.login', { email: b.email, password: PASSWORD });
    const steal = await cb.call('shipping.method.update', {
      shippingMethodId: m.data.id,
      name: 'Bajak',
      expectedUpdatedAt: upd.data.updatedAt,
      idempotencyKey: randomUUID(),
    });
    assert.equal(steal.status, 404);

    const accounts = await ownA.call('accounting.cashBank.list', {});
    assert.equal(accounts.status, 200, JSON.stringify(accounts.error));
    const bank = accounts.data.find((x) => x.kind === 'BANK');
    if (bank !== undefined) {
      const noHolder = await ownA.call('accounting.cashBank.update', {
        cashBankAccountId: bank.id,
        showForTransfer: true,
        expectedUpdatedAt: bank.updatedAt,
        idempotencyKey: randomUUID(),
      });
      assert.equal(noHolder.status, 422);
    }
  });

  it('RTR-22: batas laju cart.setLine per alamat klien dan per token', async () => {
    const { rows } = await admin.query(
      `SELECT domain FROM storefront_domains WHERE tenant_id = $1 AND is_primary`,
      [a.tenantId],
    );
    const domainA = rows[0].domain;
    const skuId = randomUUID(); // qty 0 tanpa cart: tidak menulis apa pun, tetap dibatasi
    const ip = '203.0.113.77';
    for (let i = 0; i < 300; i += 1) {
      const r = await hostCall(
        domainA,
        'storefront.cart.setLine',
        { skuId, qty: 0 },
        {
          'x-forwarded-for': ip,
        },
      );
      assert.equal(r.status, 200, `panggilan ${String(i + 1)}: ${JSON.stringify(r.error)}`);
    }
    const blocked = await hostCall(
      domainA,
      'storefront.cart.setLine',
      { skuId, qty: 0 },
      {
        'x-forwarded-for': ip,
      },
    );
    assert.equal(blocked.status, 429);
    assert.equal(blocked.error.code, 'RATE_LIMITED');
    const other = await hostCall(
      domainA,
      'storefront.cart.setLine',
      { skuId, qty: 0 },
      {
        'x-forwarded-for': '203.0.113.78',
      },
    );
    assert.equal(other.status, 200, 'alamat lain tidak terpengaruh');

    const token = 'B'.repeat(43);
    for (let i = 0; i < 120; i += 1) {
      const r = await hostCall(
        domainA,
        'storefront.cart.setLine',
        { cartToken: token, skuId, qty: 0 },
        { 'x-forwarded-for': `198.18.${String(Math.floor(i / 250))}.${String((i % 250) + 1)}` },
      );
      assert.equal(r.status, 200, `token ${String(i + 1)}: ${JSON.stringify(r.error)}`);
    }
    const tokenBlocked = await hostCall(
      domainA,
      'storefront.cart.setLine',
      { cartToken: token, skuId, qty: 0 },
      { 'x-forwarded-for': '198.18.9.9' },
    );
    assert.equal(tokenBlocked.status, 429, 'bucket token');
    assert.equal(tokenBlocked.error.code, 'RATE_LIMITED');
  });

  it('RTR-23: checkout lewat router', async () => {
    const { rows } = await admin.query(
      `SELECT d.domain, s.company_id, s.id AS storefront_id FROM storefront_domains d
         JOIN storefronts s ON s.id = d.storefront_id WHERE d.tenant_id = $1 AND d.is_primary`,
      [a.tenantId],
    );
    const { domain: domainA, company_id: co } = rows[0];
    const uom = randomUUID();
    const product = randomUUID();
    const skuId = randomUUID();
    await admin.query(
      `INSERT INTO uoms (id, tenant_id, company_id, code, name, created_by)
       VALUES ($1, $2, $3, 'RTRC', 'RTRC', $4)`,
      [uom, a.tenantId, co, a.userId],
    );
    await admin.query(
      `INSERT INTO products (id, tenant_id, company_id, name, slug, status, created_by)
       VALUES ($1, $2, $3, 'Teh RTR', $4, 'ACTIVE', $5)`,
      [product, a.tenantId, co, `teh-rtr-${product.slice(0, 6)}`, a.userId],
    );
    await admin.query(
      `INSERT INTO skus (id, tenant_id, company_id, product_id, sku_code, name, base_uom_id,
          base_price, track_inventory, created_by)
       VALUES ($1, $2, $3, $4, $5, 'Teh', $6, 10000, false, $7)`,
      [skuId, a.tenantId, co, product, `RTC-${skuId.slice(0, 6)}`, uom, a.userId],
    );
    const ip = { 'x-forwarded-for': '203.0.113.88' };
    const set = await hostCall(domainA, 'storefront.cart.setLine', { skuId, qty: 1 }, ip);
    assert.equal(set.status, 200, JSON.stringify(set.error));
    const opts = await hostCall(
      domainA,
      'storefront.checkout.options',
      { cartToken: set.data.cartToken },
      ip,
    );
    assert.equal(opts.status, 200, JSON.stringify(opts.error));
    assert.equal(opts.data.captchaMode, 'OFF');
    assert.equal(opts.data.cart.subtotal, '10000.0000');

    const checkout = await hostCall(
      domainA,
      'storefront.order.checkout',
      {
        cartToken: set.data.cartToken,
        idempotencyKey: randomUUID(),
        customer: { email: 'rtr@contoh.test', fullName: 'RTR', phone: '081234567890' },
        shippingMethodId: randomUUID(),
        deviceId: randomUUID(),
        expected: { lines: [{ skuId, unitPrice: '10000' }], shippingAmount: '0', total: '10000' },
      },
      ip,
    );
    assert.equal(checkout.status, 409, JSON.stringify(checkout.error));
    assert.equal(checkout.error.code, 'POLICY_APPROVAL_REQUIRED');
    assert.deepEqual(checkout.error.data.details, { reason: 'STORE_NOT_READY' });

    const view = await hostCall(domainA, 'storefront.order.view', { orderToken: 'x' }, ip);
    assert.equal(view.status, 404);

    // Batas 20 / 10 menit per alamat klien (ADR-0046): satu sudah dipakai di atas.
    const limited = { 'x-forwarded-for': '203.0.113.89' };
    for (let i = 0; i < 20; i += 1) {
      const r = await hostCall(domainA, 'storefront.order.checkout', {}, limited);
      assert.equal(r.status, 422, `panggilan ${String(i + 1)}`);
    }
    const blocked = await hostCall(domainA, 'storefront.order.checkout', {}, limited);
    assert.equal(blocked.status, 429);
    assert.equal(blocked.error.code, 'RATE_LIMITED');
    // Entri kiri X-Forwarded-For ditulis klien: tidak memindahkan bucket.
    const spoof = await hostCall(
      domainA,
      'storefront.order.checkout',
      {},
      { 'x-forwarded-for': '1.2.3.4, 203.0.113.89' },
    );
    assert.equal(spoof.status, 429, 'header palsu di kiri tetap bucket yang sama');
    const other = await hostCall(
      domainA,
      'storefront.order.checkout',
      {},
      { 'x-forwarded-for': '203.0.113.90' },
    );
    assert.equal(other.status, 422, 'alamat klien lain bucket sendiri');
  });

  it('RTR-24: order admin dan storefront metode kirim lewat router', async () => {
    const ownA = client();
    await ownA.call('auth.login', { email: a.email, password: PASSWORD });
    const list = await ownA.call('order.list', {});
    assert.equal(list.status, 200, JSON.stringify(list.error));
    assert.ok(Array.isArray(list.data.items));
    const missing = await ownA.call('order.get', { orderId: randomUUID() });
    assert.equal(missing.status, 404);
    const sfs = await ownA.call('shipping.storefrontList', {});
    assert.equal(sfs.status, 200, JSON.stringify(sfs.error));
    const { rows } = await admin.query(
      `SELECT s.id FROM storefronts s
        WHERE s.company_id = (SELECT company_id FROM company_memberships WHERE user_id = $1 LIMIT 1)`,
      [a.userId],
    );
    assert.deepEqual(sfs.data.map((x) => x.id).sort(), rows.map((r) => r.id).sort());
  });

  it('RTR-25: payment admin dan route unggah bukti (kontrak R1a 10 §4)', async () => {
    const ownA = client();
    await ownA.call('auth.login', { email: a.email, password: PASSWORD });
    const queue = await ownA.call('payment.reviewQueue', {});
    assert.equal(queue.status, 200, JSON.stringify(queue.error));
    assert.deepEqual(queue.data.items, []);
    const missing = await ownA.call('payment.get', { paymentId: randomUUID() });
    assert.equal(missing.status, 404);
    const badReceipt = await ownA.call('payment.recordReceipt', { idempotencyKey: randomUUID() });
    assert.equal(badReceipt.status, 422);
    const revoke = await ownA.call('order.revokeAccessToken', {
      orderId: randomUUID(),
      reason: 'uji',
      idempotencyKey: randomUUID(),
    });
    assert.equal(revoke.status, 404);

    const { rows } = await admin.query(
      `SELECT d.domain FROM storefront_domains d WHERE d.tenant_id = $1 AND d.is_primary`,
      [a.tenantId],
    );
    const upload = (
      headers,
      body = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]),
      method = 'POST',
    ) =>
      new Promise((resolve, reject) => {
        const target = new URL(`${base}/uploads/payment-proof`);
        const req = request(
          {
            hostname: target.hostname,
            port: target.port,
            path: target.pathname,
            method,
            headers: {
              host: rows[0].domain,
              'content-type': 'image/jpeg',
              'content-length': body.length,
              ...headers,
            },
          },
          (res) => {
            let raw = '';
            res.on('data', (c) => (raw += c));
            res.on('end', () =>
              resolve({ status: res.statusCode, headers: res.headers, body: JSON.parse(raw) }),
            );
          },
        );
        req.on('error', reject);
        req.end(body);
      });
    const ip = { 'x-forwarded-for': '203.0.113.120' };
    const notFound = await upload({
      ...ip,
      'x-order-token': 'x'.repeat(43),
      'idempotency-key': randomUUID(),
    });
    assert.equal(notFound.status, 404);
    assert.equal(notFound.body.error.code, 'NOT_FOUND');
    assert.equal(notFound.headers['cache-control'], 'no-store');
    const wrongMethod = await upload(ip, Buffer.alloc(0), 'PUT');
    assert.equal(wrongMethod.status, 400);
    const unknownHost = await new Promise((resolve, reject) => {
      const target = new URL(`${base}/uploads/payment-proof`);
      const req = request(
        {
          hostname: target.hostname,
          port: target.port,
          path: target.pathname,
          method: 'POST',
          headers: { host: 'tidak-ada.test', 'x-order-token': 'x'.repeat(43), ...ip },
        },
        (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode));
        },
      );
      req.on('error', reject);
      req.end();
    });
    assert.equal(unknownHost, 404);
    // ADR-0047: 20 / 10 menit per alamat klien (3 dipakai di atas).
    const limited = { 'x-forwarded-for': '203.0.113.121' };
    for (let i = 0; i < 20; i += 1) {
      const r = await upload({
        ...limited,
        'x-order-token': 'x'.repeat(43),
        'idempotency-key': randomUUID(),
      });
      assert.equal(r.status, 404, `panggilan ${String(i + 1)}`);
    }
    const blocked = await upload({
      ...limited,
      'x-order-token': 'x'.repeat(43),
      'idempotency-key': randomUUID(),
    });
    assert.equal(blocked.status, 429);
    assert.ok(blocked.headers['retry-after']);
  });

  it('RTR-27: batal pesanan — storefront (ADR-0047) dan admin (kontrak R1a 10 §6.3)', async () => {
    const { rows } = await admin.query(
      `SELECT d.domain FROM storefront_domains d WHERE d.tenant_id = $1 AND d.is_primary`,
      [a.tenantId],
    );
    const domainA = rows[0].domain;
    const ip = { 'x-forwarded-for': '203.0.113.140' };
    // Token tidak dikenal → 404 seragam; 30 / 10 menit per alamat, lalu 429.
    for (let i = 0; i < 30; i += 1) {
      const r = await hostCall(
        domainA,
        'storefront.order.cancel',
        { orderToken: 'C'.repeat(43) },
        ip,
      );
      assert.equal(r.status, 404, `panggilan ${String(i + 1)}: ${JSON.stringify(r.error)}`);
    }
    const blocked = await hostCall(
      domainA,
      'storefront.order.cancel',
      { orderToken: 'C'.repeat(43) },
      ip,
    );
    assert.equal(blocked.status, 429);
    assert.equal(blocked.error.code, 'RATE_LIMITED');

    const ownA = client();
    await ownA.call('auth.login', { email: a.email, password: PASSWORD });
    const missing = await ownA.call('order.cancel', {
      orderId: randomUUID(),
      reason: 'uji batal',
      idempotencyKey: randomUUID(),
    });
    assert.equal(missing.status, 404);
    const bad = await ownA.call('order.cancel', { idempotencyKey: randomUUID() });
    assert.equal(bad.status, 422);
    const lines = await ownA.call('order.cancelLines', {
      orderId: randomUUID(),
      expectedUpdatedAt: new Date().toISOString(),
      lines: [{ orderLineId: randomUUID(), qty: '1' }],
      reason: 'uji batal',
      idempotencyKey: randomUUID(),
    });
    assert.equal(lines.status, 404);
    const preview = await ownA.call('order.cancelLinesPreview', {
      orderId: randomUUID(),
      lines: [{ orderLineId: randomUUID(), qty: '1' }],
    });
    assert.equal(preview.status, 404);
    const badLines = await ownA.call('order.cancelLines', { idempotencyKey: randomUUID() });
    assert.equal(badLines.status, 422);
  });

  it('RTR-28: order manual — storefront internal, validasi, draft tidak dikenal', async () => {
    const ownA = client();
    await ownA.call('auth.login', { email: a.email, password: PASSWORD });
    const ctx = await ownA.call('order.manualContext');
    assert.equal(ctx.status, 200, JSON.stringify(ctx.error));
    assert.match(
      ctx.data.storefrontId,
      /^[0-9a-f-]{36}$/,
      'storefront internal hasil provisioning',
    );
    assert.deepEqual(ctx.data.drafts, []);
    const created = await ownA.call('order.createManual', {
      customer: { email: 'budi@contoh.test', fullName: 'Budi', phone: '081234567890' },
      shippingMethodId: randomUUID(),
      lines: [{ skuId: randomUUID(), qty: 1 }],
      idempotencyKey: randomUUID(),
    });
    assert.equal(created.status, 422, JSON.stringify(created.error));
    const discard = await ownA.call('order.discardDraft', {
      orderId: randomUUID(),
      idempotencyKey: randomUUID(),
    });
    assert.equal(discard.status, 404);
  });

  it('RTR-29: unggah bukti oleh staf — varian, Origin, session, order, batas laju', async () => {
    const target = new URL(`${base}/uploads/payment-proof`);
    const host = target.host;
    const post = (headers, body = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3])) =>
      new Promise((resolve, reject) => {
        const req = request(
          {
            hostname: target.hostname,
            port: target.port,
            path: target.pathname,
            method: 'POST',
            headers: { host, 'content-length': body.length, ...headers },
          },
          (res) => {
            let raw = '';
            res.on('data', (c) => (raw += c));
            res.on('end', () =>
              resolve({ status: res.statusCode, headers: res.headers, body: JSON.parse(raw) }),
            );
          },
        );
        req.on('error', reject);
        req.end(body);
      });
    // Owner B: batas login per email (10 / 5 menit) sudah dipakai tes lain untuk owner A.
    const ownB = client();
    const login = await ownB.call('auth.login', { email: b.email, password: PASSWORD });
    assert.equal(login.status, 200, JSON.stringify(login.error));
    const origin = `http://${host}`;
    const base_ = {
      'x-order-id': randomUUID(),
      'idempotency-key': randomUUID(),
      cookie: ownB.cookie,
    };
    const both = await post({ ...base_, origin, 'x-order-token': 'x'.repeat(43) });
    assert.equal(both.status, 400);
    const neither = await post({
      'idempotency-key': randomUUID(),
      cookie: ownB.cookie,
      origin,
    });
    assert.equal(neither.status, 400);
    const noOrigin = await post(base_);
    assert.equal(noOrigin.status, 403);
    const foreign = await post({ ...base_, origin: 'https://toko-lain.test' });
    assert.equal(foreign.status, 403);
    const anon = await post({ ...base_, origin, cookie: '' });
    assert.equal(anon.status, 401);
    const missing = await post({ ...base_, origin });
    assert.equal(missing.status, 404, JSON.stringify(missing.body));
    assert.equal(missing.body.error.code, 'NOT_FOUND');
    // ADR-0048: 30 / 10 menit per pengguna (1 dipakai di atas), dihitung sebelum order dicari.
    for (let i = 0; i < 29; i += 1) {
      const r = await post({ ...base_, origin, 'x-order-id': randomUUID() });
      assert.equal(r.status, 404, `panggilan ${String(i + 2)}`);
    }
    const blocked = await post({ ...base_, origin, 'x-order-id': randomUUID() });
    assert.equal(blocked.status, 429);
    assert.equal(blocked.body.error.code, 'RATE_LIMITED');
    assert.ok(Number(blocked.headers['retry-after']) > 0);
    assert.equal(
      Number(blocked.headers['retry-after']),
      blocked.body.error.details.retryAfterSeconds,
    );
  });

  it('RTR-26: object storage — production wajib env, konfigurasi parsial ditolak', () => {
    assert.throws(
      () => loadObjectStore({ NODE_ENV: 'production' }),
      /Object storage wajib di production/,
    );
    assert.throws(
      () => loadObjectStore({ NODE_ENV: 'development', OBJECT_STORAGE_ENDPOINT: 'http://x' }),
      /tidak lengkap/,
    );
    const warnings = [];
    const mem = loadObjectStore({ NODE_ENV: 'development' }, (m) => warnings.push(m));
    assert.equal(typeof mem.put, 'function');
    assert.equal(warnings.length, 1);
  });

  it('RTR-18: kelola gudang dan lokasi lewat router', async () => {
    const ownA = client();
    await ownA.call('auth.login', { email: a.email, password: PASSWORD });
    const w = await ownA.call('inventory.warehouse.create', {
      code: 'gd-rtr',
      name: 'Gudang RTR',
      idempotencyKey: randomUUID(),
    });
    assert.equal(w.status, 200, JSON.stringify(w.error));
    assert.equal(w.data.code, 'GD-RTR');
    const dup = await ownA.call('inventory.warehouse.create', {
      code: 'GD-RTR',
      name: 'Dobel',
      idempotencyKey: randomUUID(),
    });
    assert.equal(dup.status, 409);
    const loc = await ownA.call('inventory.location.create', {
      warehouseId: w.data.id,
      code: 'rak-a',
      name: 'Rak A',
      idempotencyKey: randomUUID(),
    });
    assert.equal(loc.status, 200, JSON.stringify(loc.error));
    const locs = await ownA.call('inventory.location.list', { warehouseId: w.data.id });
    assert.deepEqual(locs.data.map((l) => l.code).sort(), ['MAIN', 'RAK-A']);

    const cb = client();
    await cb.call('auth.login', { email: b.email, password: PASSWORD });
    const foreign = await cb.call('inventory.warehouse.update', {
      warehouseId: w.data.id,
      name: 'Bajak',
      expectedUpdatedAt: w.data.updatedAt,
      idempotencyKey: randomUUID(),
    });
    assert.equal(foreign.status, 404);
  });

  it('RTR-19: akuntansi S6a lewat router', async () => {
    const ownA = client();
    await ownA.call('auth.login', { email: a.email, password: PASSWORD });
    const acc = await ownA.call('accounting.account.list', {});
    assert.equal(acc.status, 200, JSON.stringify(acc.error));
    assert.equal(acc.data.length, 54);
    const st = await ownA.call('accounting.policy.status', {});
    assert.equal(st.status, 200, JSON.stringify(st.error));
    assert.equal(st.data.approved, false);
    const cogs = acc.data.find((x) => x.code === '5-1100');
    const req = await ownA.call('accounting.mapping.propose', {
      purpose: 'COGS',
      accountId: cogs.id,
      reason: 'Uji router',
      idempotencyKey: randomUUID(),
    });
    assert.equal(req.status, 200, JSON.stringify(req.error));
    assert.equal(req.data.status, 'PENDING');

    const cb = client();
    await cb.call('auth.login', { email: b.email, password: PASSWORD });
    const foreign = await cb.call('accounting.mapping.propose', {
      purpose: 'COGS',
      accountId: cogs.id,
      reason: 'Bajak',
      idempotencyKey: randomUUID(),
    });
    assert.equal(foreign.status, 404);
  });

  it('RTR-30: shipment S7b lewat router', async () => {
    const ownB = client();
    const login = await ownB.call('auth.login', { email: b.email, password: PASSWORD });
    assert.equal(login.status, 200, JSON.stringify(login.error));
    const list = await ownB.call('shipment.list', { needsTracking: true });
    assert.equal(list.status, 200, JSON.stringify(list.error));
    assert.deepEqual(list.data, { items: [], nextCursor: null });
    const base = { idempotencyKey: randomUUID(), expectedUpdatedAt: new Date().toISOString() };
    for (const [path, input] of [
      ['shipment.get', { shipmentId: randomUUID() }],
      ['shipment.recipient', { fulfillmentId: randomUUID() }],
      [
        'shipment.book',
        { ...base, fulfillmentId: randomUUID(), courierCode: 'JNE', trackingNumber: 'JNE0001' },
      ],
      ['shipment.cancel', { ...base, shipmentId: randomUUID(), reason: 'uji router' }],
      ['shipment.markDelivered', { ...base, shipmentId: randomUUID(), deliveredOn: '2026-01-01' }],
      ['shipment.markFailed', { ...base, shipmentId: randomUUID(), reason: 'uji router' }],
      ['shipment.markReturned', { ...base, shipmentId: randomUUID(), reason: 'uji router' }],
    ]) {
      const r = await ownB.call(path, input);
      assert.equal(r.status, 404, `${path}: ${JSON.stringify(r.error ?? r.data)}`);
    }
  });

  it('RTR-31: refund S9 lewat router dan route unggah bukti', async () => {
    const c = await makeOwner('refund');
    const own = client();
    const login = await own.call('auth.login', { email: c.email, password: PASSWORD });
    assert.equal(login.status, 200, JSON.stringify(login.error));
    const list = await own.call('refund.list', {});
    assert.equal(list.status, 200, JSON.stringify(list.error));
    assert.deepEqual(list.data, { items: [], nextCursor: null });
    const refundId = randomUUID();
    const base_ = { refundId, expectedUpdatedAt: new Date().toISOString() };
    const keyed = { ...base_, idempotencyKey: randomUUID() };
    for (const [path, input] of [
      ['refund.get', { refundId }],
      ['refund.destination', { refundId }],
      [
        'refund.setDestination',
        { ...base_, bankName: 'Bank Uji', accountNumber: '1234567', accountHolder: 'Budi' },
      ],
      ['refund.approve', { ...keyed, destinationId: randomUUID() }],
      [
        'refund.markPaid',
        {
          ...keyed,
          cashBankAccountId: randomUUID(),
          proofId: randomUUID(),
          transferredOn: '2026-01-01',
        },
      ],
      ['refund.markFailed', { ...keyed, reason: 'uji router' }],
      ['refund.proof.viewUrl', { proofId: randomUUID() }],
    ]) {
      const r = await own.call(path, input);
      assert.equal(r.status, 404, `${path}: ${JSON.stringify(r.error ?? r.data)}`);
    }

    const target = new URL(`${base}/uploads/refund-proof`);
    const send = (headers, method = 'POST') =>
      new Promise((resolve, reject) => {
        const body = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
        const req = request(
          {
            hostname: target.hostname,
            port: target.port,
            path: target.pathname,
            method,
            headers: { host: target.host, 'content-length': body.length, ...headers },
          },
          (res) => {
            let raw = '';
            res.on('data', (x) => (raw += x));
            res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(raw) }));
          },
        );
        req.on('error', reject);
        req.end(body);
      });
    const ok = {
      'x-refund-id': refundId,
      'idempotency-key': randomUUID(),
      cookie: own.cookie,
      origin: `http://${target.host}`,
    };
    const cases = [
      ['GET', ok, 400, 'GET'],
      ['Origin lain', { ...ok, origin: 'https://toko-lain.test' }, 403],
      ['tanpa session', { ...ok, cookie: '' }, 401],
      ['kunci tidak sah', { ...ok, 'idempotency-key': 'x' }, 422],
      ['tanpa refund', { ...ok, 'x-refund-id': 'x' }, 404],
      ['refund tidak dikenal', ok, 404],
    ];
    for (const [label, headers, status, method] of cases) {
      const r = await send(headers, method);
      assert.equal(r.status, status, `${label}: ${JSON.stringify(r.body)}`);
    }
    // ADR-0048: bucket per pengguna; hanya panggilan yang lolos validasi header yang dihitung.
    for (let i = 0; i < 29; i += 1) assert.equal((await send(ok)).status, 404);
    assert.equal((await send(ok)).status, 429);
  });

  /** Refund `REQUESTED` Rp25.000 (order pickup dibatalkan) dan anggota Finance kedua. */
  async function seedRefund(owner) {
    const ids = Object.fromEntries(
      ['customer', 'method', 'order', 'payment', 'proof', 'refund', 'finance'].map((k) => [
        k,
        randomUUID(),
      ]),
    );
    const { rows: sf } = await admin.query(
      `SELECT id, channel_id FROM storefronts WHERE company_id = $1 AND kind = 'PUBLIC' LIMIT 1`,
      [owner.companyId],
    );
    const { rows: bank } = await admin.query(
      `SELECT id FROM cash_bank_accounts WHERE company_id = $1 AND kind = 'BANK' LIMIT 1`,
      [owner.companyId],
    );
    const t = [owner.tenantId, owner.companyId];
    const c = await admin.connect();
    try {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(
        `INSERT INTO customer_accounts (id, tenant_id, company_id, email_normalized, email, full_name)
         VALUES ($1, $2, $3, $4, $4, 'Rina Uji')`,
        [ids.customer, ...t, `rina-${ids.customer.slice(0, 6)}@contoh.test`],
      );
      await c.query(
        `INSERT INTO orders (id, tenant_id, company_id, storefront_id, channel_id, order_number,
            customer_account_id, shipping_method_id, status, subtotal_amount, prices_include_tax,
            total_amount, snapshot, created_actor_type, created_by, placed_at, payment_deadline_at)
         VALUES ($1, $2, $3, $4, $5, 'SO-2026-000777', $6, $7, 'CANCELLED', 25000, false, 25000,
            '{}', 'STAFF', $8, now() - interval '2 hours', now())`,
        [ids.order, ...t, sf[0].id, sf[0].channel_id, ids.customer, ids.method, owner.userId],
      );
      await c.query(
        `INSERT INTO payments (id, tenant_id, company_id, order_id, method, amount_due,
            unique_code_mode, deadline_at, status, amount_received, paid_at)
         VALUES ($1, $2, $3, $4, 'MANUAL_TRANSFER', 25000, 'NONE', now(), 'PAID', 25000, now())`,
        [ids.payment, ...t, ids.order],
      );
      await c.query(
        `INSERT INTO payment_receipts (id, tenant_id, company_id, payment_id, proof_id, amount,
            cash_bank_account_id, transfer_date, sender_name, checklist, journal_entry_id,
            recorded_by_user_id)
         VALUES ($1, $2, $3, $4, $5, 25000, $6, current_date, 'Rina',
            '{"amount": true, "date": true, "account": true, "sender": true}', $7, $8)`,
        [randomUUID(), ...t, ids.payment, ids.proof, bank[0].id, randomUUID(), owner.userId],
      );
      await c.query(
        `INSERT INTO refunds (id, tenant_id, company_id, order_id, payment_id, amount, reason,
            created_actor_type, shipping_amount)
         VALUES ($1, $2, $3, $4, $5, 25000, 'ORDER_CANCELLED', 'SYSTEM', 0)`,
        [ids.refund, ...t, ids.order, ids.payment],
      );
      await c.query('COMMIT');
    } finally {
      c.release();
    }
    await admin.query(
      `INSERT INTO company_policy_approvals (id, tenant_id, company_id, policy_version_id,
          approval_kind, approved_by, signer_title, build_ref, checklist_ref, created_by)
       SELECT $1, $2, $3, v.id, 'INTERNAL', $4, 'Direktur', 'test', 'C.1 sintetis', $4
         FROM posting_policy_versions v WHERE v.effective_from <= now()
        ORDER BY v.version_no DESC LIMIT 1`,
      [randomUUID(), ...t, owner.userId],
    );
    const email = `fin-${ids.finance.slice(0, 8)}@example.com`;
    await admin.query(
      `INSERT INTO users (id, email_normalized, display_name, status) VALUES ($1, $2, 'Fina', 'ACTIVE')`,
      [ids.finance, email],
    );
    await admin.query(
      `INSERT INTO user_credentials (user_id, password_hash, password_updated_at) VALUES ($1, $2, now())`,
      [ids.finance, await hashPassword(PASSWORD)],
    );
    await admin.query(
      `INSERT INTO tenant_memberships (id, tenant_id, user_id, status, created_by)
       VALUES ($1, $2, $3, 'ACTIVE', $4)`,
      [randomUUID(), owner.tenantId, ids.finance, owner.userId],
    );
    await admin.query(
      `INSERT INTO company_memberships (id, tenant_id, company_id, user_id, status, created_by)
       VALUES ($1, $2, $3, $4, 'ACTIVE', $5)`,
      [randomUUID(), ...t, ids.finance, owner.userId],
    );
    await admin.query(
      `INSERT INTO role_assignments (id, tenant_id, company_id, user_id, role_id, scope_type, created_by)
       SELECT $1, $2, $3, $4, r.id, 'COMPANY', $5 FROM roles r
        WHERE r.tenant_id = $2 AND r.key = 'FINANCE'`,
      [randomUUID(), ...t, ids.finance, owner.userId],
    );
    return { refundId: ids.refund, bankId: bank[0].id, financeEmail: email };
  }

  it('RTR-33: pembelian S8a lewat router', async () => {
    const o = await makeOwner('beli');
    const own = client();
    const login = await own.call('auth.login', { email: o.email, password: PASSWORD });
    assert.equal(login.status, 200, JSON.stringify(login.error));
    const ok = async (path, input = {}) => {
      const r = await own.call(path, input);
      assert.equal(r.status, 200, `${path}: ${JSON.stringify(r.error)}`);
      return r.data;
    };
    for (const path of [
      'purchasing.supplier.list',
      'purchasing.po.list',
      'purchasing.receipt.openOrders',
      'purchasing.receipt.list',
      'purchasing.report.openGrni',
    ])
      assert.deepEqual((await ok(path)).items, [], path);
    const versioned = {
      expectedUpdatedAt: new Date().toISOString(),
      idempotencyKey: randomUUID(),
      reason: 'uji router',
    };
    const purchaseOrderId = randomUUID();
    const supplierId = randomUUID();
    const goodsReceiptId = randomUUID();
    for (const [path, input] of [
      ['purchasing.supplier.get', { supplierId }],
      ['purchasing.supplier.update', { ...versioned, supplierId, name: 'Uji', status: 'ACTIVE' }],
      [
        'purchasing.supplier.setBankAccount',
        {
          ...versioned,
          supplierId,
          bankName: 'Bank',
          accountNumber: '12345',
          accountHolder: 'Uji',
        },
      ],
      ['purchasing.po.get', { purchaseOrderId }],
      ['purchasing.po.approve', { ...versioned, purchaseOrderId }],
      ['purchasing.po.cancel', { ...versioned, purchaseOrderId }],
      ['purchasing.po.close', { ...versioned, purchaseOrderId }],
      ['purchasing.receipt.get', { goodsReceiptId }],
      ['purchasing.receipt.reverse', { ...versioned, goodsReceiptId }],
      [
        'purchasing.receipt.post',
        { ...versioned, purchaseOrderId, warehouseId: randomUUID(), lines: [] },
      ],
    ]) {
      const r = await own.call(path, input);
      assert.equal(r.status, 404, `${path}: ${JSON.stringify(r.error ?? r.data)}`);
    }
    const s = await ok('purchasing.supplier.create', {
      supplierType: 'GOODS',
      name: 'PT Router',
      idempotencyKey: randomUUID(),
    });
    const bad = await own.call('purchasing.po.create', {
      supplierId: s.supplierId,
      orderDate: '2026-01-05',
      lines: [],
      idempotencyKey: randomUUID(),
    });
    assert.equal(bad.status, 422, JSON.stringify(bad.error));
    const csv = await ok('purchasing.report.exportOpenGrni');
    assert.equal(csv.rowCount, 0);
  });

  it('RTR-34: tagihan kurir dan pembayaran S8b lewat router', async () => {
    const o = await makeOwner('tagihan');
    const own = client();
    const login = await own.call('auth.login', { email: o.email, password: PASSWORD });
    assert.equal(login.status, 200, JSON.stringify(login.error));
    const ok = async (path, input = {}) => {
      const r = await own.call(path, input);
      assert.equal(r.status, 200, `${path}: ${JSON.stringify(r.error)}`);
      return r.data;
    };
    for (const path of [
      'purchasing.bill.list',
      'purchasing.report.openPayables',
      'purchasing.report.openPassThrough',
    ])
      assert.deepEqual((await ok(path)).items, [], path);
    for (const path of [
      'purchasing.report.exportOpenPayables',
      'purchasing.report.exportOpenPassThrough',
    ])
      assert.equal((await ok(path)).rowCount, 0, path);
    // 200 resi panjang tidak boleh terbentur batas URL.
    const { items } = await ok('purchasing.bill.matchShipments', {
      trackingNumbers: Array.from({ length: 200 }, (_, i) => `RESI${String(i).padStart(60, '0')}`),
    });
    assert.equal(items.length, 200);
    const shipmentId = randomUUID();
    const lines = [{ shipmentId, chargeKind: 'MAIN', amount: '9000' }];
    const preview = await ok('purchasing.bill.preview', { lines });
    assert.equal(preview.lines[0].problem, 'SHIPMENT_NOT_FOUND');
    const versioned = {
      expectedUpdatedAt: new Date().toISOString(),
      idempotencyKey: randomUUID(),
      reason: 'uji router',
    };
    const supplierBillId = randomUUID();
    for (const [path, input] of [
      ['purchasing.bill.get', { supplierBillId }],
      ['purchasing.bill.post', { ...versioned, supplierBillId }],
      ['purchasing.bill.void', { ...versioned, supplierBillId }],
      [
        'purchasing.payment.record',
        {
          ...versioned,
          supplierBillId,
          cashBankAccountId: randomUUID(),
          paidOn: '2026-01-05',
          amount: '1',
          reference: 'TRF',
        },
      ],
      ['purchasing.payment.reverse', { ...versioned, supplierPaymentId: randomUUID() }],
      ['purchasing.fulfillment.waiveBilling', { ...versioned, fulfillmentId: randomUUID() }],
    ]) {
      const r = await own.call(path, input);
      assert.equal(r.status, 404, `${path}: ${JSON.stringify(r.error ?? r.data)}`);
    }
    const { supplierId } = await ok('purchasing.supplier.create', {
      supplierType: 'COURIER',
      name: 'Kurir Router',
      idempotencyKey: randomUUID(),
    });
    const bad = await own.call('purchasing.bill.saveDraft', {
      supplierId,
      billNumber: 'INV-1',
      billDate: '2026-01-05',
      total: '9000',
      lines,
      idempotencyKey: randomUUID(),
    });
    assert.equal(bad.status, 422, JSON.stringify(bad.error));
    assert.ok(bad.error.data.details.fieldErrors['lines.0.shipmentId'], JSON.stringify(bad.error));
  });

  it('RTR-35: saldo awal S10a lewat router dan route unggah CSV', async () => {
    const c = await makeOwner('saldo');
    const own = client();
    const login = await own.call('auth.login', { email: c.email, password: PASSWORD });
    assert.equal(login.status, 200, JSON.stringify(login.error));
    const ok = async (path, input) => {
      const r = await own.call(path, input);
      assert.equal(r.status, 200, `${path}: ${JSON.stringify(r.error)}`);
      return r.data;
    };
    const P = 'accounting.openingBalance';
    assert.deepEqual(await ok(`${P}.notice`), { possible: true });
    const openingBalanceId = randomUUID();
    const base_ = {
      openingBalanceId,
      expectedUpdatedAt: new Date().toISOString(),
      idempotencyKey: randomUUID(),
    };
    for (const [path, input] of [
      ['get', base_],
      ['preview', base_],
      ['lines', { openingBalanceId, lineType: 'STOCK' }],
      ['setCutOverDate', { ...base_, cutOverDate: '2026-01-31' }],
      ['setLines', { ...base_, lineType: 'STOCK', rows: [] }],
      ['validate', base_],
      ['reopen', base_],
      ['approve', base_],
      ['cancel', { ...base_, reason: 'uji router' }],
      ['post', base_],
      ['reverse', { ...base_, reason: 'uji router' }],
      ['copyFromReversed', base_],
      ['voidOrder', { ...base_, orderId: randomUUID(), reason: 'uji router' }],
      ['export', { openingBalanceId, lineType: 'STOCK' }],
    ]) {
      const r = await own.call(`${P}.${path}`, { ...input, idempotencyKey: randomUUID() });
      assert.equal(r.status, 404, `${path}: ${JSON.stringify(r.error ?? r.data)}`);
    }
    const old = await own.call('order.createManual', {
      opening: true,
      idempotencyKey: randomUUID(),
    });
    assert.equal(old.status, 422);
    assert.equal(old.error.data.details.fieldErrors.opening, undefined, 'lewat jalur pesanan lama');

    let doc = await ok(`${P}.create`, {
      cutOverDate: new Date(Date.now() + 7 * 3_600_000).toISOString().slice(0, 10),
      idempotencyKey: randomUUID(),
    });
    const target = new URL(`${base}/uploads/opening-balance`);
    const send = (body, extra = {}, method = 'POST') =>
      new Promise((resolve, reject) => {
        const req = request(
          {
            hostname: target.hostname,
            port: target.port,
            path: target.pathname,
            method,
            headers: {
              host: target.host,
              origin: `http://${target.host}`,
              cookie: own.cookie,
              'content-length': body.length,
              'x-opening-balance-id': doc.openingBalanceId,
              'x-line-type': 'CASH_BANK',
              'x-expected-updated-at': doc.updatedAt,
              'idempotency-key': randomUUID(),
              ...extra,
            },
          },
          (res) => {
            let raw = '';
            res.on('data', (x) => (raw += x));
            res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(raw) }));
          },
        );
        req.on('error', reject);
        req.end(body);
      });
    const csv = Buffer.from('\uFEFFkode_kas_bank;saldo\nBANK-1;1250000,5\n');
    for (const [label, status, body, extra, method] of [
      ['GET', 400, csv, {}, 'GET'],
      ['Origin lain', 403, csv, { origin: 'https://toko-lain.test' }],
      ['tanpa session', 401, csv, { cookie: '' }],
      ['kunci tidak sah', 422, csv, { 'idempotency-key': 'x' }],
      ['jenis tidak dikenal', 422, csv, { 'x-line-type': 'LAIN' }],
      ['dokumen tidak dikenal', 404, csv, { 'x-opening-balance-id': randomUUID() }],
      ['bukan UTF-8', 422, Buffer.from([0x6b, 0xff, 0xfe]), {}],
    ]) {
      const r = await send(body, extra, method);
      assert.equal(r.status, status, `${label}: ${JSON.stringify(r.body)}`);
    }
    const big = await send(Buffer.alloc(1_000_001, 0x61));
    assert.equal(big.status, 422);
    assert.match(big.body.error.message, /1 MB/);
    doc = (await send(csv)).body;
    assert.deepEqual([doc.lineType, doc.lineCount, doc.status], ['CASH_BANK', 1, 'DRAFT']);
    const preview = await ok(`${P}.preview`, { openingBalanceId: doc.openingBalanceId });
    assert.equal(preview.debit, '1250000.5000');
    const file = await ok(`${P}.export`, {
      openingBalanceId: doc.openingBalanceId,
      lineType: 'CASH_BANK',
    });
    assert.ok(file.content.includes('BANK-1,1250000.5000'));
    doc = await ok(`${P}.validate`, {
      openingBalanceId: doc.openingBalanceId,
      expectedUpdatedAt: doc.updatedAt,
      idempotencyKey: randomUUID(),
    });
    assert.equal(doc.status, 'VALIDATED');
    assert.equal((await ok(`${P}.list`)).items.length, 1);
  });

  it('RTR-36: rekonsiliasi dan hitung ulang S10b lewat router', async () => {
    const o = await makeOwner('rekon');
    const own = client();
    const login = await own.call('auth.login', { email: o.email, password: PASSWORD });
    assert.equal(login.status, 200, JSON.stringify(login.error));
    const ok = async (path, input = {}) => {
      const r = await own.call(path, input);
      assert.equal(r.status, 200, `${path}: ${JSON.stringify(r.error)}`);
      return r.data;
    };
    assert.deepEqual((await ok('inventory.reconciliation.listRuns')).items, []);
    const input = { idempotencyKey: randomUUID() };
    const { runId } = await ok('inventory.reconciliation.run', input);
    assert.deepEqual(await ok('inventory.reconciliation.run', input), { runId });
    const run = await ok('inventory.reconciliation.getRun', { runId });
    assert.deepEqual([run.trigger, run.status, run.exceptionCount], ['MANUAL', 'WAITING', null]);
    assert.deepEqual((await ok('inventory.reconciliation.listExceptions', { runId })).items, []);
    const pool = { warehouseId: randomUUID(), skuId: randomUUID() };
    for (const [path, body] of [
      ['inventory.reconciliation.getRun', { runId: randomUUID() }],
      ['inventory.reconciliation.listExceptions', { runId: randomUUID() }],
      ['inventory.admin.previewRebuild', pool],
      [
        'inventory.admin.rebuildProjections',
        { ...pool, reason: 'uji router', idempotencyKey: randomUUID() },
      ],
    ]) {
      const r = await own.call(path, body);
      assert.equal(r.status, 404, `${path}: ${JSON.stringify(r.error ?? r.data)}`);
    }
    for (const [path, exportPath] of [
      ['accounting.report.openDeposits', 'accounting.report.exportOpenDeposits'],
      ['inventory.report.valuation', 'inventory.report.exportValuation'],
    ]) {
      const report = await ok(path);
      assert.deepEqual([report.items, report.total], [[], '0.0000'], path);
      assert.equal((await ok(exportPath)).rowCount, 0, exportPath);
    }
    const bad = await own.call('inventory.reconciliation.listExceptions', { runId, check: 'R-10' });
    assert.equal(bad.status, 422, JSON.stringify(bad.error));
  });

  it('RTR-37: audit log S10c lewat router, dengan hash IP', async () => {
    const owner = await makeOwner('audit');
    const c = client();
    const login = await c.call('auth.login', { email: owner.email, password: PASSWORD });
    assert.equal(login.status, 200, JSON.stringify(login.error));
    const list = await c.call('pricing.priceList.create', {
      name: 'Audit',
      idempotencyKey: randomUUID(),
    });
    await c.call('pricing.priceList.archive', {
      priceListId: list.data.id,
      idempotencyKey: randomUUID(),
    });
    const day = (n) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
    const range = { from: day(-1), to: day(1) };
    const page = await c.call('audit.list', { ...range, category: 'PRICING' });
    assert.equal(page.status, 200, JSON.stringify(page.error));
    assert.deepEqual(
      page.data.items.map((i) => [i.action, i.actorName]),
      [['pricing.price_list.archived', owner.email]],
    );
    const { rows } = await admin.query(
      `SELECT ip_hash, user_agent_hash FROM audit_logs WHERE id = $1`,
      [page.data.items[0].id],
    );
    assert.match(rows[0].ip_hash, /^[0-9a-f]{64}$/);
    assert.match(rows[0].user_agent_hash, /^[0-9a-f]{64}$/);
    // companyId adalah data filter yang diverifikasi, bukan dibuang.
    const foreign = await c.call('audit.list', { ...range, companyId: randomUUID() });
    assert.equal(foreign.error.code, 'FORBIDDEN');
    assert.equal(
      (await c.call('audit.list', { ...range, companyId: owner.companyId })).status,
      200,
    );
    assert.ok((await c.call('audit.actors')).data.items.some((a) => a.id === owner.userId));
    const csv = await c.call('audit.exportCsv', range);
    assert.equal(csv.status, 200);
    assert.match(csv.data.filename, /^audit-log_/);
    assert.equal((await client().call('audit.list', range)).error.code, 'UNAUTHORIZED');
  });

  /** Pengguna aktif di tenant dan company owner, dengan satu role COMPANY (atau tanpa role). */
  async function makeStaff(owner, roleKey) {
    const userId = randomUUID();
    const email = `staf-${userId.slice(0, 8)}@example.com`;
    await admin.query(
      `INSERT INTO users (id, email_normalized, display_name, status) VALUES ($1, $2, 'Staf', 'ACTIVE')`,
      [userId, email],
    );
    await admin.query(
      `INSERT INTO user_credentials (user_id, password_hash, password_updated_at) VALUES ($1, $2, now())`,
      [userId, await hashPassword(PASSWORD)],
    );
    await admin.query(
      `INSERT INTO tenant_memberships (id, tenant_id, user_id, status, created_by)
       VALUES ($1, $2, $3, 'ACTIVE', $4)`,
      [randomUUID(), owner.tenantId, userId, owner.userId],
    );
    await admin.query(
      `INSERT INTO company_memberships (id, tenant_id, company_id, user_id, status, created_by)
       VALUES ($1, $2, $3, $4, 'ACTIVE', $5)`,
      [randomUUID(), owner.tenantId, owner.companyId, userId, owner.userId],
    );
    if (roleKey !== null) await grantRole(owner, userId, roleKey);
    return { userId, email };
  }
  const grantRole = (owner, userId, roleKey) =>
    admin.query(
      `INSERT INTO role_assignments (id, tenant_id, company_id, user_id, role_id, scope_type, created_by)
       SELECT $1, $2, $3, $4, r.id, 'COMPANY', $5 FROM roles r
        WHERE r.tenant_id = $2 AND r.key = $6`,
      [randomUUID(), owner.tenantId, owner.companyId, userId, owner.userId, roleKey],
    );
  const loginOk = async (c, email) => {
    const r = await c.call('auth.login', { email, password: PASSWORD });
    assert.deepEqual(r.data, { mfaRequired: false }, JSON.stringify(r.error));
  };

  it('RTR-38: MFA wajib menahan setiap procedure staf (ADR-0049 T-19, T-21, T-22)', async () => {
    const owner = await makeOwner('tahan');
    const EXEMPT = new Set(['context.me', 'auth.mfa.enroll', 'auth.mfa.confirm']);
    const PUBLIC = /^(storefront\.|auth\.(login|logout|mfa\.verify|mfa\.useRecoveryCode)$)/;
    const paths = Object.keys(appRouter._def.procedures).filter((p) => !PUBLIC.test(p));
    assert.ok(paths.length > 100, String(paths.length));
    const held = client({ mfa: false });
    await loginOk(held, owner.email);
    for (const path of paths) {
      const r = await held.call(path, { companyId: owner.companyId });
      if (EXEMPT.has(path)) {
        assert.notEqual(r.error?.data?.details?.reason, 'MFA_ENROLLMENT_REQUIRED', path);
        continue;
      }
      assert.equal(r.status, 403, `${path}: ${JSON.stringify(r)}`);
      assert.equal(r.error.data.details?.reason, 'MFA_ENROLLMENT_REQUIRED', path);
    }
    for (const path of ['payment-proof', 'refund-proof', 'opening-balance']) {
      const res = await fetch(`${base}/uploads/${path}`, {
        method: 'POST',
        headers: {
          cookie: held.cookie,
          origin: base,
          'content-type': 'image/png',
          'idempotency-key': randomUUID(),
          'x-order-id': randomUUID(),
          'x-refund-id': randomUUID(),
          'x-line-type': 'STOCK',
        },
        body: 'x',
      });
      const body = await res.text();
      assert.equal(res.status, 403, `${path}: ${body}`);
      assert.match(body, /MFA_ENROLLMENT_REQUIRED/, path);
    }
    const me = (await held.call('context.me')).data;
    assert.deepEqual(
      [me.permissions, me.mfaSatisfied, me.mfaRequired, me.mfaEnrolled],
      [[], false, true, false],
    );
    assert.equal(me.user.email, owner.email);

    for (const role of ['TENANT_ADMIN', 'FINANCE']) {
      const c = client({ mfa: false });
      await loginOk(c, (await makeStaff(owner, role)).email);
      for (const path of ['catalog.product.list', 'context.switchCompany']) {
        const r = await c.call(path);
        assert.equal(r.error?.data?.details?.reason, 'MFA_ENROLLMENT_REQUIRED', `${role} ${path}`);
      }
    }

    // Tanpa membership company pun alasannya MFA, bukan penolakan company; logout tetap terbuka.
    const loose = await makeStaff(owner, 'FINANCE');
    await admin.query(`UPDATE company_memberships SET status = 'REMOVED' WHERE user_id = $1`, [
      loose.userId,
    ]);
    const lc = client({ mfa: false });
    await loginOk(lc, loose.email);
    const blocked = await lc.call('catalog.product.list', {}, { 'x-company-id': owner.companyId });
    assert.equal(blocked.error?.data?.details?.reason, 'MFA_ENROLLMENT_REQUIRED');
    const heldCookie = lc.cookie;
    assert.equal((await lc.call('auth.logout')).status, 200);
    assert.equal(
      (await client().call('context.me', {}, { cookie: heldCookie })).error?.code,
      'UNAUTHORIZED',
    );

    // T-22 lalu T-21: tanpa role wajib MFA bebas; diberi role di tengah sesi langsung tertahan.
    const staff = await makeStaff(owner, 'READ_ONLY_AUDITOR');
    const c = client({ mfa: false });
    await loginOk(c, staff.email);
    assert.equal((await c.call('catalog.product.list')).status, 200);
    assert.equal((await c.call('context.me')).data.mfaRequired, false);
    await grantRole(owner, staff.userId, 'FINANCE');
    const reason = async () => (await c.call('catalog.product.list')).error?.data?.details?.reason;
    assert.equal(await reason(), 'MFA_ENROLLMENT_REQUIRED');
    await admin.query(`UPDATE users SET mfa_enrolled_at = now() WHERE id = $1`, [staff.userId]);
    assert.equal(await reason(), 'MFA_VERIFICATION_REQUIRED');
    await admin.query(`UPDATE role_assignments SET revoked_at = now() WHERE user_id = $1`, [
      staff.userId,
    ]);
    assert.equal(await reason(), undefined);
  });

  it('RTR-39: confirm menerbitkan sesi baru; cookie lama mati (ADR-0049 T-20)', async () => {
    const owner = await makeOwner('naik');
    const [c, other] = [client({ mfa: false }), client({ mfa: false })];
    const satisfied = client();
    await loginOk(satisfied, owner.email);
    await loginOk(c, owner.email);
    await loginOk(other, owner.email);
    const old = c.cookie;
    const before = (await c.call('context.me')).data.activeCompanyId;
    const enrolled = await c.call('auth.mfa.enroll', { currentPassword: PASSWORD });
    const secret = TotpSecret.fromBase32(
      new URL(enrolled.data.otpauthUri).searchParams.get('secret'),
    );
    const bad = await c.call('auth.mfa.confirm', { totpCode: 'abcdef' });
    assert.equal(bad.status, 401);
    assert.equal(c.cookie, old);
    await awayFromTotpBoundary();
    const done = await c.call('auth.mfa.confirm', {
      totpCode: totpCodeAt(secret, Math.floor(Date.now() / 1000)),
    });
    assert.deepEqual(done.data, { confirmed: true });
    assert.notEqual(c.cookie, old);
    assert.match(done.setCookie, /HttpOnly/i);
    const me = (await c.call('context.me')).data;
    assert.deepEqual([me.mfaSatisfied, me.activeCompanyId], [true, before]);
    assert.ok(me.permissions.length > 0);
    assert.equal((await c.call('catalog.product.list')).status, 200);
    assert.equal((await satisfied.call('context.me')).status, 200, 'sesi ber-MFA tidak dicabut');
    for (const cookie of [old, other.cookie]) {
      const r = await client().call('context.me', {}, { cookie });
      assert.equal(r.error?.code, 'UNAUTHORIZED');
    }
  });

  it('RTR-40: ekspor data lewat router; tanpa bucket → INTEGRATION_NOT_CONFIGURED', async () => {
    const owner = await makeOwner('ekspor');
    const c = client();
    await loginOk(c, owner.email);
    const options = await c.call('export.options');
    assert.equal(options.status, 200, JSON.stringify(options.error));
    assert.equal(options.data.items.length, 12);
    assert.ok(
      options.data.items.every((o) => o.allowed),
      'Owner boleh semua jenis',
    );
    const input = { datasets: ['catalog'], idempotencyKey: randomUUID() };
    const r = await c.call('export.request', input);
    assert.deepEqual([r.status, r.error?.code], [409, 'INTEGRATION_NOT_CONFIGURED']);
    // `tenantId`/`companyId` dari input tidak pernah dipakai.
    const bad = await c.call('export.request', {
      ...input,
      companyId: a.companyId,
      datasets: ['x'],
    });
    assert.equal(bad.error?.code, 'VALIDATION_FAILED');
    assert.deepEqual((await c.call('export.list', {})).data, { items: [], nextCursor: null });
    const url = await c.call('export.downloadUrl', { exportJobId: randomUUID() });
    assert.equal(url.error?.code, 'NOT_FOUND');
    const staff = client();
    await loginOk(staff, (await makeStaff(owner, 'READ_ONLY_AUDITOR')).email);
    for (const path of ['export.options', 'export.list', 'export.request', 'export.downloadUrl'])
      assert.equal((await staff.call(path, input)).error?.code, 'FORBIDDEN', path);
  });

  it('RTR-41: tujuan analytics dan consent lewat router; penarikan tidak pernah kena batas laju', async () => {
    const owner = await makeOwner('analytics');
    const c = client();
    await loginOk(c, owner.email);
    const before = await c.call('analytics.settings.get');
    assert.equal(before.status, 200, JSON.stringify(before.error));
    assert.equal(before.data.secretsAvailable, false);
    const { storefrontId } = before.data.storefronts[0];
    const input = {
      storefrontId,
      privacyPolicyUrl: 'https://toko.example/privasi',
      expectedUpdatedAt: null,
      destinations: [
        { destination: 'GA4', publicId: 'G-ABC1234', browserEnabled: true, serverEnabled: false },
      ],
      idempotencyKey: randomUUID(),
    };
    const saved = await c.call('analytics.settings.update', input);
    assert.equal(saved.status, 200, JSON.stringify(saved.error));
    const secret = await c.call('analytics.settings.update', {
      ...input,
      expectedUpdatedAt: saved.data.updatedAt,
      destinations: [{ ...input.destinations[0], secret: 'token-sintetis' }],
      idempotencyKey: randomUUID(),
    });
    assert.equal(secret.error?.code, 'INTEGRATION_NOT_CONFIGURED', 'tanpa INTEGRATION_SECRET_KEY');
    const on = await c.call('analytics.serverModule.set', {
      active: true,
      idempotencyKey: randomUUID(),
    });
    assert.equal(on.error?.code, 'INTEGRATION_NOT_CONFIGURED');

    const { rows } = await admin.query(
      `SELECT domain FROM storefront_domains WHERE storefront_id = $1 AND is_primary`,
      [storefrontId],
    );
    const shop = (path, body) =>
      hostCall(rows[0].domain, path, body, { 'x-forwarded-for': '198.51.100.77' });
    const s = await shop('storefront.consent.settings');
    assert.equal(s.status, 200, JSON.stringify(s.error));
    const pick = (analytics, subjectRef = null) =>
      shop('storefront.consent.record', {
        subjectRef,
        categories: { analytics, marketing: false },
        policyVersion: s.data.policyVersion,
        noticeHash: s.data.noticeHash,
      });
    const refs = [];
    for (let i = 0; i < 30; i += 1) refs.push((await pick(true)).data.subjectRef);
    assert.equal(new Set(refs).size, 30);
    assert.equal((await pick(true)).error?.code, 'RATE_LIMITED');
    assert.equal((await pick(false)).status, 200, 'penolakan punya batas sendiri');
    for (const ref of refs) assert.equal((await pick(false, ref)).data?.subjectRef, ref);
    assert.deepEqual((await c.call('analytics.consent.summary')).data.items, [
      { storefrontId, total: 31, analytics: 0, marketing: 0 },
    ]);
    // Consent per order: alurnya diuji di domain; di sini kabelnya.
    const orderId = randomUUID();
    assert.deepEqual((await c.call('analytics.delivery.list')).data.failures, []);
    for (const [r, message, code = 'NOT_FOUND'] of [
      [await shop('storefront.consent.withdrawForOrder', { orderToken: 'x' }), 'Pesanan tidak'],
      [await c.call('analytics.consent.forOrder', { orderId }), 'catatan persetujuan'],
      [
        await c.call('analytics.consent.withdrawForOrder', {
          orderId,
          reason: 'uji',
          idempotencyKey: randomUUID(),
        }),
        'catatan persetujuan',
      ],
      [
        await c.call('analytics.settings.testSend', {
          storefrontId: randomUUID(),
          destination: 'GA4',
        }),
        'token',
        'INTEGRATION_NOT_CONFIGURED',
      ],
      [
        await c.call('analytics.delivery.retry', {
          deliveryIds: [randomUUID()],
          idempotencyKey: randomUUID(),
        }),
        'pengiriman dari server',
        'CONFLICT',
      ],
    ]) {
      assert.equal(r.error?.code, code);
      assert.match(r.error.message, new RegExp(message));
    }
  });

  it('RTR-32: alur refund lengkap lewat HTTP dengan dua pengguna', async () => {
    const o = await makeOwner('refund2');
    const { refundId, bankId, financeEmail } = await seedRefund(o);
    const owner = client();
    const fin = client();
    for (const [c, email] of [
      [owner, o.email],
      [fin, financeEmail],
    ]) {
      const r = await c.call('auth.login', { email, password: PASSWORD });
      assert.equal(r.status, 200, JSON.stringify(r.error));
    }
    const ok = async (c, path, input) => {
      const r = await c.call(path, input);
      assert.equal(r.status, 200, `${path}: ${JSON.stringify(r.error)}`);
      return r.data;
    };
    const step = async (c) => ({
      refundId,
      expectedUpdatedAt: (await ok(c, 'refund.get', { refundId })).updatedAt,
      idempotencyKey: randomUUID(),
    });
    const list = await ok(fin, 'refund.list', {});
    assert.deepEqual(
      list.items.map((r) => [r.id, r.status, r.hasDestination]),
      [[refundId, 'REQUESTED', false]],
    );
    const { expectedUpdatedAt } = await step(fin);
    const set = await ok(fin, 'refund.setDestination', {
      refundId,
      expectedUpdatedAt,
      bankName: 'Bank Uji',
      accountNumber: '7654321098',
      accountHolder: 'Rina Uji',
    });
    assert.deepEqual(set.accountNumberLast4, '1098');
    const same = await fin.call('refund.approve', {
      ...(await step(fin)),
      destinationId: set.destinationId,
    });
    assert.equal(same.status, 403);
    assert.equal(same.error.data.details.reason, 'SAME_PERSON');
    const full = await ok(owner, 'refund.destination', { refundId });
    assert.deepEqual(
      [full.bankName, full.accountNumber, full.accountHolder],
      ['Bank Uji', '7654321098', 'Rina Uji'],
    );
    const approved = await ok(owner, 'refund.approve', {
      ...(await step(owner)),
      destinationId: set.destinationId,
    });
    assert.equal(approved.status, 'APPROVED');

    const target = new URL(`${base}/uploads/refund-proof`);
    const upload = (body, key = randomUUID(), declared = body.length) =>
      new Promise((resolve, reject) => {
        const req = request(
          {
            hostname: target.hostname,
            port: target.port,
            path: target.pathname,
            method: 'POST',
            headers: {
              host: target.host,
              origin: `http://${target.host}`,
              cookie: fin.cookie,
              'content-length': declared,
              'x-refund-id': refundId,
              'idempotency-key': key,
            },
          },
          (res) => {
            let raw = '';
            res.on('data', (x) => (raw += x));
            res.on('end', () =>
              resolve({ status: res.statusCode, headers: res.headers, body: JSON.parse(raw) }),
            );
          },
        );
        req.on('error', reject);
        // Body lebih kecil dari yang dideklarasikan: server harus menjawab tanpa menunggunya.
        if (declared === body.length) req.end(body);
        else req.write(body);
      });
    const image = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
    const key = randomUUID();
    const first = await upload(image, key);
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.match(first.body.proofId, /^[0-9a-f-]{36}$/);
    assert.deepEqual((await upload(image, key)).body, first.body, 'replay');
    const big = await upload(image, randomUUID(), 5 * 1024 * 1024 + 1);
    assert.equal(big.status, 422);
    assert.equal(big.body.error.details.reason, 'FILE_SIZE');
    assert.equal(big.headers.connection, 'close');
    const wrong = await upload(Buffer.from('bukan gambar'));
    assert.equal(wrong.body.error.details.reason, 'FILE_TYPE');
    const link = await ok(owner, 'refund.proof.viewUrl', { proofId: first.body.proofId });
    assert.match(link.url, new RegExp(`refund-proofs/.*${first.body.proofId}`));

    const { rows } = await admin.query(
      `SELECT to_char((now() AT TIME ZONE timezone)::date, 'YYYY-MM-DD') AS d FROM companies WHERE id = $1`,
      [o.companyId],
    );
    const pay = async (c) => ({
      ...(await step(c)),
      cashBankAccountId: bankId,
      proofId: first.body.proofId,
      transferredOn: rows[0].d,
    });
    // Gagal, setujui ulang, lalu bayar dengan bukti baru.
    const failed = await ok(fin, 'refund.markFailed', { ...(await step(fin)), reason: 'Ditolak' });
    assert.equal(failed.status, 'FAILED');
    await ok(owner, 'refund.approve', {
      ...(await step(owner)),
      destinationId: set.destinationId,
    });
    const second = await upload(image);
    const self = await owner.call('refund.markPaid', await pay(owner));
    assert.equal(self.error.data.details.reason, 'SAME_PERSON');
    const paid = await ok(fin, 'refund.markPaid', {
      ...(await pay(fin)),
      proofId: second.body.proofId,
    });
    assert.deepEqual([paid.status, paid.paymentStatus], ['PAID', 'REFUNDED']);

    // Audit menyebut pesanannya (kontrak `16` §6), walau refund tidak bernomor.
    const day = (n) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
    const log = await ok(owner, 'audit.list', { from: day(-1), to: day(1), category: 'REFUND' });
    const { rows: numbers } = await admin.query(
      `SELECT order_number FROM orders WHERE company_id = $1`,
      [o.companyId],
    );
    assert.ok(log.items.length >= 5);
    assert.deepEqual([...new Set(log.items.map((i) => i.orderNumber))], [numbers[0].order_number]);
  });

  it('RTR-12: anggota tenant tanpa membership company → companyProcedure 403', async () => {
    const d = await makeOwner('nocomp');
    await admin.query(`UPDATE company_memberships SET status = 'SUSPENDED' WHERE user_id = $1`, [
      d.userId,
    ]);
    const cd = client();
    const login = await cd.call('auth.login', { email: d.email, password: PASSWORD });
    assert.equal(login.status, 200, JSON.stringify(login.error));
    const me = await cd.call('context.me', {});
    assert.equal(me.status, 200);
    assert.equal(me.data.activeCompanyId, null);
    const list = await cd.call('catalog.uom.list', {});
    assert.equal(list.status, 403);
    assert.equal(list.error.code, 'FORBIDDEN');
  });

  it('RTR-42: storefront.account.* — sesi Authorization, captcha, batas laju', async () => {
    const siteOf = async (tenantId) =>
      (
        await admin.query(
          `SELECT domain FROM storefront_domains WHERE tenant_id = $1 AND is_primary`,
          [tenantId],
        )
      ).rows[0].domain;
    const host = await siteOf(a.tenantId);
    const otherHost = await siteOf(b.tenantId);
    const email = `rtr-cust-${randomUUID().slice(0, 8)}@example.com`;
    const from = (n) => ({ 'x-forwarded-for': `10.77.0.${String(n)}` });
    const request = (address, to = email, extra = {}) =>
      hostCall(host, 'storefront.account.requestAccess', { email: to, ...extra }, from(address));

    const first = await request(1);
    assert.equal(first.status, 200, JSON.stringify(first.error));
    assert.deepEqual(first.data, { sent: true });
    assert.equal((await request(1, 'bukan-email')).status, 422);

    const { rows } = await admin.query(
      `SELECT id, tenant_id FROM customer_access_requests WHERE email_normalized = $1`,
      [email],
    );
    const token = customerAccessToken(deps.checkoutSecrets, {
      tenantId: rows[0].tenant_id,
      requestId: rows[0].id,
    });
    const info = await hostCall(host, 'storefront.account.accessInfo', { token }, from(2));
    assert.equal(info.status, 200, JSON.stringify(info.error));
    const set = await hostCall(
      host,
      'storefront.account.setPassword',
      {
        token,
        requestId: rows[0].id,
        password: 'kuda-laut-biru-42',
        fullName: 'Ani',
        phone: '081234567890',
      },
      from(2),
    );
    assert.equal(set.status, 200, JSON.stringify(set.error));
    const bearer = { authorization: `Bearer ${set.data.sessionToken}` };
    const me = await hostCall(host, 'storefront.account.me', {}, bearer);
    assert.equal(me.data.email, email);

    // Tanpa sesi → 401; sesi tidak sah tidak pernah turun menjadi tamu, juga di publik.
    assert.equal((await hostCall(host, 'storefront.account.me')).status, 401);
    for (const authorization of ['Bearer salah', 'Bearer ', 'bearer x']) {
      const res = await hostCall(host, 'storefront.context.get', {}, { authorization });
      assert.equal(res.status, 401, authorization);
    }
    // Basic (gerbang di depan staging) bukan sesi customer.
    const basic = await hostCall(
      host,
      'storefront.context.get',
      {},
      { authorization: 'Basic eDp5' },
    );
    assert.equal(basic.status, 200);
    assert.equal((await hostCall(otherHost, 'storefront.account.me', {}, bearer)).status, 401);
    // Sesi customer bukan sesi staf.
    const staff = await client().call(
      'context.me',
      {},
      { cookie: `solva_session=${set.data.sessionToken}` },
    );
    assert.equal(staff.status, 403, JSON.stringify(staff.error));

    // Sesi memakai cart dan checkout akun; tidak pernah turun menjadi tamu.
    const cart = await hostCall(host, 'storefront.cart.get', {}, bearer);
    assert.equal(cart.status, 200, JSON.stringify(cart.error));
    const options = await hostCall(host, 'storefront.checkout.options', {}, bearer);
    assert.equal(options.status, 200, JSON.stringify(options.error));
    assert.equal(options.data.captchaMode, 'OFF');

    // Pesanan akun (18 §6.2–6.3): perlu sesi; nomor tidak dikenal → 404 yang sama.
    const orders = await hostCall(host, 'storefront.account.order.list', {}, bearer);
    assert.equal(orders.status, 200, JSON.stringify(orders.error));
    assert.deepEqual(orders.data, { orders: [], page: 1, hasNext: false });
    assert.deepEqual(
      (await hostCall(host, 'storefront.account.order.claimable', {}, bearer)).data,
      [],
    );
    const claim = await hostCall(
      host,
      'storefront.account.order.claim',
      { orderNumbers: ['SO-2000-000001'] },
      bearer,
    );
    assert.deepEqual(claim.data, { claimed: 0 }, JSON.stringify(claim.error));
    for (const procedure of ['view', 'cancel', 'withdrawConsent']) {
      const input = { orderNumber: 'SO-2000-000001' };
      const path = `storefront.account.order.${procedure}`;
      assert.equal((await hostCall(host, path, input, bearer)).status, 404, procedure);
      assert.equal((await hostCall(host, path, input)).status, 401, procedure);
    }
    // Unggah bukti lewat akun: satu bukti akses saja (18 §8).
    const uploadAs = (headers) =>
      new Promise((resolve, reject) => {
        const target = new URL(`${base}/uploads/payment-proof`);
        const body = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
        const req = httpRequest(
          {
            hostname: target.hostname,
            port: target.port,
            path: target.pathname,
            method: 'POST',
            headers: {
              host,
              'content-type': 'image/jpeg',
              'content-length': body.length,
              'idempotency-key': randomUUID(),
              ...from(5),
              ...headers,
            },
          },
          (res) => {
            res.resume();
            res.on('end', () => resolve(res.statusCode));
          },
        );
        req.on('error', reject);
        req.end(body);
      });
    const byNumber = { 'x-order-number': 'SO-2000-000001', ...bearer };
    assert.equal(await uploadAs(byNumber), 404);
    assert.equal(await uploadAs({ 'x-order-number': 'SO-2000-000001' }), 401);
    assert.equal(await uploadAs({ ...byNumber, 'x-order-token': 'x'.repeat(43) }), 400);
    const saved = await hostCall(
      host,
      'storefront.account.address.save',
      {
        label: 'Rumah',
        address: {
          recipientName: 'Ani',
          phone: '081234567890',
          line1: 'Jl. Melati 1',
          district: 'Coblong',
          city: 'Bandung',
          province: 'Jawa Barat',
          postalCode: '40132',
        },
      },
      bearer,
    );
    assert.equal(saved.status, 200, JSON.stringify(saved.error));
    assert.equal((await hostCall(host, 'storefront.account.address.list')).status, 401);

    const login = await hostCall(
      host,
      'storefront.account.login',
      { email, password: 'kuda-laut-biru-42' },
      { ...from(3), 'user-agent': 'uji' },
    );
    assert.equal(login.status, 200, JSON.stringify(login.error));
    assert.equal((await hostCall(host, 'storefront.account.logout', {}, bearer)).status, 200);
    assert.equal((await hostCall(host, 'storefront.account.me', {}, bearer)).status, 401);

    // 60 / 10 menit per alamat untuk masuk dan simpan password.
    const statuses = [];
    for (let i = 0; i < 61; i += 1) {
      const res = await hostCall(
        host,
        'storefront.account.setPassword',
        { token: 'x', requestId: 'x', password: 'x' },
        from(4),
      );
      statuses.push(res.status);
    }
    assert.deepEqual([...new Set(statuses.slice(0, 60))], [404]);
    assert.equal(statuses[60], 429);
    assert.equal(
      (await hostCall(host, 'storefront.account.login', { email, password: 'x' }, from(4))).status,
      429,
    );

    // Captcha mulai permintaan ke-5; 429 sesudah 10 per alamat.
    const seen = [];
    const fake = {
      siteKey: 'uji',
      testMode: false,
      async verify(value) {
        seen.push(value);
        return { ok: true, hostname: host, action: value };
      },
    };
    const guarded = createApiServer({ host: '127.0.0.1', port: 0 }, { ...deps, captcha: fake });
    await new Promise((resolve) => guarded.once('listening', resolve));
    const main = base;
    base = `http://127.0.0.1:${guarded.address().port}`;
    try {
      const other = () => `rtr-x-${randomUUID().slice(0, 8)}@example.com`;
      for (let i = 0; i < 4; i += 1) assert.equal((await request(9, other())).status, 200);
      assert.equal(seen.length, 0);
      assert.equal((await request(9, other())).status, 422);
      assert.equal((await request(9, other(), { captchaToken: 'checkout' })).status, 422);
      assert.equal((await request(9, other(), { captchaToken: 'account' })).status, 200);
      for (let i = 0; i < 3; i += 1) await request(9, other(), { captchaToken: 'account' });
      assert.equal((await request(9, other(), { captchaToken: 'account' })).status, 429);
    } finally {
      base = main;
      await new Promise((resolve) => guarded.close(resolve));
    }
  });

  it('RTR-13: database tak terjangkau → 500 INTERNAL_ERROR tanpa detail teknis', async () => {
    const brokenDeps = loadServerDeps({
      APP_DATABASE_URL: 'postgres://app_rw:app_rw@127.0.0.1:1/solva',
      AUTH_DATABASE_URL: 'postgres://app_auth:app_auth@127.0.0.1:1/solva',
      NODE_ENV: 'test',
    });
    const broken = createApiServer({ host: '127.0.0.1', port: 0 }, brokenDeps);
    await new Promise((resolve) => broken.once('listening', resolve));
    try {
      const res = await fetch(`http://127.0.0.1:${broken.address().port}/trpc/catalog.uom.list`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: 'solva_session=abc' },
        body: JSON.stringify({ json: {} }),
      });
      const text = await res.text();
      assert.equal(res.status, 500);
      assert.equal(JSON.parse(text).error.json.code, 'INTERNAL_ERROR');
      assert.doesNotMatch(text, /ECONNREFUSED|127\.0\.0\.1|stack|at \w+ \(/i);
    } finally {
      await new Promise((resolve) => broken.close(resolve));
      await brokenDeps.appPool.end();
      await brokenDeps.authDeps.authPool.end();
    }
  });
  async function withServer(env, fn) {
    const d = loadServerDeps({
      APP_DATABASE_URL: APP_URL,
      AUTH_DATABASE_URL: AUTH_URL,
      NODE_ENV: 'test',
      ...env,
    });
    const srv = createApiServer({ host: '127.0.0.1', port: 0 }, d);
    await new Promise((resolve) => srv.once('listening', resolve));
    try {
      await fn(`http://127.0.0.1:${srv.address().port}`);
    } finally {
      await new Promise((resolve) => srv.close(resolve));
      await d.appPool.end();
      await d.authDeps.authPool.end();
    }
  }

  async function sprayPath(url, path, times, xff, body) {
    const statuses = [];
    for (let i = 0; i < times; i += 1) {
      const res = await fetch(`${url}/trpc/${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': xff(i) },
        body: JSON.stringify({ json: body(i) }),
      });
      statuses.push(res.status);
    }
    return statuses;
  }
  const loginBody = () => ({ email: `spray-${randomUUID()}@example.com`, password: 'salah-salah' });

  it('RTR-14: tanpa proxy tepercaya, panggilan ke-101 dari satu alamat → 429 walau XFF dipalsukan; berlaku juga untuk verify & recovery code', async () => {
    await withServer({}, async (url) => {
      const statuses = await sprayPath(
        url,
        'auth.login',
        101,
        (i) => `10.9.9.${String(i % 250)}`,
        loginBody,
      );
      assert.deepEqual(statuses.slice(0, 100), Array(100).fill(401));
      assert.equal(statuses[100], 429);
    });
    for (const [path, body] of [
      ['auth.mfa.verify', () => ({ challengeToken: randomUUID(), totpCode: '000000' })],
      ['auth.mfa.useRecoveryCode', () => ({ challengeToken: randomUUID(), recoveryCode: 'X' })],
    ]) {
      await withServer({}, async (url) => {
        const statuses = await sprayPath(url, path, 101, () => '10.0.0.1', body);
        assert.deepEqual(statuses.slice(0, 100), Array(100).fill(401), path);
        assert.equal(statuses[100], 429, path);
      });
    }
  });

  it('RTR-15: proxy tepercaya — bucket per entri paling kanan, entri kiri tidak dipercaya; konfigurasi dijaga', async () => {
    await withServer({ TRUSTED_PROXY_CIDRS: '127.0.0.1/32' }, async (url) => {
      // Klien mengganti entri kiri tiap kali; entri kanan (dari proxy) tetap.
      const same = await sprayPath(
        url,
        'auth.login',
        101,
        (i) => `10.0.${String(i % 250)}.1, 192.0.2.10`,
        loginBody,
      );
      assert.equal(same[100], 429, 'entri kiri palsu tidak boleh membuka bucket baru');
      // Alamat klien lain (entri kanan berbeda) punya bucket sendiri.
      const other = await sprayPath(url, 'auth.login', 1, () => '192.0.2.11', loginBody);
      assert.equal(other[0], 401);
    });
    for (const bad of ['10.0.0.0/99', '10.0.0.0/0', '::/0', '10.0.0.0/8/33', 'bukan-ip']) {
      assert.throws(
        () => loadServerDeps({ TRUSTED_PROXY_CIDRS: bad, NODE_ENV: 'test' }),
        /TRUSTED_PROXY_CIDRS/,
        bad,
      );
    }
    assert.throws(
      () =>
        loadServerDeps({
          APP_DATABASE_URL: APP_URL,
          AUTH_DATABASE_URL: AUTH_URL,
          MFA_SECRET_KEY: randomBytes(32).toString('base64'),
          NODE_ENV: 'production',
        }),
      /TRUSTED_PROXY_CIDRS wajib/,
    );
    // T-23 (ADR-0049).
    assert.throws(
      () =>
        loadServerDeps({
          APP_DATABASE_URL: APP_URL,
          AUTH_DATABASE_URL: AUTH_URL,
          TRUSTED_PROXY_CIDRS: '172.18.0.10',
          NODE_ENV: 'production',
        }),
      /MFA_SECRET_KEY wajib/,
    );
  });

  it('RTR-16: clientAddress — tabel kasus IPv4/IPv6/mapped/header rusak', () => {
    const req = (remoteAddress, xff) => ({
      socket: { remoteAddress },
      headers: xff === undefined ? {} : { 'x-forwarded-for': xff },
    });
    const trusted = parseTrustedProxies('172.18.0.10, ::ffff:172.18.0.11, fd00::1/128');
    const none = parseTrustedProxies('');
    const cases = [
      [none, req('203.0.113.5', '1.1.1.1'), '203.0.113.5', 'tanpa daftar: XFF diabaikan'],
      [none, req('::ffff:203.0.113.5'), '203.0.113.5', 'socket mapped dinormalkan'],
      [trusted, req('172.18.0.10', '1.1.1.1, 198.51.100.9'), '198.51.100.9', 'entri paling kanan'],
      [
        trusted,
        req('::ffff:172.18.0.10', '198.51.100.9'),
        '198.51.100.9',
        'socket mapped ke proxy',
      ],
      [
        trusted,
        req('172.18.0.11', '198.51.100.9'),
        '198.51.100.9',
        'entri daftar mapped dinormalkan',
      ],
      [
        trusted,
        req('172.18.0.10', '198.51.100.9, 172.18.0.11'),
        '198.51.100.9',
        'proxy berantai dilewati',
      ],
      [trusted, req('fd00::1', '2001:db8::5'), '2001:db8::5', 'IPv6'],
      [trusted, req('172.18.0.10', ''), '172.18.0.10', 'XFF kosong → socket'],
      [
        trusted,
        req('172.18.0.10', '198.51.100.9, sampah'),
        '172.18.0.10',
        'entri kanan rusak → socket',
      ],
      [trusted, req('172.18.0.10', '198.51.100.9:443'), '172.18.0.10', 'port di XFF → socket'],
      [
        trusted,
        req('172.18.0.10', ['1.1.1.1', '198.51.100.9']),
        '198.51.100.9',
        'beberapa baris header',
      ],
      [
        trusted,
        req('203.0.113.5', '198.51.100.9'),
        '203.0.113.5',
        'socket bukan proxy: XFF diabaikan',
      ],
    ];
    for (const [list, r, expected, label] of cases) {
      assert.equal(clientAddress(r, list), expected, label);
    }
  });

  it('RTR-43: storeDomain.* terpasang; tanpa konfigurasi tambah ditolak', async () => {
    const owner = await makeOwner('domain');
    const c = client();
    await loginOk(c, owner.email);
    const storefronts = await c.call('storeDomain.storefronts');
    assert.equal(storefronts.status, 200, JSON.stringify(storefronts.error));
    assert.equal(storefronts.data.length, 1);
    const list = await c.call('storeDomain.list');
    assert.deepEqual(
      list.data.map((d) => [d.domainType, d.status, d.isPrimary, d.dnsRecords.length]),
      [['PLATFORM_SUBDOMAIN', 'ACTIVE', true, 0]],
    );
    const add = await c.call('storeDomain.add', {
      storefrontId: storefronts.data[0].id,
      domain: 'toko.example.com',
      idempotencyKey: randomUUID(),
    });
    assert.deepEqual([add.status, add.error?.code], [409, 'INTEGRATION_NOT_CONFIGURED']);
    const domainId = randomUUID();
    const verify = await c.call('storeDomain.verify', { domainId });
    assert.deepEqual([verify.status, verify.error?.code], [409, 'INTEGRATION_NOT_CONFIGURED']);
    for (const path of ['storeDomain.setPrimary', 'storeDomain.remove']) {
      const r = await c.call(path, { domainId, idempotencyKey: randomUUID() });
      assert.deepEqual([r.status, r.error?.code], [404, 'NOT_FOUND'], path);
    }
    // Tenant lain tidak melihat storefront atau domain tenant ini.
    const other = await makeOwner('domain-lain');
    const o = client();
    await loginOk(o, other.email);
    const theirs = await o.call('storeDomain.list', { storefrontId: storefronts.data[0].id });
    assert.deepEqual([theirs.status, theirs.data], [200, []]);
    const otherStores = await o.call('storeDomain.storefronts');
    assert.ok(otherStores.data.every((x) => x.id !== storefronts.data[0].id));
    const anonymous = await client().call('storeDomain.list');
    assert.equal(anonymous.status, 401);
  });
});
