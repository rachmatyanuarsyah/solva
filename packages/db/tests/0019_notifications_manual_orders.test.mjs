/**
 * R1a S5c — migration 0019 (notifikasi email, order manual DRAFT).
 * Kontrak: docs/contracts/r1a/10-kontrak-pembayaran.md §7.1, §7.3.
 *
 *   (migrasi)      Migrator tanpa superuser/BYPASSRLS ditolak; run kedua idempotent; RLS FORCE
 *                  dengan predikat sama dengan 0017 di 2 tabel baru.
 *   AT-PAY-14      (lapisan DB) notification_deliveries: satu baris per (event, template,
 *                  penerima); recipient_ref = tipe:id:hash (tanpa alamat); identitas immutable;
 *                  FAILED final; status webhook hanya setelah terkirim; tanpa DELETE; RLS.
 *                  notification_webhook_events: dedup per tenant, append-only.
 *   AT-PAY-15      (lapisan DB) Order DRAFT: header dan baris dapat diubah/dihapus; DRAFT →
 *                  PLACED | CANCELLED; setelah PLACED header/baris kembali immutable.
 *
 * Database sekali pakai; data sintetis.
 *   DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/solva \
 *     node --test tests/0018_payment_expiry.test.mjs
 */
import process from 'node:process';
import console from 'node:console';
import { randomUUID, randomBytes } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';

const { Client } = pg;

const url = process.env.DATABASE_URL;
if (!url) {
  console.error('DATABASE_URL wajib di-set');
  process.exit(2);
}

const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), '..', 'migrations');
const FILE = '0019_notifications_manual_orders.sql';
const DB_MAIN = `solva_ntf_${process.pid}`;
const ACTOR = randomUUID();
const PLAN = randomUUID();

let admin;
let db;
let dbUrl;
const F = {};

function migrationSql(file) {
  return readFileSync(join(MIGRATIONS, file), 'utf8')
    .split('\n')
    .filter((line) => !line.startsWith('\\'))
    .join('\n');
}

async function rejects(fn, check, label) {
  await db.query('SAVEPOINT t');
  try {
    await fn();
  } catch (e) {
    await db.query('ROLLBACK TO SAVEPOINT t');
    if (check.constraint !== undefined) assert.equal(e.constraint, check.constraint, label);
    if (check.code !== undefined) assert.equal(e.code, check.code, `${label}: ${e.message}`);
    return;
  }
  await db.query('ROLLBACK TO SAVEPOINT t');
  assert.fail(`${label}: diharapkan ditolak`);
}

/** Jalankan fn sebagai app_rw dengan konteks, selalu ROLLBACK. */
async function asApp(ctx, fn) {
  await db.query('BEGIN');
  try {
    await db.query('SET LOCAL ROLE app_rw');
    if (ctx.tenant) await db.query(`SELECT set_config('app.tenant_id', $1, true)`, [ctx.tenant]);
    if (ctx.company) await db.query(`SELECT set_config('app.company_id', $1, true)`, [ctx.company]);
    return await fn();
  } finally {
    await db.query('ROLLBACK');
  }
}

// Fixture disalin dari 0017_payments.test.mjs (berkas gate berdiri sendiri).
async function seedTenant(key) {
  const tenant = randomUUID();
  await db.query(
    `INSERT INTO tenants (id, slug, name, plan_id, status) VALUES ($1, $2, $2, $3, 'ACTIVE')`,
    [tenant, `chk-${key}-${tenant.slice(0, 6)}`, PLAN],
  );
  return tenant;
}

async function seedCompany(key, tenant) {
  const f = {
    tenant,
    co: randomUUID(),
    channel: randomUUID(),
    channel2: randomUUID(),
    storefront: randomUUID(),
    storefront2: randomUUID(),
    uom: randomUUID(),
    product: randomUUID(),
    sku: randomUUID(),
    skuNoStock: randomUUID(),
    wh: randomUUID(),
    loc: randomUUID(),
    pickup: randomUUID(),
    flat: randomUUID(),
    pickup2: randomUUID(),
    customer: randomUUID(),
    priceList: randomUUID(),
    priceItem: randomUUID(),
  };
  await db.query(
    `INSERT INTO companies (id, tenant_id, legal_name, display_name, status, created_by)
     VALUES ($1, $2, $3, $3, 'ACTIVE', $4)`,
    [f.co, tenant, `PT CHK ${key}`, ACTOR],
  );
  for (const [ch, code] of [
    [f.channel, 'WEBSITE'],
    [f.channel2, 'MANUAL'],
  ]) {
    await db.query(
      `INSERT INTO channels (id, tenant_id, company_id, code, name, created_by)
       VALUES ($1, $2, $3, $4, $4, $5)`,
      [ch, tenant, f.co, code, ACTOR],
    );
  }
  for (const [sf, ch] of [
    [f.storefront, f.channel],
    [f.storefront2, f.channel2],
  ]) {
    await db.query(
      `INSERT INTO storefronts (id, tenant_id, company_id, channel_id, name, created_by)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [sf, tenant, f.co, ch, `Toko ${key}`, ACTOR],
    );
  }
  await db.query(
    `INSERT INTO uoms (id, tenant_id, company_id, code, name, created_by)
     VALUES ($1, $2, $3, 'PCS', 'PCS', $4)`,
    [f.uom, tenant, f.co, ACTOR],
  );
  await db.query(
    `INSERT INTO products (id, tenant_id, company_id, name, slug, created_by)
     VALUES ($1, $2, $3, 'Kopi', $4, $5)`,
    [f.product, tenant, f.co, `kopi-${key.toLowerCase()}`, ACTOR],
  );
  for (const [s, track] of [
    [f.sku, true],
    [f.skuNoStock, false],
  ]) {
    await db.query(
      `INSERT INTO skus (id, tenant_id, company_id, product_id, sku_code, name, base_uom_id,
          base_price, track_inventory, created_by)
       VALUES ($1, $2, $3, $4, $5, $5, $6, 25000, $7, $8)`,
      [s, tenant, f.co, f.product, `SKU-${s.slice(0, 8)}`, f.uom, track, ACTOR],
    );
  }
  await db.query(
    `INSERT INTO price_lists (id, tenant_id, company_id, channel_id, name, status, activated_at, created_by)
     VALUES ($1, $2, $3, $4, 'PL', 'ACTIVE', now(), $5)`,
    [f.priceList, tenant, f.co, f.channel, ACTOR],
  );
  await db.query(
    `INSERT INTO price_list_items (id, tenant_id, company_id, price_list_id, sku_id, price,
        effective_from, created_by)
     VALUES ($1, $2, $3, $4, $5, 20000, now() - interval '1 day', $6)`,
    [f.priceItem, tenant, f.co, f.priceList, f.sku, ACTOR],
  );
  await db.query('BEGIN');
  await db.query(
    `INSERT INTO warehouses (id, tenant_id, company_id, code, name, warehouse_type, is_sellable,
        is_default, created_by)
     VALUES ($1, $2, $3, 'W1', 'W1', 'PHYSICAL', true, true, $4)`,
    [f.wh, tenant, f.co, ACTOR],
  );
  await db.query(
    `INSERT INTO warehouse_locations (id, tenant_id, company_id, warehouse_id, code, name,
        is_default, is_system, created_by)
     VALUES ($1, $2, $3, $4, 'MAIN', 'MAIN', true, false, $5)`,
    [f.loc, tenant, f.co, f.wh, ACTOR],
  );
  await db.query('COMMIT');
  return f;
}

/** Fixture yang butuh tabel 0016. */
async function seedCheckout(f) {
  await db.query(
    `INSERT INTO shipping_methods (id, tenant_id, company_id, storefront_id, code, name,
        method_type, pickup_note, created_by)
     VALUES ($1, $2, $3, $4, 'PICKUP', 'Ambil sendiri', 'PICKUP', 'Jl. Contoh 1', $5),
            ($6, $2, $3, $7, 'PICKUP', 'Ambil sendiri', 'PICKUP', 'Jl. Contoh 2', $5)`,
    [f.pickup, f.tenant, f.co, f.storefront, ACTOR, f.pickup2, f.storefront2],
  );
  await db.query(
    `INSERT INTO shipping_methods (id, tenant_id, company_id, storefront_id, code, name,
        method_type, flat_fee, created_by)
     VALUES ($1, $2, $3, $4, 'FLAT', 'Kurir', 'FLAT_RATE', 15000, $5)`,
    [f.flat, f.tenant, f.co, f.storefront, ACTOR],
  );
  await db.query(
    `INSERT INTO customer_accounts (id, tenant_id, company_id, email_normalized, email, full_name, phone)
     VALUES ($1, $2, $3, $4, $4, 'Budi Contoh', '+6281234567890')`,
    [f.customer, f.tenant, f.co, `budi-${f.co.slice(0, 6)}@contoh.test`],
  );
}

async function seedUser(label) {
  const id = randomUUID();
  await db.query(
    `INSERT INTO users (id, email_normalized, display_name, status) VALUES ($1, $2, $3, 'ACTIVE')`,
    [id, `${label}-${id.slice(0, 8)}@contoh.test`, label],
  );
  return id;
}

before(async () => {
  admin = new Client({ connectionString: url });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${DB_MAIN}`);
  await admin.query(`CREATE DATABASE ${DB_MAIN}`);
  const target = new URL(url);
  target.pathname = `/${DB_MAIN}`;
  dbUrl = target.toString();
  db = new Client({ connectionString: dbUrl });
  await db.connect();
  const files = readdirSync(MIGRATIONS)
    .filter((x) => /^\d{4}_.*\.sql$/.test(x) && x < '0019')
    .sort();
  for (const x of files) await db.query(migrationSql(x));
  await db.query(`INSERT INTO plans (id, code, name) VALUES ($1, $2, 'NTF')`, [
    PLAN,
    `NTF-${PLAN.slice(0, 6)}`,
  ]);
  const tA = await seedTenant('a');
  const tB = await seedTenant('b');
  F.A1 = await seedCompany('A1', tA);
  F.A2 = await seedCompany('A2', tA);
  F.B1 = await seedCompany('B1', tB);
  // Customer, metode kirim (storefront MANUAL), rekening: tabel 0016/0017.
  await seedCheckout(F.A1);
});

after(async () => {
  await db?.end();
  await admin?.query(`DROP DATABASE IF EXISTS ${DB_MAIN}`);
  await admin?.end();
});

const NEW_TABLES = ['notification_deliveries', 'notification_webhook_events'];

test('migrasi 0019: migrator wajib superuser; idempotent; RLS FORCE', async () => {
  const role = `ntf_plain_${process.pid}`;
  await db.query(`CREATE ROLE ${role} LOGIN PASSWORD 'x'`);
  await db.query(`GRANT ALL ON SCHEMA public TO ${role}`);
  const plain = new URL(dbUrl);
  plain.username = role;
  plain.password = 'x';
  const pc = new Client({ connectionString: plain.toString() });
  await pc.connect();
  await assert.rejects(pc.query(migrationSql(FILE)), /wajib superuser atau BYPASSRLS/);
  await pc.end();
  await db.query(`DROP OWNED BY ${role}`);
  await db.query(`DROP ROLE ${role}`);

  await db.query(migrationSql(FILE));
  await db.query(migrationSql(FILE));
  for (const t of NEW_TABLES) {
    const { rows } = await db.query(
      `SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname = $1`,
      [t],
    );
    assert.deepEqual(rows[0], { relrowsecurity: true, relforcerowsecurity: true }, t);
    const { rows: pol } = await db.query(
      `SELECT a.qual = b.qual AND a.with_check = b.with_check AS same
         FROM pg_policies a, pg_policies b
        WHERE a.tablename = $1 AND a.policyname = $1 || '_tenant_isolation'
          AND b.tablename = 'refunds' AND b.policyname = 'refunds_tenant_isolation'`,
      [t],
    );
    assert.equal(pol[0]?.same, true, `${t}: predikat policy sama dengan 0017`);
  }
});

const sha256 = () => randomBytes(32);

async function insertDelivery(f, over = {}) {
  const id = over.id ?? randomUUID();
  const recipientId = over.recipientId ?? f.customer;
  const h = over.hash ?? sha256();
  const type = over.type ?? 'CUSTOMER';
  await db.query(
    `INSERT INTO notification_deliveries (id, tenant_id, company_id, event_id, template_key,
        recipient_type, recipient_id, recipient_hash, recipient_ref, order_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [
      id,
      f.tenant,
      f.co,
      over.eventId ?? randomUUID(),
      over.template ?? 'order.placed',
      type,
      recipientId,
      h,
      over.ref ?? `${type.toLowerCase()}:${recipientId}:${h.toString('hex')}`,
      over.orderId ?? null,
    ],
  );
  return id;
}

test('AT-PAY-14 (lapisan DB): notification_deliveries dan webhook events', async () => {
  const f = F.A1;
  const a1 = { tenant: f.tenant, company: f.co };
  await asApp(a1, async () => {
    const eventId = randomUUID();
    const h = sha256();
    const d = await insertDelivery(f, { eventId, hash: h });
    await rejects(
      () => insertDelivery(f, { eventId, hash: h }),
      { constraint: 'notification_deliveries_key_uq' },
      'dedup event+template+penerima',
    );
    // Template lain untuk event sama → boleh.
    await insertDelivery(f, { eventId, hash: h, template: 'payment.reminder' });
    await rejects(
      () => insertDelivery(f, { ref: 'customer:x:alamat@contoh.test' }),
      { constraint: 'notification_deliveries_ref_ck' },
      'recipient_ref harus tipe:id:hash',
    );
    await rejects(
      () => insertDelivery(f, { template: 'Bukan Template' }),
      { constraint: 'notification_deliveries_template_ck' },
      'template_key',
    );
    // Status webhook sebelum terkirim ditolak; SENT butuh provider_message_id + sent_at.
    await rejects(
      () => db.query(`UPDATE notification_deliveries SET status = 'DELIVERED' WHERE id = $1`, [d]),
      { constraint: 'notification_deliveries_guard' },
      'DELIVERED dari PENDING',
    );
    await rejects(
      () => db.query(`UPDATE notification_deliveries SET status = 'SENT' WHERE id = $1`, [d]),
      { constraint: 'notification_deliveries_sent_ck' },
      'SENT tanpa id provider',
    );
    await db.query(
      `UPDATE notification_deliveries SET status = 'SENT', attempts = 1, sent_at = now(),
          provider_message_id = 'em_1', updated_at = now() WHERE id = $1`,
      [d],
    );
    await db.query(
      `UPDATE notification_deliveries SET status = 'DELIVERED', delivered_at = now() WHERE id = $1`,
      [d],
    );
    // Mesin status: DELIVERED → SENT/PENDING ditolak (cegah kirim ganda).
    for (const back of ['SENT', 'PENDING']) {
      await rejects(
        () => db.query(`UPDATE notification_deliveries SET status = $2 WHERE id = $1`, [d, back]),
        { constraint: 'notification_deliveries_guard' },
        `DELIVERED → ${back}`,
      );
    }
    await rejects(
      () => db.query(`UPDATE notification_deliveries SET attempts = 0 WHERE id = $1`, [d]),
      { constraint: 'notification_deliveries_guard' },
      'attempts turun',
    );
    // Identitas immutable: kolom tanpa grant UPDATE → 42501 lebih dulu.
    await rejects(
      () =>
        db.query(`UPDATE notification_deliveries SET template_key = 'order.lain' WHERE id = $1`, [
          d,
        ]),
      { code: '42501' },
      'ubah template',
    );
    await rejects(
      () => db.query(`DELETE FROM notification_deliveries WHERE id = $1`, [d]),
      { code: '42501' },
      'DELETE',
    );
    // FAILED final.
    const failed = await insertDelivery(f);
    await db.query(
      `UPDATE notification_deliveries SET status = 'FAILED', attempts = 6 WHERE id = $1`,
      [failed],
    );
    await rejects(
      () =>
        db.query(`UPDATE notification_deliveries SET status = 'PENDING' WHERE id = $1`, [failed]),
      { constraint: 'notification_deliveries_guard' },
      'FAILED final',
    );
    // Webhook events: dedup per tenant + append-only.
    const ev = (id) =>
      db.query(
        `INSERT INTO notification_webhook_events (id, tenant_id, company_id, provider,
            provider_event_id, event_type, delivery_id)
         VALUES ($1, $2, $3, 'RESEND', 'msg_1', 'email.delivered', $4)`,
        [id, f.tenant, f.co, d],
      );
    const e1 = randomUUID();
    await ev(e1);
    await rejects(
      () => ev(randomUUID()),
      { constraint: 'notification_webhook_events_provider_uq' },
      'dedup',
    );
    await rejects(
      () => db.query(`DELETE FROM notification_webhook_events WHERE id = $1`, [e1]),
      { code: '42501' },
      'DELETE webhook event',
    );
    // RLS: baris company lain ditolak.
    await rejects(() => insertDelivery(F.A2), { code: '42501' }, 'company lain');
  });
  // Superuser: append-only tetap ditegakkan trigger.
  await db.query('BEGIN');
  try {
    await db.query(
      `INSERT INTO notification_deliveries (id, tenant_id, company_id, event_id, template_key,
          recipient_type, recipient_id, recipient_hash, recipient_ref)
       SELECT $1, $2, $3, $4, 'order.placed', 'CUSTOMER', $5::uuid, $6::bytea,
              'customer:' || $5::text || ':' || encode($6::bytea, 'hex')`,
      [randomUUID(), f.tenant, f.co, randomUUID(), f.customer, sha256()],
    );
    const id = randomUUID();
    await db.query(
      `INSERT INTO notification_webhook_events (id, tenant_id, company_id, provider,
          provider_event_id, event_type)
       VALUES ($1, $2, $3, 'RESEND', 'msg_su', 'email.sent')`,
      [id, f.tenant, f.co],
    );
    await rejects(
      () => db.query(`UPDATE notification_webhook_events SET event_type = 'x' WHERE id = $1`, [id]),
      { constraint: 'notification_append_only' },
      'append-only',
    );
  } finally {
    await db.query('ROLLBACK');
  }
});

test('AT-PAY-15 (lapisan DB): order DRAFT dapat diedit; setelah PLACED immutable', async () => {
  const f = F.A1;
  await db.query('BEGIN');
  try {
    const user = await seedUser('staf');
    const o = randomUUID();
    await db.query(
      `INSERT INTO orders (id, tenant_id, company_id, storefront_id, channel_id, order_number,
          customer_account_id, shipping_method_id, status, subtotal_amount, tax_amount,
          prices_include_tax, shipping_amount, total_amount, snapshot, created_actor_type,
          created_by)
       VALUES ($1, $2, $3, $4, $5, 'SO-2026-900001', $6, $7, 'DRAFT', 40000, 0, false, 0, 40000,
          '{}'::jsonb, 'STAFF', $8)`,
      [o, f.tenant, f.co, f.storefront2, f.channel2, f.customer, f.pickup2, user],
    );
    // DRAFT hanya untuk order staf tanpa token.
    const badDraft = (actor, by, token) =>
      db.query(
        `INSERT INTO orders (id, tenant_id, company_id, storefront_id, channel_id, order_number,
            customer_account_id, shipping_method_id, status, subtotal_amount, tax_amount,
            prices_include_tax, shipping_amount, total_amount, snapshot, created_actor_type,
            created_by, access_token_hash, checkout_email_hash, checkout_device_hash,
            checkout_ip_hash)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'DRAFT', 40000, 0, false, 0, 40000, '{}'::jsonb,
            $9, $10, $11, $12, $12, $12)`,
        [
          randomUUID(),
          f.tenant,
          f.co,
          f.storefront2,
          f.channel2,
          `SO-2026-9${String(Math.floor(Math.random() * 99999)).padStart(5, '0')}`,
          f.customer,
          f.pickup2,
          actor,
          by,
          token,
          sha256(),
        ],
      );
    await rejects(
      () => badDraft('STAFF', user, sha256()),
      { constraint: 'orders_draft_ck' },
      'DRAFT bertoken',
    );
    await rejects(
      () => badDraft('CUSTOMER', null, null),
      { constraint: 'orders_draft_ck' },
      'DRAFT customer',
    );
    const line = randomUUID();
    await db.query(
      `INSERT INTO order_lines (id, tenant_id, company_id, order_id, line_no, sku_id, product_id,
          sku_code, product_name, sku_name, track_inventory, qty, unit_price, price_source,
          line_gross_amount, line_net_amount)
       VALUES ($1, $2, $3, $4, 1, $5, $6, 'S', 'Kopi', 'S', false, 2, 20000, 'SKU_BASE', 40000, 40000)`,
      [line, f.tenant, f.co, o, f.sku, f.product],
    );
    await db.query('SAVEPOINT draft');
    await db.query('SET LOCAL ROLE app_rw');
    await db.query(`SELECT set_config('app.tenant_id', $1, true)`, [f.tenant]);
    await db.query(`SELECT set_config('app.company_id', $1, true)`, [f.co]);
    // DRAFT: header + baris dapat diubah dan dihapus.
    await db.query(
      `UPDATE orders SET subtotal_amount = 60000, total_amount = 60000, snapshot = '{"x":1}'
        WHERE id = $1`,
      [o],
    );
    await db.query(
      `UPDATE order_lines SET qty = 3, line_gross_amount = 60000, line_net_amount = 60000
        WHERE id = $1`,
      [line],
    );
    await rejects(
      () => db.query(`UPDATE order_lines SET order_id = $2 WHERE id = $1`, [line, randomUUID()]),
      { code: '42501' },
      'pindah order (tanpa grant kolom identitas)',
    );
    await db.query(`DELETE FROM order_lines WHERE id = $1`, [line]);
    // Kepemilikan tetap immutable walau DRAFT (tanpa grant UPDATE kolom).
    await rejects(
      () => db.query(`UPDATE orders SET created_by = NULL WHERE id = $1`, [o]),
      { code: '42501' },
      'created_by',
    );
    // DRAFT → CONFIRMED ditolak; DRAFT → PLACED boleh.
    await rejects(
      () => db.query(`UPDATE orders SET status = 'CONFIRMED' WHERE id = $1`, [o]),
      { constraint: 'orders_transition' },
      'DRAFT → CONFIRMED',
    );
    const line2 = randomUUID();
    await db.query(
      `INSERT INTO order_lines (id, tenant_id, company_id, order_id, line_no, sku_id, product_id,
          sku_code, product_name, sku_name, track_inventory, qty, unit_price, price_source,
          line_gross_amount, line_net_amount)
       VALUES ($1, $2, $3, $4, 1, $5, $6, 'S', 'Kopi', 'S', false, 3, 20000, 'SKU_BASE', 60000, 60000)`,
      [line2, f.tenant, f.co, o, f.sku, f.product],
    );
    await db.query(
      `UPDATE orders SET status = 'PLACED', placed_at = now(),
          payment_deadline_at = now() + interval '24 hours', access_token_hash = $2
        WHERE id = $1`,
      [o, sha256()],
    );
    // Setelah PLACED: header dan baris immutable lagi.
    await rejects(
      () => db.query(`UPDATE orders SET total_amount = 1 WHERE id = $1`, [o]),
      { constraint: 'orders_immutable' },
      'header PLACED',
    );
    await rejects(
      () => db.query(`UPDATE order_lines SET qty = 4 WHERE id = $1`, [line2]),
      { constraint: 'order_lines_immutable' },
      'baris PLACED',
    );
    await rejects(
      () => db.query(`DELETE FROM order_lines WHERE id = $1`, [line2]),
      { constraint: 'order_lines_immutable' },
      'hapus baris PLACED',
    );
    // Token yang dicabut pada order PLACED tidak dapat dipasang lagi.
    await db.query(`UPDATE orders SET access_token_hash = NULL WHERE id = $1`, [o]);
    await rejects(
      () => db.query(`UPDATE orders SET access_token_hash = $2 WHERE id = $1`, [o, sha256()]),
      { constraint: 'orders_immutable' },
      'token dipulihkan',
    );
    await db.query('ROLLBACK TO SAVEPOINT draft');
    // Kembali sebagai app_rw (ROLLBACK TO SAVEPOINT membatalkan SET LOCAL ROLE).
    await db.query('SET LOCAL ROLE app_rw');
    await db.query(`SELECT set_config('app.tenant_id', $1, true)`, [f.tenant]);
    await db.query(`SELECT set_config('app.company_id', $1, true)`, [f.co]);
    // Payment untuk order DRAFT ditolak.
    await rejects(
      () =>
        db.query(
          `INSERT INTO payments (id, tenant_id, company_id, order_id, method, amount_due,
              unique_code_mode, deadline_at)
           VALUES ($1, $2, $3, $4, 'MANUAL_TRANSFER', 40000, 'NONE', now() + interval '1 day')`,
          [randomUUID(), f.tenant, f.co, o],
        ),
      { constraint: 'payments_order_not_draft' },
      'payment DRAFT',
    );
    // DRAFT → CANCELLED (draft dibuang, tanpa placed_at).
    await db.query(`UPDATE orders SET status = 'CANCELLED' WHERE id = $1`, [o]);
    // Order lain tanpa placed_at tidak boleh berstatus selain DRAFT/CANCELLED.
    await rejects(
      () => db.query(`UPDATE orders SET status = 'DRAFT' WHERE id = $1`, [o]),
      { constraint: 'orders_transition' },
      'CANCELLED → DRAFT',
    );
  } finally {
    await db.query('ROLLBACK');
  }
});
