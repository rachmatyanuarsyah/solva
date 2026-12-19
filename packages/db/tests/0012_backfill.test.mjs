/**
 * R1a S6a — backfill migration 0012 (kontrak docs/contracts/r1a/06-erd-akuntansi.md §6).
 *
 *   AT-ACC-01b  Company yang sudah ada sebelum 0012 mendapat akun Lampiran B, KAS + BANK-1,
 *               mapping wajib R1a, first_period_start = bulan created_at (zona waktu company,
 *               DEF-R1A-36), dan periode s.d. akhir tahun buku; hasil sama dengan provisioning;
 *               run kedua tidak menduplikasi.
 *   AT-ACC-01c  Migrator tanpa superuser/BYPASSRLS ditolak di awal.
 *
 * Database sekali pakai; data sintetis.
 *   DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/solva node --test tests/0012_backfill.test.mjs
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
const DB_NAME = `solva_acc_bf_${process.pid}`;
const FILE = '0012_accounting_core.sql';
let admin;
let db;
let dbUrl;

function migrationSql(file) {
  return readFileSync(join(MIGRATIONS, file), 'utf8')
    .split('\n')
    .filter((line) => !line.startsWith('\\'))
    .join('\n');
}

const id = (n) => `01900000-0000-7000-8000-000000b12${String(n).padStart(3, '0')}`;
const PLAN = id(1);
const TENANT = id(2);
const CO_JAN = id(3);
const CO_APR = id(4);
const CO_LOCKED = id(5);
const CO_LA = id(6);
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
  for (const f of files.filter((name) => name < '0012')) await db.query(migrationSql(f));

  await db.query(`INSERT INTO plans (id, code, name) VALUES ($1, 'B12', 'b12')`, [PLAN]);
  await db.query(
    `INSERT INTO tenants (id, slug, name, plan_id, status) VALUES ($1, 'b12', 'b12', $2, 'ACTIVE')`,
    [TENANT, PLAN],
  );
  // 2026-08-31 18:30 UTC = 2026-09-01 01:30 Asia/Jakarta → bulan September.
  await db.query(
    `INSERT INTO companies (id, tenant_id, legal_name, display_name, status, created_at, created_by)
     VALUES ($1, $2, 'PT Jan', 'PT Jan', 'ACTIVE', '2026-08-31 18:30:00+00', $3)`,
    [CO_JAN, TENANT, ACTOR],
  );
  await db.query(
    `INSERT INTO companies (id, tenant_id, legal_name, display_name, status, fiscal_year_start_month,
                            created_at, created_by)
     VALUES ($1, $2, 'PT Apr', 'PT Apr', 'ACTIVE', 4, '2026-02-10 03:00:00+00', $3)`,
    [CO_APR, TENANT, ACTOR],
  );
  // Data pra-0012 yang tahun bukunya sudah terkunci (review #113 P1) dan zona waktu lain.
  await db.query(
    `INSERT INTO companies (id, tenant_id, legal_name, display_name, status, fiscal_year_locked_at,
                            created_at, created_by)
     VALUES ($1, $2, 'PT Lock', 'PT Lock', 'ACTIVE', now(), '2026-03-15 00:00:00+00', $3)`,
    [CO_LOCKED, TENANT, ACTOR],
  );
  await db.query(
    `INSERT INTO companies (id, tenant_id, legal_name, display_name, status, timezone, created_at, created_by)
     VALUES ($1, $2, 'PT LA', 'PT LA', 'ACTIVE', 'America/Los_Angeles', '2026-07-01 03:00:00+00', $3)`,
    [CO_LA, TENANT, ACTOR],
  );
});

after(async () => {
  await db?.end();
  await admin?.query(`DROP DATABASE IF EXISTS ${DB_NAME}`);
  await admin?.end();
});

async function snapshot(co) {
  const { rows } = await db.query(
    `SELECT (SELECT count(*) FROM accounts WHERE company_id = $1)::int AS accounts,
            (SELECT count(*) FROM cash_bank_accounts WHERE company_id = $1)::int AS cash_bank,
            (SELECT count(*) FROM account_mappings WHERE company_id = $1 AND valid_to IS NULL)::int AS mappings,
            (SELECT string_agg(fiscal_year || '/' || period_no || ':' || start_date, ',' ORDER BY start_date)
               FROM (SELECT * FROM accounting_periods WHERE company_id = $1 ORDER BY start_date LIMIT 2) p)
              AS first_periods,
            (SELECT max(p.end_date) = accounting_fiscal_year_end(
                      greatest(c.first_period_start, (now() AT TIME ZONE c.timezone)::date),
                      c.fiscal_year_start_month)
               FROM accounting_periods p JOIN companies c ON c.id = p.company_id
              WHERE p.company_id = $1
              GROUP BY c.first_period_start, c.timezone, c.fiscal_year_start_month) AS to_current_fy,
            (SELECT first_period_start::text FROM companies WHERE id = $1) AS fps,
            (SELECT count(*) FROM accounts WHERE company_id = $1 AND created_by <> '00000000-0000-7000-8000-000000000000')::int AS non_system`,
    [co],
  );
  return rows[0];
}

test('AT-ACC-01b: backfill company lama; idempotent', async () => {
  await db.query(migrationSql(FILE));
  const jan = await snapshot(CO_JAN);
  const apr = await snapshot(CO_APR);
  assert.equal(jan.accounts, 54);
  assert.equal(jan.cash_bank, 2);
  assert.equal(jan.mappings, 18);
  assert.equal(jan.non_system, 0);
  assert.equal(jan.fps, '2026-09-01');
  assert.equal(jan.first_periods, '2026/9:2026-09-01,2026/10:2026-10-01');
  assert.equal(jan.to_current_fy, true);
  // Tahun buku April, dibuat Februari 2026: periode pertama di tahun buku 2025 (Apr 2025–Mar 2026);
  // periode dibentuk s.d. akhir tahun buku berjalan.
  assert.equal(apr.fps, '2026-02-01');
  assert.equal(apr.first_periods, '2025/11:2026-02-01,2025/12:2026-03-01');
  assert.equal(apr.to_current_fy, true);
  // Terkunci sebelum 0012: tetap di-backfill (first_period_start diisi sebelum trigger diganti).
  const locked = await snapshot(CO_LOCKED);
  assert.equal(locked.fps, '2026-03-01');
  assert.equal(locked.mappings, 18);
  // 2026-07-01 03:00Z = 2026-06-30 20:00 di Los Angeles → Juni.
  assert.equal((await snapshot(CO_LA)).fps, '2026-06-01');

  await db.query(migrationSql(FILE));
  assert.deepEqual(await snapshot(CO_JAN), jan);
  assert.deepEqual(await snapshot(CO_APR), apr);

  // Pengganti trigger 0001 aktif: setelah terkunci, kunci tidak dapat dilepas.
  await db.query(`UPDATE companies SET fiscal_year_locked_at = now() WHERE id = $1`, [CO_JAN]);
  await assert.rejects(
    db.query(`UPDATE companies SET fiscal_year_locked_at = NULL WHERE id = $1`, [CO_JAN]),
    (err) => err.constraint === 'companies_fiscal_year_lock',
  );
});

test('AT-ACC-01c: migrator tanpa superuser/BYPASSRLS ditolak', async () => {
  const role = `acc_nobypass_${process.pid}`;
  await admin.query(`DROP ROLE IF EXISTS ${role}`);
  await admin.query(`CREATE ROLE ${role} LOGIN PASSWORD 'x' NOSUPERUSER NOBYPASSRLS`);
  try {
    const target = new URL(dbUrl);
    target.username = role;
    target.password = 'x';
    const c = new Client({ connectionString: target.toString() });
    await c.connect();
    try {
      await assert.rejects(c.query(migrationSql(FILE)), /0012: migrator .* wajib superuser/);
    } finally {
      await c.end();
    }
  } finally {
    await admin.query(`DROP ROLE IF EXISTS ${role}`);
  }
});
