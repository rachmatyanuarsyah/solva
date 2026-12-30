/**
 * R1a S2b — akun customer, bagian server (kontrak docs/contracts/r1a/18-kontrak-akun-customer.md).
 *
 *   AT-ACC-01  Daftar → email → aktivasi → masuk; record tamu dinaikkan tanpa duplikat; token
 *              sekali pakai; 24 jam dan 60 menit; membaca tidak menghabiskan; dua penyimpanan
 *              bersamaan hanya satu; worker lambat tidak mengirim tautan mati.
 *   AT-ACC-02  Jawaban identik; batas per email (tahan restart, per company, per toko); satu
 *              alamat tidak mengunci korban; antrean password penuh → RATE_LIMITED.
 *   AT-ACC-03  Sesi terikat storefront; atur ulang mencabut semua, ganti password mencabut yang
 *              lain; login dengan password lama yang balapan ditolak; token dan password tidak
 *              ada di database, outbox, atau audit.
 *
 * Data sintetis. Prasyarat: semua migration, role app_rw.
 */
/* global process, Buffer, setTimeout */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { randomBytes, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import {
  changeCustomerPassword,
  createAccessRequest,
  createArgonSlots,
  createInMemoryRateLimiter,
  deleteCustomerAddress,
  getCart,
  listCustomerAddresses,
  saveCustomerAddress,
  setCartLine,
  updateCustomerProfile,
  customerAccessToken,
  getAccessInfo,
  getCustomerProfile,
  handleNotificationEvent,
  hashAccessToken,
  loginCustomer,
  lockAccountCart,
  logoutCustomer,
  passwordProblem,
  pruneCarts,
  resolveCustomerSession,
  runAccessRequestPruneJob,
  runNotificationSendJob,
  setCustomerPassword,
} from '../../dist/index.js';

const ADMIN_URL = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:5432/solva';
const APP_URL = process.env.APP_DATABASE_URL ?? 'postgres://app_rw:app_rw@127.0.0.1:5432/solva';

const ACTOR = randomUUID();
const SECRETS = { identityKey: randomBytes(32), orderTokenKey: randomBytes(32) };
const PASSWORD = 'kuda-laut-biru-42';
const NEW_PASSWORD = 'pohon-jambu-merah-7';
let admin;
let pool;
let limiter = createInMemoryRateLimiter();
let ipSeq = 0;

const q = (sql, params) => admin.query(sql, params);

/** Ubah baris dengan trigger dilewati (khusus uji: simulasi waktu yang sudah lewat). */
async function raw(sql, params) {
  const c = await admin.connect();
  try {
    await c.query('BEGIN');
    await c.query(`SET LOCAL session_replication_role = replica`);
    await c.query(sql, params);
    await c.query('COMMIT');
  } finally {
    c.release();
  }
}

async function company() {
  const tenantId = randomUUID();
  const plan = randomUUID();
  const co = randomUUID();
  await q(`INSERT INTO plans (id, code, name) VALUES ($1, $2, 'CA')`, [
    plan,
    `CA-${plan.slice(0, 8)}`,
  ]);
  await q(
    `INSERT INTO tenants (id, slug, name, plan_id, status) VALUES ($1, $2, $2, $3, 'ACTIVE')`,
    [tenantId, `ca-${tenantId.slice(0, 8)}`, plan],
  );
  await q(
    `INSERT INTO companies (id, tenant_id, legal_name, display_name, status, created_by)
     VALUES ($1, $2, 'PT Ca', 'Ca', 'ACTIVE', $3)`,
    [co, tenantId, ACTOR],
  );
  return { tenantId, co };
}

async function store(fx, name = 'Toko Kopi Nusantara') {
  const channel = fx.channel ?? randomUUID();
  const sf = randomUUID();
  const host = `akun-${sf.slice(0, 8)}.solva.test`;
  if (fx.channel === undefined) {
    await q(
      `INSERT INTO channels (id, tenant_id, company_id, code, name, created_by)
       VALUES ($1, $2, $3, 'WEBSITE', 'Web', $4)`,
      [channel, fx.tenantId, fx.co, ACTOR],
    );
    fx.channel = channel;
  }
  await q(
    `INSERT INTO storefronts (id, tenant_id, company_id, channel_id, name, created_by)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [sf, fx.tenantId, fx.co, channel, name, ACTOR],
  );
  await q(
    `INSERT INTO storefront_domains (id, tenant_id, company_id, storefront_id, domain, domain_type,
        status, is_primary, activated_at, created_by)
     VALUES ($1, $2, $3, $4, $5, 'PLATFORM_SUBDOMAIN', 'ACTIVE', true, now(), $6)`,
    [randomUUID(), fx.tenantId, fx.co, sf, host, ACTOR],
  );
  return {
    host,
    tenantId: fx.tenantId,
    companyId: fx.co,
    storefrontId: sf,
    channelId: channel,
    isPrimaryHost: true,
  };
}

async function sku(fx) {
  if (fx.uom === undefined) {
    fx.uom = randomUUID();
    await q(
      `INSERT INTO uoms (id, tenant_id, company_id, code, name, created_by)
       VALUES ($1, $2, $3, 'PCS', 'PCS', $4)`,
      [fx.uom, fx.tenantId, fx.co, ACTOR],
    );
  }
  const product = randomUUID();
  await q(
    `INSERT INTO products (id, tenant_id, company_id, name, slug, status, created_by)
     VALUES ($1, $2, $3, 'Kopi', $4, 'ACTIVE', $5)`,
    [product, fx.tenantId, fx.co, `kopi-${product}`, ACTOR],
  );
  const id = randomUUID();
  await q(
    `INSERT INTO skus (id, tenant_id, company_id, product_id, sku_code, name, base_uom_id,
        base_price, track_inventory, status, created_by)
     VALUES ($1, $2, $3, $4, $5, 'Kopi 250g', $6, 25000, false, 'ACTIVE', $7)`,
    [id, fx.tenantId, fx.co, product, `S-${id}`, fx.uom, ACTOR],
  );
  return id;
}

/** Cart tamu baru berisi `[skuId, qty]`; mengembalikan token. */
async function guestCart(site, lines) {
  let cartToken;
  for (const [skuId, qty] of lines) {
    ({ cartToken } = await setCartLine(sfCall(site), { cartToken, skuId, qty }));
  }
  return cartToken;
}

const contents = (cart) => Object.fromEntries(cart.lines.map((l) => [l.skuId, l.qty]));

const ADDRESS = {
  recipientName: 'Ani',
  phone: '081234567890',
  line1: 'Jl. Melati 1',
  district: 'Coblong',
  city: 'Bandung',
  province: 'Jawa Barat',
  postalCode: '40132',
};

const sfCall = (site) => ({ pool, site, correlationId: randomUUID() });

function nextIp() {
  ipSeq += 1;
  return `10.8.${String(Math.floor(ipSeq / 250))}.${String((ipSeq % 250) + 1)}`;
}

const call = (site, ip = nextIp()) => ({
  ...sfCall(site),
  limiter,
  clientIp: ip,
  client: { ipHash: 'a'.repeat(64), userAgentHash: null },
});

const newEmail = () => `ani-${randomUUID().slice(0, 8)}@contoh.test`;

async function request(site, email, ip = nextIp()) {
  await createAccessRequest({ ...sfCall(site), secrets: SECRETS, clientIp: ip }, email);
}

async function requests(fx, email) {
  const { rows } = await q(
    `SELECT * FROM customer_access_requests WHERE company_id = $1 AND email_normalized = $2
      ORDER BY created_at, id`,
    [fx.co, email],
  );
  return rows;
}

/** Permintaan baru + id dan token-nya (token diturunkan, sama dengan yang dikirim worker). */
async function link(fx, site, email) {
  await request(site, email);
  const row = (await requests(fx, email)).at(-1);
  return {
    requestId: row.id,
    token: customerAccessToken(SECRETS, { tenantId: fx.tenantId, requestId: row.id }),
  };
}

async function register(fx, site, email, password = PASSWORD) {
  const l = await link(fx, site, email);
  return setCustomerPassword(call(site), {
    ...l,
    password,
    fullName: 'Ani Lestari',
    phone: '081234567890',
  });
}

async function envelope(eventType, aggregateId) {
  const { rows } = await q(
    `SELECT payload FROM outbox_events WHERE event_type = $1 AND aggregate_id = $2
      ORDER BY recorded_at DESC LIMIT 1`,
    [eventType, aggregateId],
  );
  assert.ok(rows[0], `event ${eventType}`);
  return rows[0].payload;
}

const notify = async (eventType, aggregateId) =>
  handleNotificationEvent(pool, SECRETS.identityKey, await envelope(eventType, aggregateId));

async function send() {
  const sent = [];
  await runNotificationSendJob(pool, {
    secrets: SECRETS,
    sender: {
      send(message) {
        sent.push(message);
        return Promise.resolve({ kind: 'SENT', messageId: `m-${randomUUID()}` });
      },
    },
  });
  return sent;
}

const delivery = async (recipientId) =>
  (await q(`SELECT * FROM notification_deliveries WHERE recipient_id = $1`, [recipientId])).rows[0];

const code = (expected) => (error) => {
  assert.equal(error.code, expected, error.message);
  return true;
};

before(() => {
  admin = new Pool({ connectionString: ADMIN_URL, max: 3 });
  pool = new Pool({ connectionString: APP_URL, max: 6 });
});

after(async () => {
  await pool?.end();
  await admin?.end();
});

describe('Akun customer (S2b)', () => {
  it('AT-ACC-01: daftar → email → aktivasi → sesi; tamu dinaikkan; token sekali pakai', async () => {
    const fx = await company();
    const site = await store(fx);
    const email = newEmail();
    const guest = randomUUID();
    await q(
      `INSERT INTO customer_accounts (id, tenant_id, company_id, email_normalized, email,
          full_name, kind) VALUES ($1, $2, $3, $4, $4, 'Nama Tamu', 'GUEST')`,
      [guest, fx.tenantId, fx.co, email],
    );
    await request(site, email);
    const [row] = await requests(fx, email);
    await assert.rejects(
      loginCustomer(call(site), { email, password: PASSWORD }),
      code('UNAUTHORIZED'),
    );

    assert.deepEqual(await notify('customer.access_requested', row.id), { created: 1 });
    let d = await delivery(row.id);
    assert.equal(d.template_key, 'customer_activate');
    assert.equal(d.recipient_type, 'ACCESS_REQUEST');
    assert.equal(d.storefront_id, site.storefrontId);
    const mail = (await send()).find((m) => m.idempotencyKey === d.id);
    assert.ok(mail, 'email terkirim');
    assert.equal(mail.to, email);
    assert.match(mail.text, /Abaikan bila Anda tidak memintanya\./);
    const match = new RegExp(`https://${site.host}/akun/akses/([A-Za-z0-9_-]+)`).exec(mail.text);
    assert.ok(match, mail.text);
    const token = match[1];

    // Membaca tautan berulang tidak menghabiskannya.
    for (let i = 0; i < 2; i += 1) {
      assert.deepEqual(await getAccessInfo(sfCall(site), { token }), {
        requestId: row.id,
        email,
        purpose: 'ACTIVATE',
      });
    }
    await assert.rejects(
      setCustomerPassword(call(site), {
        token,
        requestId: randomUUID(),
        password: PASSWORD,
        fullName: 'Ani',
      }),
      code('CONFLICT'),
    );
    // Nama dan telepon wajib saat aktivasi (DEC-R1A-156).
    for (const phone of [undefined, '', 'bukan-nomor']) {
      await assert.rejects(
        setCustomerPassword(call(site), {
          token,
          requestId: row.id,
          password: PASSWORD,
          fullName: 'Ani',
          phone,
        }),
        (error) => {
          assert.equal(error.code, 'VALIDATION_FAILED');
          assert.ok(
            error.fieldErrors?.phone ?? error.details?.fieldErrors?.phone,
            'galat di phone',
          );
          return true;
        },
      );
    }
    const done = await setCustomerPassword(call(site), {
      token,
      requestId: row.id,
      password: PASSWORD,
      fullName: 'Ani Lestari',
      phone: '081234567890',
    });
    assert.equal(done.activated, true);
    const session = await resolveCustomerSession(sfCall(site), done.sessionToken);
    assert.equal(session.customerAccountId, guest, 'record tamu dinaikkan, bukan duplikat');
    assert.deepEqual(await getCustomerProfile(sfCall(site), session), {
      email,
      fullName: 'Ani Lestari',
      phone: '+6281234567890',
    });
    const account = (
      await q(`SELECT kind, activated_at FROM customer_accounts WHERE id = $1`, [guest])
    ).rows[0];
    assert.equal(account.kind, 'REGISTERED');
    assert.ok(account.activated_at);
    await assert.rejects(getAccessInfo(sfCall(site), { token }), code('NOT_FOUND'));
    await loginCustomer(call(site), { email: email.toUpperCase(), password: PASSWORD });

    const audit = await q(
      `SELECT actor_type, actor_id, ip_hash, after_snapshot::text AS after FROM audit_logs
        WHERE company_id = $1 AND action = 'customer.account.activated'`,
      [fx.co],
    );
    assert.equal(audit.rows.length, 1);
    assert.equal(audit.rows[0].actor_type, 'CUSTOMER');
    assert.equal(audit.rows[0].actor_id, guest);
    assert.ok(!audit.rows[0].after.includes(email));

    // Token dan password tidak tersimpan di mana pun dalam bentuk asli (AT-ACC-03).
    for (const table of [
      'customer_access_requests',
      'customer_credentials',
      'sessions',
      'outbox_events',
      'notification_deliveries',
      'audit_logs',
    ]) {
      for (const secret of [token, done.sessionToken, PASSWORD]) {
        const { rows } = await q(
          `SELECT count(*)::int AS n FROM ${table} t WHERE position($1 in t::text) > 0`,
          [secret],
        );
        assert.equal(rows[0].n, 0, `${table} memuat rahasia`);
      }
    }
    d = await delivery(row.id);
    assert.equal(d.status, 'SENT');
  });

  it('AT-ACC-01: atur ulang 60 menit; tautan mati tidak dikirim; kedaluwarsa 24 jam', async () => {
    const fx = await company();
    const site = await store(fx);
    const email = newEmail();
    await register(fx, site, email);
    const reset = await link(fx, site, email);
    assert.equal((await getAccessInfo(sfCall(site), { token: reset.token })).purpose, 'RESET');
    assert.deepEqual(await notify('customer.access_requested', reset.requestId), { created: 1 });
    assert.equal((await delivery(reset.requestId)).template_key, 'customer_reset_password');
    const row = (await requests(fx, email)).at(-1);
    assert.equal(row.expires_at.getTime() - row.created_at.getTime(), 60 * 60_000);

    // Worker lambat: delivery sudah ada, tautan keburu kedaluwarsa → FAILED, tidak dikirim.
    await raw(`UPDATE customer_access_requests SET expires_at = now() - interval '1 second'
                WHERE id = '${reset.requestId}'`);
    const d = await delivery(reset.requestId);
    assert.ok(!(await send()).some((m) => m.idempotencyKey === d.id));
    const failed = await delivery(reset.requestId);
    assert.equal(failed.status, 'FAILED');
    assert.equal(failed.last_error, 'EXPIRED');
    await assert.rejects(getAccessInfo(sfCall(site), { token: reset.token }), code('NOT_FOUND'));

    // Kedaluwarsa sebelum worker sempat: tidak ada delivery.
    const late = await link(fx, site, newEmail());
    const lateRow = (
      await q(
        `SELECT expires_at - created_at AS ttl FROM customer_access_requests
                               WHERE id = $1`,
        [late.requestId],
      )
    ).rows[0];
    assert.equal(lateRow.ttl.days, 1);
    await raw(`UPDATE customer_access_requests SET expires_at = now() - interval '1 second'
                WHERE id = '${late.requestId}'`);
    assert.deepEqual(await notify('customer.access_requested', late.requestId), { created: 0 });
  });

  it('AT-ACC-01: dua penyimpanan bersamaan hanya satu; menyimpan mematikan tautan lain', async () => {
    const fx = await company();
    const site = await store(fx);
    const other = await store(fx, 'Toko Teh');
    const email = newEmail();
    const first = await link(fx, site, email);
    const second = await link(fx, other, email);
    const attempts = await Promise.allSettled(
      [PASSWORD, NEW_PASSWORD].map((password) =>
        setCustomerPassword(call(site), {
          ...first,
          password,
          fullName: 'Ani',
          phone: '0812345678',
        }),
      ),
    );
    assert.equal(attempts.filter((a) => a.status === 'fulfilled').length, 1);
    assert.equal(attempts.find((a) => a.status === 'rejected').reason.code, 'NOT_FOUND');
    await assert.rejects(getAccessInfo(sfCall(other), { token: second.token }), code('NOT_FOUND'));
    const { rows } = await q(
      `SELECT count(*)::int AS n FROM customer_accounts WHERE company_id = $1`,
      [fx.co],
    );
    assert.equal(rows[0].n, 1);
  });

  it('AT-ACC-02: batas per email di database; jawaban sama; per company dan per toko', async () => {
    const fx = await company();
    const site = await store(fx);
    const email = newEmail();
    const ip = nextIp();
    for (let i = 0; i < 4; i += 1) await request(site, email, ip);
    assert.equal((await requests(fx, email)).length, 3, '3 per jam per email+alamat');
    // 5 per hari per email+alamat.
    await raw(`UPDATE customer_access_requests SET created_at = now() - interval '2 hours'
                WHERE company_id = '${fx.co}'`);
    for (let i = 0; i < 3; i += 1) await request(site, email, ip);
    assert.equal((await requests(fx, email)).length, 5);
    // Alamat lain tidak terkunci oleh alamat pertama.
    await request(site, email);
    assert.equal((await requests(fx, email)).length, 6);
    // 20 per hari per email.
    for (let i = 0; i < 20; i += 1) await request(site, email);
    assert.equal((await requests(fx, email)).length, 20);

    // Company lain tidak terpengaruh.
    const fx2 = await company();
    const site2 = await store(fx2);
    await request(site2, email);
    assert.equal((await requests(fx2, email)).length, 1);

    // 200 per jam per toko.
    await q(
      `INSERT INTO customer_access_requests (id, tenant_id, company_id, storefront_id,
          email_normalized, client_hash, token_hash, expires_at)
       SELECT gen_random_uuid(), $1, $2, $3, 'x' || i || '@contoh.test', sha256(convert_to(i::text, 'UTF8')),
              sha256(convert_to(gen_random_uuid()::text, 'UTF8')), now() + interval '1 day'
         FROM generate_series(1, 199) i`,
      [fx2.tenantId, fx2.co, site2.storefrontId],
    );
    const blocked = newEmail();
    await request(site2, blocked);
    assert.equal((await requests(fx2, blocked)).length, 0);

    // Job harian: hanya yang lewat 7 hari.
    await raw(`UPDATE customer_access_requests SET created_at = now() - interval '8 days'
                WHERE company_id = '${fx2.co}' AND email_normalized = '${email}'`);
    await runAccessRequestPruneJob(pool);
    assert.equal((await requests(fx2, email)).length, 0);
    assert.equal((await requests(fx, email)).length, 20);
  });

  it('AT-ACC-02: masuk — jawaban identik, batas per pasangan dan per email', async () => {
    limiter = createInMemoryRateLimiter();
    const fx = await company();
    const site = await store(fx);
    const email = newEmail();
    await register(fx, site, email);
    const guest = newEmail();
    await q(
      `INSERT INTO customer_accounts (id, tenant_id, company_id, email_normalized, email,
          full_name, kind) VALUES (gen_random_uuid(), $1, $2, $3, $3, 'Tamu', 'GUEST')`,
      [fx.tenantId, fx.co, guest],
    );
    const messages = new Set();
    for (const [e, p] of [
      [email, 'password-salah-sekali'],
      [guest, PASSWORD],
      [newEmail(), PASSWORD],
    ]) {
      await assert.rejects(loginCustomer(call(site), { email: e, password: p }), (error) => {
        messages.add(`${error.code}|${error.message}`);
        return true;
      });
    }
    assert.equal(messages.size, 1, [...messages].join(' / '));

    const attacker = nextIp();
    for (let i = 0; i < 10; i += 1) {
      await assert.rejects(
        loginCustomer(call(site, attacker), { email, password: 'salah-salah-salah' }),
        code('UNAUTHORIZED'),
      );
    }
    await assert.rejects(
      loginCustomer(call(site, attacker), { email, password: PASSWORD }),
      code('RATE_LIMITED'),
    );
    // Korban dari alamat lain tetap dapat masuk; keberhasilan tidak dihitung.
    const victim = nextIp();
    for (let i = 0; i < 12; i += 1) {
      await loginCustomer(call(site, victim), { email, password: PASSWORD });
    }

    // 50 gagal per email per jam → captcha wajib; tanpa captcha ditolak.
    limiter = createInMemoryRateLimiter();
    for (let i = 0; i < 50; i += 1) {
      limiter.check('storefront.account.login.email', `${fx.tenantId}:${fx.co}:${email}`);
    }
    await assert.rejects(
      loginCustomer(call(site), { email, password: PASSWORD }),
      code('RATE_LIMITED'),
    );
    let asked = 0;
    await loginCustomer(
      call(site),
      { email, password: PASSWORD },
      {
        verifyCaptcha: async () => {
          asked += 1;
        },
      },
    );
    assert.equal(asked, 1);
    limiter = createInMemoryRateLimiter();
  });

  it('AT-ACC-02/03: antrean password penuh → RATE_LIMITED; aturan password', async () => {
    const slots = createArgonSlots(1, 1, 30);
    let free;
    const held = slots('c', () => new Promise((resolve) => (free = resolve)));
    const queued = slots('c', async () => 'antre');
    await assert.rejects(
      slots('c', async () => 'penuh'),
      code('RATE_LIMITED'),
    );
    await assert.rejects(queued, code('RATE_LIMITED'));
    free();
    await held;
    assert.equal(await slots('c', async () => 'lega'), 'lega');

    const context = { email: 'ani.lestari@contoh.test', storefrontName: 'Toko Kopi Nusantara' };
    assert.equal(passwordProblem(PASSWORD, context), null);
    assert.equal(passwordProblem('dengan spasi ya', context), null);
    for (const bad of [
      'pendek-99',
      'x'.repeat(129),
      '1234567890',
      'ANI.LESTARI@contoh.test',
      'toko kopi nusantara',
      undefined,
    ]) {
      assert.notEqual(passwordProblem(bad, context), null, String(bad));
    }
  });

  it('AT-ACC-03: sesi terikat toko; atur ulang dan ganti password mencabut', async () => {
    limiter = createInMemoryRateLimiter();
    const fx = await company();
    const site = await store(fx);
    const other = await store(fx, 'Toko Teh');
    const email = newEmail();
    const first = await register(fx, site, email);
    const sessionOf = (token, at = site) => resolveCustomerSession(sfCall(at), token);
    await assert.rejects(sessionOf(first.sessionToken, other), code('UNAUTHORIZED'));
    await assert.rejects(
      sessionOf(first.sessionToken, await store(await company())),
      code('UNAUTHORIZED'),
    );
    await assert.rejects(sessionOf('bukan-token'), (error) => {
      assert.equal(error.code, 'UNAUTHORIZED');
      assert.equal(error.message, 'Silakan masuk kembali');
      return true;
    });
    // Satu akun per company: masuk per toko dengan password yang sama.
    const elsewhere = await loginCustomer(call(other), { email, password: PASSWORD });
    await sessionOf(elsewhere.sessionToken, other);

    const second = await loginCustomer(call(site), { email, password: PASSWORD });
    const third = await loginCustomer(call(site), { email, password: PASSWORD });
    const current = await sessionOf(second.sessionToken);
    await logoutCustomer(sfCall(site), await sessionOf(third.sessionToken));
    await assert.rejects(sessionOf(third.sessionToken), code('UNAUTHORIZED'));
    await sessionOf(second.sessionToken);

    await assert.rejects(
      changeCustomerPassword(call(site), current, {
        oldPassword: 'bukan-password-lama',
        newPassword: NEW_PASSWORD,
      }),
      code('VALIDATION_FAILED'),
    );
    const pending = await link(fx, site, email);
    await changeCustomerPassword(call(site), current, {
      oldPassword: PASSWORD,
      newPassword: NEW_PASSWORD,
    });
    await sessionOf(second.sessionToken);
    await assert.rejects(sessionOf(first.sessionToken), code('UNAUTHORIZED'));
    await assert.rejects(sessionOf(elsewhere.sessionToken, other), code('UNAUTHORIZED'));
    await assert.rejects(getAccessInfo(sfCall(site), { token: pending.token }), code('NOT_FOUND'));
    const { rows: acc } = await q(`SELECT id FROM customer_accounts WHERE company_id = $1`, [
      fx.co,
    ]);
    assert.deepEqual(await notify('customer.password_changed', acc[0].id), { created: 1 });
    const d = await delivery(acc[0].id);
    assert.equal(d.template_key, 'customer_password_changed');
    const mail = (await send()).find((m) => m.idempotencyKey === d.id);
    assert.ok(mail);
    assert.ok(!mail.text.includes('http'), 'tanpa tautan masuk');

    // Atur ulang: semua sesi dicabut, nama tidak berubah.
    const reset = await link(fx, site, email);
    const after = await setCustomerPassword(call(site), {
      ...reset,
      password: PASSWORD,
      fullName: 'Orang Lain',
    });
    assert.equal(after.activated, false);
    await assert.rejects(sessionOf(second.sessionToken), code('UNAUTHORIZED'));
    const fresh = await sessionOf(after.sessionToken);
    assert.equal((await getCustomerProfile(sfCall(site), fresh)).fullName, 'Ani Lestari');

    // Sesi kedaluwarsa ditolak.
    await raw(
      `UPDATE sessions SET expires_at = now() - interval '1 second' WHERE id = '${fresh.id}'`,
    );
    await assert.rejects(sessionOf(after.sessionToken), code('UNAUTHORIZED'));
  });

  it('AT-ACC-03: ganti password 10 salah / 15 menit → RATE_LIMITED', async () => {
    limiter = createInMemoryRateLimiter();
    const fx = await company();
    const site = await store(fx);
    const done = await register(fx, site, newEmail());
    const session = await resolveCustomerSession(sfCall(site), done.sessionToken);
    const wrong = () =>
      changeCustomerPassword(call(site), session, {
        oldPassword: 'salah-salah-salah',
        newPassword: NEW_PASSWORD,
      });
    for (let i = 0; i < 10; i += 1) await assert.rejects(wrong(), code('VALIDATION_FAILED'));
    await assert.rejects(wrong(), code('RATE_LIMITED'));
  });

  it('AT-ACC-03: login dengan password lama yang balapan dengan penggantian ditolak', async () => {
    limiter = createInMemoryRateLimiter();
    const fx = await company();
    const site = await store(fx);
    const email = newEmail();
    await register(fx, site, email);
    const holder = await admin.connect();
    try {
      await holder.query('BEGIN');
      await holder.query(`SELECT 1 FROM customer_credentials WHERE company_id = $1 FOR UPDATE`, [
        fx.co,
      ]);
      const attempt = loginCustomer(call(site), { email, password: PASSWORD }).then(
        () => 'masuk',
        (error) => error.code,
      );
      // Tunggu login tertahan di kunci kredensial (verifikasi Argon2 sudah lewat).
      for (let i = 0; ; i += 1) {
        const { rows } = await q(
          `SELECT 1 FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock'
              AND query LIKE '%customer_credentials%FOR UPDATE%'`,
        );
        if (rows.length > 0) break;
        assert.ok(i < 200, 'login tidak sampai ke kunci');
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      await holder.query(
        `UPDATE customer_credentials SET password_hash = password_hash || 'x' WHERE company_id = $1`,
        [fx.co],
      );
      await holder.query('COMMIT');
      assert.equal(await attempt, 'UNAUTHORIZED');
    } finally {
      holder.release();
    }
  });

  it('AT-ACC-03: atur ulang bersamaan dengan login tidak deadlock', async () => {
    limiter = createInMemoryRateLimiter();
    const fx = await company();
    const site = await store(fx);
    const email = newEmail();
    await register(fx, site, email);
    const reset = await link(fx, site, email);
    const waiting = async (count) => {
      for (let i = 0; ; i += 1) {
        const { rows } = await q(
          `SELECT count(*)::int AS n FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock'`,
        );
        if (rows[0].n >= count) return;
        assert.ok(i < 400, `menunggu ${String(count)} transaksi tertahan`);
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    };
    const outcome = (promise) =>
      promise.then(
        (value) => value,
        (error) => error.code ?? error.message,
      );
    const holder = await admin.connect();
    let login;
    let save;
    try {
      await holder.query('BEGIN');
      await holder.query(`SELECT 1 FROM customer_credentials WHERE company_id = $1 FOR UPDATE`, [
        fx.co,
      ]);
      // Login antre lebih dulu pada kredensial, lalu atur ulang (sudah memegang baris akun).
      login = outcome(loginCustomer(call(site), { email, password: PASSWORD }));
      await waiting(1);
      save = outcome(setCustomerPassword(call(site), { ...reset, password: NEW_PASSWORD }));
      await waiting(2);
      await holder.query('COMMIT');
    } finally {
      holder.release();
    }
    const [first, second] = await Promise.all([login, save]);
    assert.equal(typeof second.sessionToken, 'string', String(second));
    assert.equal(typeof first.sessionToken, 'string', String(first));
    // Sesi dari password lama ikut dicabut.
    await assert.rejects(
      resolveCustomerSession(sfCall(site), first.sessionToken),
      code('UNAUTHORIZED'),
    );
  });

  it('AT-ACC-03: hash token disimpan, bukan token', async () => {
    const fx = await company();
    const site = await store(fx);
    const l = await link(fx, site, newEmail());
    const { rows } = await q(`SELECT token_hash FROM customer_access_requests WHERE id = $1`, [
      l.requestId,
    ]);
    assert.ok(Buffer.from(rows[0].token_hash).equals(Buffer.from(hashAccessToken(l.token))));
  });

  it('AT-ACC-05: cart tamu digabung saat aktivasi dan masuk — jumlah terbesar, sekali', async () => {
    limiter = createInMemoryRateLimiter();
    const fx = await company();
    const site = await store(fx);
    const email = newEmail();
    const [a, b, c] = [await sku(fx), await sku(fx), await sku(fx)];

    const first = await guestCart(site, [[a, 2]]);
    const l = await link(fx, site, email);
    const activated = await setCustomerPassword(call(site), {
      ...l,
      password: PASSWORD,
      fullName: 'Ani',
      phone: '081234567890',
      cartToken: first,
    });
    assert.equal(activated.cartDropped, 0);
    const { customerAccountId: account } = await resolveCustomerSession(
      sfCall(site),
      activated.sessionToken,
    );
    const mine = async () => contents(await getCart(sfCall(site), {}, account));
    assert.deepEqual(await mine(), { [a]: 2 });
    assert.deepEqual((await getCart(sfCall(site), { cartToken: first })).lines, [], 'tamu dihapus');

    // Ubah cart akun: tanpa token, dan token yang dikirim diabaikan.
    const other = await guestCart(site, [[c, 9]]);
    const changed = await setCartLine(
      sfCall(site),
      { cartToken: other, skuId: b, qty: 4 },
      account,
    );
    assert.equal(changed.cartToken, null);
    assert.deepEqual(contents(changed.cart), { [a]: 2, [b]: 4 });
    assert.deepEqual(contents(await getCart(sfCall(site), { cartToken: other })), { [c]: 9 });

    // Masuk berulang tidak menggandakan: jumlah terbesar, bukan penjumlahan.
    for (let i = 0; i < 2; i += 1) {
      const token = await guestCart(site, [
        [a, 5],
        [b, 1],
      ]);
      await loginCustomer(call(site), { email, password: PASSWORD, cartToken: token });
      assert.deepEqual(await mine(), { [a]: 5, [b]: 4 });
    }

    // Dua masuk bersamaan dengan cart tamu berbeda: keduanya tergabung.
    const x = await guestCart(site, [[a, 7]]);
    const y = await guestCart(site, [[c, 3]]);
    await Promise.all(
      [x, y].map((cartToken) =>
        loginCustomer(call(site), { email, password: PASSWORD, cartToken }),
      ),
    );
    assert.deepEqual(await mine(), { [a]: 7, [b]: 4, [c]: 3 });

    // Toko lain company yang sama punya cart akun sendiri.
    const second = await store(fx, 'Toko Kedua');
    assert.deepEqual((await getCart(sfCall(second), {}, account)).lines, []);

    // Cart akun kedaluwarsa tidak tampil, lalu dikosongkan dan dipakai lagi. Cart tamu dibuat
    // lebih dulu: membuat cart memicu pembersihan yang akan menghapus cart kedaluwarsa.
    const late = await guestCart(site, [[b, 1]]);
    await raw(
      `UPDATE carts SET expires_at = now() - interval '1 day' WHERE customer_account_id = $1`,
      [account],
    );
    assert.deepEqual(await mine(), {});
    await loginCustomer(call(site), { email, password: PASSWORD, cartToken: late });
    assert.deepEqual(await mine(), { [b]: 1 });
    const carts = await q(`SELECT count(*)::int AS n FROM carts WHERE customer_account_id = $1`, [
      account,
    ]);
    assert.equal(carts.rows[0].n, 1);
  });

  it('AT-ACC-05: lewat 50 baris, baris tamu berlebih dibuang dan dilaporkan', async () => {
    limiter = createInMemoryRateLimiter();
    const fx = await company();
    const site = await store(fx);
    const email = newEmail();
    const done = await register(fx, site, email);
    const { customerAccountId: account } = await resolveCustomerSession(
      sfCall(site),
      done.sessionToken,
    );
    const skus = [];
    for (let i = 0; i < 52; i += 1) skus.push(await sku(fx));
    for (const skuId of skus.slice(0, 49)) {
      await setCartLine(sfCall(site), { skuId, qty: 1 }, account);
    }
    const token = await guestCart(
      site,
      [skus[0], skus[49], skus[50], skus[51]].map((skuId) => [skuId, 2]),
    );
    const login = await loginCustomer(call(site), { email, password: PASSWORD, cartToken: token });
    assert.equal(login.cartDropped, 2);
    const cart = contents(await getCart(sfCall(site), {}, account));
    assert.equal(Object.keys(cart).length, 50);
    assert.equal(cart[skus[0]], 2, 'SKU yang sudah ada tetap naik');
  });

  it('AT-ACC-05: pembersihan tidak menghapus cart akun yang sedang diperbarui', async () => {
    const fx = await company();
    const account = randomUUID();
    const site = await store(fx);
    const email = newEmail();
    await q(
      `INSERT INTO customer_accounts (id, tenant_id, company_id, email_normalized, email, full_name)
       VALUES ($1, $2, $3, $4, $4, 'Ani')`,
      [account, fx.tenantId, fx.co, email],
    );
    const ref = { storefrontId: site.storefrontId, accountId: account };
    const held = new Set();
    const open = async () => {
      const c = await pool.connect();
      held.add(c);
      await c.query('BEGIN');
      await c.query(
        `SELECT set_config('app.tenant_id', $1, true), set_config('app.company_id', $2, true)`,
        [fx.tenantId, fx.co],
      );
      return c;
    };
    const commit = async (c) => {
      await c.query('COMMIT');
      held.delete(c);
      c.release();
    };
    try {
      const expire = () =>
        raw(
          `UPDATE carts SET expires_at = now() - interval '1 day' WHERE customer_account_id = $1`,
          [account],
        );
      const first = await open();
      const { id } = await lockAccountCart(first, ref);
      await commit(first);

      // Pembaruan belum commit: pembersihan melewati cart itu, tidak menunggu lalu menghapusnya.
      await expire();
      const renew = await open();
      await lockAccountCart(renew, ref);
      const prune = await open();
      await prune.query(`SET LOCAL lock_timeout = '2s'`);
      await pruneCarts(prune);
      await commit(prune);
      await commit(renew);
      const kept = await q(`SELECT id FROM carts WHERE customer_account_id = $1`, [account]);
      assert.deepEqual(kept.rows, [{ id }]);

      // Terhapus tepat di antara sisip dan kunci: cart baru dibuat, bukan galat.
      await expire();
      const writer = await open();
      let pruned = false;
      const spy = {
        query: async (sql, params) => {
          const result = await writer.query(sql, params);
          if (!pruned && sql.includes('INSERT INTO carts')) {
            pruned = true;
            const other = await open();
            await pruneCarts(other);
            await commit(other);
          }
          return result;
        },
      };
      const fresh = await lockAccountCart(spy, ref);
      await commit(writer);
      assert.notEqual(fresh.id, id);
    } finally {
      for (const c of held) c.release(true);
    }
  });

  it('AT-ACC-08: alamat paling banyak 10, selalu satu default, milik sendiri saja', async () => {
    limiter = createInMemoryRateLimiter();
    const fx = await company();
    const site = await store(fx);
    const sessionOf = async () => {
      const done = await register(fx, site, newEmail());
      return resolveCustomerSession(sfCall(site), done.sessionToken);
    };
    const me = await sessionOf();
    const save = (input, who = me) =>
      saveCustomerAddress(sfCall(site), who, { address: ADDRESS, ...input });
    const defaults = (list) => list.filter((a) => a.isDefault).map((a) => a.label);

    await assert.rejects(
      async () => save({ label: ' ', address: { ...ADDRESS, postalCode: '1' } }),
      code('VALIDATION_FAILED'),
    );
    assert.deepEqual(defaults(await save({ label: 'Rumah' })), ['Rumah'], 'pertama jadi default');
    let list = await save({ label: 'Kantor' });
    assert.deepEqual(defaults(list), ['Rumah']);
    const office = list.find((a) => a.label === 'Kantor');
    list = await save({ id: office.id, label: 'Kantor', isDefault: true });
    assert.deepEqual(defaults(list), ['Kantor']);
    // Menyimpan default tanpa mencentang tidak menghilangkan default.
    list = await save({ id: office.id, label: 'Kantor', isDefault: false });
    assert.deepEqual(defaults(list), ['Kantor']);

    for (let i = 3; i <= 9; i += 1) await save({ label: `A${String(i)}` });
    const results = await Promise.allSettled([save({ label: 'X' }), save({ label: 'Y' })]);
    assert.deepEqual(results.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
    assert.equal(results.find((r) => r.status === 'rejected').reason.code, 'VALIDATION_FAILED');
    assert.equal((await listCustomerAddresses(sfCall(site), me)).length, 10);

    // Default baru = yang terakhir dipakai atau diubah.
    const home = list.find((a) => a.label === 'Rumah');
    await save({ id: home.id, label: 'Rumah' });
    list = await deleteCustomerAddress(sfCall(site), me, { id: office.id });
    assert.deepEqual(defaults(list), ['Rumah']);

    const stranger = await sessionOf();
    assert.deepEqual(await listCustomerAddresses(sfCall(site), stranger), []);
    await assert.rejects(
      async () => save({ id: home.id, label: 'Curi' }, stranger),
      code('NOT_FOUND'),
    );
    await assert.rejects(
      async () => deleteCustomerAddress(sfCall(site), stranger, { id: home.id }),
      code('NOT_FOUND'),
    );
  });

  it('profil: nama dan telepon wajib, email tidak berubah', async () => {
    limiter = createInMemoryRateLimiter();
    const fx = await company();
    const site = await store(fx);
    const email = newEmail();
    const done = await register(fx, site, email);
    const session = await resolveCustomerSession(sfCall(site), done.sessionToken);
    for (const input of [
      { fullName: '', phone: '081234567890' },
      { fullName: 'Budi', phone: '' },
    ]) {
      await assert.rejects(
        async () => updateCustomerProfile(sfCall(site), session, input),
        code('VALIDATION_FAILED'),
      );
    }
    assert.deepEqual(
      await updateCustomerProfile(sfCall(site), session, {
        fullName: ' Budi ',
        phone: '0813-1111-2222',
        email: 'lain@contoh.test',
      }),
      { email, fullName: 'Budi', phone: '+6281311112222' },
    );
  });
});
