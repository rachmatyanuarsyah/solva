/**
 * R1a S5a — migration 0017 (bukti transfer, receipt, event payment, refund REQUESTED).
 * Kontrak: docs/contracts/r1a/10-kontrak-pembayaran.md §2.
 *
 *   AT-PAY-M1      Migrator tanpa superuser/BYPASSRLS ditolak; run kedua idempotent; RLS FORCE
 *                  + predikat policy sama dengan 0016 di 4 tabel baru.
 *   AT-PAY-09 [K]  (lapisan DB) RLS memisahkan company/tenant; FK komposit menolak bukti,
 *                  receipt, dan refund lintas payment/company.
 *   AT-PAY-01      payment_proofs: kunci object dari id, hash, tipe, ukuran, uploader, maks. 10
 *                  per payment, satu SUBMITTED, review sekali, DELETE ditolak.
 *   AT-PAY-06 [K]  payment_receipts: satu per bukti, bukti milik payment sama, rupiah bulat,
 *                  checklist lengkap, append-only.
 *   AT-PAY-04 [K]  refunds: total ≤ amount_received (paralel juga), satu refund penutup,
 *                  satu refund kelebihan per receipt, tidak dapat diubah.
 *   AT-PAY-07 [K]  Penjaga transisi payments/orders (3.1.9.4, 10 §2.6); payments_immutable:
 *                  amount_received hanya naik, waktu transisi sekali; payment_events append-only.
 *   AT-PAY-08 [K]  SLA: satu REVIEW_SLA_BREACHED per periode; scheduled_job_companies()
 *                  hanya ID company aktif, milik solva_scheduler, tanpa EXECUTE PUBLIC.
 *   AT-PAY-M2      Grant app_rw: SELECT/INSERT tabel baru, UPDATE hanya kolom yang ditentukan.
 *
 * Database sekali pakai; data sintetis.
 *   DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/solva \
 *     node --test tests/0017_payments.test.mjs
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
const FILE = '0017_payments.sql';
const DB_MAIN = `solva_pay_${process.pid}`;
const ACTOR = randomUUID();
const PLAN = randomUUID();
const NEW_TABLES = ['payment_proofs', 'payment_receipts', 'payment_events', 'refunds'];

let admin;
let db;
let dbUrl;
/** Fixture per company. */
const F = {};
let orderSeq = 0;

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

/** Seperti rejects, tetapi untuk error tanpa nama constraint (mis. permission). */
async function rejectsCode(fn, code, label) {
  await db.query('SAVEPOINT t');
  try {
    await fn();
  } catch (e) {
    await db.query('ROLLBACK TO SAVEPOINT t');
    assert.equal(e.code, code, `${label}: ${e.message}`);
    return;
  }
  await db.query('ROLLBACK TO SAVEPOINT t');
  assert.fail(`${label}: diharapkan error ${code}`);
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

async function receive(paymentId, amount) {
  await db.query(`UPDATE payments SET amount_received = amount_received + $2 WHERE id = $1`, [
    paymentId,
    amount,
  ]);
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
    .filter((x) => /^\d{4}_.*\.sql$/.test(x) && x < '0017')
    .sort();
  for (const x of files) await db.query(migrationSql(x));
  await db.query(`INSERT INTO plans (id, code, name) VALUES ($1, $2, 'PAY')`, [
    PLAN,
    `PAY-${PLAN.slice(0, 6)}`,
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
  // Payment yang ada sebelum 0017: kolom baru mendapat default.
  F.pre = await orderWithPayment(F.A1);
});

after(async () => {
  await db?.end();
  await admin?.query(`DROP DATABASE IF EXISTS ${DB_MAIN}`);
  await admin?.end();
});

test('AT-PAY-M1: migrator wajib superuser; idempotent; default kolom; RLS FORCE', async () => {
  const role = `pay_plain_${process.pid}`;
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
    `SELECT amount_received::text, under_review_since, paid_at, partially_received
       FROM payments WHERE id = $1`,
    [F.pre.p],
  );
  assert.deepEqual(rows[0], {
    amount_received: '0.0000',
    under_review_since: null,
    paid_at: null,
    partially_received: false,
  });

  const { rows: rls } = await db.query(
    `SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class
      WHERE relname = ANY($1) AND relkind = 'r'`,
    [NEW_TABLES],
  );
  assert.equal(rls.length, NEW_TABLES.length);
  for (const r of rls) assert.ok(r.relrowsecurity && r.relforcerowsecurity, `${r.relname}: FORCE`);
  const { rows: quals } = await db.query(
    `SELECT tablename, qual, with_check FROM pg_policies
      WHERE tablename = ANY($1) OR tablename = 'payments'`,
    [NEW_TABLES],
  );
  const ref = quals.find((q) => q.tablename === 'payments');
  for (const t of NEW_TABLES) {
    const q = quals.filter((x) => x.tablename === t);
    assert.equal(q.length, 1, `${t}: satu policy`);
    assert.equal(q[0].qual, ref.qual, `${t}: USING sama dengan 0016`);
    assert.equal(q[0].with_check, ref.qual, `${t}: WITH CHECK = USING`);
  }
});

test('AT-PAY-09 [K]: RLS memisahkan company/tenant; FK komposit menolak lintas payment', async () => {
  await inTx(async () => {
    const a = await orderWithPayment(F.A1);
    const a2 = await orderWithPayment(F.A2);
    const proofA = await insertProof(F.A1, a.p);
    const proofA2 = await insertProof(F.A2, a2.p);
    await acceptProof(proofA);
    const receiptA = await insertReceipt(F.A1, a.p, proofA);
    await receive(a.p, '40000');
    await insertRefund(F.A1, a.o, a.p, '1000', 'OVERPAYMENT', receiptA);
    await db.query(
      `INSERT INTO payment_events (id, tenant_id, company_id, payment_id, event_type, actor_type)
       VALUES ($1, $2, $3, $4, 'PROOF_SUBMITTED', 'CUSTOMER')`,
      [randomUUID(), F.A1.tenant, F.A1.co, a.p],
    );
    await db.query('SAVEPOINT rls');
    await db.query('SET LOCAL ROLE app_rw');
    for (const [ctx, expect] of [
      [{ tenant: F.A1.tenant, company: F.A1.co }, 1],
      [{ tenant: F.A1.tenant, company: F.A2.co }, 0],
      [{ tenant: F.B1.tenant, company: F.B1.co }, 0],
    ]) {
      await db.query(`SELECT set_config('app.tenant_id', $1, true)`, [ctx.tenant]);
      await db.query(`SELECT set_config('app.company_id', $1, true)`, [ctx.company]);
      for (const [t, col] of [
        ['payment_proofs', 'payment_id'],
        ['payment_receipts', 'payment_id'],
        ['payment_events', 'payment_id'],
        ['refunds', 'payment_id'],
      ]) {
        const { rows } = await db.query(`SELECT count(*)::int AS n FROM ${t} WHERE ${col} = $1`, [
          a.p,
        ]);
        assert.equal(rows[0].n, expect, `${t} dari konteks ${ctx.company}`);
      }
    }
    // WITH CHECK: app_rw di company A2 tidak dapat menulis baris A1.
    await db.query(`SELECT set_config('app.company_id', $1, true)`, [F.A2.co]);
    await db.query(`SELECT set_config('app.tenant_id', $1, true)`, [F.A2.tenant]);
    await rejectsCode(
      () =>
        db.query(
          `INSERT INTO payment_events (id, tenant_id, company_id, payment_id, event_type, actor_type)
           VALUES ($1, $2, $3, $4, 'PROOF_SUBMITTED', 'CUSTOMER')`,
          [randomUUID(), F.A1.tenant, F.A1.co, a.p],
        ),
      '42501',
      'insert lintas company',
    );
    await db.query('ROLLBACK TO SAVEPOINT rls');

    // FK komposit.
    await rejects(
      () => insertProof(F.A2, a.p),
      'payment_proofs_payment_fk',
      'bukti company A2 untuk payment A1',
    );
    await acceptProof(proofA2);
    await rejects(
      () => insertReceipt(F.A1, a.p, proofA2),
      'payment_receipts_proof_fk',
      'receipt dengan bukti company lain',
    );
    const other = await orderWithPayment(F.A1);
    const proofOther = await insertProof(F.A1, other.p);
    await rejects(
      () => insertReceipt(F.A1, a.p, proofOther),
      'payment_receipts_proof_fk',
      'receipt payment A dengan bukti payment lain',
    );
    await rejects(
      () => insertReceipt(F.A1, other.p, proofOther, { bank: F.A2.bank }),
      'payment_receipts_cash_bank_fk',
      'rekening company lain',
    );
    await rejects(
      () => insertRefund(F.A1, other.o, a.p, '1', 'ORDER_CANCELLED'),
      'refunds_payment_fk',
      'refund dengan order lain',
    );
    await acceptProof(proofOther);
    const receiptOther = await insertReceipt(F.A1, other.p, proofOther);
    await receive(other.p, '40000');
    await rejects(
      () => insertRefund(F.A1, a.o, a.p, '1', 'OVERPAYMENT', receiptOther),
      'refunds_receipt_fk',
      'refund kelebihan dengan receipt payment lain',
    );
  });
});

test('AT-PAY-01: payment_proofs — kunci, hash, tipe, ukuran, batas, review sekali', async () => {
  await inTx(async () => {
    const { p } = await orderWithPayment(F.A1);
    await rejects(
      () => insertProof(F.A1, p, { key: `proofs/${F.A1.tenant}/${F.A1.co}/${p}/lain` }),
      'payment_proofs_object_key_ck',
      'kunci dari klien',
    );
    await rejects(() => insertProof(F.A1, p, { sha: 'ABC' }), 'payment_proofs_sha256_ck', 'hash');
    await rejects(
      () => insertProof(F.A1, p, { contentType: 'image/gif' }),
      'payment_proofs_content_type_ck',
      'tipe',
    );
    await rejects(
      () => insertProof(F.A1, p, { size: 5242881 }),
      'payment_proofs_size_ck',
      '> 5 MiB',
    );
    await rejects(() => insertProof(F.A1, p, { size: 0 }), 'payment_proofs_size_ck', '0 byte');
    await rejects(
      () => insertProof(F.A1, p, { by: 'USER' }),
      'payment_proofs_uploader_ck',
      'USER tanpa user',
    );
    await rejects(
      () => insertProof(F.A1, p, { userId: userA }),
      'payment_proofs_uploader_ck',
      'CUSTOMER dengan user',
    );
    await rejects(
      () => insertProof(F.A1, p, { status: 'ACCEPTED' }),
      'payment_proofs_limit',
      'bukti baru langsung ACCEPTED',
    );

    const first = await insertProof(F.A1, p);
    await rejects(() => insertProof(F.A1, p), 'payment_proofs_one_submitted_uq', 'dua SUBMITTED');
    await rejects(
      () =>
        db.query(
          `UPDATE payment_proofs SET status = 'REJECTED', reviewed_at = now() WHERE id = $1`,
          [first],
        ),
      'payment_proofs_review_ck',
      'tolak tanpa alasan',
    );
    await db.query(
      `UPDATE payment_proofs SET status = 'REJECTED', reviewed_at = now(), reject_reason = 'buram'
        WHERE id = $1`,
      [first],
    );
    await rejects(() => acceptProof(first), 'payment_proofs_immutable', 'review kedua');
    await rejects(
      () => db.query(`UPDATE payment_proofs SET sha256 = $2 WHERE id = $1`, [first, sha()]),
      'payment_proofs_immutable',
      'ubah hash',
    );
    await rejects(
      () => db.query(`DELETE FROM payment_proofs WHERE id = $1`, [first]),
      'payment_proofs_immutable',
      'DELETE',
    );
    // Override duplikat hanya untuk ACCEPTED dengan alasan ≥ 10 karakter.
    const second = await insertProof(F.A1, p);
    await rejects(
      () =>
        db.query(
          `UPDATE payment_proofs SET status = 'ACCEPTED', reviewed_by_user_id = $2,
              reviewed_at = now(), duplicate_override_reason = 'pendek' WHERE id = $1`,
          [second, userA],
        ),
      'payment_proofs_override_ck',
      'alasan override pendek',
    );
    await db.query(
      `UPDATE payment_proofs SET status = 'ACCEPTED', reviewed_by_user_id = $2, reviewed_at = now(),
          duplicate_override_reason = 'mutasi bank dicek manual' WHERE id = $1`,
      [second, userA],
    );
    // Total 10 bukti per payment.
    for (let i = 2; i < 10; i += 1) {
      const id = await insertProof(F.A1, p);
      await db.query(
        `UPDATE payment_proofs SET status = 'REJECTED', reviewed_at = now(), reject_reason = 'x x'
          WHERE id = $1`,
        [id],
      );
    }
    await rejects(() => insertProof(F.A1, p), 'payment_proofs_limit', 'bukti ke-11');
  });
});

test('AT-PAY-06 [K]: payment_receipts — satu per bukti, rupiah bulat, checklist, append-only', async () => {
  await inTx(async () => {
    const { p } = await orderWithPayment(F.A1);
    const proof = await insertProof(F.A1, p);
    await acceptProof(proof);
    await rejects(
      () => insertReceipt(F.A1, p, proof, { amount: '100.50' }),
      'payment_receipts_amount_ck',
      'sen',
    );
    await rejects(
      () => insertReceipt(F.A1, p, proof, { amount: '0' }),
      'payment_receipts_amount_ck',
      'nol',
    );
    await rejects(
      () => insertReceipt(F.A1, p, proof, { amount: '1000000001' }),
      'payment_receipts_amount_ck',
      '> 1 miliar',
    );
    await rejects(
      () =>
        insertReceipt(F.A1, p, proof, {
          checklist: '{"amount": true, "date": true, "account": false, "sender": true}',
        }),
      'payment_receipts_checklist_ck',
      'checklist belum lengkap',
    );
    await rejects(
      () => insertReceipt(F.A1, p, proof, { sender: ' ' }),
      'payment_receipts_sender_ck',
      'pengirim kosong',
    );
    const r = await insertReceipt(F.A1, p, proof);
    await rejects(
      () => insertReceipt(F.A1, p, proof),
      'payment_receipts_proof_uq',
      'receipt kedua',
    );
    await rejects(
      () => db.query(`UPDATE payment_receipts SET amount = 1 WHERE id = $1`, [r]),
      'payment_append_only',
      'UPDATE receipt',
    );
    await rejects(
      () => db.query(`DELETE FROM payment_receipts WHERE id = $1`, [r]),
      'payment_append_only',
      'DELETE receipt',
    );
  });
});

test('AT-PAY-04 [K]: refunds — total ≤ diterima, penutup tunggal, immutable', async () => {
  await inTx(async () => {
    const { o, p } = await orderWithPayment(F.A1);
    await rejects(
      () => insertRefund(F.A1, o, p, '1', 'ORDER_CANCELLED'),
      'refunds_within_received',
      'refund tanpa penerimaan',
    );
    const proof = await insertProof(F.A1, p);
    await acceptProof(proof);
    const r = await insertReceipt(F.A1, p, proof, { amount: '50000' });
    await receive(p, '50000');
    await rejects(
      () => insertRefund(F.A1, o, p, '1', 'OVERPAYMENT'),
      'refunds_source_ck',
      'kelebihan tanpa receipt',
    );
    await insertRefund(F.A1, o, p, '10000', 'OVERPAYMENT', r);
    await rejects(
      () => insertRefund(F.A1, o, p, '1', 'OVERPAYMENT', r),
      'refunds_overpayment_uq',
      'kelebihan kedua untuk receipt sama',
    );
    await rejects(
      () => insertRefund(F.A1, o, p, '40001', 'ORDER_CANCELLED'),
      'refunds_within_received',
      'melebihi sisa',
    );
    const closing = await insertRefund(F.A1, o, p, '39000', 'ORDER_CANCELLED');
    await rejects(
      () => insertRefund(F.A1, o, p, '1', 'LATE_PAYMENT_OUT_OF_WINDOW'),
      'refunds_closing_uq',
      'penutup kedua',
    );
    await rejects(
      () => db.query(`UPDATE refunds SET amount = 1 WHERE id = $1`, [closing]),
      'refunds_immutable',
      'UPDATE refund',
    );
    await rejects(
      () => db.query(`DELETE FROM refunds WHERE id = $1`, [closing]),
      'refunds_immutable',
      'DELETE refund',
    );
  });

  // Dua insert paralel tidak melewati amount_received (trigger mengunci payment).
  const { o, p } = await orderWithPayment(F.A1);
  const proof = await insertProof(F.A1, p);
  await acceptProof(proof);
  await insertReceipt(F.A1, p, proof);
  await receive(p, '40000');
  const c1 = new Client({ connectionString: dbUrl });
  const c2 = new Client({ connectionString: dbUrl });
  await c1.connect();
  await c2.connect();
  try {
    const ins = (c, reason) =>
      c.query(
        `INSERT INTO refunds (id, tenant_id, company_id, order_id, payment_id, amount, reason,
            created_actor_type)
         VALUES ($1, $2, $3, $4, $5, 30000, $6, 'SYSTEM')`,
        [randomUUID(), F.A1.tenant, F.A1.co, o, p, reason],
      );
    await c1.query('BEGIN');
    await c2.query('BEGIN');
    await ins(c1, 'ORDER_CANCELLED');
    const second = ins(c2, 'LATE_PAYMENT_UNRESERVABLE').then(
      () => null,
      (e) => e,
    );
    await c1.query('COMMIT');
    const err = await second;
    await c2.query('ROLLBACK');
    assert.ok(err, 'insert kedua wajib gagal');
    assert.ok(
      ['refunds_within_received', 'refunds_closing_uq'].includes(err.constraint),
      `paralel: ${err.message}`,
    );
    const { rows } = await db.query(
      `SELECT coalesce(sum(amount), 0)::text AS s FROM refunds WHERE payment_id = $1`,
      [p],
    );
    assert.equal(rows[0].s, '30000.0000');
  } finally {
    await c1.end();
    await c2.end();
  }
});

test('AT-PAY-07 [K]: transisi payments/orders, kolom payment, events append-only', async () => {
  await inTx(async () => {
    const { o, p } = await orderWithPayment(F.A1);
    const setPay = (status, extra = '') =>
      db.query(`UPDATE payments SET status = '${status}'${extra} WHERE id = $1`, [p]);
    await rejects(
      () => setPay('PAID', ', paid_at = now()'),
      'payments_transition',
      'PENDING → PAID',
    );
    await rejects(() => setPay('UNDER_REVIEW'), 'payments_under_review_ck', 'tanpa waktu review');
    await setPay('UNDER_REVIEW', ', under_review_since = now()');
    await rejects(
      () => setPay('CANCELLED', ', under_review_since = NULL, cancelled_at = now()'),
      'payments_transition',
      'UNDER_REVIEW → CANCELLED',
    );
    await rejects(
      () => setPay('PAID', ', under_review_since = NULL'),
      'payments_status_time_ck',
      'tanpa paid_at',
    );
    await setPay('PAID', ', under_review_since = NULL, paid_at = now()');
    await rejects(
      () => setPay('CANCELLED', ', cancelled_at = now()'),
      'payments_transition',
      'PAID → CANCELLED',
    );
    await rejects(
      () => db.query(`UPDATE payments SET paid_at = now() + interval '1 day' WHERE id = $1`, [p]),
      'payments_immutable',
      'paid_at kedua',
    );
    await receive(p, '40000');
    await rejects(
      () => db.query(`UPDATE payments SET amount_received = 1 WHERE id = $1`, [p]),
      'payments_immutable',
      'amount_received turun',
    );
    await db.query(`UPDATE payments SET partially_received = true WHERE id = $1`, [p]);
    await rejects(
      () => db.query(`UPDATE payments SET partially_received = false WHERE id = $1`, [p]),
      'payments_immutable',
      'partially_received kembali false',
    );

    // EXPIRED → PAID (late payment) sah; EXPIRED → CANCELLED ditolak.
    const late = await orderWithPayment(F.A1);
    await db.query(`UPDATE payments SET status = 'EXPIRED', expired_at = now() WHERE id = $1`, [
      late.p,
    ]);
    await rejects(
      () =>
        db.query(`UPDATE payments SET status = 'CANCELLED', cancelled_at = now() WHERE id = $1`, [
          late.p,
        ]),
      'payments_transition',
      'EXPIRED → CANCELLED',
    );
    await db.query(`UPDATE payments SET status = 'PAID', paid_at = now() WHERE id = $1`, [late.p]);

    // orders
    const setOrder = (id, status) =>
      db.query(`UPDATE orders SET status = $2, updated_at = now() WHERE id = $1`, [id, status]);
    await setOrder(o, 'CONFIRMED');
    await rejects(() => setOrder(o, 'PLACED'), 'orders_transition', 'CONFIRMED → PLACED');
    await rejects(() => setOrder(o, 'EXPIRED'), 'orders_transition', 'CONFIRMED → EXPIRED');
    await setOrder(o, 'CANCELLED');
    await rejects(() => setOrder(o, 'CONFIRMED'), 'orders_transition', 'CANCELLED → CONFIRMED');
    await setOrder(late.o, 'EXPIRED');
    await rejects(() => setOrder(late.o, 'CANCELLED'), 'orders_transition', 'EXPIRED → CANCELLED');
    await setOrder(late.o, 'CONFIRMED');

    // payment_events append-only.
    const e = randomUUID();
    await db.query(
      `INSERT INTO payment_events (id, tenant_id, company_id, payment_id, event_type, actor_type)
       VALUES ($1, $2, $3, $4, 'PAID', 'SYSTEM')`,
      [e, F.A1.tenant, F.A1.co, p],
    );
    await rejects(
      () => db.query(`UPDATE payment_events SET data = '{"x":1}' WHERE id = $1`, [e]),
      'payment_append_only',
      'UPDATE event',
    );
    await rejects(
      () =>
        db.query(
          `INSERT INTO payment_events (id, tenant_id, company_id, payment_id, event_type, actor_type)
           VALUES ($1, $2, $3, $4, 'PAID', 'USER')`,
          [randomUUID(), F.A1.tenant, F.A1.co, p],
        ),
      'payment_events_actor_ck',
      'USER tanpa id',
    );
  });
});

test('AT-PAY-08 [K]: SLA sekali per periode; scheduled_job_companies sempit', async () => {
  await inTx(async () => {
    const { p } = await orderWithPayment(F.A1);
    const start = new Date('2026-12-23T01:00:00Z');
    const sla = (at) =>
      db.query(
        `INSERT INTO payment_events (id, tenant_id, company_id, payment_id, event_type,
            review_period_start, actor_type)
         VALUES ($1, $2, $3, $4, 'REVIEW_SLA_BREACHED', $5, 'SYSTEM')`,
        [randomUUID(), F.A1.tenant, F.A1.co, p, at],
      );
    await rejects(() => sla(null), 'payment_events_sla_ck', 'SLA tanpa periode');
    await sla(start);
    await rejects(() => sla(start), 'payment_events_sla_uq', 'SLA kedua periode sama');
    await sla(new Date('2026-12-23T05:00:00Z'));
  });

  // Fungsi: pemilik, search_path, EXECUTE, hasil.
  const { rows: fn } = await db.query(
    `SELECT pg_get_userbyid(proowner) AS owner, prosecdef, proconfig,
            has_function_privilege('public', p.oid, 'EXECUTE') AS pub
       FROM pg_proc p WHERE proname = 'scheduled_job_companies'`,
  );
  assert.equal(fn.length, 1);
  assert.equal(fn[0].owner, 'solva_scheduler');
  assert.equal(fn[0].prosecdef, true);
  assert.deepEqual(fn[0].proconfig, ['search_path=pg_catalog, public, pg_temp']);
  const { rows: role } = await db.query(
    `SELECT rolcanlogin, rolbypassrls, rolsuper FROM pg_roles WHERE rolname = 'solva_scheduler'`,
  );
  assert.deepEqual(role[0], { rolcanlogin: false, rolbypassrls: false, rolsuper: false });
  const { rows: members } = await db.query(
    `SELECT count(*)::int AS n FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.roleid
      WHERE r.rolname = 'solva_scheduler'`,
  );
  assert.equal(members[0].n, 0, 'tidak ada anggota solva_scheduler');
  const { rows: privs } = await db.query(
    `SELECT has_table_privilege('solva_scheduler', 'orders', 'SELECT') AS orders,
            has_table_privilege('solva_scheduler', 'payments', 'SELECT') AS payments,
            has_column_privilege('solva_scheduler', 'companies', 'legal_name', 'SELECT') AS legal,
            has_column_privilege('solva_scheduler', 'tenants', 'name', 'SELECT') AS tname`,
  );
  assert.deepEqual(privs[0], { orders: false, payments: false, legal: false, tname: false });

  // Company CLOSED dan tenant SUSPENDED tidak dikembalikan.
  const tS = await seedTenant('s');
  const fS = await seedCompany('S1', tS);
  await db.query(`UPDATE tenants SET status = 'SUSPENDED' WHERE id = $1`, [tS]);
  const fClosed = await seedCompany('C1', F.A1.tenant);
  await db.query(`UPDATE companies SET status = 'CLOSED' WHERE id = $1`, [fClosed.co]);

  const all = await asApp({}, async () => {
    const seen = [];
    let after = [null, null];
    for (;;) {
      const { rows } = await db.query(`SELECT * FROM scheduled_job_companies($1, $2, 2)`, after);
      if (rows.length === 0) break;
      for (const r of rows) assert.deepEqual(Object.keys(r).sort(), ['company_id', 'tenant_id']);
      seen.push(...rows.map((r) => r.company_id));
      const last = rows[rows.length - 1];
      after = [last.tenant_id, last.company_id];
    }
    return seen;
  });
  for (const f of [F.A1, F.A2, F.B1]) assert.ok(all.includes(f.co), 'company aktif');
  assert.ok(!all.includes(fS.co), 'tenant SUSPENDED');
  assert.ok(!all.includes(fClosed.co), 'company CLOSED');
  assert.equal(new Set(all).size, all.length, 'kursor tanpa duplikat');

  const role2 = `pay_nogrant_${process.pid}`;
  await db.query(`CREATE ROLE ${role2} NOLOGIN`);
  try {
    await inTx(() =>
      rejectsCode(
        async () => {
          await db.query(`SET LOCAL ROLE ${role2}`);
          await db.query(`SELECT * FROM scheduled_job_companies(NULL, NULL, 10)`);
        },
        '42501',
        'role tanpa grant',
      ),
    );
  } finally {
    await db.query(`DROP ROLE ${role2}`);
  }
});

test('AT-PAY-M2: grant app_rw — tabel baru SELECT/INSERT, UPDATE per kolom', async () => {
  const { rows } = await db.query(
    `SELECT t,
            has_table_privilege('app_rw', t, 'SELECT') AS sel,
            has_table_privilege('app_rw', t, 'INSERT') AS ins,
            has_table_privilege('app_rw', t, 'UPDATE') AS upd,
            has_table_privilege('app_rw', t, 'DELETE') AS del
       FROM unnest($1::text[]) AS t`,
    [NEW_TABLES],
  );
  for (const r of rows) {
    assert.deepEqual(
      { sel: r.sel, ins: r.ins, upd: r.upd, del: r.del },
      { sel: true, ins: true, upd: false, del: false },
      r.t,
    );
  }
  const col = async (t, c) =>
    (await db.query(`SELECT has_column_privilege('app_rw', $1, $2, 'UPDATE') AS ok`, [t, c]))
      .rows[0].ok;
  for (const [t, c, ok] of [
    ['payments', 'status', true],
    ['payments', 'amount_received', true],
    ['payments', 'amount_due', false],
    ['payments', 'deadline_at', false],
    ['orders', 'status', true],
    ['orders', 'access_token_hash', true],
    ['orders', 'total_amount', false],
    ['payment_proofs', 'status', true],
    ['payment_proofs', 'sha256', false],
    ['payment_proofs', 'object_key', false],
  ]) {
    assert.equal(await col(t, c), ok, `${t}.${c}`);
  }
  for (const t of ['payments', 'orders']) {
    const { rows: d } = await db.query(
      `SELECT has_table_privilege('app_rw', $1, 'DELETE') AS del`,
      [t],
    );
    assert.equal(d[0].del, false, `${t}: DELETE`);
  }
});
