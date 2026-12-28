/**
 * R1a S10b — migration 0029 (rekonsiliasi, catatan rebuild, refunds.deposit_amount).
 * Kontrak: docs/contracts/r1a/15-kontrak-rekonsiliasi.md §2. AT-REC-01, DEC-R1A-96–106.
 *
 *   (migrasi)  Migrator tanpa superuser/BYPASSRLS ditolak; run kedua idempotent; refund lama
 *              mendapat deposit_amount dari jurnal P-04-nya.
 *   AT-REC-01  Hasil akhir tidak dapat diubah; PASSED dengan selisih ditolak; exception dan rebuild
 *              hanya dapat ditambah; RLS, grant, dan FK lintas company [K].
 *
 * Database sekali pakai; data sintetis.
 *   DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/solva \
 *     node --test tests/0029_reconciliation.test.mjs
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
const FILE = '0029_reconciliation.sql';
const DB = `solva_rec_${process.pid}`;
const PLAN = randomUUID();
const F = {};
const BEFORE = '0028_opening_deposits.sql';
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
    [id, `rec-${id.slice(0, 8)}@contoh.test`],
  );
  return id;
}

async function seedCompany(key) {
  const f = { tenant: randomUUID(), co: randomUUID() };
  const slug = `rec-${key}-${f.tenant.slice(0, 6)}`;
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

const PURPOSES = [
  ['CUSTOMER_DEPOSIT', 700, 0],
  ['SHIPPING_PASS_THROUGH', 200, 0],
  ['REFUND_PAYABLE', 0, 900],
];
/** Refund seperti ditulis server sebelum 0029; trigger dan FK dilewati. */
async function oldRefund(f, status, lines) {
  const journal = lines === null ? null : randomUUID();
  await db.query('BEGIN');
  await db.query('SET LOCAL session_replication_role = replica');
  for (const [i, [purpose, debit, credit]] of (lines ?? []).entries())
    await insert(f, 'journal_lines', {
      journal_entry_id: journal,
      line_no: i + 1,
      account_id: randomUUID(),
      debit,
      credit,
      posting_purpose_line: purpose,
      created_by: u1,
    });
  const approved =
    journal === null
      ? {}
      : {
          shipping_amount: 200,
          destination_id: randomUUID(),
          approved_by: u1,
          approved_at: new Date(),
          approval_journal_id: journal,
        };
  const paid =
    status === 'PAID'
      ? {
          cash_bank_account_id: f.bank,
          transferred_on: '2026-12-01',
          proof_id: randomUUID(),
          paid_by: u1,
          paid_at: new Date(),
          payment_journal_id: randomUUID(),
        }
      : {};
  const id = await insert(f, 'refunds', {
    order_id: randomUUID(),
    payment_id: randomUUID(),
    amount: 900,
    reason: 'LINE_CANCELLED',
    status,
    created_actor_type: 'SYSTEM',
    ...approved,
    ...paid,
  });
  await db.query('COMMIT');
  return id;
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
    .filter((x) => /^\d{4}_.*\.sql$/.test(x) && x <= BEFORE)
    .sort();
  for (const x of files) await db.query(migrationSql(x));
  await db.query(`INSERT INTO plans (id, code, name) VALUES ($1, $2, 'REC')`, [
    PLAN,
    `REC-${PLAN.slice(0, 6)}`,
  ]);
  u1 = await user();
  F.a = await seedCompany('a');
  F.b = await seedCompany('b');
  F.requested = await oldRefund(F.a, 'REQUESTED', null);
  F.approved = await oldRefund(F.a, 'APPROVED', PURPOSES);
  F.paid = await oldRefund(F.b, 'PAID', PURPOSES);
  F.late = await oldRefund(F.b, 'PAID', [
    ['CUSTOMER_REFUND_CLEARING', 900, 0],
    ['REFUND_PAYABLE', 0, 900],
  ]);
  await db.query(migrationSql(FILE));
});

after(async () => {
  await db?.end();
  await admin?.query(`DROP DATABASE IF EXISTS ${DB}`);
  await admin?.end();
});

const run = (f, over = {}) =>
  insert(f, 'inventory_reconciliation_runs', { trigger: 'MANUAL', requested_by: u1, ...over });
const set = (id, sql) =>
  db.query(`UPDATE inventory_reconciliation_runs SET ${sql} WHERE id = $1`, [id]);
const CLAIM = `attempts = 1, claimed_until = now() + interval '15 minutes'`;
const PASS = `status = 'PASSED', finished_at = now(), checked_pools = 1, exception_count = 0, exceptions_by_check = '{}'`;
const RUNS = 'inventory_reconciliation_runs';

test('0029: migrator wajib superuser; idempotent; deposit refund lama dari jurnal', async () => {
  const read = async () =>
    (await db.query(`SELECT id, deposit_amount::float8 AS n FROM refunds`)).rows;
  const want = new Map([
    [F.requested, null],
    [F.approved, 700],
    [F.paid, 700],
    [F.late, 0],
  ]);
  assert.deepEqual(new Map((await read()).map((r) => [r.id, r.n])), want);
  await db.query(migrationSql(FILE));
  assert.deepEqual(new Map((await read()).map((r) => [r.id, r.n])), want);
  const { rows } = await db.query(
    `SELECT tgenabled FROM pg_trigger WHERE tgrelid = 'refunds'::regclass AND tgname = 'refunds_guard'`,
  );
  assert.equal(rows[0].tgenabled, 'O', 'penjaga refund menyala lagi');
  await db.query('BEGIN');
  await db.query('SET LOCAL ROLE app_rw');
  await assert.rejects(
    db.query(migrationSql(FILE).replace(/^BEGIN;$/m, '')),
    /wajib superuser atau BYPASSRLS/,
  );
  await db.query('ROLLBACK');
});

test('refunds: deposit_amount ditulis sekali bersama persetujuan [K]', async () => {
  await inTx(async () => {
    const approve = (extra) =>
      db.query(
        `UPDATE refunds SET status = 'APPROVED', shipping_amount = 200, destination_id = $2,
                approved_by = $3, approved_at = now(), approval_journal_id = $2 ${extra}
          WHERE id = $1`,
        [F.requested, randomUUID(), u1],
      );
    // Rujukan jurnal dan rekening palsu: hanya CHECK dan trigger yang diuji.
    await db.query('ALTER TABLE refunds DROP CONSTRAINT refunds_destination_fk');
    await db.query('ALTER TABLE refunds DROP CONSTRAINT refunds_approval_journal_fk');
    await rejects(() => approve(''), 'refunds_deposit_amount_ck', 'tanpa porsi deposit');
    await approve(', deposit_amount = 700');
    await rejects(
      () => db.query(`UPDATE refunds SET deposit_amount = 1 WHERE id = $1`, [F.requested]),
      'refunds_guard',
      'diubah sesudah disetujui',
    );
  });
});

test('AT-REC-01 [K]: siklus run dan hasil akhir yang tidak dapat diubah', async () => {
  await inTx(async () => {
    const f = F.a;
    const guard = 'inventory_reconciliation_runs_guard';
    const result = 'inventory_reconciliation_runs_result_ck';
    const trigger = 'inventory_reconciliation_runs_trigger_ck';
    await rejects(() => run(f, { trigger: 'LAIN' }), trigger, 'pemicu');
    await rejects(() => run(f, { requested_by: null }), trigger, 'manual tanpa peminta');
    await rejects(() => run(f, { scheduled_for: new Date() }), trigger, 'manual berjadwal');
    await rejects(
      () => run(f, { trigger: 'SCHEDULED', requested_by: null }),
      trigger,
      'jadwal tanpa waktu',
    );
    await rejects(
      () => run(f, { attempts: 1, claimed_until: new Date() }),
      guard,
      'lahir sudah diklaim',
    );
    const at = new Date('2026-12-01T18:00:00Z');
    const scheduled = { trigger: 'SCHEDULED', requested_by: null, scheduled_for: at };
    await run(f, scheduled);
    await run(F.b, scheduled);
    await rejects(
      () => run(f, scheduled),
      'inventory_reconciliation_runs_schedule_uq',
      'jadwal ganda',
    );

    const id = await run(f);
    await set(id, CLAIM);
    await rejects(() => set(id, 'attempts = 0, claimed_until = NULL'), guard, 'percobaan mundur');
    await rejects(() => set(id, 'started_at = now()'), guard, 'waktu permintaan');
    await rejects(() => set(id, `trigger = 'REBUILD'`), guard, 'pemicu diubah');
    await rejects(
      () => set(id, PASS.replace('exception_count = 0', 'exception_count = 1')),
      result,
      'PASSED dengan selisih',
    );
    const failed = PASS.replace('PASSED', 'FAILED');
    await rejects(() => set(id, failed), result, 'FAILED tanpa selisih');
    await rejects(
      () => set(id, `${failed}, error_code = 'INTERNAL'`),
      result,
      'INTERNAL dengan hasil',
    );
    await rejects(() => set(id, 'exception_count = 1'), result, 'RUNNING dengan hasil');
    await set(id, PASS);
    for (const [sql, label] of [
      [`status = 'RUNNING', finished_at = NULL`, 'dibuka lagi'],
      ['checked_pools = 2', 'hasil diubah'],
    ])
      await rejects(() => set(id, sql), guard, label);
    await rejects(() => db.query(`DELETE FROM ${RUNS} WHERE id = $1`, [id]), guard, 'dihapus');

    const broken = await run(f);
    await set(broken, CLAIM);
    await set(broken, `status = 'FAILED', finished_at = now(), error_code = 'INTERNAL'`);
  });
});

test('AT-REC-01 [K]: selisih dan catatan rebuild hanya dapat ditambah; FK lintas company', async () => {
  await inTx(async () => {
    const f = F.a;
    const id = await run(f);
    const TABLE = 'inventory_reconciliation_exceptions';
    let position = 0;
    const exception = (over = {}, on = f) => {
      position += 1;
      return insert(on, TABLE, {
        run_id: id,
        position,
        check_code: 'R-01',
        warehouse_id: f.wh,
        sku_id: f.sku,
        expected: 1,
        actual: 2,
        ...over,
      });
    };
    const e = await exception();
    const none = { warehouse_id: null, sku_id: null };
    await exception({ check_code: 'R-11', ...none, detail: { purpose: 'GRNI' } });
    const poolCk = `${TABLE}_pool_ck`;
    await rejects(() => exception(none), poolCk, 'R-01 tanpa pool');
    await rejects(() => exception({ check_code: 'R-11', ...none }), poolCk, 'R-11 tanpa purpose');
    await rejects(() => exception({ check_code: 'R-10' }), `${TABLE}_code_ck`, 'kode lain');
    await rejects(() => exception({}, F.b), `${TABLE}_run_fk`, 'run company lain');
    await rejects(
      () => exception({ warehouse_id: F.b.wh }),
      `${TABLE}_warehouse_fk`,
      'gudang company lain',
    );
    await rejects(() => exception({ sku_id: F.b.sku }), `${TABLE}_sku_fk`, 'SKU company lain');
    const denied = async (sql, params, label) => {
      await db.query('SAVEPOINT d');
      await assert.rejects(db.query(sql, params), undefined, label);
      await db.query('ROLLBACK TO SAVEPOINT d');
    };
    await denied(`UPDATE ${TABLE} SET actual = 3 WHERE id = $1`, [e], 'selisih diubah');
    await denied(`DELETE FROM ${TABLE} WHERE id = $1`, [e], 'selisih dihapus');

    for (const x of [f, F.b])
      await insert(x, 'inventory_balances', { warehouse_id: x.wh, sku_id: x.sku });
    const rebuild = (over = {}) =>
      insert(f, 'inventory_projection_rebuilds', {
        warehouse_id: f.wh,
        sku_id: f.sku,
        before: {},
        after: {},
        reason: 'uji',
        created_by: u1,
        ...over,
      });
    const r = await rebuild();
    await rejects(
      () => rebuild({ reason: ' x ' }),
      'inventory_projection_rebuilds_reason_ck',
      'alasan',
    );
    await rejects(
      () => rebuild({ warehouse_id: F.b.wh, sku_id: F.b.sku }),
      'inventory_projection_rebuilds_pool_fk',
      'pool company lain',
    );
    const R = 'inventory_projection_rebuilds';
    await denied(`UPDATE ${R} SET reason = 'lain' WHERE id = $1`, [r], 'rebuild diubah');
    await denied(`DELETE FROM ${R} WHERE id = $1`, [r], 'rebuild dihapus');
  });
});

test('AT-REC-01 [K]: RLS FORCE dan grant app_rw', async () => {
  await inTx(async () => {
    const mine = await run(F.a);
    const other = await run(F.b);
    await db.query('SET LOCAL ROLE app_rw');
    const context = (f) =>
      db.query(
        `SELECT set_config('app.tenant_id', $1, true), set_config('app.company_id', $2, true)`,
        [f.tenant, f.co],
      );
    await context(F.a);
    const { rows } = await db.query(`SELECT id FROM ${RUNS}`);
    assert.deepEqual(
      rows.map((r) => r.id),
      [mine],
    );
    assert.equal((await set(other, CLAIM)).rowCount, 0, 'run company lain tidak terlihat');
    await rejects(() => run(F.b), '42501', 'menulis untuk company lain');
    await set(mine, CLAIM);
    await rejects(() => set(mine, 'requested_by = requested_by'), '42501', 'kolom tanpa grant');
    for (const t of [RUNS, 'inventory_reconciliation_exceptions', 'inventory_projection_rebuilds'])
      await rejects(() => db.query(`DELETE FROM ${t}`), '42501', `hapus ${t}`);
  });
  const { rows } = await db.query(
    `SELECT count(*)::int AS n FROM pg_class
      WHERE relname IN ('inventory_reconciliation_runs', 'inventory_reconciliation_exceptions',
                        'inventory_projection_rebuilds') AND relrowsecurity AND relforcerowsecurity`,
  );
  assert.equal(rows[0].n, 3);
});
