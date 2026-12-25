/**
 * R1a S9 — migration 0024 (persetujuan, pembayaran, dan rekening tujuan refund).
 * Kontrak: docs/contracts/r1a/12-kontrak-refund.md §2. DEC-R1A-52–61.
 *
 *   (migrasi)      Migrator tanpa superuser/BYPASSRLS ditolak; run kedua idempotent; refund lama
 *                  tetap REQUESTED dengan porsi ongkir NULL.
 *   AT-RFD-01 [K]  Setiap pasangan transisi; kolom per transisi; rekening/bukti refund lain; dua
 *                  orang; DELETE; Σ refund ≤ diterima dengan semua status aktif.
 *   AT-RFD-07      (lapisan DB) CHECK payments: EXPIRED → REFUNDED, tanpa melonggarkan yang lunas.
 *   AT-RFD-10      (lapisan DB) Bukti hanya saat APPROVED, maksimal 10 per persetujuan.
 *   AT-RFD-12 [K]  (lapisan DB) RLS company lain; grant kolom app_rw; append-only; CHECK
 *                  notifikasi dan titipan.
 *
 * Database sekali pakai; data sintetis.
 *   DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/solva \
 *     node --test tests/0024_refunds.test.mjs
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
const FILE = '0024_refunds.sql';
const DB_MAIN = `solva_rfd_${process.pid}`;
const ACTOR = randomUUID();
const PLAN = randomUUID();
const NEW_TABLES = ['refund_destinations', 'refund_proofs', 'refund_events'];

let admin;
let db;
let dbUrl;
/** Fixture per company. */
const F = {};
let orderSeq = 0;
const U = {};

function migrationSql(file) {
  return readFileSync(join(MIGRATIONS, file), 'utf8')
    .split('\n')
    .filter((line) => !line.startsWith('\\'))
    .join('\n');
}

const hash = () => randomBytes(32);

/** Jalankan fn di savepoint; kembalikan error constraint yang diharapkan. */
async function rejects(fn, constraint, label) {
  await db.query('SAVEPOINT t');
  try {
    await fn();
  } catch (e) {
    await db.query('ROLLBACK TO SAVEPOINT t');
    assert.equal(e.constraint, constraint, `${label}: ${e.message}`);
    return;
  }
  await db.query('ROLLBACK TO SAVEPOINT t');
  assert.fail(`${label}: diharapkan ditolak ${constraint}`);
}

/** Jalankan fn sebagai app_rw dalam konteks company, di-ROLLBACK. */
async function asApp(ctx, fn) {
  await db.query('BEGIN');
  try {
    await db.query('SET LOCAL ROLE app_rw');
    await db.query(`SELECT set_config('app.tenant_id', $1, true)`, [ctx.tenant]);
    await db.query(`SELECT set_config('app.company_id', $1, true)`, [ctx.co]);
    return await fn();
  } finally {
    await db.query('ROLLBACK');
  }
}

/** Jalankan fn sebagai superuser di transaksi yang di-ROLLBACK. */
async function inTx(fn) {
  await db.query('BEGIN');
  try {
    return await fn();
  } finally {
    await db.query('ROLLBACK');
  }
}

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
    [f.channel2, 'MARKETPLACE'],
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
    .filter((x) => /^\d{4}_.*\.sql$/.test(x) && x < '0024')
    .sort();
  for (const x of files) await db.query(migrationSql(x));
  await db.query(`INSERT INTO plans (id, code, name) VALUES ($1, $2, 'RFD')`, [
    PLAN,
    `RFD-${PLAN.slice(0, 6)}`,
  ]);
  const tA = await seedTenant('a');
  const tB = await seedTenant('b');
  F.A1 = await seedCompany('A1', tA);
  F.A2 = await seedCompany('A2', tA);
  F.B1 = await seedCompany('B1', tB);
  for (const f of [F.A1, F.A2, F.B1]) {
    await seedCheckout(f);
    await seedBank(f);
  }
  userA = await seedUser('finance-a');
  for (const k of ['maker', 'setter', 'approver', 'payer']) U[k] = await seedUser(k);
  // Refund dari kode S7b (sebelum 0024): tanpa porsi ongkir.
  const { o, p } = await orderWithPayment(F.A1);
  await pay(F.A1, p, await insertProof(F.A1, p));
  F.pre = await insertRefund(F.A1, o, p, '40000', 'ORDER_CANCELLED');
});

after(async () => {
  await db?.end();
  await admin?.query(`DROP DATABASE IF EXISTS ${DB_MAIN}`);
  await admin?.end();
});

/** Refund penutup 40000 (order 40000, dibayar lunas). `by` = pembuat staf atau null. */
async function refund(f, by = null, amount = '40000') {
  const { o, p } = await orderWithPayment(f);
  await pay(f, p, await insertProof(f, p));
  const id = randomUUID();
  await db.query(
    `INSERT INTO refunds (id, tenant_id, company_id, order_id, payment_id, amount, reason,
        created_actor_type, created_by_user_id, shipping_amount)
     VALUES ($1, $2, $3, $4, $5, $6, 'ORDER_CANCELLED', $7, $8, 0)`,
    [id, f.tenant, f.co, o, p, amount, by === null ? 'SYSTEM' : 'USER', by],
  );
  return { id, o, p, f };
}

async function destination(r, by = U.setter, over = {}) {
  const id = randomUUID();
  await db.query(
    `INSERT INTO refund_destinations (id, tenant_id, company_id, refund_id, version, bank_name,
        account_number, account_holder, set_by)
     VALUES ($1, $2, $3, $4,
        (SELECT coalesce(max(version), 0) + 1 FROM refund_destinations WHERE refund_id = $4),
        'Bank Contoh', $5, 'Budi', $6)`,
    [id, r.f.tenant, r.f.co, r.id, over.number ?? '1234567890', by],
  );
  return id;
}

async function proof(r) {
  const id = randomUUID();
  await db.query(
    `INSERT INTO refund_proofs (id, tenant_id, company_id, refund_id, object_key, sha256,
        content_type, size_bytes, uploaded_by)
     VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid,
        format('refund-proofs/%s/%s/%s/%s', $2::uuid, $3::uuid, $4::uuid, $1::uuid),
        $5, 'image/png', 10, $6)`,
    [id, r.f.tenant, r.f.co, r.id, sha(), U.payer],
  );
  return id;
}

const update = (id, set) => {
  const keys = Object.keys(set);
  return db.query(
    `UPDATE refunds SET ${keys.map((k, i) => `${k} = $${String(i + 2)}`).join(', ')} WHERE id = $1`,
    [id, ...keys.map((k) => set[k])],
  );
};

async function approval(r, dest, over = {}) {
  r.journal ??= await insertJournal(r.f);
  return {
    status: 'APPROVED',
    destination_id: dest,
    approved_by: U.approver,
    approved_at: new Date(),
    approval_journal_id: r.journal,
    failure_reason: null,
    ...over,
  };
}

async function payment(r, over = {}) {
  return {
    status: 'PAID',
    cash_bank_account_id: r.f.bank,
    transferred_on: '2026-01-05',
    proof_id: over.proof_id ?? (await proof(r)),
    paid_by: U.payer,
    paid_at: new Date(),
    payment_journal_id: await insertJournal(r.f),
    ...over,
  };
}

/** Refund pada status tertentu lewat jalur yang sah. */
async function refundAt(f, status, by = null) {
  const r = await refund(f, by);
  if (status === 'REQUESTED') return r;
  r.dest = await destination(r);
  await update(r.id, await approval(r, r.dest));
  if (status === 'PAID') await update(r.id, await payment(r));
  if (status === 'FAILED') await update(r.id, { status: 'FAILED', failure_reason: 'ditolak bank' });
  return r;
}

test('0024: migrator wajib superuser; idempotent; refund lama tetap; RLS FORCE', async () => {
  const role = `rfd_plain_${process.pid}`;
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
  const { rows } = await db.query(
    `SELECT status, shipping_amount, updated_at IS NOT NULL AS versioned FROM refunds WHERE id = $1`,
    [F.pre],
  );
  assert.deepEqual(rows[0], { status: 'REQUESTED', shipping_amount: null, versioned: true });
  const { rows: rls } = await db.query(
    `SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class
      WHERE relname = ANY($1) AND relkind = 'r'`,
    [NEW_TABLES],
  );
  assert.equal(rls.length, NEW_TABLES.length);
  for (const r of rls) assert.ok(r.relrowsecurity && r.relforcerowsecurity, `${r.relname}: FORCE`);
});

test('AT-RFD-01 [K]: setiap pasangan transisi; hanya edge 12 §2.1 yang lolos', async () => {
  const f = F.A1;
  const allowed = new Set([
    'REQUESTED>APPROVED',
    'APPROVED>PAID',
    'APPROVED>FAILED',
    'FAILED>APPROVED',
  ]);
  const all = ['REQUESTED', 'APPROVED', 'PAID', 'FAILED', 'CANCELLED'];
  await inTx(async () => {
    for (const from of ['REQUESTED', 'APPROVED', 'PAID', 'FAILED']) {
      for (const to of all) {
        if (from === to) continue;
        const r = await refundAt(f, from);
        r.dest ??= await destination(r);
        const set =
          to === 'APPROVED'
            ? await approval(r, r.dest)
            : to === 'PAID'
              ? from === 'APPROVED'
                ? await payment(r)
                : { status: 'PAID' }
              : to === 'FAILED'
                ? { status: 'FAILED', failure_reason: 'ditolak bank' }
                : { status: to };
        if (allowed.has(`${from}>${to}`)) await update(r.id, set);
        else await rejects(() => update(r.id, set), 'refunds_guard', `${from} → ${to}`);
      }
      const r = await refundAt(f, from);
      await rejects(
        () => db.query(`DELETE FROM refunds WHERE id = $1`, [r.id]),
        'refunds_guard',
        `DELETE ${from}`,
      );
    }
    const { o, p } = await refund(f);
    await rejects(
      () =>
        db.query(
          `INSERT INTO refunds (id, tenant_id, company_id, order_id, payment_id, amount, reason,
              status, created_actor_type)
           VALUES ($1, $2, $3, $4, $5, 1, 'LINE_CANCELLED', 'CANCELLED', 'SYSTEM')`,
          [randomUUID(), f.tenant, f.co, o, p],
        ),
      'refunds_guard',
      'INSERT bukan REQUESTED',
    );
  });
});

test('AT-RFD-01 [K]: kolom di luar transisi, rekening/bukti refund lain, dua orang', async () => {
  const f = F.A1;
  await inTx(async () => {
    const locked = {
      amount: '1',
      reason: 'LINE_CANCELLED',
      created_actor_type: 'CUSTOMER',
      shipping_amount: '5',
      approved_by: U.payer,
      approved_at: new Date(0),
      transferred_on: '2026-01-01',
    };
    for (const status of ['REQUESTED', 'APPROVED', 'FAILED', 'PAID']) {
      const r = await refundAt(f, status);
      const other = r.dest === undefined ? null : await refundAt(f, 'APPROVED');
      for (const [k, v] of Object.entries(locked))
        await rejects(() => update(r.id, { [k]: v }), 'refunds_guard', `${status}: ${k}`);
      if (other !== null)
        await rejects(
          () => update(r.id, { destination_id: other.dest }),
          'refunds_guard',
          `${status}: destination_id`,
        );
      if (status === 'PAID')
        await rejects(() => update(r.id, { updated_at: new Date() }), 'refunds_guard', 'PAID beku');
      else await update(r.id, { updated_at: new Date() });
    }

    // Porsi ongkir: NULL → nilai sekali; tidak melebihi jumlah.
    await rejects(() => update(F.pre, { shipping_amount: '40001' }), 'refunds_shipping_ck', '>');
    await update(F.pre, { shipping_amount: '15000' });
    await rejects(() => update(F.pre, { shipping_amount: '1' }), 'refunds_guard', 'porsi kedua');

    // Jurnal P-04 sekali; persetujuan ulang memakai jurnal yang sama.
    const failed = await refundAt(f, 'FAILED');
    await rejects(
      async () =>
        update(
          failed.id,
          await approval(failed, failed.dest, { approval_journal_id: await insertJournal(f) }),
        ),
      'refunds_guard',
      'jurnal persetujuan kedua',
    );
    await update(failed.id, await approval(failed, await destination(failed)));

    // Kelengkapan persetujuan dan pembayaran.
    const r = await refund(f);
    r.journal = await insertJournal(f);
    const dest = await destination(r);
    for (const k of ['destination_id', 'approved_by', 'approved_at', 'approval_journal_id'])
      await rejects(
        async () => update(r.id, await approval(r, dest, { [k]: null })),
        'refunds_approved_ck',
        `tanpa ${k}`,
      );
    const other = await refundAt(f, 'APPROVED');
    await db.query('SAVEPOINT fk');
    await assert.rejects(
      update(r.id, await approval(r, other.dest)),
      (e) => e.constraint === 'refunds_destination_fk',
    );
    await db.query('ROLLBACK TO SAVEPOINT fk');
    await update(r.id, await approval(r, dest));
    const foreignProof = await proof(other);
    await db.query('SAVEPOINT fk');
    await assert.rejects(
      update(r.id, await payment(r, { proof_id: foreignProof })),
      (e) => e.constraint === 'refunds_proof_fk',
    );
    await db.query('ROLLBACK TO SAVEPOINT fk');
    for (const k of ['cash_bank_account_id', 'transferred_on', 'paid_by', 'payment_journal_id'])
      await rejects(
        async () => update(r.id, await payment(r, { [k]: null })),
        'refunds_paid_ck',
        `tanpa ${k}`,
      );

    // Dua orang (12 §4.1): tanpa tanda SELF_APPROVED ditolak.
    const flag = { approval_flag: 'SELF_APPROVED' };
    for (const [label, by] of [
      ['pembuat', U.maker],
      ['pengisi', U.setter],
    ]) {
      const x = await refund(f, U.maker);
      const d = await destination(x);
      const base = await approval(x, d, { approved_by: by });
      await rejects(() => update(x.id, base), 'refunds_two_person', `penyetuju = ${label}`);
      await update(x.id, { ...base, ...flag });
      const paying = await payment(x, { paid_by: by });
      // Pembuat yang bukan pengisi boleh membayar refund buatan staf; pengisi tidak.
      if (label === 'pembuat') await update(x.id, paying);
      else await rejects(() => update(x.id, paying), 'refunds_two_person', 'pengisi membayar');
    }
    const sys = await refundAt(f, 'APPROVED');
    const paying = await payment(sys, { paid_by: U.approver });
    await rejects(() => update(sys.id, paying), 'refunds_two_person', 'sistem: penyetuju membayar');
    await update(sys.id, { ...paying, payment_flag: 'SELF_APPROVED' });
  });
});

test('AT-RFD-01 [K]: Σ refund ≤ diterima dengan semua status aktif', async () => {
  const f = F.A1;
  await inTx(async () => {
    for (const status of ['REQUESTED', 'APPROVED', 'FAILED', 'PAID']) {
      const r = await refundAt(f, status);
      await rejects(
        () => insertRefund(f, r.o, r.p, '1', 'LINE_CANCELLED'),
        'refunds_within_received',
        `refund kedua saat ${status}`,
      );
    }
  });
});

test('AT-RFD-07: CHECK payments — EXPIRED → REFUNDED tanpa melonggarkan yang lunas', async () => {
  const f = F.A1;
  const status = (p, s) => db.query(`UPDATE payments SET status = $2 WHERE id = $1`, [p, s]);
  await inTx(async () => {
    // Kedaluwarsa: parsial dan lunas (penerimaan sesudah EXPIRED).
    for (const amount of ['10000', '40000']) {
      const { p } = await orderWithPayment(f);
      await db.query(`UPDATE payments SET status = 'EXPIRED', expired_at = now() WHERE id = $1`, [
        p,
      ]);
      const x = await insertProof(f, p);
      await insertReceipt(f, p, x, { amount });
      await syncReceived(p);
      await rejects(
        () => status(p, 'PARTIALLY_REFUNDED'),
        'payments_transition',
        'EXPIRED parsial',
      );
      await status(p, 'REFUNDED');
    }
    const { p } = await orderWithPayment(f);
    await rejects(() => status(p, 'REFUNDED'), 'payments_transition', 'PENDING → REFUNDED');
    await pay(f, p, await insertProof(f, p));
    await db.query(
      `UPDATE payments SET status = 'PAID', paid_at = now(), under_review_since = NULL WHERE id = $1`,
      [p],
    );
    await status(p, 'PARTIALLY_REFUNDED');
    await status(p, 'REFUNDED');
    // CHECK sendiri (penjaga transisi dimatikan).
    await db.query(`SET LOCAL session_replication_role = replica`);
    const { p: q } = await orderWithPayment(f);
    const force = (set) => db.query(`UPDATE payments SET ${set} WHERE id = $1`, [q]);
    await rejects(
      () => force(`status = 'REFUNDED', amount_received = 40000`),
      'payments_status_time_ck',
      'tanpa waktu',
    );
    await rejects(
      () => force(`status = 'PARTIALLY_REFUNDED', expired_at = now(), amount_received = 40000`),
      'payments_status_time_ck',
      'sebagian tanpa paid_at',
    );
    for (const s of ['PAID', 'PARTIALLY_REFUNDED', 'REFUNDED'])
      await rejects(
        () => force(`status = '${s}', paid_at = now(), expired_at = now(), amount_received = 1`),
        'payments_paid_amount_ck',
        `${s} kurang bayar dengan paid_at`,
      );
  });
});

test('AT-RFD-10/12: rekening, bukti, riwayat append-only; RLS; grant app_rw; CHECK lain', async () => {
  const f = F.A1;
  await inTx(async () => {
    const r = await refund(f);
    await rejects(() => proof(r), 'refund_proofs_guard', 'bukti sebelum disetujui');
    for (const number of ['1234', '12a45', '1 2345', '1'.repeat(35)])
      await rejects(
        () => destination(r, U.setter, { number }),
        'refund_destinations_number_ck',
        number,
      );
    const d = await destination(r);
    const at = (await db.query(`SELECT clock_timestamp() AS t`)).rows[0].t;
    await update(r.id, await approval(r, d, { approved_at: at }));
    await rejects(() => destination(r), 'refund_destinations_guard', 'rekening saat APPROVED');
    for (let i = 0; i < 10; i += 1) await proof(r);
    await rejects(() => proof(r), 'refund_proofs_limit', 'bukti ke-11');
    await update(r.id, { status: 'FAILED', failure_reason: 'ditolak bank' });
    const again = (await db.query(`SELECT clock_timestamp() AS t`)).rows[0].t;
    await update(r.id, await approval(r, d, { approved_at: new Date(again.getTime() + 1) }));
    await db.query(`SELECT pg_sleep(0.005)`);
    await proof(r);
    for (const t of ['refund_destinations', 'refund_proofs'])
      for (const sql of [`UPDATE ${t} SET created_at = now()`, `DELETE FROM ${t}`])
        await rejects(() => db.query(sql), `${t}_append_only`, sql);

    // Notifikasi refund_paid wajib refund + order; titipan REFUNDED wajib bersumber REFUND.
    const h = randomBytes(32);
    const notify = (template, refundId, orderId) =>
      db.query(
        `INSERT INTO notification_deliveries (id, tenant_id, company_id, event_id, template_key,
            recipient_type, recipient_id, recipient_hash, recipient_ref, order_id, refund_id)
         VALUES ($1, $2, $3, $4, $5, 'CUSTOMER', $6::uuid, $7,
            'customer:' || ($6::uuid)::text || ':' || encode($7, 'hex'), $8, $9)`,
        [randomUUID(), f.tenant, f.co, randomUUID(), template, f.customer, h, orderId, refundId],
      );
    const ck = 'notification_deliveries_refund_ck';
    await rejects(() => notify('refund_paid', null, r.o), ck, 'refund_paid tanpa refund');
    await rejects(() => notify('refund_paid', r.id, null), ck, 'refund_paid tanpa order');
    await rejects(() => notify('refund_requested', r.id, r.o), ck, 'template lain dengan refund');
    const other = await refund(f);
    await rejects(
      () => notify('refund_paid', r.id, other.o),
      'notification_deliveries_refund_fk',
      'refund order lain',
    );
    await notify('refund_paid', r.id, r.o);
    const entry = (src) =>
      db.query(
        `INSERT INTO shipping_pass_through_entries (id, tenant_id, company_id, order_id,
            entry_type, amount, source_type, source_id)
         VALUES ($1, $2, $3, $4, 'REFUNDED', 1, $5, $6)`,
        [randomUUID(), f.tenant, f.co, r.o, src, r.id],
      );
    await rejects(
      () => entry('PAYMENT_RECEIPT'),
      'shipping_pass_through_entries_refunded_ck',
      'sumber titipan',
    );
    await entry('REFUND');
  });

  const r = await refund(f);
  await asApp(f, async () => {
    const d = await destination(r);
    await db.query(
      `INSERT INTO refund_events (id, tenant_id, company_id, refund_id, event_type, actor_type,
          actor_id)
       VALUES ($1, $2, $3, $4, 'DESTINATION_SET', 'USER', $5)`,
      [randomUUID(), f.tenant, f.co, r.id, U.setter],
    );
    for (const sql of [
      `UPDATE refunds SET amount = 1`,
      `UPDATE refunds SET created_by_user_id = NULL`,
      `DELETE FROM refunds`,
      `UPDATE refund_destinations SET account_number = '99999'`,
      `DELETE FROM refund_events`,
    ]) {
      await db.query('SAVEPOINT g');
      await assert.rejects(db.query(sql), /permission denied/, sql);
      await db.query('ROLLBACK TO SAVEPOINT g');
    }
    assert.ok(d);
  });
  await destination(r);
  for (const other of [F.A2, F.B1]) {
    await asApp(other, async () => {
      const { rows } = await db.query(`SELECT 1 FROM refund_destinations WHERE refund_id = $1`, [
        r.id,
      ]);
      assert.equal(rows.length, 0, 'company lain tidak melihat rekening');
      await db.query('SAVEPOINT g');
      await assert.rejects(destination(r), /row-level security|refund_destinations/);
      await db.query('ROLLBACK TO SAVEPOINT g');
    });
  }
});
