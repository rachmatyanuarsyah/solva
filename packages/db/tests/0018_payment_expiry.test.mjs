/**
 * R1a S5b — migration 0018 (indeks job expiry, scheduled_alert_state).
 * Kontrak: docs/contracts/r1a/10-kontrak-pembayaran.md §6.1, §6.4.
 *
 *   AT-PAY-M3      Migrator tanpa superuser/BYPASSRLS ditolak; run kedua idempotent; indeks job
 *                  ada; scheduled_alert_state RLS FORCE dengan predikat sama dengan 0017.
 *   AT-PAY-13 [K]  (lapisan DB) scheduled_alert_state: RLS memisahkan company/tenant; FK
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
const FILE = '0018_payment_expiry.sql';
const DB_MAIN = `solva_exp_${process.pid}`;
const ACTOR = randomUUID();
const PLAN = randomUUID();

let admin;
let db;
let dbUrl;
const F = {};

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

async function seedCompany(key, tenant) {
  const f = { tenant, co: randomUUID(), channel: randomUUID(), storefront: randomUUID() };
  await db.query(
    `INSERT INTO companies (id, tenant_id, legal_name, display_name, status, created_by)
     VALUES ($1, $2, $3, $3, 'ACTIVE', $4)`,
    [f.co, tenant, `PT EXP ${key}`, ACTOR],
  );
  await db.query(
    `INSERT INTO channels (id, tenant_id, company_id, code, name, created_by)
     VALUES ($1, $2, $3, 'WEBSITE', 'WEBSITE', $4)`,
    [f.channel, tenant, f.co, ACTOR],
  );
  await db.query(
    `INSERT INTO storefronts (id, tenant_id, company_id, channel_id, name, created_by)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [f.storefront, tenant, f.co, f.channel, `Toko ${key}`, ACTOR],
  );
  return f;
}

async function seedTenant(key) {
  const tenant = randomUUID();
  await db.query(
    `INSERT INTO tenants (id, slug, name, plan_id, status) VALUES ($1, $2, $2, $3, 'ACTIVE')`,
    [tenant, `exp-${key}-${tenant.slice(0, 6)}`, PLAN],
  );
  return tenant;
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
});

after(async () => {
  await db?.end();
  await admin?.query(`DROP DATABASE IF EXISTS ${DB_MAIN}`);
  await admin?.end();
});

test('AT-PAY-M3: migrator wajib superuser; idempotent; indeks; RLS FORCE', async () => {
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
    `SELECT indexname FROM pg_indexes
      WHERE indexname IN ('payments_pending_deadline_idx', 'payments_expired_idx',
                          'orders_storefront_placed_idx')
      ORDER BY indexname`,
  );
  assert.deepEqual(
    idx.map((r) => r.indexname),
    ['orders_storefront_placed_idx', 'payments_expired_idx', 'payments_pending_deadline_idx'],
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

test('AT-PAY-13 [K]: scheduled_alert_state — RLS, FK komposit, jenis, grant', async () => {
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
