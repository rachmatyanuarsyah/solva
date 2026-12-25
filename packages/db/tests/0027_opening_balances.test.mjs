/**
 * R1a S10a — migration 0027 (dokumen saldo awal).
 * Kontrak: docs/contracts/r1a/14-kontrak-saldo-awal.md §2, §3. DEC-R1A-81, DEF-R1A-116.
 *
 *   (migrasi)      Migrator tanpa superuser/BYPASSRLS ditolak; run kedua idempotent.
 *   AT-OPB-01 [K]  Transisi §3.1 saja; baris terkunci setelah DRAFT; satu dokumen terbuka dan satu
 *                  POSTED per company; bentuk per jenis baris; FK lintas company; RLS dan grant.
 *
 * Database sekali pakai; data sintetis.
 *   DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/solva \
 *     node --test tests/0027_opening_balances.test.mjs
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
const FILE = '0027_opening_balances.sql';
const DB = `solva_opb_${process.pid}`;
const PLAN = randomUUID();
const F = {};
let admin;
let db;
let u1;
let u2;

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

async function asApp(f, fn) {
  return inTx(async () => {
    await db.query('SET LOCAL ROLE app_rw');
    await db.query(`SELECT set_config('app.tenant_id', $1, true)`, [f.tenant]);
    await db.query(`SELECT set_config('app.company_id', $1, true)`, [f.co]);
    return fn();
  });
}

async function user() {
  const id = randomUUID();
  await db.query(
    `INSERT INTO users (id, email_normalized, display_name, status) VALUES ($1, $2, 'U', 'ACTIVE')`,
    [id, `opb-${id.slice(0, 8)}@contoh.test`],
  );
  return id;
}

async function seedCompany(key) {
  const f = { tenant: randomUUID(), co: randomUUID() };
  const slug = `opb-${key}-${f.tenant.slice(0, 6)}`;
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

async function doc(f, over = {}) {
  const id = randomUUID();
  const row = {
    id,
    tenant_id: f.tenant,
    company_id: f.co,
    cut_over_date: '2026-11-30',
    created_by: u1,
    ...over,
  };
  const keys = Object.keys(row);
  await db.query(
    `INSERT INTO opening_balances (${keys.join(', ')}) VALUES (${keys.map((_, i) => `$${i + 1}`)})`,
    Object.values(row),
  );
  return id;
}

let seq = 1;
async function line(f, document, over) {
  seq += 1;
  const row = {
    id: randomUUID(),
    tenant_id: f.tenant,
    company_id: f.co,
    opening_balance_id: document,
    source_row: seq,
    imported_by: u1,
    amount: 1000,
    side: 'CR',
    ...over,
  };
  const keys = Object.keys(row);
  await db.query(
    `INSERT INTO opening_balance_lines (${keys.join(', ')})
     VALUES (${keys.map((_, i) => `$${i + 1}`)})`,
    Object.values(row),
  );
}

const stock = (f, over = {}) => ({
  line_type: 'STOCK',
  warehouse_id: f.wh,
  location_id: f.loc,
  sku_id: f.sku,
  qty: 3,
  unit_cost: '333.33333333',
  amount: '1000.0000',
  side: 'DR',
  ...over,
});
const payable = (f, over = {}) => ({
  line_type: 'AP_OPEN',
  supplier_id: f.supplier,
  supplier_type: 'GOODS',
  external_ref: 'INV-1',
  document_date: '2026-11-01',
  due_date: '2026-12-01',
  ...over,
});
const cash = (f, over = {}) => ({
  line_type: 'CASH_BANK',
  cash_bank_account_id: f.bank,
  side: 'DR',
  ...over,
});

const set = (id, sql) => db.query(`UPDATE opening_balances SET ${sql} WHERE id = $1`, [id]);
const validated = (by) => `status = 'VALIDATED', validated_by = '${by}', validated_at = now()`;
const approved = (by, self = false) =>
  `status = 'APPROVED', approved_by = '${by}', approved_at = now(), self_approved = ${self}`;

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
  await db.query(`INSERT INTO plans (id, code, name) VALUES ($1, $2, 'OPB')`, [
    PLAN,
    `OPB-${PLAN.slice(0, 6)}`,
  ]);
  u1 = await user();
  u2 = await user();
  F.a = await seedCompany('a');
  F.b = await seedCompany('b');
});

after(async () => {
  await db?.end();
  await admin?.query(`DROP DATABASE IF EXISTS ${DB}`);
  await admin?.end();
});

test('0027: migrator wajib superuser; idempotent', async () => {
  await db.query(migrationSql(FILE));
  await db.query('BEGIN');
  await db.query('SET LOCAL ROLE app_rw');
  await assert.rejects(
    db.query(migrationSql(FILE).replace(/^BEGIN;$/m, '')),
    /wajib superuser atau BYPASSRLS/,
  );
  await db.query('ROLLBACK');
});

test('AT-OPB-01: hanya transisi §3.1, dengan kolomnya', async () => {
  await inTx(async () => {
    const id = await doc(F.a);
    const guard = 'opening_balances_guard';
    await rejects(() => set(id, approved(u2)), guard, 'DRAFT → APPROVED');
    await rejects(() => set(id, `status = 'POSTED'`), guard, 'DRAFT → POSTED');
    await rejects(() => set(id, `created_by = '${u2}'`), guard, 'pembuat berubah');
    await rejects(
      () => db.query(`DELETE FROM opening_balances WHERE id = $1`, [id]),
      guard,
      'DELETE',
    );
    await set(id, `cut_over_date = '2026-11-29'`);
    await set(id, validated(u1));
    await rejects(() => set(id, `cut_over_date = '2026-11-28'`), guard, 'tanggal setelah DRAFT');
    await rejects(
      () => set(id, approved(u1)),
      'opening_balances_approved_ck',
      'pembuat menyetujui tanpa tanda',
    );
    await db.query('SAVEPOINT e');
    await set(id, `status = 'DRAFT', validated_by = NULL, validated_at = NULL`);
    await set(id, `last_editors = jsonb_build_object('STOCK', '${u2}')`);
    await set(id, validated(u1));
    await rejects(
      () => set(id, approved(u2)),
      'opening_balances_approved_ck',
      'pengubah baris menyetujui',
    );
    await db.query('ROLLBACK TO SAVEPOINT e');
    await set(id, approved(u2));
    await rejects(
      () => set(id, `status = 'POSTED', posted_by = '${u2}', posted_at = now()`),
      'opening_balances_posted_ck',
      'POSTED tanpa jurnal',
    );
    await set(
      id,
      `status = 'DRAFT', validated_by = NULL, validated_at = NULL, approved_by = NULL, approved_at = NULL`,
    );
    await set(id, validated(u1));
    await set(id, approved(u1, true));
    await rejects(
      () => set(id, `status = 'CANCELLED', cancelled_by = '${u1}', cancelled_at = now()`),
      'opening_balances_cancelled_ck',
      'batal tanpa alasan',
    );
    await set(
      id,
      `status = 'CANCELLED', cancelled_by = '${u1}', cancelled_at = now(), cancel_reason = 'salah'`,
    );
    await rejects(() => set(id, `status = 'DRAFT'`), guard, 'CANCELLED terminal');
    await rejects(() => doc(F.a, { status: 'VALIDATED' }), guard, 'INSERT bukan DRAFT');
  });
});

test('AT-OPB-01: satu dokumen terbuka per company; baris terkunci setelah DRAFT', async () => {
  await inTx(async () => {
    const id = await doc(F.a);
    await rejects(() => doc(F.a), 'opening_balances_open_uq', 'dokumen terbuka kedua');
    await doc(F.b);
    await line(F.a, id, stock(F.a));
    const guard = 'opening_balance_lines_guard';
    await rejects(
      () =>
        db.query(`UPDATE opening_balance_lines SET amount = 1 WHERE opening_balance_id = $1`, [id]),
      guard,
      'UPDATE baris',
    );
    await set(id, validated(u1));
    await rejects(() => line(F.a, id, payable(F.a)), guard, 'tambah baris setelah DRAFT');
    await rejects(
      () => db.query(`DELETE FROM opening_balance_lines WHERE opening_balance_id = $1`, [id]),
      guard,
      'hapus baris setelah DRAFT',
    );
  });
});

test('AT-OPB-01: bentuk per jenis baris, ganda, dan company lain ditolak', async () => {
  await inTx(async () => {
    const f = F.a;
    const id = await doc(f);
    const shape = 'opening_balance_lines_shape_ck';
    for (const [label, over] of [
      ['stok tanpa SKU', stock(f, { sku_id: null })],
      ['stok sisi kredit', stock(f, { side: 'CR' })],
      ['nilai stok bukan qty × harga', stock(f, { amount: 999 })],
      ['stok qty 0', stock(f, { qty: 0, amount: 0 })],
      ['utang tanpa jatuh tempo', payable(f, { due_date: null })],
      ['utang jatuh tempo sebelum tagihan', payable(f, { due_date: '2026-10-01' })],
      ['utang membawa akun kas', payable(f, { cash_bank_account_id: f.bank })],
      [
        'GRNI kurir',
        {
          line_type: 'GRNI_OPEN',
          supplier_id: f.courier,
          supplier_type: 'COURIER',
          external_ref: 'SJ-1',
        },
      ],
      ['kas tanpa akun', cash(f, { cash_bank_account_id: null })],
      ['jenis tidak dikenal', { line_type: 'LAIN' }],
    ])
      await rejects(() => line(f, id, over), shape, label);
    await rejects(
      () => line(f, id, payable(f, { amount: 0 })),
      'opening_balance_lines_amount_ck',
      'nilai 0',
    );
    await line(f, id, stock(f));
    await line(f, id, payable(f));
    await line(f, id, cash(f));
    await rejects(() => line(f, id, stock(f)), 'opening_balance_lines_stock_uq', 'stok ganda');
    await rejects(
      () => line(f, id, payable(f, { external_ref: 'inv-1' })),
      'opening_balance_lines_supplier_uq',
      'nomor tagihan ganda beda huruf',
    );
    await rejects(() => line(f, id, cash(f)), 'opening_balance_lines_single_uq', 'kas ganda');
    await rejects(
      () => line(f, id, cash(f, { cash_bank_account_id: F.b.bank })),
      'opening_balance_lines_cash_bank_fk',
      'kas company lain',
    );
    await rejects(
      () => line(f, id, payable(f, { external_ref: 'X', supplier_type: 'COURIER' })),
      'opening_balance_lines_supplier_fk',
      'tipe supplier tidak cocok',
    );
  });
});

test('AT-OPB-01: GRNI saldo awal hanya dapat dibalik sekali', async () => {
  await inTx(async () => {
    const id = await doc(F.a);
    const item = randomUUID();
    await db.query(
      `INSERT INTO opening_grni_items (id, tenant_id, company_id, opening_balance_id, supplier_id,
          reference, document_date, value, created_by)
       VALUES ($1, $2, $3, $4, $5, 'SJ-1', '2026-11-30', 5000, $6)`,
      [item, F.a.tenant, F.a.co, id, F.a.supplier, u1],
    );
    const upd = (sql) => db.query(`UPDATE opening_grni_items SET ${sql} WHERE id = $1`, [item]);
    await rejects(() => upd('value = 1'), 'opening_grni_items_guard', 'ubah nilai');
    await upd('reversed_at = now()');
    await rejects(() => upd('reversed_at = NULL'), 'opening_grni_items_guard', 'batal balik');
  });
});

test('AT-OPB-01: RLS FORCE, company lain tidak terlihat, grant minimal', async () => {
  const tables = ['opening_balances', 'opening_balance_lines', 'opening_grni_items'];
  const { rows } = await db.query(
    `SELECT relname FROM pg_class WHERE relname = ANY($1) AND relrowsecurity AND relforcerowsecurity`,
    [tables],
  );
  assert.equal(rows.length, 3);
  await asApp(F.a, async () => {
    const id = await doc(F.a);
    await line(F.a, id, stock(F.a));
    await rejects(() => doc(F.b), '42501', 'INSERT company lain');
    await rejects(
      () => db.query(`UPDATE opening_balances SET created_by = $1`, [u2]),
      '42501',
      'kolom tanpa grant',
    );
    await rejects(() => db.query(`DELETE FROM opening_balances`), '42501', 'DELETE dokumen');
    await rejects(
      () => db.query(`UPDATE opening_balance_lines SET amount = 1`),
      '42501',
      'UPDATE baris',
    );
    await db.query(`SELECT set_config('app.tenant_id', $1, true)`, [F.b.tenant]);
    await db.query(`SELECT set_config('app.company_id', $1, true)`, [F.b.co]);
    for (const t of tables)
      assert.equal((await db.query(`SELECT 1 FROM ${t}`)).rowCount, 0, `${t} company lain`);
  });
});
