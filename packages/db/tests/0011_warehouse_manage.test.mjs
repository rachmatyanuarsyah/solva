/**
 * R1a S3a — migration 0011 (DEC-R1A-04): backfill permission
 * `inventory.warehouse.manage` ke role template yang SUDAH ada.
 *
 *   AT-WM-01  Role template OWNER mendapat grant TENANT, INVENTORY_MANAGER grant
 *             COMPANY; role template lain dan role kustom (is_template = false) tidak;
 *             run kedua tidak menduplikasi; created_by = aktor sistem; baris katalog
 *             `permissions` yang sudah di-seed sebelumnya tidak berubah atau
 *             terduplikasi.
 *   AT-WM-02  Migrator tanpa superuser/BYPASSRLS ditolak di awal.
 *
 * Database sekali pakai; data sintetis.
 *   DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/solva \
 *     node --test tests/0011_warehouse_manage.test.mjs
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
const DB_NAME = `solva_wm_${process.pid}`;
const FILE = '0011_inventory_warehouse_manage.sql';
let admin;
let db;
let dbUrl;

function migrationSql(file) {
  return readFileSync(join(MIGRATIONS, file), 'utf8')
    .split('\n')
    .filter((line) => !line.startsWith('\\'))
    .join('\n');
}

const id = (n) => `01900000-0000-7000-8000-000000b11${String(n).padStart(3, '0')}`;
const PLAN = id(1);
const TENANTS = [id(2), id(3)];
const ACTOR = id(7);

before(async () => {
  admin = new Client({ connectionString: url });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${DB_NAME}`);
  await admin.query(`CREATE DATABASE ${DB_NAME}`);
  const target = new URL(url);
  target.pathname = `/${DB_NAME}`;
  dbUrl = target.toString();
  db = new Client({ connectionString: dbUrl });
  await db.connect();
  const files = readdirSync(MIGRATIONS)
    .filter((f) => /^\d{4}_.*\.sql$/.test(f))
    .sort();
  for (const f of files.filter((name) => name < '0011')) await db.query(migrationSql(f));

  await db.query(`INSERT INTO plans (id, code, name) VALUES ($1, 'B11', 'b11')`, [PLAN]);
  await db.query(
    `INSERT INTO permissions (id, key, category, description, available_from, is_platform_only)
     VALUES (gen_random_uuid(), 'inventory.read', 'Inventory & costing', 'inventory.read', 'R1a', false),
            (gen_random_uuid(), 'inventory.warehouse.manage', 'Inventory & costing',
             'inventory.warehouse.manage', 'R1a', false)`,
  );
  let n = 20;
  for (const [i, t] of TENANTS.entries()) {
    await db.query(
      `INSERT INTO tenants (id, slug, name, plan_id, status) VALUES ($1, $2, $2, $3, 'ACTIVE')`,
      [t, `b11-${i}`, PLAN],
    );
    for (const [key, template] of [
      ['OWNER', true],
      ['INVENTORY_MANAGER', true],
      ['WAREHOUSE_OPERATOR', true],
      ['FINANCE', true],
      ['GUDANG_KUSTOM', false],
    ]) {
      n += 1;
      await db.query(
        `INSERT INTO roles (id, tenant_id, key, name, is_template, is_system, created_by)
         VALUES ($1, $2, $3, $3, $4, $4, $5)`,
        [id(n), t, key, template, ACTOR],
      );
    }
  }
});

after(async () => {
  await db?.end();
  await admin?.query(`DROP DATABASE IF EXISTS ${DB_NAME}`);
  await admin?.end();
});

test('AT-WM-01: backfill ke role template OWNER dan INVENTORY_MANAGER saja, idempotent', async () => {
  await db.query(migrationSql(FILE));
  await db.query(migrationSql(FILE));
  const { rows } = await db.query(
    `SELECT r.tenant_id, r.key, rp.scope, rp.created_by
       FROM role_permissions rp JOIN roles r ON r.id = rp.role_id
      WHERE rp.permission_key = 'inventory.warehouse.manage'
      ORDER BY r.tenant_id, r.key`,
  );
  assert.deepEqual(
    rows.map((r) => `${r.tenant_id.slice(-3)}|${r.key}|${r.scope}`),
    TENANTS.flatMap((t) => [
      `${t.slice(-3)}|INVENTORY_MANAGER|COMPANY`,
      `${t.slice(-3)}|OWNER|TENANT`,
    ]),
  );
  assert.ok(rows.every((r) => r.created_by === '00000000-0000-7000-8000-000000000000'));
  const cat = await db.query(
    `SELECT available_from, is_platform_only FROM permissions WHERE key = 'inventory.warehouse.manage'`,
  );
  assert.equal(cat.rowCount, 1);
  assert.equal(cat.rows[0].available_from, 'R1a');
  assert.equal(cat.rows[0].is_platform_only, false);
});

test('AT-WM-02: migrator tanpa superuser/BYPASSRLS ditolak', async () => {
  const role = `wm_nobypass_${process.pid}`;
  await admin.query(`DROP ROLE IF EXISTS ${role}`);
  await admin.query(`CREATE ROLE ${role} LOGIN PASSWORD 'x' NOSUPERUSER NOBYPASSRLS`);
  try {
    const target = new URL(dbUrl);
    target.username = role;
    target.password = 'x';
    const c = new Client({ connectionString: target.toString() });
    await c.connect();
    try {
      await assert.rejects(c.query(migrationSql(FILE)), /0011: migrator .* wajib superuser/);
    } finally {
      await c.end();
    }
  } finally {
    await admin.query(`DROP ROLE IF EXISTS ${role}`);
  }
});
