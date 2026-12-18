/**
 * DEF-R1A-08 (issue #77) — migration 0008: WITH CHECK tabel R0 membatasi company.
 *
 * Membuktikan LANGSUNG di PostgreSQL, sebagai `app_rw` (FORCE RLS):
 *   W-01  Setiap tabel public yang punya tenant_id + company_id memakai policy
 *         dengan WITH CHECK identik dengan USING (tidak ada tulis yang tak terbaca).
 *   W-02  Konteks company A1: INSERT baris company A2 (tenant sama) ditolak 42501.
 *   W-03  Konteks company A1: INSERT baris ber-company_id NULL ditolak 42501.
 *   W-04  Konteks company A1: UPDATE yang memindahkan baris ke company A2 ditolak
 *         (regresi; sudah ditolak sebelum 0008).
 *   W-05  Konteks company A1: INSERT baris company A1 sendiri diterima.
 *   W-06  Konteks tenant saja (company kosong): INSERT company mana pun dalam
 *         tenant diterima — perilaku provisioning/seed tidak berubah (DEF-03).
 *   W-07  Konteks tenant A: INSERT baris tenant B tetap ditolak.
 *   W-08  Konteks company A1: UPDATE TANPA predikat kolom yang memindahkan baris
 *         ke company A2 ditolak (lolos sebelum 0008 — W-04 tidak membuktikannya).
 *   W-09  Konteks company di-set string kosong (pola `withResolvedContext`)
 *         = seluruh tenant: INSERT company lain dan company NULL diterima.
 *
 * Prasyarat: bootstrap-roles + migration 0001…0008 sudah diterapkan.
 *   DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/solva \
 *     node --test tests/0008_r0_with_check_company.test.mjs
 *
 * Seed tenant/company memakai role privileged dan ON CONFLICT DO NOTHING, jadi
 * dapat dijalankan ulang. Setiap uji berjalan di transaksi yang selalu ROLLBACK.
 */
import process from 'node:process';
import console from 'node:console';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';

const { Client } = pg;

const url = process.env.DATABASE_URL;
if (!url) {
  console.error('DATABASE_URL wajib di-set');
  process.exit(2);
}

let db;

// Semua id berawalan ...c08... supaya tidak bertabrakan dengan fixture lain.
const id = (n) => `01900000-0000-7000-8000-000000c08${String(n).padStart(3, '0')}`;
const PLAN = id(1);
const TENANT_A = id(2);
const TENANT_B = id(3);
const CO_A1 = id(4);
const CO_A2 = id(5);
const CO_B1 = id(6);
const ACTOR = id(7);
const BR_A1 = id(10);

const q = (sql, params) => db.query(sql, params);

before(async () => {
  db = new Client({ connectionString: url });
  await db.connect();
  await q(
    `INSERT INTO plans (id, code, name) VALUES ($1, 'C08', 'DEF-R1A-08 fixture') ON CONFLICT (id) DO NOTHING`,
    [PLAN],
  );
  for (const [t, slug] of [
    [TENANT_A, 'c08-a'],
    [TENANT_B, 'c08-b'],
  ]) {
    await q(
      `INSERT INTO tenants (id, slug, name, plan_id, status)
       VALUES ($1, $2, $2, $3, 'ACTIVE') ON CONFLICT (id) DO NOTHING`,
      [t, slug, PLAN],
    );
  }
  for (const [tenant, company, legal] of [
    [TENANT_A, CO_A1, 'PT C08 A1'],
    [TENANT_A, CO_A2, 'PT C08 A2'],
    [TENANT_B, CO_B1, 'PT C08 B1'],
  ]) {
    await q(
      `INSERT INTO companies (id, tenant_id, legal_name, display_name, status, created_by)
       VALUES ($1, $2, $3, $3, 'ACTIVE', $4) ON CONFLICT (id) DO NOTHING`,
      [company, tenant, legal, ACTOR],
    );
  }
  await q(
    `INSERT INTO branches (id, tenant_id, company_id, code, name, created_by)
     VALUES ($1, $2, $3, 'C08-BR', 'Cabang C08 A1', $4) ON CONFLICT (id) DO NOTHING`,
    [BR_A1, TENANT_A, CO_A1, ACTOR],
  );
});

after(async () => {
  await db?.end().catch(() => {});
});

/** Jalankan fn sebagai app_rw dengan konteks yang diberikan, selalu ROLLBACK. */
async function asApp(ctx, fn) {
  await q('BEGIN');
  try {
    await q('SET LOCAL ROLE app_rw');
    if (ctx.tenant) await q(`SELECT set_config('app.tenant_id', $1, true)`, [ctx.tenant]);
    if (ctx.company) await q(`SELECT set_config('app.company_id', $1, true)`, [ctx.company]);
    return await fn();
  } finally {
    await q('ROLLBACK');
  }
}

/** Ditolak RLS (42501). */
async function rejectedByRls(promise, message) {
  await assert.rejects(
    promise,
    (err) => {
      assert.equal(
        err.code,
        '42501',
        `${message}: SQLSTATE 42501 diharapkan, dapat ${err.code} (${err.message})`,
      );
      return true;
    },
    message,
  );
}

const insertBranch = (branchId, tenant, company, code) =>
  q(
    `INSERT INTO branches (id, tenant_id, company_id, code, name, created_by)
     VALUES ($1, $2, $3, $4, $4, $5)`,
    [branchId, tenant, company, code, ACTOR],
  );

const insertAudit = (auditId, tenant, company) =>
  q(
    `INSERT INTO audit_logs (id, tenant_id, company_id, actor_type, action, resource_type, correlation_id)
     VALUES ($1, $2, $3, 'SYSTEM', 'c08.test', 'test', $1)`,
    [auditId, tenant, company],
  );

test('W-01: setiap tabel tenant_id + company_id punya WITH CHECK = USING', async () => {
  const { rows } = await q(`
    SELECT c.relname AS table_name,
           p.polname AS policy,
           pg_get_expr(p.polqual, p.polrelid) AS using_expr,
           pg_get_expr(p.polwithcheck, p.polrelid) AS check_expr
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
      LEFT JOIN pg_policy p ON p.polrelid = c.oid
     WHERE c.relkind = 'r'
       AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'tenant_id' AND NOT a.attisdropped)
       AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'company_id' AND NOT a.attisdropped)
     ORDER BY 1`);
  assert.ok(rows.length >= 26, `minimal 26 tabel company-scoped diharapkan, dapat ${rows.length}`);
  for (const r of rows) {
    assert.ok(r.policy, `${r.table_name}: tidak punya policy RLS`);
    assert.ok(r.check_expr, `${r.table_name}: policy tanpa WITH CHECK`);
    assert.equal(r.check_expr, r.using_expr, `${r.table_name}: WITH CHECK berbeda dari USING`);
    assert.match(
      r.check_expr,
      /app\.company_id/,
      `${r.table_name}: WITH CHECK tidak membatasi company`,
    );
  }
});

test('W-02: konteks company A1 tidak dapat INSERT baris company A2', async () => {
  await asApp({ tenant: TENANT_A, company: CO_A1 }, async () => {
    await rejectedByRls(
      insertBranch(id(20), TENANT_A, CO_A2, 'C08-X2'),
      'branches A2 dari konteks A1 DITERIMA',
    );
  });
  await asApp({ tenant: TENANT_A, company: CO_A1 }, async () => {
    await rejectedByRls(
      insertAudit(id(21), TENANT_A, CO_A2),
      'audit_logs A2 dari konteks A1 DITERIMA',
    );
  });
});

test('W-03: konteks company A1 tidak dapat INSERT baris ber-company_id NULL', async () => {
  await asApp({ tenant: TENANT_A, company: CO_A1 }, async () => {
    await rejectedByRls(
      insertAudit(id(22), TENANT_A, null),
      'audit_logs company NULL dari konteks A1 DITERIMA',
    );
  });
});

test('W-04: konteks company A1 tidak dapat memindahkan baris ke company A2', async () => {
  await asApp({ tenant: TENANT_A, company: CO_A1 }, async () => {
    // Sebelum 0008 kasus ini sudah ditolak: UPDATE dengan WHERE juga menguji
    // baris baru terhadap USING (policy SELECT). Uji ini menjaga agar tetap begitu.
    await rejectedByRls(
      q(`UPDATE branches SET company_id = $1 WHERE id = $2`, [CO_A2, BR_A1]),
      'UPDATE branches ke A2 dari konteks A1 DITERIMA',
    );
  });
});

test('W-05: konteks company A1 dapat INSERT baris company sendiri', async () => {
  await asApp({ tenant: TENANT_A, company: CO_A1 }, async () => {
    await insertBranch(id(30), TENANT_A, CO_A1, 'C08-OWN');
    await insertAudit(id(31), TENANT_A, CO_A1);
    const { rows } = await q(`SELECT count(*)::int AS n FROM branches WHERE id = $1`, [id(30)]);
    assert.equal(rows[0].n, 1);
  });
});

test('W-06: konteks tenant saja tetap dapat menulis company mana pun dalam tenant', async () => {
  await asApp({ tenant: TENANT_A }, async () => {
    await insertBranch(id(40), TENANT_A, CO_A2, 'C08-T2');
    await insertBranch(id(41), TENANT_A, CO_A1, 'C08-T1');
    await insertAudit(id(42), TENANT_A, null);
  });
});

test('W-07: konteks tenant A tetap tidak dapat menulis tenant B', async () => {
  await asApp({ tenant: TENANT_A }, async () => {
    await rejectedByRls(
      insertBranch(id(50), TENANT_B, CO_B1, 'C08-B'),
      'branches tenant B dari konteks A DITERIMA',
    );
  });
});

test('W-08: UPDATE tanpa predikat kolom tidak dapat memindahkan baris ke company A2', async () => {
  await asApp({ tenant: TENANT_A, company: CO_A1 }, async () => {
    // Tanpa WHERE, hanya WITH CHECK yang menguji baris baru: sebelum 0008 lolos.
    await rejectedByRls(
      q(`UPDATE branches SET company_id = $1`, [CO_A2]),
      'UPDATE tanpa WHERE ke A2 dari konteks A1 DITERIMA',
    );
  });
});

test('W-09: konteks company string kosong berarti seluruh tenant', async () => {
  await q('BEGIN');
  try {
    await q('SET LOCAL ROLE app_rw');
    await q(`SELECT set_config('app.tenant_id', $1, true)`, [TENANT_A]);
    await q(`SELECT set_config('app.company_id', '', true)`);
    await insertBranch(id(60), TENANT_A, CO_A2, 'C08-E2');
    await insertAudit(id(61), TENANT_A, null);
  } finally {
    await q('ROLLBACK');
  }
});
