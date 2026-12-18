/**
 * R1a S3a — backfill migration 0009 pada database yang SUDAH berisi company
 * (kontrak docs/contracts/r1a/04-erd-inventory.md §7, AT-WH-05).
 *
 * Gate idempotensi CI lain menjalankan 0009 pada database kosong, sehingga jalur
 * backfill tidak pernah tersentuh. Uji ini membuat database sekali pakai,
 * menerapkan 0001…0008, menyisipkan company, lalu menjalankan 0009 DUA KALI dan
 * memeriksa: setiap company punya tepat satu IN_TRANSIT (+ lokasi sistem default)
 * dan tepat satu gudang default MAIN (+ lokasi default), tanpa duplikasi; run
 * kedua tidak menambah MAIN untuk company yang sudah punya gudang fisik. Juga:
 * migrator tanpa superuser/BYPASSRLS ditolak di awal.
 *
 * Prasyarat: DATABASE_URL = koneksi superuser (role CREATEDB) ke cluster yang
 * sudah menjalankan scripts/bootstrap-roles.sql.
 *   DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/solva \
 *     node --test tests/0009_backfill.test.mjs
 */
import process from 'node:process';
import console from 'node:console';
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
const DB_NAME = `solva_bf_${process.pid}`;
let admin;
let db;

/** Isi migration tanpa meta-command psql (`\set …`). */
function migrationSql(file) {
  return readFileSync(join(MIGRATIONS, file), 'utf8')
    .split('\n')
    .filter((line) => !line.startsWith('\\'))
    .join('\n');
}

const id = (n) => `01900000-0000-7000-8000-000000b09${String(n).padStart(3, '0')}`;
const PLAN = id(1);
const TENANT = id(2);
const CO_EMPTY = [id(10), id(11), id(12)];
const CO_WITH_WH = id(13);
const ACTOR = id(7);

before(async () => {
  admin = new Client({ connectionString: url });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${DB_NAME}`);
  await admin.query(`CREATE DATABASE ${DB_NAME}`);
  const target = new URL(url);
  target.pathname = `/${DB_NAME}`;
  db = new Client({ connectionString: target.toString() });
  await db.connect();
  const files = readdirSync(MIGRATIONS)
    .filter((f) => /^\d{4}_.*\.sql$/.test(f))
    .sort();
  for (const f of files.filter((name) => name < '0009')) await db.query(migrationSql(f));

  await db.query(`INSERT INTO plans (id, code, name) VALUES ($1, 'B09', 'backfill')`, [PLAN]);
  await db.query(
    `INSERT INTO tenants (id, slug, name, plan_id, status) VALUES ($1, 'b09', 'b09', $2, 'ACTIVE')`,
    [TENANT, PLAN],
  );
  for (const co of [...CO_EMPTY, CO_WITH_WH]) {
    await db.query(
      `INSERT INTO companies (id, tenant_id, legal_name, display_name, status, created_by)
       VALUES ($1, $2, $3, $3, 'ACTIVE', $4)`,
      [co, TENANT, `PT ${co.slice(-3)}`, ACTOR],
    );
  }
});

after(async () => {
  await db?.end().catch(() => {});
  await admin?.query(`DROP DATABASE IF EXISTS ${DB_NAME}`).catch(() => {});
  await admin?.end().catch(() => {});
});

async function countsPerCompany() {
  const { rows } = await db.query(`
    SELECT c.id,
           count(*) FILTER (WHERE w.warehouse_type = 'IN_TRANSIT')::int AS transit,
           count(*) FILTER (WHERE w.warehouse_type = 'PHYSICAL')::int AS physical,
           count(*) FILTER (WHERE w.is_default)::int AS defaults,
           count(*) FILTER (WHERE w.code = 'MAIN')::int AS main
      FROM companies c
      LEFT JOIN warehouses w ON w.tenant_id = c.tenant_id AND w.company_id = c.id
     GROUP BY c.id`);
  return new Map(rows.map((r) => [r.id, r]));
}

test('AT-WH-05: backfill 0009 pada company yang sudah ada, dijalankan dua kali', async () => {
  const sql = migrationSql('0009_inventory_core.sql');
  await db.query(sql);
  const first = await countsPerCompany();

  // Company dengan gudang fisik buatan sendiri SETELAH 0009 pertama: run kedua
  // tidak boleh menambah MAIN untuknya, dan tidak boleh menggandakan apa pun.
  await db.query('BEGIN');
  await db.query(
    `INSERT INTO warehouses (id, tenant_id, company_id, code, name, created_by)
     VALUES ($1, $2, $3, 'OWN', 'Own', $4)`,
    [id(20), TENANT, CO_WITH_WH, ACTOR],
  );
  await db.query(
    `INSERT INTO warehouse_locations (id, tenant_id, company_id, warehouse_id, code, name, is_default, created_by)
     VALUES ($1, $2, $3, $4, 'MAIN', 'Main', true, $5)`,
    [id(21), TENANT, CO_WITH_WH, id(20), ACTOR],
  );
  await db.query('COMMIT');

  await db.query(sql);
  const second = await countsPerCompany();

  for (const co of CO_EMPTY) {
    for (const [label, snap] of [
      ['run 1', first],
      ['run 2', second],
    ]) {
      const r = snap.get(co);
      assert.equal(r.transit, 1, `${label} ${co}: tepat satu IN_TRANSIT`);
      assert.equal(r.main, 1, `${label} ${co}: tepat satu MAIN`);
      assert.equal(r.defaults, 1, `${label} ${co}: tepat satu default`);
      assert.equal(r.physical, 1, `${label} ${co}: tidak ada gudang fisik ganda`);
    }
  }
  // CO_WITH_WH sudah di-backfill di run 1 (belum punya gudang saat itu); gudang
  // OWN yang ditambahkan sesudahnya tidak memicu MAIN kedua.
  const own = second.get(CO_WITH_WH);
  assert.equal(own.transit, 1);
  assert.equal(own.main, 1);
  assert.equal(own.physical, 2);

  const { rows: locs } = await db.query(`
    SELECT w.id, w.warehouse_type,
           count(*) FILTER (WHERE l.is_default AND l.status = 'ACTIVE')::int AS default_locs,
           bool_and(l.is_system = (w.warehouse_type = 'IN_TRANSIT')) AS system_match
      FROM warehouses w JOIN warehouse_locations l
        ON l.tenant_id = w.tenant_id AND l.company_id = w.company_id AND l.warehouse_id = w.id
     GROUP BY w.id, w.warehouse_type`);
  for (const l of locs) {
    assert.equal(l.default_locs, 1, `gudang ${l.id}: tepat satu lokasi default`);
    assert.equal(l.system_match, true, `gudang ${l.id}: lokasi sistem hanya di IN_TRANSIT`);
  }
  const { rows: actors } = await db.query(
    `SELECT DISTINCT created_by FROM warehouses WHERE code IN ('MAIN', 'IN-TRANSIT')`,
  );
  assert.deepEqual(
    actors.map((a) => a.created_by),
    ['00000000-0000-7000-8000-000000000000'],
    'backfill memakai SYSTEM_ACTOR_ID',
  );
});

test('0009 menolak migrator tanpa superuser/BYPASSRLS, tanpa menyisakan apa pun', async () => {
  const role = `bf_norm_${process.pid}`;
  await db.query(`DROP ROLE IF EXISTS ${role}`);
  await db.query(`CREATE ROLE ${role} NOSUPERUSER NOBYPASSRLS`);
  try {
    await db.query('BEGIN');
    await db.query(`SET LOCAL ROLE ${role}`);
    await assert.rejects(
      db.query(migrationSql('0009_inventory_core.sql')),
      /wajib superuser atau BYPASSRLS/,
    );
  } finally {
    await db.query('ROLLBACK').catch(() => {});
    await db.query(`DROP ROLE IF EXISTS ${role}`);
  }
});
