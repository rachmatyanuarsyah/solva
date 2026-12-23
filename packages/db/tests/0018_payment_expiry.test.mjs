/**
 * R1a S5b — migration 0018 (indeks job expiry, scheduled_alert_state).
 * Kontrak: docs/contracts/r1a/10-kontrak-pembayaran.md §6.1, §6.4.
 *
 *   (migrasi)        Migrator tanpa superuser/BYPASSRLS ditolak; run kedua idempotent; indeks
 *                    job (kolom + predikat); RLS FORCE dengan predikat sama dengan 0017.
 *   (penjaga DB)     Payment tertutup (refund penutup, 10 §2.5): bukti dan receipt baru ditolak.
 *   AT-PAY-13        (lapisan DB saja; ambang/minimum diuji di domain) scheduled_alert_state:
 *                    jalur kunci worker (INSERT … ON CONFLICT DO NOTHING lalu FOR UPDATE);
 *                    RLS memisahkan company/tenant; FK
 *                  komposit menolak storefront company lain; satu baris per (storefront, jenis);
 *                  jenis alert dibatasi; app_rw hanya
 *                  SELECT/INSERT + UPDATE (last_raised_at, updated_at), tanpa DELETE.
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
const FILE = '0018_payment_expiry.sql';
const DB_MAIN = `solva_exp_${process.pid}`;
const ACTOR = randomUUID();
const PLAN = randomUUID();

let admin;
let db;
let dbUrl;
const F = {};
let orderSeq = 0;
const hash = () => randomBytes(32);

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

/** Insert order PLACED (default: PICKUP, harga belum termasuk pajak). */
async function insertOrder(f, over = {}) {
  orderSeq += 1;
  const o = {
    id: randomUUID(),
    storefront: f.storefront,
    channel: f.channel,
    customer: f.customer,
    shipping: f.pickup,
    subtotal: '40000',
    tax: '0',
    includeTax: false,
    shippingAmount: '0',
    total: '40000',
    actorType: 'CUSTOMER',
    createdBy: null,
    emailHash: hash(),
    deviceHash: hash(),
    ipHash: hash(),
    token: hash(),
    number: `SO-2026-${String(orderSeq).padStart(6, '0')}`,
    currency: 'IDR',
    ...over,
  };
  await db.query(
    `INSERT INTO orders (id, tenant_id, company_id, storefront_id, channel_id, order_number,
        customer_account_id, shipping_method_id, status, placed_at, payment_deadline_at,
        subtotal_amount, tax_amount, prices_include_tax, shipping_amount, total_amount,
        checkout_email_hash, checkout_device_hash, checkout_ip_hash, access_token_hash,
        snapshot, created_actor_type, created_by, currency)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'PLACED', now(), now() + interval '6 hours',
        $9, $10, $11, $12, $13, $14, $15, $16, $17, '{}'::jsonb, $18, $19, $20)`,
    [
      o.id,
      f.tenant,
      f.co,
      o.storefront,
      o.channel,
      o.number,
      o.customer,
      o.shipping,
      o.subtotal,
      o.tax,
      o.includeTax,
      o.shippingAmount,
      o.total,
      o.emailHash,
      o.deviceHash,
      o.ipHash,
      o.token,
      o.actorType,
      o.createdBy,
      o.currency,
    ],
  );
  return o.id;
}

let userA;

async function seedUser(label) {
  const id = randomUUID();
  await db.query(
    `INSERT INTO users (id, email_normalized, display_name, status) VALUES ($1, $2, $3, 'ACTIVE')`,
    [id, `${label}-${id.slice(0, 8)}@contoh.test`, label],
  );
  return id;
}

async function seedBank(f) {
  f.bank = randomUUID();
  await db.query(
    `INSERT INTO cash_bank_accounts (id, tenant_id, company_id, code, kind, name, bank_name,
        account_number, created_by)
     VALUES ($1, $2, $3, $4, 'BANK', 'Bank', 'Bank Contoh', '1234567890', $5)`,
    [f.bank, f.tenant, f.co, `BANK-${f.bank.slice(0, 6).toUpperCase()}`, ACTOR],
  );
}

/** Jurnal MANUAL DRAFT sebagai target FK receipt (isi jurnal diuji di 0012/0014). */
async function insertJournal(f) {
  const id = randomUUID();
  await db.query(
    `INSERT INTO journal_entries (id, tenant_id, company_id, entry_type, status, document_date,
        description, correlation_id, created_by)
     VALUES ($1, $2, $3, 'MANUAL', 'DRAFT', current_date, 'uji', $4, $5)`,
    [id, f.tenant, f.co, randomUUID(), ACTOR],
  );
  return id;
}

async function insertPayment(f, orderId, amount = '40000') {
  const id = randomUUID();
  await db.query(
    `INSERT INTO payments (id, tenant_id, company_id, order_id, method, amount_due,
        unique_code_mode, deadline_at)
     VALUES ($1, $2, $3, $4, 'MANUAL_TRANSFER', $5, 'NONE', now() + interval '6 hours')`,
    [id, f.tenant, f.co, orderId, amount],
  );
  return id;
}

async function orderWithPayment(f, amount = '40000') {
  const o = await insertOrder(f, { subtotal: amount, total: amount });
  const p = await insertPayment(f, o, amount);
  return { o, p };
}

const sha = () => randomBytes(32).toString('hex');

async function insertProof(f, paymentId, over = {}) {
  const id = over.id ?? randomUUID();
  const key = over.key ?? `proofs/${f.tenant}/${f.co}/${paymentId}/${id}`;
  await db.query(
    `INSERT INTO payment_proofs (id, tenant_id, company_id, payment_id, object_key, sha256,
        content_type, size_bytes, uploaded_by, uploaded_by_user_id, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [
      id,
      f.tenant,
      f.co,
      paymentId,
      key,
      over.sha ?? sha(),
      over.contentType ?? 'image/jpeg',
      over.size ?? 1000,
      over.by ?? 'CUSTOMER',
      over.userId ?? null,
      over.status ?? 'SUBMITTED',
    ],
  );
  return id;
}

async function acceptProof(proofId, user = userA) {
  await db.query(
    `UPDATE payment_proofs SET status = 'ACCEPTED', reviewed_by_user_id = $2, reviewed_at = now()
      WHERE id = $1`,
    [proofId, user],
  );
}

async function insertReceipt(f, paymentId, proofId, over = {}) {
  const id = randomUUID();
  await db.query(
    `INSERT INTO payment_receipts (id, tenant_id, company_id, payment_id, proof_id, amount,
        cash_bank_account_id, transfer_date, sender_name, checklist, journal_entry_id,
        recorded_by_user_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, current_date, $8, $9::jsonb, $10, $11)`,
    [
      id,
      f.tenant,
      f.co,
      paymentId,
      proofId,
      over.amount ?? '40000',
      over.bank ?? f.bank,
      over.sender ?? 'Budi',
      over.checklist ?? '{"amount": true, "date": true, "account": true, "sender": true}',
      over.journal ?? (await insertJournal(f)),
      over.user ?? userA,
    ],
  );
  return id;
}

/** Payment PENDING → UNDER_REVIEW (no-op bila sudah). */
async function toReview(paymentId) {
  await db.query(
    `UPDATE payments SET status = 'UNDER_REVIEW', under_review_since = now()
      WHERE id = $1 AND status = 'PENDING'`,
    [paymentId],
  );
}

/** amount_received = jumlah receipt (payments_immutable). */
async function syncReceived(paymentId) {
  await db.query(
    `UPDATE payments SET amount_received = (
        SELECT coalesce(sum(amount), 0) FROM payment_receipts WHERE payment_id = $1)
      WHERE id = $1`,
    [paymentId],
  );
}

/** Alur receipt lengkap: review → receipt → bukti ACCEPTED → amount_received. */
async function pay(f, paymentId, proofId, amount = '40000') {
  await toReview(paymentId);
  const r = await insertReceipt(f, paymentId, proofId, { amount });
  await acceptProof(proofId);
  await syncReceived(paymentId);
  return r;
}

async function insertRefund(f, o, p, amount, reason, receiptId = null) {
  const id = randomUUID();
  await db.query(
    `INSERT INTO refunds (id, tenant_id, company_id, order_id, payment_id, amount, reason,
        source_receipt_id, created_actor_type)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'SYSTEM')`,
    [id, f.tenant, f.co, o, p, amount, reason, receiptId],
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
    .filter((x) => /^\d{4}_.*\.sql$/.test(x) && x < '0018')
    .sort();
  for (const x of files) await db.query(migrationSql(x));
  await db.query(`INSERT INTO plans (id, code, name) VALUES ($1, $2, 'EXP')`, [
    PLAN,
    `EXP-${PLAN.slice(0, 6)}`,
  ]);
  const tA = await seedTenant('a');
  const tB = await seedTenant('b');
  F.A1 = await seedCompany('A1', tA);
  F.A2 = await seedCompany('A2', tA);
  F.B1 = await seedCompany('B1', tB);
  // Payment yang dibutuhkan uji penjaga tertutup memakai tabel 0016/0017.
  await seedCheckout(F.A1);
  await seedBank(F.A1);
  userA = await seedUser('finance-a');
});

after(async () => {
  await db?.end();
  await admin?.query(`DROP DATABASE IF EXISTS ${DB_MAIN}`);
  await admin?.end();
});

test('migrasi 0018: migrator wajib superuser; idempotent; indeks; RLS FORCE', async () => {
  const role = `exp_plain_${process.pid}`;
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

  const { rows: idx } = await db.query(
    `SELECT indexname, indexdef FROM pg_indexes
      WHERE indexname IN ('payments_pending_deadline_idx', 'payments_expired_received_idx',
                          'payments_expired_at_idx', 'orders_storefront_placed_idx')
      ORDER BY indexname`,
  );
  const def = Object.fromEntries(idx.map((r) => [r.indexname, r.indexdef]));
  assert.match(
    def.payments_pending_deadline_idx,
    /\(tenant_id, company_id, deadline_at\) WHERE \(status = 'PENDING'::text\)/,
  );
  assert.match(
    def.payments_expired_received_idx,
    /\(tenant_id, company_id, expired_at\) WHERE \(\(status = 'EXPIRED'::text\) AND \(amount_received > \(0\)::numeric\)\)/,
  );
  assert.match(
    def.payments_expired_at_idx,
    /\(tenant_id, company_id, expired_at\) WHERE \(expired_at IS NOT NULL\)/,
  );
  assert.match(
    def.orders_storefront_placed_idx,
    /\(tenant_id, company_id, storefront_id, placed_at\)/,
  );

  const { rows: rls } = await db.query(
    `SELECT relrowsecurity, relforcerowsecurity FROM pg_class
      WHERE relname = 'scheduled_alert_state'`,
  );
  assert.deepEqual(rls[0], { relrowsecurity: true, relforcerowsecurity: true });
  const { rows: pol } = await db.query(
    `SELECT a.qual = b.qual AND a.with_check = b.with_check AS same
       FROM pg_policies a, pg_policies b
      WHERE a.tablename = 'scheduled_alert_state'
        AND a.policyname = 'scheduled_alert_state_tenant_isolation'
        AND b.tablename = 'refunds' AND b.policyname = 'refunds_tenant_isolation'`,
  );
  assert.equal(pol[0]?.same, true, 'predikat policy sama dengan 0017');
});

test('penjaga DB: payment tertutup menolak bukti dan receipt baru', async () => {
  const f = F.A1;
  await db.query('BEGIN');
  try {
    // Penerimaan parsial, lalu refund penutup → payment tertutup.
    const { o, p } = await orderWithPayment(f);
    const first = await insertProof(f, p);
    await pay(f, p, first, '10000');
    // Bukti kedua SUBMITTED sebelum penutupan (review lagi).
    await db.query(
      `UPDATE payments SET status = 'PENDING', under_review_since = NULL WHERE id = $1`,
      [p],
    );
    const second = await insertProof(f, p);
    await toReview(p);
    await insertRefund(f, o, p, '10000', 'ORDER_CANCELLED');
    await rejects(() => insertProof(f, p), { constraint: 'payment_proofs_limit' }, 'bukti baru');
    await rejects(
      () => insertReceipt(f, p, second, { amount: '30000' }),
      { constraint: 'payment_receipts_guard' },
      'receipt setelah tertutup',
    );
    // Kontrol: payment lain (belum tertutup) tetap menerima bukti.
    await insertProof(f, (await orderWithPayment(f)).p);
  } finally {
    await db.query('ROLLBACK');
  }
});

test('AT-PAY-13 (lapisan DB): scheduled_alert_state — kunci worker, RLS, FK, jenis, grant', async () => {
  const a1 = { tenant: F.A1.tenant, company: F.A1.co };
  const insert = (f, sf = f.storefront, kind = 'EXPIRED_RATIO_SPIKE') =>
    db.query(
      `INSERT INTO scheduled_alert_state (id, tenant_id, company_id, storefront_id, alert_kind,
          last_raised_at)
       VALUES ($1, $2, $3, $4, $5, now())`,
      [randomUUID(), f.tenant, f.co, sf, kind],
    );

  await asApp(a1, async () => {
    await insert(F.A1);
    // Storefront company lain (tenant sama) → FK komposit menolak.
    await rejects(
      () => insert(F.A1, F.A2.storefront),
      { constraint: 'scheduled_alert_state_storefront_fk' },
      'storefront A2',
    );
    // Baris company lain → RLS WITH CHECK.
    await rejects(() => insert(F.A2), { code: '42501' }, 'company lain');
    await rejects(() => insert(F.B1), { code: '42501' }, 'tenant lain');
    await rejects(
      () => insert(F.A1),
      { constraint: 'scheduled_alert_state_key_uq' },
      'baris kedua storefront + jenis sama',
    );
    await rejects(
      () => insert(F.A1, F.A1.storefront, 'LAINNYA'),
      { constraint: 'scheduled_alert_state_kind_ck' },
      'jenis alert',
    );
    // UPDATE hanya kolom yang diizinkan; DELETE ditolak.
    await db.query(
      `UPDATE scheduled_alert_state SET last_raised_at = now(), updated_at = now()
        WHERE storefront_id = $1`,
      [F.A1.storefront],
    );
    await rejects(
      () =>
        db.query(`UPDATE scheduled_alert_state SET alert_kind = 'X' WHERE storefront_id = $1`, [
          F.A1.storefront,
        ]),
      { code: '42501' },
      'UPDATE alert_kind',
    );
    await rejects(
      () =>
        db.query(`DELETE FROM scheduled_alert_state WHERE storefront_id = $1`, [F.A1.storefront]),
      { code: '42501' },
      'DELETE',
    );
  });

  // Jalur kunci worker sebagai app_rw: INSERT … ON CONFLICT DO NOTHING (dua kali, tanpa 23505)
  // lalu SELECT … FOR UPDATE dan UPDATE last_raised_at.
  await asApp(a1, async () => {
    for (let i = 0; i < 2; i += 1) {
      await db.query(
        `INSERT INTO scheduled_alert_state (id, tenant_id, company_id, storefront_id, alert_kind)
         VALUES ($1, $2, $3, $4, 'EXPIRED_RATIO_SPIKE')
         ON CONFLICT (tenant_id, company_id, storefront_id, alert_kind) DO NOTHING`,
        [randomUUID(), F.A1.tenant, F.A1.co, F.A1.storefront],
      );
    }
    const { rows } = await db.query(
      `SELECT last_raised_at FROM scheduled_alert_state
        WHERE storefront_id = $1 AND alert_kind = 'EXPIRED_RATIO_SPIKE' FOR UPDATE`,
      [F.A1.storefront],
    );
    assert.equal(rows.length, 1);
    assert.equal(rows[0].last_raised_at, null);
    await db.query(
      `UPDATE scheduled_alert_state SET last_raised_at = now(), updated_at = now()
        WHERE storefront_id = $1`,
      [F.A1.storefront],
    );
  });

  // Isolasi baca: baris A1 tidak terlihat dari A2 maupun B1.
  await db.query('BEGIN');
  await insert(F.A1);
  await db.query('SAVEPOINT s');
  await db.query('SET LOCAL ROLE app_rw');
  for (const [ctx, expect] of [
    [a1, 1],
    [{ tenant: F.A2.tenant, company: F.A2.co }, 0],
    [{ tenant: F.B1.tenant, company: F.B1.co }, 0],
  ]) {
    await db.query(`SELECT set_config('app.tenant_id', $1, true)`, [ctx.tenant]);
    await db.query(`SELECT set_config('app.company_id', $1, true)`, [ctx.company]);
    const { rows } = await db.query(`SELECT count(*)::int AS n FROM scheduled_alert_state`);
    assert.equal(rows[0].n, expect);
  }
  await db.query('ROLLBACK');
});
