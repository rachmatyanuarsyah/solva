/**
 * R1a S3b — migration 0013 (dokumen adjustment dan stock opname).
 * Kontrak: docs/contracts/r1a/04-erd-inventory.md §4.5, §4.6, §8.
 *
 *   AT-DOC-01  0013 ditolak bila inventory_postings berisi baris, dan bila migrator
 *              tanpa superuser/BYPASSRLS.
 *   AT-DOC-02  inventory.cost.set: baris katalog + backfill ke role template OWNER
 *              (TENANT) dan INVENTORY_MANAGER (COMPANY) saja; run kedua idempotent.
 *   AT-DOC-03  Adjustment: gudang IN_TRANSIT ditolak, gudang tidak dapat diganti,
 *              transisi status sah/tidak sah, header beku setelah DRAFT, baris hanya
 *              selama DRAFT, lokasi gudang lain ditolak, POSTED wajib posting.
 *   AT-DOC-04  Stock opname: transisi, baris hanya selama COUNTING, variance_qty
 *              generated = counted − system_qty_at_count, pasangan kolom hitung.
 *   AT-DOC-05  FK periode/jurnal ledger inventory dan CHECK posting_purpose.
 *   AT-DOC-06  RLS: company lain tidak terlihat dari app_rw; app_rw tidak dapat
 *              menghapus header dokumen maupun baris opname, boleh menghapus baris
 *              adjustment DRAFT; insert lintas company ditolak.
 *   AT-DOC-07  DRAFT → POSTED dengan posting nyata (submit tanpa approval); satu
 *              dokumen per posting; PENDING_APPROVAL → CANCELLED ditolak; reject oleh
 *              satu pemegang boleh self_approved; opname di IN_TRANSIT ditolak;
 *              stock_counts_posting_ck; run ulang 0013 setelah ledger berisi tetap lolos.
 *
 * Database sekali pakai; data sintetis.
 *   DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/solva \
 *     node --test tests/0013_inventory_documents.test.mjs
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
const FILE = '0013_inventory_documents.sql';
const DB_MAIN = `solva_docs_${process.pid}`;
const DB_DIRTY = `solva_docs_dirty_${process.pid}`;
const SYSTEM_ACTOR = '00000000-0000-7000-8000-000000000000';

let admin;
let db;
let dbUrl;

function migrationSql(file) {
  return readFileSync(join(MIGRATIONS, file), 'utf8')
    .split('\n')
    .filter((line) => !line.startsWith('\\'))
    .join('\n');
}

async function freshDb(name) {
  await admin.query(`DROP DATABASE IF EXISTS ${name}`);
  await admin.query(`CREATE DATABASE ${name}`);
  const target = new URL(url);
  target.pathname = `/${name}`;
  const c = new Client({ connectionString: target.toString() });
  await c.connect();
  const files = readdirSync(MIGRATIONS)
    .filter((f) => /^\d{4}_.*\.sql$/.test(f) && f < '0013')
    .sort();
  for (const f of files) await c.query(migrationSql(f));
  return { client: c, url: target.toString() };
}

const ACTOR = randomUUID();
const PLAN = randomUUID();

/** Tenant + company dengan akuntansi, SKU, gudang fisik + IN_TRANSIT. */
async function seedCompany(c, label) {
  const tenant = randomUUID();
  const co = randomUUID();
  const f = {
    tenant,
    co,
    uom: randomUUID(),
    prod: randomUUID(),
    sku: randomUUID(),
    wh: randomUUID(),
    loc: randomUUID(),
    loc2: randomUUID(),
    wh2: randomUUID(),
    wh2loc: randomUUID(),
    transit: randomUUID(),
    transitLoc: randomUUID(),
  };
  await c.query(
    `INSERT INTO tenants (id, slug, name, plan_id, status) VALUES ($1, $2, $2, $3, 'ACTIVE')`,
    [tenant, `d13-${label}-${tenant.slice(0, 6)}`, PLAN],
  );
  await c.query(
    `INSERT INTO companies (id, tenant_id, legal_name, display_name, status, created_by)
     VALUES ($1, $2, $3, $3, 'ACTIVE', $4)`,
    [co, tenant, `PT D13 ${label}`, ACTOR],
  );
  await c.query(`SELECT accounting_provision_company($1, $2, $3)`, [tenant, co, ACTOR]);
  await c.query(
    `INSERT INTO uoms (id, tenant_id, company_id, code, name, created_by) VALUES ($1, $2, $3, 'PCS', 'PCS', $4)`,
    [f.uom, tenant, co, ACTOR],
  );
  await c.query(
    `INSERT INTO products (id, tenant_id, company_id, name, slug, created_by) VALUES ($1, $2, $3, 'Kopi', 'kopi', $4)`,
    [f.prod, tenant, co, ACTOR],
  );
  await c.query(
    `INSERT INTO skus (id, tenant_id, company_id, product_id, sku_code, name, base_uom_id, created_by)
     VALUES ($1, $2, $3, $4, 'KOPI', 'Kopi', $5, $6)`,
    [f.sku, tenant, co, f.prod, f.uom, ACTOR],
  );
  await c.query('BEGIN');
  for (const [w, l, code, type, isDefault, extraLoc] of [
    [f.wh, f.loc, 'W1', 'PHYSICAL', true, f.loc2],
    [f.wh2, f.wh2loc, 'W2', 'PHYSICAL', false, null],
    [f.transit, f.transitLoc, 'IN-TRANSIT', 'IN_TRANSIT', false, null],
  ]) {
    await c.query(
      `INSERT INTO warehouses (id, tenant_id, company_id, code, name, warehouse_type, is_sellable,
                               is_default, created_by)
       VALUES ($1, $2, $3, $4, $4, $5, $6, $7, $8)`,
      [w, tenant, co, code, type, type === 'PHYSICAL', isDefault, ACTOR],
    );
    await c.query(
      `INSERT INTO warehouse_locations (id, tenant_id, company_id, warehouse_id, code, name,
                                        is_default, is_system, created_by)
       VALUES ($1, $2, $3, $4, $5, $5, true, $6, $7)`,
      [l, tenant, co, w, type === 'PHYSICAL' ? 'MAIN' : 'IN-TRANSIT', type !== 'PHYSICAL', ACTOR],
    );
    if (extraLoc) {
      await c.query(
        `INSERT INTO warehouse_locations (id, tenant_id, company_id, warehouse_id, code, name,
                                          is_default, is_system, created_by)
         VALUES ($1, $2, $3, $4, 'RAK-2', 'RAK-2', false, false, $5)`,
        [extraLoc, tenant, co, w, ACTOR],
      );
    }
  }
  await c.query('COMMIT');
  const { rows } = await c.query(
    `SELECT id FROM accounting_periods WHERE tenant_id = $1 AND company_id = $2
       AND start_date <= current_date ORDER BY start_date DESC LIMIT 1`,
    [tenant, co],
  );
  f.period = rows[0].id;
  return f;
}

async function seedRoles(c, tenant) {
  for (const [key, template] of [
    ['OWNER', true],
    ['INVENTORY_MANAGER', true],
    ['FINANCE', true],
    ['WAREHOUSE_OPERATOR', true],
    ['STOK_KUSTOM', false],
  ]) {
    await c.query(
      `INSERT INTO roles (id, tenant_id, key, name, is_template, is_system, created_by)
       VALUES ($1, $2, $3, $3, $4, $4, $5)`,
      [randomUUID(), tenant, key, template, ACTOR],
    );
  }
}

/** Ekspektasi error dengan kode + nama constraint, di dalam savepoint. */
async function rejects(c, fn, code, constraint, message) {
  await c.query('SAVEPOINT sp');
  try {
    await assert.rejects(fn(), (err) => {
      assert.equal(err.code, code, `${message}: kode ${err.code} (${err.message})`);
      if (constraint) assert.equal(err.constraint, constraint, `${message}: constraint`);
      return true;
    });
  } finally {
    await c.query('ROLLBACK TO SAVEPOINT sp');
  }
}

let A;
let B;

before(async () => {
  admin = new Client({ connectionString: url });
  await admin.connect();
  const main = await freshDb(DB_MAIN);
  db = main.client;
  dbUrl = main.url;
  await db.query(`INSERT INTO plans (id, code, name) VALUES ($1, 'D13', 'd13')`, [PLAN]);
  A = await seedCompany(db, 'a');
  B = await seedCompany(db, 'b');
  await seedRoles(db, A.tenant);
  await seedRoles(db, B.tenant);
  await db.query(
    `INSERT INTO permissions (id, key, category, description, available_from, is_platform_only)
     VALUES (gen_random_uuid(), 'inventory.read', 'Inventory & costing', 'inventory.read', 'R1a', false)
     ON CONFLICT (key) DO NOTHING`,
  );
  await db.query(migrationSql(FILE));
  await db.query(migrationSql(FILE));
});

after(async () => {
  await db?.end();
  await admin?.query(`DROP DATABASE IF EXISTS ${DB_MAIN}`);
  await admin?.query(`DROP DATABASE IF EXISTS ${DB_DIRTY}`);
  await admin?.end();
});

test('AT-DOC-01: 0013 ditolak bila inventory_postings berisi baris atau migrator tanpa bypass', async () => {
  const dirty = await freshDb(DB_DIRTY);
  try {
    await dirty.client.query(`INSERT INTO plans (id, code, name) VALUES ($1, 'D13X', 'x')`, [
      randomUUID(),
    ]);
    const plan = (await dirty.client.query(`SELECT id FROM plans LIMIT 1`)).rows[0].id;
    const tenant = randomUUID();
    const co = randomUUID();
    await dirty.client.query(
      `INSERT INTO tenants (id, slug, name, plan_id, status) VALUES ($1, 'd13x', 'd13x', $2, 'ACTIVE')`,
      [tenant, plan],
    );
    await dirty.client.query(
      `INSERT INTO companies (id, tenant_id, legal_name, display_name, status, created_by)
       VALUES ($1, $2, 'PT X', 'PT X', 'ACTIVE', $3)`,
      [co, tenant, ACTOR],
    );
    const posting = randomUUID();
    await dirty.client.query('BEGIN');
    await dirty.client.query(
      `INSERT INTO inventory_postings (id, tenant_id, company_id, posting_type, source_type, source_id,
         idempotency_key, request_hash, occurred_at, document_date, effective_period_id, created_by, correlation_id)
       VALUES ($1::uuid, $2, $3, 'ADJUSTMENT', 'TEST', $1::uuid, $1::text, repeat('a', 64), now(),
               current_date, gen_random_uuid(), $4, $1::uuid)`,
      [posting, tenant, co, ACTOR],
    );
    await dirty.client.query(
      `INSERT INTO inventory_posting_gl_links (id, tenant_id, company_id, inventory_posting_id,
         posting_purpose, skip_reason, created_by)
       VALUES (gen_random_uuid(), $1, $2, $3, 'TEST', 'NO_GL_IMPACT', $4)`,
      [tenant, co, posting, ACTOR],
    );
    await dirty.client.query('COMMIT');
    await assert.rejects(dirty.client.query(migrationSql(FILE)), /inventory_postings berisi baris/);
    await dirty.client.query('ROLLBACK').catch(() => {});
    const t = await dirty.client.query(`SELECT to_regclass('inventory_adjustments') AS t`);
    assert.equal(t.rows[0].t, null, 'tidak ada yang ter-commit');
  } finally {
    await dirty.client.end();
  }

  const role = `d13_nobypass_${process.pid}`;
  await admin.query(`DROP ROLE IF EXISTS ${role}`);
  await admin.query(`CREATE ROLE ${role} LOGIN PASSWORD 'x' NOSUPERUSER NOBYPASSRLS`);
  try {
    const target = new URL(dbUrl);
    target.username = role;
    target.password = 'x';
    const c = new Client({ connectionString: target.toString() });
    await c.connect();
    try {
      await assert.rejects(c.query(migrationSql(FILE)), /0013: migrator .* wajib superuser/);
    } finally {
      await c.end();
    }
  } finally {
    await admin.query(`DROP ROLE IF EXISTS ${role}`);
  }
});

test('AT-DOC-02: inventory.cost.set di katalog + backfill template OWNER/INVENTORY_MANAGER saja', async () => {
  const cat = await db.query(
    `SELECT available_from, is_platform_only FROM permissions WHERE key = 'inventory.cost.set'`,
  );
  assert.equal(cat.rowCount, 1);
  assert.equal(cat.rows[0].available_from, 'R1a');
  assert.equal(cat.rows[0].is_platform_only, false);
  const { rows } = await db.query(
    `SELECT r.tenant_id, r.key, rp.scope, rp.created_by
       FROM role_permissions rp JOIN roles r ON r.id = rp.role_id
      WHERE rp.permission_key = 'inventory.cost.set'
      ORDER BY r.tenant_id, r.key`,
  );
  const got = rows.map((r) => `${r.tenant_id}|${r.key}|${r.scope}`).sort();
  const want = [A.tenant, B.tenant]
    .flatMap((t) => [`${t}|INVENTORY_MANAGER|COMPANY`, `${t}|OWNER|TENANT`])
    .sort();
  assert.deepEqual(got, want, 'dua run migration tidak menduplikasi; FINANCE/role kustom tidak');
  assert.ok(rows.every((r) => r.created_by === SYSTEM_ACTOR));
});

async function newAdjustment(c, f, opts = {}) {
  const adj = randomUUID();
  await c.query(
    `INSERT INTO inventory_adjustments (id, tenant_id, company_id, adjustment_number, warehouse_id,
       reason, note, document_date, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, current_date, $8)`,
    [
      adj,
      f.tenant,
      f.co,
      `ADJ-T-${adj.slice(0, 8)}`,
      opts.warehouseId ?? f.wh,
      opts.reason ?? 'DAMAGE',
      opts.note ?? null,
      ACTOR,
    ],
  );
  return adj;
}

async function addAdjLine(c, f, adj, opts = {}) {
  await c.query(
    `INSERT INTO inventory_adjustment_lines (id, tenant_id, company_id, adjustment_id, warehouse_id,
       sku_id, location_id, quantity_delta, fallback_unit_cost, created_by)
     VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      f.tenant,
      f.co,
      adj,
      opts.warehouseId ?? f.wh,
      f.sku,
      opts.locationId ?? f.loc,
      opts.qty ?? '5',
      opts.cost ?? null,
      ACTOR,
    ],
  );
}

test('AT-DOC-03: adjustment — gudang, transisi, header beku, baris DRAFT saja', async () => {
  await db.query('BEGIN');
  try {
    await rejects(
      db,
      () => newAdjustment(db, A, { warehouseId: A.transit }),
      '23514',
      'inventory_adjustment_warehouse',
      'IN_TRANSIT',
    );
    await rejects(
      db,
      () => newAdjustment(db, A, { reason: 'OTHER' }),
      '23514',
      'inventory_adjustments_note_ck',
      'OTHER tanpa catatan',
    );
    const adj = await newAdjustment(db, A);
    await addAdjLine(db, A, adj, { qty: '5', cost: '1000' });
    await rejects(
      db,
      () => addAdjLine(db, A, adj, { qty: '-1', cost: '1000', locationId: A.loc2 }),
      '23514',
      'inventory_adjustment_lines_cost_ck',
      'fallback cost pada delta negatif',
    );
    await rejects(
      db,
      () => addAdjLine(db, A, adj, { qty: '1' }),
      '23505',
      'inventory_adjustment_lines_uq',
      'baris ganda sku+lokasi',
    );
    await rejects(
      db,
      () => addAdjLine(db, A, adj, { qty: '1', locationId: A.wh2loc }),
      '23503',
      'inventory_document_location_warehouse',
      'lokasi gudang lain',
    );
    await rejects(
      db,
      () =>
        db.query(`UPDATE inventory_adjustments SET warehouse_id = $2 WHERE id = $1`, [adj, A.wh2]),
      '23514',
      'inventory_adjustment_warehouse',
      'ganti gudang',
    );
    await rejects(
      db,
      () =>
        db.query(
          `UPDATE inventory_adjustments SET status = 'POSTED', decided_by = $2, decided_at = now(),
             submitted_by = $2, submitted_at = now() WHERE id = $1`,
          [adj, ACTOR],
        ),
      '23514',
      'inventory_adjustments_posting_ck',
      'POSTED tanpa posting',
    );
    await db.query(
      `UPDATE inventory_adjustments SET status = 'PENDING_APPROVAL', submitted_by = $2, submitted_at = now()
        WHERE id = $1`,
      [adj, ACTOR],
    );
    await rejects(
      db,
      () => addAdjLine(db, A, adj, { qty: '2', locationId: A.loc2 }),
      '23514',
      'inventory_adjustment_lines_draft_only',
      'tambah baris setelah submit',
    );
    await rejects(
      db,
      () => db.query(`DELETE FROM inventory_adjustment_lines WHERE adjustment_id = $1`, [adj]),
      '23514',
      'inventory_adjustment_lines_draft_only',
      'hapus baris setelah submit',
    );
    await rejects(
      db,
      () => db.query(`UPDATE inventory_adjustments SET reason = 'EXPIRED' WHERE id = $1`, [adj]),
      '23514',
      'inventory_adjustments_status_ck',
      'header beku setelah DRAFT',
    );
    await rejects(
      db,
      () => db.query(`UPDATE inventory_adjustments SET status = 'DRAFT' WHERE id = $1`, [adj]),
      '23514',
      'inventory_adjustments_status_ck',
      'PENDING_APPROVAL → DRAFT',
    );
    await db.query(
      `UPDATE inventory_adjustments SET status = 'REJECTED', decided_by = $2, decided_at = now(),
         decision_reason = 'salah hitung' WHERE id = $1`,
      [adj, ACTOR],
    );
    await rejects(
      db,
      () =>
        db.query(`UPDATE inventory_adjustments SET decision_reason = 'ubah' WHERE id = $1`, [adj]),
      '23514',
      'inventory_adjustments_status_ck',
      'dokumen final beku',
    );
  } finally {
    await db.query('ROLLBACK');
  }
});

test('AT-DOC-04: stock opname — transisi, baris COUNTING saja, variance generated', async () => {
  await db.query('BEGIN');
  try {
    const cnt = randomUUID();
    await db.query(
      `INSERT INTO stock_counts (id, tenant_id, company_id, count_number, warehouse_id, document_date, created_by)
       VALUES ($1, $2, $3, $4, $5, current_date, $6)`,
      [cnt, A.tenant, A.co, `CNT-T-${cnt.slice(0, 8)}`, A.wh, ACTOR],
    );
    const line = () =>
      db.query(
        `INSERT INTO stock_count_lines (id, tenant_id, company_id, stock_count_id, warehouse_id, sku_id,
           location_id, snapshot_qty, created_by)
         VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, 10, $7)`,
        [A.tenant, A.co, cnt, A.wh, A.sku, A.loc, ACTOR],
      );
    await rejects(db, line, '23514', 'stock_count_lines_counting_only', 'baris saat DRAFT');
    await rejects(
      db,
      () => db.query(`UPDATE stock_counts SET status = 'SUBMITTED' WHERE id = $1`, [cnt]),
      '23514',
      'stock_counts_status_ck',
      'DRAFT → SUBMITTED',
    );
    await db.query(
      `UPDATE stock_counts SET status = 'COUNTING', counting_started_by = $2, counting_started_at = now()
        WHERE id = $1`,
      [cnt, ACTOR],
    );
    await line();
    await rejects(
      db,
      () =>
        db.query(`UPDATE stock_count_lines SET counted_qty = 8 WHERE stock_count_id = $1`, [cnt]),
      '23514',
      'stock_count_lines_qty_ck',
      'counted tanpa system_qty_at_count/counted_by',
    );
    await db.query(
      `UPDATE stock_count_lines SET counted_qty = 8, system_qty_at_count = 11, counted_by = $2,
         counted_at = now() WHERE stock_count_id = $1`,
      [cnt, ACTOR],
    );
    const v = await db.query(
      `SELECT variance_qty FROM stock_count_lines WHERE stock_count_id = $1`,
      [cnt],
    );
    assert.equal(Number(v.rows[0].variance_qty), -3, 'variance = counted − system_qty_at_count');
    await rejects(
      db,
      () =>
        db.query(`UPDATE stock_count_lines SET snapshot_qty = 9 WHERE stock_count_id = $1`, [cnt]),
      '23514',
      'stock_count_lines_counting_only',
      'snapshot tidak dapat diubah',
    );
    await db.query(
      `UPDATE stock_counts SET status = 'SUBMITTED', submitted_by = $2, submitted_at = now() WHERE id = $1`,
      [cnt, ACTOR],
    );
    await rejects(
      db,
      () =>
        db.query(`UPDATE stock_count_lines SET counted_qty = 9 WHERE stock_count_id = $1`, [cnt]),
      '23514',
      'stock_count_lines_counting_only',
      'baris setelah SUBMITTED',
    );
    await rejects(
      db,
      () => db.query(`UPDATE stock_counts SET status = 'POSTED' WHERE id = $1`, [cnt]),
      '23514',
      'stock_counts_status_ck',
      'SUBMITTED → POSTED tanpa APPROVED',
    );
    await db.query(
      `UPDATE stock_counts SET status = 'APPROVED', approved_by = $2, approved_at = now() WHERE id = $1`,
      [cnt, ACTOR],
    );
    await rejects(
      db,
      () => db.query(`UPDATE stock_counts SET status = 'CANCELLED' WHERE id = $1`, [cnt]),
      '23514',
      'stock_counts_text_ck',
      'batal tanpa alasan',
    );
    await db.query(
      `UPDATE stock_counts SET status = 'CANCELLED', cancelled_by = $2, cancelled_at = now(),
         cancel_reason = 'diulang' WHERE id = $1`,
      [cnt, ACTOR],
    );
    await rejects(
      db,
      () => db.query(`UPDATE stock_counts SET note = 'x' WHERE id = $1`, [cnt]),
      '23514',
      'stock_counts_status_ck',
      'CANCELLED beku',
    );
  } finally {
    await db.query('ROLLBACK');
  }
});

test('AT-DOC-05: FK periode/jurnal ledger inventory dan CHECK posting_purpose', async () => {
  await db.query('BEGIN');
  try {
    const posting = randomUUID();
    const insertPosting = (period) =>
      db.query(
        `INSERT INTO inventory_postings (id, tenant_id, company_id, posting_type, source_type, source_id,
           idempotency_key, request_hash, occurred_at, document_date, effective_period_id, created_by, correlation_id)
         VALUES ($1::uuid, $2, $3, 'ADJUSTMENT', 'INVENTORY_ADJUSTMENT', $1::uuid, $1::text, repeat('a', 64),
                 now(), current_date, $4, $5, $1::uuid)`,
        [posting, A.tenant, A.co, period, ACTOR],
      );
    await rejects(
      db,
      () => insertPosting(randomUUID()),
      '23503',
      'inventory_postings_period_fk',
      'periode fiktif',
    );
    await rejects(
      db,
      () => insertPosting(B.period),
      '23503',
      'inventory_postings_period_fk',
      'periode company lain',
    );
    await insertPosting(A.period);
    const link = (purpose, journal, skip) =>
      db.query(
        `INSERT INTO inventory_posting_gl_links (id, tenant_id, company_id, inventory_posting_id,
           posting_purpose, journal_entry_id, skip_reason, created_by)
         VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, $7)`,
        [A.tenant, A.co, posting, purpose, journal, skip, ACTOR],
      );
    await rejects(
      db,
      () => link('TEST', null, 'NO_GL_IMPACT'),
      '23514',
      'inventory_posting_gl_links_purpose_ck',
      'purpose di luar daftar',
    );
    await rejects(
      db,
      () => link('P-12', randomUUID(), null),
      '23503',
      'inventory_posting_gl_links_journal_fk',
      'jurnal fiktif',
    );
    await link('P-12', null, 'NO_GL_IMPACT');
    await link('P-13', null, 'NO_GL_IMPACT');
  } finally {
    await db.query('ROLLBACK');
  }
});

test('AT-DOC-06: RLS dokumen dan larangan DELETE header dari app_rw', async () => {
  const adjA = await newAdjustment(db, A);
  const adjB = await newAdjustment(db, B);
  await db.query('BEGIN');
  try {
    await db.query('SET LOCAL ROLE app_rw');
    await db.query(
      `SELECT set_config('app.tenant_id', $1, true), set_config('app.company_id', $2, true)`,
      [A.tenant, A.co],
    );
    const seen = await db.query(`SELECT id FROM inventory_adjustments ORDER BY id`);
    assert.deepEqual(
      seen.rows.map((r) => r.id),
      [adjA],
      'company lain tidak terlihat',
    );
    const upd = await db.query(`UPDATE inventory_adjustments SET note = 'x' WHERE id = $1`, [adjB]);
    assert.equal(upd.rowCount, 0, 'baris company lain tidak dapat diubah');
    await rejects(
      db,
      () => db.query(`DELETE FROM inventory_adjustments WHERE id = $1`, [adjA]),
      '42501',
      null,
      'app_rw tanpa DELETE header',
    );
  } finally {
    await db.query('ROLLBACK');
  }
});

async function insertPosting(c, f) {
  const posting = randomUUID();
  await c.query(
    `INSERT INTO inventory_postings (id, tenant_id, company_id, posting_type, source_type, source_id,
       idempotency_key, request_hash, occurred_at, document_date, effective_period_id, created_by, correlation_id)
     VALUES ($1::uuid, $2, $3, 'ADJUSTMENT', 'INVENTORY_ADJUSTMENT', $1::uuid, $1::text, repeat('a', 64),
             now(), current_date, $4, $5, $1::uuid)`,
    [posting, f.tenant, f.co, f.period, ACTOR],
  );
  await c.query(
    `INSERT INTO inventory_posting_gl_links (id, tenant_id, company_id, inventory_posting_id,
       posting_purpose, skip_reason, created_by)
     VALUES (gen_random_uuid(), $1, $2, $3, 'P-12', 'NO_GL_IMPACT', $4)`,
    [f.tenant, f.co, posting, ACTOR],
  );
  return posting;
}

test('AT-DOC-07: DRAFT → POSTED, satu dokumen per posting, transisi terlarang, opname IN_TRANSIT', async () => {
  await db.query('BEGIN');
  try {
    const posting = await insertPosting(db, A);
    const adj = await newAdjustment(db, A);
    await addAdjLine(db, A, adj);
    const post = (id) =>
      db.query(
        `UPDATE inventory_adjustments SET status = 'POSTED', inventory_posting_id = $2, submitted_by = $3,
           submitted_at = now(), decided_by = $3, decided_at = now() WHERE id = $1`,
        [id, posting, ACTOR],
      );
    await post(adj);
    const other = await newAdjustment(db, A);
    await addAdjLine(db, A, other);
    await rejects(db, () => post(other), '23505', null, 'posting sama untuk dokumen kedua');

    const pending = await newAdjustment(db, A);
    await addAdjLine(db, A, pending);
    await db.query(
      `UPDATE inventory_adjustments SET status = 'PENDING_APPROVAL', submitted_by = $2, submitted_at = now()
        WHERE id = $1`,
      [pending, ACTOR],
    );
    await rejects(
      db,
      () =>
        db.query(
          `UPDATE inventory_adjustments SET status = 'CANCELLED', decision_reason = 'x' WHERE id = $1`,
          [pending],
        ),
      '23514',
      'inventory_adjustments_status_ck',
      'PENDING_APPROVAL → CANCELLED',
    );
    await db.query(
      `UPDATE inventory_adjustments SET status = 'REJECTED', decided_by = $2, decided_at = now(),
         decision_reason = 'salah', self_approved = true WHERE id = $1`,
      [pending, ACTOR],
    );

    await rejects(
      db,
      () =>
        db.query(
          `INSERT INTO stock_counts (id, tenant_id, company_id, count_number, warehouse_id, document_date, created_by)
           VALUES (gen_random_uuid(), $1, $2, 'CNT-T-TRANSIT', $3, current_date, $4)`,
          [A.tenant, A.co, A.transit, ACTOR],
        ),
      '23514',
      'inventory_adjustment_warehouse',
      'opname di IN_TRANSIT',
    );
    const cnt = randomUUID();
    await db.query(
      `INSERT INTO stock_counts (id, tenant_id, company_id, count_number, warehouse_id, document_date, created_by)
       VALUES ($1, $2, $3, 'CNT-T-POST', $4, current_date, $5)`,
      [cnt, A.tenant, A.co, A.wh, ACTOR],
    );
    await rejects(
      db,
      () =>
        db.query(`UPDATE stock_counts SET inventory_posting_id = $2 WHERE id = $1`, [cnt, posting]),
      '23514',
      'stock_counts_posting_ck',
      'posting pada opname belum POSTED',
    );
  } finally {
    await db.query('ROLLBACK');
  }

  // Ledger berisi + FK sudah terpasang: run ulang 0013 tetap lolos (idempoten).
  await db.query('BEGIN');
  await insertPosting(db, A);
  await db.query('COMMIT');
  await db.query(migrationSql(FILE));
});

test('AT-DOC-06b: app_rw — DELETE baris adjustment DRAFT boleh, baris opname tidak; insert lintas company ditolak', async () => {
  const adj = await newAdjustment(db, A);
  await addAdjLine(db, A, adj);
  const cnt = randomUUID();
  await db.query(
    `INSERT INTO stock_counts (id, tenant_id, company_id, count_number, warehouse_id, document_date,
       status, counting_started_by, counting_started_at, created_by)
     VALUES ($1, $2, $3, 'CNT-T-RW', $4, current_date, 'DRAFT', NULL, NULL, $5)`,
    [cnt, A.tenant, A.co, A.wh, ACTOR],
  );
  await db.query(
    `UPDATE stock_counts SET status = 'COUNTING', counting_started_by = $2, counting_started_at = now()
      WHERE id = $1`,
    [cnt, ACTOR],
  );
  await db.query(
    `INSERT INTO stock_count_lines (id, tenant_id, company_id, stock_count_id, warehouse_id, sku_id,
       location_id, snapshot_qty, created_by)
     VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, 1, $7)`,
    [A.tenant, A.co, cnt, A.wh, A.sku, A.loc, ACTOR],
  );
  await db.query('BEGIN');
  try {
    await db.query('SET LOCAL ROLE app_rw');
    await db.query(
      `SELECT set_config('app.tenant_id', $1, true), set_config('app.company_id', $2, true)`,
      [A.tenant, A.co],
    );
    const del = await db.query(`DELETE FROM inventory_adjustment_lines WHERE adjustment_id = $1`, [
      adj,
    ]);
    assert.equal(del.rowCount, 1, 'baris draf dapat dihapus');
    await rejects(
      db,
      () => db.query(`DELETE FROM stock_count_lines WHERE stock_count_id = $1`, [cnt]),
      '42501',
      null,
      'tanpa DELETE baris opname',
    );
    // Insert berlabel company lain: trigger gudang (BEFORE) membaca gudang di bawah RLS
    // dan menolak lebih dulu; bila lolos, WITH CHECK RLS menolak.
    await db.query('SAVEPOINT sp');
    await assert.rejects(
      db.query(
        `INSERT INTO inventory_adjustments (id, tenant_id, company_id, adjustment_number, warehouse_id,
           reason, document_date, created_by)
         VALUES (gen_random_uuid(), $1, $2, 'ADJ-X', $3, 'DAMAGE', current_date, $4)`,
        [B.tenant, B.co, B.wh, ACTOR],
      ),
      (err) => ['23514', '42501'].includes(err.code),
    );
    await db.query('ROLLBACK TO SAVEPOINT sp');
  } finally {
    await db.query('ROLLBACK');
  }
});
