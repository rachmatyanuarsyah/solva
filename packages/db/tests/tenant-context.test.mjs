/**
 * Uji RLS & helper konteks — R0-08.
 *
 * Dijalankan terhadap PostgreSQL 15 nyata dengan role NON-SUPERUSER (`app_rw`).
 * Superuser melewati RLS, jadi uji dengan superuser tidak membuktikan apa pun.
 *
 * Tes ini MANDIRI: ia membuat fixture-nya sendiri (idempotent, ON CONFLICT DO
 * NOTHING) sehingga tidak bergantung pada seeder R0-22. Semua data sintetis.
 *
 * Prasyarat: migration 0001 sudah diterapkan, dan DUA koneksi tersedia.
 *
 *   DATABASE_URL       role uji (NOSUPERUSER, NOBYPASSRLS) — semua assertion
 *   DATABASE_ADMIN_URL role privileged — HANYA untuk menulis fixture
 *
 * Kenapa dua koneksi: gate `tests/0001_grants.sql` (S3/B3) mewajibkan role
 * aplikasi TIDAK punya hak tulis pada `plans` dan `tenants`. Kalau fixture
 * men-seed kedua tabel itu lewat role uji, gate dan tes ini tidak mungkin
 * hijau bersamaan. Fixture ditulis lewat role privileged; assertion tetap
 * dijalankan sebagai role uji agar RLS benar-benar berlaku.
 */
import process from 'node:process';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import {
  withTenantContext,
  withoutTenantContext,
  currentTenantContext,
} from '../src/tenant-context.js';

const { Pool } = pg;

// Id fixture tetap (UUIDv7-shaped) — deterministik supaya bisa dijalankan ulang.
const PLAN = '01900000-0000-7000-8000-00000000f001';
const TENANT_A = '01900000-0000-7000-8000-00000000f0a1';
const TENANT_B = '01900000-0000-7000-8000-00000000f0b1';
const COMPANY_A1 = '01900000-0000-7000-8000-00000000f0a2';
const COMPANY_A2 = '01900000-0000-7000-8000-00000000f0a3';
const COMPANY_B1 = '01900000-0000-7000-8000-00000000f0b2';
const CHANNEL_A1 = '01900000-0000-7000-8000-00000000f0a4';
const CHANNEL_B1 = '01900000-0000-7000-8000-00000000f0b4';
const STOREFRONT_A1 = '01900000-0000-7000-8000-00000000f0a5';
const STOREFRONT_B1 = '01900000-0000-7000-8000-00000000f0b5';
const DOMAIN_A1 = 'r008-a.example.test';

let pool; // role uji — dipakai SEMUA assertion isolasi
let adminPool; // role privileged — HANYA untuk seed tabel platform

async function seed(admin) {
  // Tabel platform (`plans`, `tenants`): hak tulis role uji DICABUT oleh
  // gate S3/B3, jadi fixture ditulis lewat koneksi privileged.
  await admin.query(
    `INSERT INTO plans (id, code, name) VALUES ($1, 'R008', 'R008')
     ON CONFLICT (id) DO NOTHING`,
    [PLAN],
  );
  await admin.query(
    `INSERT INTO tenants (id, slug, name, plan_id, status) VALUES
       ($1, 'r008-a', 'R008 A', $3, 'ACTIVE'),
       ($2, 'r008-b', 'R008 B', $3, 'ACTIVE')
     ON CONFLICT (id) DO NOTHING`,
    [TENANT_A, TENANT_B, PLAN],
  );

  // Tabel tenant-scoped: WAJIB lewat konteks tenant, karena RLS FORCE berlaku
  // bahkan untuk pemilik tabel. Ini sekaligus membuktikan helper-nya bisa dipakai
  // untuk menulis, bukan hanya membaca.
  await withTenantContext(pool, { tenantId: TENANT_A }, async (tx) => {
    await tx.query(
      `INSERT INTO companies (id, tenant_id, legal_name, display_name, status, created_by) VALUES
         ($1, $3, 'PT R008 A1', 'PT R008 A1', 'ACTIVE', $1),
         ($2, $3, 'PT R008 A2', 'PT R008 A2', 'ACTIVE', $2)
       ON CONFLICT (id) DO NOTHING`,
      [COMPANY_A1, COMPANY_A2, TENANT_A],
    );
    await tx.query(
      `INSERT INTO channels (id, tenant_id, company_id, code, name, created_by) VALUES
         ($1, $2, $3, 'WEBSITE', 'Web A1', $1)
       ON CONFLICT (id) DO NOTHING`,
      [CHANNEL_A1, TENANT_A, COMPANY_A1],
    );
    await tx.query(
      `INSERT INTO storefronts (id, tenant_id, company_id, channel_id, name, created_by) VALUES
         ($1, $2, $3, $4, 'SF A1', $1)
       ON CONFLICT (id) DO NOTHING`,
      [STOREFRONT_A1, TENANT_A, COMPANY_A1, CHANNEL_A1],
    );
    await tx.query(
      `INSERT INTO storefront_domains
         (id, tenant_id, company_id, storefront_id, domain, domain_type, status, is_primary, activated_at, created_by)
       VALUES ($1, $2, $3, $4, $5, 'CUSTOM', 'ACTIVE', true, now(), $1)
       ON CONFLICT (id) DO NOTHING`,
      ['01900000-0000-7000-8000-00000000f0a6', TENANT_A, COMPANY_A1, STOREFRONT_A1, DOMAIN_A1],
    );
  });

  await withTenantContext(pool, { tenantId: TENANT_B }, async (tx) => {
    await tx.query(
      `INSERT INTO companies (id, tenant_id, legal_name, display_name, status, created_by) VALUES
         ($1, $2, 'PT R008 B1', 'PT R008 B1', 'ACTIVE', $1)
       ON CONFLICT (id) DO NOTHING`,
      [COMPANY_B1, TENANT_B],
    );
    await tx.query(
      `INSERT INTO channels (id, tenant_id, company_id, code, name, created_by) VALUES
         ($1, $2, $3, 'WEBSITE', 'Web B1', $1)
       ON CONFLICT (id) DO NOTHING`,
      [CHANNEL_B1, TENANT_B, COMPANY_B1],
    );
    await tx.query(
      `INSERT INTO storefronts (id, tenant_id, company_id, channel_id, name, created_by) VALUES
         ($1, $2, $3, $4, 'SF B1', $1)
       ON CONFLICT (id) DO NOTHING`,
      [STOREFRONT_B1, TENANT_B, COMPANY_B1, CHANNEL_B1],
    );
  });
}

before(async () => {
  const adminUrl = process.env.DATABASE_ADMIN_URL;
  if (!adminUrl) {
    throw new Error(
      'DATABASE_ADMIN_URL wajib diisi: fixture tabel platform harus ditulis lewat role privileged',
    );
  }
  adminPool = new Pool({ connectionString: adminUrl, max: 2 });
  pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 4 });
  await seed(adminPool);
});

after(async () => {
  await pool.end();
  await adminPool.end();
});

test('isolasi tenant: tenant A hanya melihat company miliknya', async () => {
  const rows = await withTenantContext(pool, { tenantId: TENANT_A }, (tx) =>
    tx.query('SELECT id FROM companies ORDER BY id'),
  );
  assert.equal(rows.rowCount, 2, 'tenant A punya dua company di fixture');
  const ids = rows.rows.map((r) => r.id);
  assert.ok(ids.includes(COMPANY_A1));
  assert.ok(ids.includes(COMPANY_A2));
  assert.ok(!ids.includes(COMPANY_B1), 'company tenant B tidak boleh terlihat');
});

test('isolasi tenant: tenant B hanya melihat company miliknya', async () => {
  const rows = await withTenantContext(pool, { tenantId: TENANT_B }, (tx) =>
    tx.query('SELECT id FROM companies'),
  );
  assert.equal(rows.rowCount, 1);
  assert.equal(rows.rows[0].id, COMPANY_B1);
});

test('isolasi company: company_id tenant lain menghasilkan 0 baris', async () => {
  const rows = await withTenantContext(pool, { tenantId: TENANT_A, companyId: COMPANY_B1 }, (tx) =>
    tx.query('SELECT id FROM storefronts'),
  );
  assert.equal(rows.rowCount, 0);
});

test('isolasi company: company_id sendiri menghasilkan baris', async () => {
  const rows = await withTenantContext(pool, { tenantId: TENANT_A, companyId: COMPANY_A1 }, (tx) =>
    tx.query('SELECT id FROM storefronts'),
  );
  assert.equal(rows.rowCount, 1);
  assert.equal(rows.rows[0].id, STOREFRONT_A1);
});

test('tanpa konteks: 0 baris dan TIDAK melempar error', async () => {
  const rows = await withoutTenantContext(pool, (tx) => tx.query('SELECT id FROM companies'));
  assert.equal(rows.rowCount, 0);
});

test('INSERT lintas tenant ditolak RLS', async () => {
  await assert.rejects(
    () =>
      withTenantContext(pool, { tenantId: TENANT_A }, (tx) =>
        tx.query(
          `INSERT INTO companies (id, tenant_id, legal_name, display_name, status, created_by)
           VALUES ('01900000-0000-7000-8000-00000000f0fe', $1, 'PT X', 'PT X', 'ACTIVE', '01900000-0000-7000-8000-00000000f0fe')`,
          [TENANT_B],
        ),
      ),
    /row-level security/i,
  );
});

test('konteks tidak bocor ke pemakaian koneksi berikutnya (pool reuse)', async () => {
  // Jalankan beberapa kali agar koneksi yang sama dipakai ulang dari pool.
  for (let i = 0; i < 6; i += 1) {
    const inside = await withTenantContext(pool, { tenantId: TENANT_A }, (tx) =>
      tx.query('SELECT id FROM companies'),
    );
    assert.equal(inside.rowCount, 2, `iterasi ${i}: di dalam konteks harus 2 baris`);

    const outside = await withoutTenantContext(pool, (tx) => tx.query('SELECT id FROM companies'));
    assert.equal(outside.rowCount, 0, `iterasi ${i}: konteks bocor ke luar transaksi`);
  }
});

test('konteks di-reset walau callback melempar error', async () => {
  await assert.rejects(
    () =>
      withTenantContext(pool, { tenantId: TENANT_A }, async () => {
        throw new Error('boom');
      }),
    /boom/,
  );
  const outside = await withoutTenantContext(pool, (tx) => tx.query('SELECT id FROM companies'));
  assert.equal(outside.rowCount, 0);
});

test('currentTenantContext membaca konteks aktif', async () => {
  const ctx = await withTenantContext(pool, { tenantId: TENANT_A, companyId: COMPANY_A1 }, (tx) =>
    currentTenantContext(tx),
  );
  assert.deepEqual(ctx, { tenantId: TENANT_A, companyId: COMPANY_A1 });
});

test('tenantId bukan UUID ditolak sebelum menyentuh database', async () => {
  await assert.rejects(
    () => withTenantContext(pool, { tenantId: 'bukan-uuid' }, (tx) => tx.query('SELECT 1')),
    /bukan UUID/,
  );
});

test('resolver domain berjalan tanpa konteks tenant', async () => {
  const rows = await withoutTenantContext(pool, (tx) =>
    tx.query('SELECT tenant_id, company_id, storefront_id FROM resolve_storefront_by_host($1)', [
      DOMAIN_A1,
    ]),
  );
  assert.equal(rows.rowCount, 1);
  assert.equal(rows.rows[0].tenant_id, TENANT_A);
  assert.equal(rows.rows[0].storefront_id, STOREFRONT_A1);
});
