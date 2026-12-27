/**
 * R1a S10a — migration 0028 (pesanan lama, deposit, titipan).
 * Kontrak: docs/contracts/r1a/14-kontrak-saldo-awal.md §2, §4, §6. DEC-R1A-78, DEC-R1A-79.
 *
 *   (migrasi)   Migrator tanpa superuser/BYPASSRLS ditolak; run kedua idempotent.
 *   Order       Harga ketikan tepat untuk is_opening; draft terkunci tidak dapat diubah, dibuang,
 *               atau ditempatkan sebelum masuk dokumen [K].
 *   Deposit     amount_received = Σ deposit yang belum dibalik, saat INSERT dan UPDATE; PAID →
 *               CANCELLED hanya metode ini; hanya untuk order saldo awal; RLS dan grant [K].
 *   Titipan     COLLECTED dari deposit dan pembaliknya; bentuk lain ditolak.
 *
 * Database sekali pakai; data sintetis.
 *   DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/solva \
 *     node --test tests/0028_opening_deposits.test.mjs
 */
import process from 'node:process';
import console from 'node:console';
import { randomUUID } from 'node:crypto';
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
const FILE = '0028_opening_deposits.sql';
const DB = `solva_opd_${process.pid}`;
const PLAN = randomUUID();
const F = {};
let admin;
let db;
let u1;

const migrationSql = (file) =>
  readFileSync(join(MIGRATIONS, file), 'utf8')
    .split('\n')
    .filter((line) => !line.startsWith('\\'))
    .join('\n');

async function rejects(fn, constraint, label) {
  await db.query('SAVEPOINT t');
  try {
    await fn();
  } catch (e) {
    await db.query('ROLLBACK TO SAVEPOINT t');
    assert.equal(e.constraint ?? e.code, constraint, `${label}: ${e.message}`);
    return;
  }
  await db.query('ROLLBACK TO SAVEPOINT t');
  assert.fail(`${label}: diharapkan ditolak ${constraint}`);
}

async function inTx(fn) {
  await db.query('BEGIN');
  try {
    return await fn();
  } finally {
    await db.query('ROLLBACK');
  }
}

async function user() {
  const id = randomUUID();
  await db.query(
    `INSERT INTO users (id, email_normalized, display_name, status) VALUES ($1, $2, 'U', 'ACTIVE')`,
    [id, `opd-${id.slice(0, 8)}@contoh.test`],
  );
  return id;
}

async function seedCompany(key) {
  const f = { tenant: randomUUID(), co: randomUUID() };
  const slug = `opd-${key}-${f.tenant.slice(0, 6)}`;
  await db.query(
    `INSERT INTO tenants (id, slug, name, plan_id, status) VALUES ($1, $2, $2, $3, 'ACTIVE')`,
    [f.tenant, slug, PLAN],
  );
  await db.query(
    `INSERT INTO companies (id, tenant_id, legal_name, display_name, status, created_by)
     VALUES ($1, $2, 'PT', 'PT', 'ACTIVE', $3)`,
    [f.co, f.tenant, u1],
  );
  const add = async (table, cols) => {
    const id = randomUUID();
    const row = { id, tenant_id: f.tenant, company_id: f.co, created_by: u1, ...cols };
    const keys = Object.keys(row);
    await db.query(
      `INSERT INTO ${table} (${keys.join(', ')}) VALUES (${keys.map((_, i) => `$${i + 1}`)})`,
      Object.values(row),
    );
    return id;
  };
  f.uom = await add('uoms', { code: 'PCS', name: 'PCS' });
  f.product = await add('products', { name: 'Kopi', slug: `kopi-${key}` });
  f.sku = await add('skus', {
    product_id: f.product,
    sku_code: 'KOPI',
    name: 'Kopi',
    base_uom_id: f.uom,
    base_price: 1000,
    track_inventory: true,
  });
  await db.query('BEGIN');
  f.wh = await add('warehouses', { code: 'WH-A', name: 'A', warehouse_type: 'PHYSICAL' });
  f.loc = await add('warehouse_locations', {
    warehouse_id: f.wh,
    code: 'DEFAULT',
    name: 'D',
    is_default: true,
  });
  await db.query('COMMIT');
  f.supplier = await add('suppliers', { supplier_type: 'GOODS', name: 'PT Bahan' });
  f.courier = await add('suppliers', { supplier_type: 'COURIER', name: 'JNE' });
  f.bank = await add('cash_bank_accounts', { code: 'BANK-9', kind: 'BANK', name: 'Bank' });
  return f;
}

/** Baris apa pun; kolom tenant, company, dan id terisi sendiri. */
async function insert(f, table, cols) {
  const row = { id: randomUUID(), tenant_id: f.tenant, company_id: f.co, ...cols };
  const keys = Object.keys(row);
  await db.query(
    `INSERT INTO ${table} (${keys.join(', ')}) VALUES (${keys.map((_, i) => `$${i + 1}`)})`,
    Object.values(row),
  );
  return row.id;
}

let seq = 0;
async function order(f, opening = true, over = {}) {
  seq += 1;
  return insert(f, 'orders', {
    storefront_id: f.sf,
    channel_id: f.channel,
    order_number: `SO-2026-${String(seq).padStart(6, '0')}`,
    customer_account_id: f.customer,
    shipping_method_id: f.method,
    status: 'DRAFT',
    currency: 'IDR',
    subtotal_amount: 1000,
    tax_amount: 0,
    prices_include_tax: true,
    shipping_amount: 200,
    total_amount: 1200,
    snapshot: '{}',
    created_actor_type: 'STAFF',
    created_by: u1,
    is_opening: opening,
    opening_editors: opening ? [u1] : [],
    ...over,
  });
}
const line = (f, orderId, source = 'TYPED') =>
  insert(f, 'order_lines', {
    order_id: orderId,
    line_no: 1,
    sku_id: f.sku,
    product_id: f.product,
    sku_code: 'KOPI',
    product_name: 'Kopi',
    sku_name: 'Kopi',
    track_inventory: false,
    qty: 1,
    unit_price: 1000,
    price_source: source,
    line_gross_amount: 1000,
    tax_amount: 0,
    line_net_amount: 1000,
  });
const PLACE = `status = 'PLACED', placed_at = now(), payment_deadline_at = now() + interval '1 day'`;
const set = (table, id, sql) => db.query(`UPDATE ${table} SET ${sql} WHERE id = $1`, [id]);

/** Pesanan lama yang sudah ditempatkan, lewat kunci dokumen seperti posting. */
async function placed(f) {
  const id = await order(f);
  await set('orders', id, 'opening_locked = true');
  await set('orders', id, PLACE);
  return id;
}
const payment = (f, orderId, over = {}) =>
  insert(f, 'payments', {
    order_id: orderId,
    method: 'OPENING_DEPOSIT',
    status: 'PAID',
    amount_due: 1200,
    amount_received: 1200,
    unique_code_mode: 'NONE',
    deadline_at: new Date(Date.now() + 86_400_000),
    paid_at: new Date(),
    ...over,
  });
const deposit = (f, orderId, paymentId, over = {}) =>
  insert(f, 'opening_deposits', {
    opening_balance_id: f.doc,
    order_id: orderId,
    payment_id: paymentId,
    goods_amount: 1000,
    shipping_amount: 200,
    journal_entry_id: f.journal,
    created_by: u1,
    ...over,
  });
const now = (name) => db.query(`SET CONSTRAINTS ${name} IMMEDIATE`);
const later = (name) => db.query(`SET CONSTRAINTS ${name} DEFERRED`);

/** Storefront, customer, dokumen, dan jurnal; trigger dilewati, FK tetap ada barisnya. */
async function seedShop(f) {
  await db.query('BEGIN');
  await db.query('SET LOCAL session_replication_role = replica');
  f.channel = await insert(f, 'channels', { code: 'MANUAL', name: 'M', created_by: u1 });
  f.sf = await insert(f, 'storefronts', {
    channel_id: f.channel,
    name: 'M',
    kind: 'MANUAL_ORDER',
    created_by: u1,
  });
  f.method = await insert(f, 'shipping_methods', {
    storefront_id: f.sf,
    code: 'KURIR',
    name: 'Kurir',
    method_type: 'FLAT_RATE',
    flat_fee: 200,
    created_by: u1,
  });
  f.customer = await insert(f, 'customer_accounts', {
    email: `ani-${f.co.slice(0, 6)}@contoh.test`,
    email_normalized: `ani-${f.co.slice(0, 6)}@contoh.test`,
    full_name: 'Ani',
    phone: '+62812345678',
  });
  f.doc = await insert(f, 'opening_balances', { cut_over_date: '2026-11-30', created_by: u1 });
  const journal = async (n) => {
    const id = randomUUID();
    await db.query(
      `INSERT INTO journal_entries (id, tenant_id, company_id, journal_number, entry_type, status,
          effective_period_id, document_date, posted_at, description, source_type, source_id,
          source_version, posting_purpose, policy_version_id, request_hash, correlation_id,
          created_by, accounting_date)
       VALUES ($1, $2, $3, $4, 'SYSTEM', 'POSTED', $1, current_date, now(), 'uji', 'UJI', $1, 1,
          'P-16', $1, repeat('0', 64), $1, $5, current_date)`,
      [id, f.tenant, f.co, `JU-2026-00000${n}`, u1],
    );
    return id;
  };
  f.journal = await journal(1);
  f.reversal = await journal(2);
  await db.query('COMMIT');
}

before(async () => {
  admin = new Client({ connectionString: url });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${DB}`);
  const target = new URL(url);
  target.pathname = `/${DB}`;
  db = new Client({ connectionString: target.toString() });
  await db.connect();
  const files = readdirSync(MIGRATIONS)
    .filter((x) => /^\d{4}_.*\.sql$/.test(x) && x <= FILE)
    .sort();
  for (const x of files) await db.query(migrationSql(x));
  await db.query(`INSERT INTO plans (id, code, name) VALUES ($1, $2, 'OPD')`, [
    PLAN,
    `OPD-${PLAN.slice(0, 6)}`,
  ]);
  u1 = await user();
  F.a = await seedCompany('a');
  F.b = await seedCompany('b');
  await seedShop(F.a);
  await seedShop(F.b);
});

after(async () => {
  await db?.end();
  await admin?.query(`DROP DATABASE IF EXISTS ${DB}`);
  await admin?.end();
});

test('0028: migrator wajib superuser; idempotent', async () => {
  await db.query(migrationSql(FILE));
  await db.query('BEGIN');
  await db.query('SET LOCAL ROLE app_rw');
  await assert.rejects(
    db.query(migrationSql(FILE).replace(/^BEGIN;$/m, '')),
    /wajib superuser atau BYPASSRLS/,
  );
  await db.query('ROLLBACK');
});

test('order saldo awal: harga ketikan, tanda tetap, dan kunci dokumen [K]', async () => {
  await inTx(async () => {
    const f = F.a;
    await rejects(
      () => order(f, true, { opening_editors: [] }),
      'orders_opening_ck',
      'tanpa pengetik',
    );
    await rejects(
      () => order(f, false, { opening_locked: true }),
      'orders_opening_ck',
      'order biasa terkunci',
    );
    const normal = await order(f, false);
    await rejects(() => line(f, normal), 'order_lines_price_source_guard', 'TYPED di order biasa');
    const id = await order(f);
    await rejects(
      () => line(f, id, 'SKU_BASE'),
      'order_lines_price_source_guard',
      'harga katalog di order saldo awal',
    );
    await line(f, id);
    const guard = 'orders_immutable';
    await rejects(() => set('orders', id, 'is_opening = false'), guard, 'tanda berubah');
    await rejects(() => set('orders', id, PLACE), guard, 'ditempatkan tanpa dokumen');
    await set('orders', id, 'total_amount = 1200, shipping_amount = 200');
    await set('orders', id, 'opening_locked = true');
    for (const [sql, label] of [
      ['total_amount = 1300, subtotal_amount = 1100', 'nilai'],
      [`snapshot = '{"a":1}'`, 'isi'],
      [`opening_editors = array_append(opening_editors, id)`, 'pengetik'],
      [`status = 'CANCELLED'`, 'dibuang'],
    ])
      await rejects(() => set('orders', id, sql), guard, `terkunci: ${label}`);
    const lineGuard = 'order_lines_opening_locked';
    await rejects(
      () => db.query(`DELETE FROM order_lines WHERE order_id = $1`, [id]),
      lineGuard,
      'baris dihapus',
    );
    await rejects(
      () => db.query(`UPDATE order_lines SET qty = 2 WHERE order_id = $1`, [id]),
      lineGuard,
      'baris diubah',
    );
    const empty = await order(f, true, { opening_locked: true });
    await rejects(() => line(f, empty), lineGuard, 'baris ditambah');
    await set('orders', id, 'opening_locked = false');
    await set('orders', id, 'opening_locked = true');
    await set('orders', id, PLACE);
  });
});

test('deposit: amount_received = Σ deposit pada INSERT dan UPDATE; pembatalan [K]', async () => {
  await inTx(async () => {
    const f = F.a;
    const check = 'opening_deposit_matches';
    const o = await placed(f);
    await rejects(
      () => payment(f, o, { method: 'MANUAL_TRANSFER' }),
      'payments_order_not_draft',
      'transfer untuk order saldo awal',
    );
    const normal = await order(f, false);
    await set('orders', normal, PLACE);
    await rejects(
      () => payment(f, normal),
      'payments_order_not_draft',
      'deposit untuk order biasa',
    );
    await rejects(
      async () => {
        await payment(f, o);
        await now(check);
      },
      check,
      'PAID tanpa deposit',
    );
    const p = await payment(f, o);
    await rejects(
      async () => {
        await deposit(f, o, p, { goods_amount: 999 });
        await now(check);
      },
      check,
      'deposit kurang',
    );
    const d = await deposit(f, o, p);
    await now(check);
    await later(check);
    await rejects(
      () => set('opening_deposits', d, 'goods_amount = 1'),
      'opening_deposits_guard',
      'nilai deposit berubah',
    );
    const cancel = `status = 'CANCELLED', amount_received = 0, cancelled_at = now()`;
    await rejects(() => set('payments', p, cancel), 'payments_immutable', 'deposit belum dibalik');
    const undo = `reversed_at = now(), reversal_journal_id = '${f.reversal}'`;
    await rejects(
      async () => {
        await set('opening_deposits', d, undo);
        await now(check);
      },
      check,
      'dibalik tanpa membatalkan payment',
    );
    await set('opening_deposits', d, undo);
    await set('payments', p, cancel);
    await now(check);
    await rejects(
      () => set('opening_deposits', d, 'reversed_at = NULL, reversal_journal_id = NULL'),
      'opening_deposits_guard',
      'batal dibalik',
    );
    // Payment biasa yang PAID tidak pernah menjadi CANCELLED.
    const { rows } = await db.query(
      `SELECT pg_get_functiondef('payments_transition'::regproc) LIKE '%OPENING_DEPOSIT%' AS ok`,
    );
    assert.equal(rows[0].ok, true);
    const m = await payment(f, normal, {
      method: 'MANUAL_TRANSFER',
      status: 'PENDING',
      amount_received: 0,
      paid_at: null,
    });
    await rejects(
      () => deposit(f, normal, m),
      'opening_deposits_guard',
      'deposit di payment transfer',
    );
    await db.query('SET LOCAL session_replication_role = replica');
    await set('payments', m, `status = 'PAID', amount_received = 1200, paid_at = now()`);
    await db.query('SET LOCAL session_replication_role = DEFAULT');
    await rejects(
      () => set('payments', m, `status = 'CANCELLED', cancelled_at = now()`),
      'payments_transition',
      'PAID → CANCELLED transfer biasa',
    );
  });
});

test('titipan: COLLECTED dari deposit, pembaliknya, dan saldo tidak negatif [K]', async () => {
  await inTx(async () => {
    const f = F.a;
    const o = await placed(f);
    const source = randomUUID();
    const entry = (over) =>
      insert(f, 'shipping_pass_through_entries', {
        order_id: o,
        entry_type: 'COLLECTED',
        amount: 200,
        source_type: 'OPENING_DEPOSIT',
        source_id: source,
        ...over,
      });
    const ck = (name) => `shipping_pass_through_entries_${name}_ck`;
    await rejects(() => entry({ source_type: 'REFUND' }), ck('collected'), 'sumber lain');
    const c = await entry({});
    const back = { entry_type: 'COLLECTION_REVERSED' };
    await rejects(() => entry(back), ck('reversal'), 'pembalik tanpa asal');
    await rejects(
      () => entry({ ...back, reversal_of_id: c, amount: 100 }),
      'shipping_pass_through_entries_reversal_fk',
      'pembalik sebagian',
    );
    await rejects(
      () => entry({ ...back, reversal_of_id: c, source_type: 'PAYMENT_RECEIPT' }),
      ck('shape'),
      'membalik receipt',
    );
    await rejects(
      async () => {
        await entry({ entry_type: 'REFUNDED', source_type: 'REFUND' });
        await entry({ ...back, reversal_of_id: c });
        await now('shipping_pass_through_balance');
      },
      'shipping_pass_through_balance',
      'sudah dipakai lalu dibalik',
    );
    await entry({ ...back, reversal_of_id: c });
    await now('shipping_pass_through_balance');
  });
});

test('deposit: RLS, FK company, dan grant', async () => {
  await inTx(async () => {
    const o = await placed(F.a);
    const p = await payment(F.a, o);
    await deposit(F.a, o, p);
    await rejects(() => deposit(F.b, o, p), 'opening_deposits_guard', 'payment company lain');
    await db.query('SET LOCAL ROLE app_rw');
    const count = async (f) => {
      await db.query(`SELECT set_config('app.tenant_id', $1, true)`, [f.tenant]);
      await db.query(`SELECT set_config('app.company_id', $1, true)`, [f.co]);
      return (await db.query(`SELECT count(*)::int AS n FROM opening_deposits`)).rows[0].n;
    };
    assert.deepEqual([await count(F.a), await count(F.b)], [1, 0]);
    await rejects(() => db.query(`DELETE FROM opening_deposits`), '42501', 'DELETE');
    await rejects(
      () => db.query(`UPDATE opening_deposits SET goods_amount = 1`),
      '42501',
      'UPDATE nilai',
    );
    await rejects(() => db.query(`UPDATE orders SET is_opening = true`), '42501', 'tanda order');
  });
});
