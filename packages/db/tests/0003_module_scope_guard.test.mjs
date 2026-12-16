/**
 * DEF-04 (ADR-0042) — `module_settings_scope_guard` + `module_definitions_scope_guard`.
 *
 * Yang dibuktikan di sini, langsung ke PostgreSQL (bukan membaca teks migration):
 *   ADR-0042 §2: `module_settings.company_id IS NULL` HANYA sah untuk modul
 *   ber-scope PLATFORM atau TENANT. Modul ber-scope COMPANY wajib punya
 *   company_id terisi.
 *
 * Kenapa file terpisah dari 0002_gate.test.mjs:
 *   0002 menguji L-4/L-7/INV-15/E-07. DEF-04 adalah aturan lain dengan
 *   keputusan resmi sendiri (ADR-0042). Menggabungkannya membuat satu kegagalan
 *   tidak bisa dibedakan: apakah gate isolasi yang rusak, atau scope guard.
 *
 * Kenapa ada uji arah `module_definitions`:
 *   Trigger 0001 hanya menjaga sisi `module_settings`. Mengubah
 *   `module_definitions.scope` menjadi COMPANY saat sudah ada baris
 *   `module_settings` ber-company_id NULL DITERIMA sebelum 0003 — dan itu
 *   menghasilkan tepat keadaan yang dilarang ADR-0042. 0003 menutupnya.
 *
 * Prasyarat: migration 0001 + 0002 + 0003 sudah diterapkan.
 *   DATABASE_URL=postgres://postgres@127.0.0.1:5432/solva_gate \
 *     node --test tests/0003_module_scope_guard.test.mjs
 *
 * Dijalankan sebagai role privileged: yang diuji adalah perilaku trigger, dan
 * INSERT fixture harus bisa mencapai trigger (bukan ditolak RLS lebih dulu).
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

// Fixture tetap. Semua id/keys berawalan `def04.` supaya tidak bertabrakan
// dengan fixture 0002 (gate-inv15) atau 0001_negative (catalog/analytics).
const PLAN = '01900000-0000-7000-8000-0000000d0401';
const TENANT = '01900000-0000-7000-8000-0000000d0402';
const COMPANY = '01900000-0000-7000-8000-0000000d0403';

const MOD_COMPANY = 'def04.company';
const MOD_TENANT = 'def04.tenant';
const MOD_PLATFORM = 'def04.platform';
const MOD_EMPTY = 'def04.empty';
// Modul khusus uji UPDATE: `module_settings_uq` adalah UNIQUE NULLS NOT DISTINCT
// pada (tenant_id, company_id, module_key), jadi uji UPDATE tidak boleh memakai
// modul yang sudah punya baris (tenant, NULL, module_key) — itu bentrok unique,
// bukan menguji trigger.
const MOD_UPDATE = 'def04.update';

const DEF = {
  [MOD_COMPANY]: '01900000-0000-7000-8000-0000000d0411',
  [MOD_TENANT]: '01900000-0000-7000-8000-0000000d0412',
  [MOD_PLATFORM]: '01900000-0000-7000-8000-0000000d0413',
  [MOD_EMPTY]: '01900000-0000-7000-8000-0000000d0414',
  [MOD_UPDATE]: '01900000-0000-7000-8000-0000000d0415',
};

before(async () => {
  db = new Client({ connectionString: url });
  await db.connect();

  await db.query(
    `INSERT INTO plans (id, code, name) VALUES ($1, 'DEF04', 'DEF-04 fixture')
     ON CONFLICT (id) DO NOTHING`,
    [PLAN],
  );
  await db.query(
    `INSERT INTO tenants (id, slug, name, plan_id, status)
     VALUES ($1, 'def04-tenant', 'DEF-04 Tenant', $2, 'ACTIVE')
     ON CONFLICT (id) DO NOTHING`,
    [TENANT, PLAN],
  );
  await db.query(
    `INSERT INTO companies (id, tenant_id, legal_name, display_name, status, created_by)
     VALUES ($1, $2, 'PT DEF-04', 'PT DEF-04', 'ACTIVE', $3)
     ON CONFLICT (id) DO NOTHING`,
    [COMPANY, TENANT, COMPANY],
  );

  for (const [key, id] of Object.entries(DEF)) {
    const scope = key === MOD_COMPANY ? 'COMPANY' : key === MOD_PLATFORM ? 'PLATFORM' : 'TENANT';
    await db.query(
      `INSERT INTO module_definitions (id, module_key, scope, default_state, available_from)
       VALUES ($1, $2, $3, 'ACTIVE', 'R0')
       ON CONFLICT (module_key) DO NOTHING`,
      [id, key, scope],
    );
  }
});

after(async () => {
  await db?.end().catch(() => {});
});

/** Assert bahwa query ditolak dengan check_violation (23514) dan pesan cocok. */
async function rejectsCheckViolation(sql, params, pattern, message) {
  await assert.rejects(
    db.query(sql, params),
    (err) => {
      assert.equal(
        err.code,
        '23514',
        `kode SQLSTATE harus 23514 (check_violation), dapat ${err.code}`,
      );
      assert.match(String(err.message), pattern);
      return true;
    },
    message,
  );
}

// ---------------------------------------------------------------------------
// Arah 1 — module_settings: aturan ADR-0042 ditegakkan saat INSERT
// ---------------------------------------------------------------------------
test('DEF-04: COMPANY + company_id NULL DITOLAK', async () => {
  await rejectsCheckViolation(
    `INSERT INTO module_settings (id, tenant_id, company_id, module_key, state, created_by)
     VALUES ('01900000-0000-7000-8000-0000000d0421', $1, NULL, $2, 'ACTIVE', '01900000-0000-7000-8000-0000000d0421')`,
    [TENANT, MOD_COMPANY],
    /berscope COMPANY: company_id wajib diisi/,
    'modul COMPANY dengan company_id NULL DITERIMA — ADR-0042 dilanggar',
  );
});

test('DEF-04: COMPANY + company_id terisi DITERIMA', async () => {
  const ID = '01900000-0000-7000-8000-0000000d0422';
  await db.query(
    `INSERT INTO module_settings (id, tenant_id, company_id, module_key, state, created_by)
     VALUES ($1, $2, $3, $4, 'ACTIVE', $1)
     ON CONFLICT (id) DO NOTHING`,
    [ID, TENANT, COMPANY, MOD_COMPANY],
  );
  const { rows } = await db.query('SELECT count(*)::int AS n FROM module_settings WHERE id = $1', [
    ID,
  ]);
  assert.equal(rows[0].n, 1, 'kontrol positif gagal: modul COMPANY yang sah tidak tersimpan');
});

test('DEF-04: TENANT + company_id NULL DITERIMA', async () => {
  const ID = '01900000-0000-7000-8000-0000000d0423';
  await db.query(
    `INSERT INTO module_settings (id, tenant_id, company_id, module_key, state, created_by)
     VALUES ($1, $2, NULL, $3, 'ACTIVE', $1)
     ON CONFLICT (id) DO NOTHING`,
    [ID, TENANT, MOD_TENANT],
  );
  const { rows } = await db.query('SELECT count(*)::int AS n FROM module_settings WHERE id = $1', [
    ID,
  ]);
  assert.equal(
    rows[0].n,
    1,
    'kontrol positif gagal: modul TENANT dengan company_id NULL tidak tersimpan',
  );
});

test('DEF-04: PLATFORM + company_id NULL DITERIMA', async () => {
  const ID = '01900000-0000-7000-8000-0000000d0424';
  await db.query(
    `INSERT INTO module_settings (id, tenant_id, company_id, module_key, state, created_by)
     VALUES ($1, $2, NULL, $3, 'ACTIVE', $1)
     ON CONFLICT (id) DO NOTHING`,
    [ID, TENANT, MOD_PLATFORM],
  );
  const { rows } = await db.query('SELECT count(*)::int AS n FROM module_settings WHERE id = $1', [
    ID,
  ]);
  assert.equal(
    rows[0].n,
    1,
    'kontrol positif gagal: modul PLATFORM dengan company_id NULL tidak tersimpan',
  );
});

test('DEF-04: TENANT + company_id terisi DITOLAK', async () => {
  await rejectsCheckViolation(
    `INSERT INTO module_settings (id, tenant_id, company_id, module_key, state, created_by)
     VALUES ('01900000-0000-7000-8000-0000000d0425', $1, $2, $3, 'ACTIVE', '01900000-0000-7000-8000-0000000d0425')`,
    [TENANT, COMPANY, MOD_TENANT],
    /berscope TENANT: company_id harus NULL/,
    'modul TENANT dengan company_id terisi DITERIMA — baris tidak akan pernah dibaca resolver',
  );
});

test('DEF-04: module_key tak terdaftar DITOLAK', async () => {
  await rejectsCheckViolation(
    `INSERT INTO module_settings (id, tenant_id, company_id, module_key, state, created_by)
     VALUES ('01900000-0000-7000-8000-0000000d0426', $1, NULL, 'def04.ghost', 'ACTIVE', '01900000-0000-7000-8000-0000000d0426')`,
    [TENANT],
    /tidak terdaftar di module_definitions/,
    'module_key tak terdaftar DITERIMA — FR-006 tidak ditegakkan',
  );
});

// ---------------------------------------------------------------------------
// Arah 2 — module_settings: aturan ditegakkan saat UPDATE
// ---------------------------------------------------------------------------
test('DEF-04: UPDATE baris TENANT sah menjadi company_id terisi DITOLAK', async () => {
  const ID = '01900000-0000-7000-8000-0000000d0427';
  await db.query(
    `INSERT INTO module_settings (id, tenant_id, company_id, module_key, state, created_by)
     VALUES ($1, $2, NULL, $3, 'ACTIVE', $1)
     ON CONFLICT (id) DO NOTHING`,
    [ID, TENANT, MOD_UPDATE],
  );

  await rejectsCheckViolation(
    `UPDATE module_settings SET company_id = $1 WHERE id = $2`,
    [COMPANY, ID],
    /berscope TENANT: company_id harus NULL/,
    'UPDATE yang membuat baris TENANT tidak sah DITERIMA — trigger hanya menjaga INSERT',
  );
});

// ---------------------------------------------------------------------------
// Arah 3 — module_definitions: celah yang ditutup 0003
// ---------------------------------------------------------------------------
test('DEF-04: scope TENANT→COMPANY saat ada setting company_id NULL DITOLAK', async () => {
  // Baris TENANT sah sudah ada dari test sebelumnya (id ...0423).
  await rejectsCheckViolation(
    `UPDATE module_definitions SET scope = 'COMPANY' WHERE module_key = $1`,
    [MOD_TENANT],
    /tidak bisa diubah ke scope COMPANY: \d+ baris module_settings ber-company_id NULL/,
    'perubahan scope yang meninggalkan baris company_id NULL DITERIMA — celah DEF-04 masih terbuka',
  );
});

test('DEF-04: scope COMPANY→TENANT saat ada setting company_id terisi DITOLAK', async () => {
  // Baris COMPANY sah sudah ada dari test sebelumnya (id ...0422).
  await rejectsCheckViolation(
    `UPDATE module_definitions SET scope = 'TENANT' WHERE module_key = $1`,
    [MOD_COMPANY],
    /tidak bisa diubah ke scope TENANT: \d+ baris module_settings ber-company_id terisi/,
    'perubahan scope yang meninggalkan baris company_id terisi DITERIMA — arah sebaliknya bocor',
  );
});

test('DEF-04: scope TENANT→COMPANY tanpa baris setting DITERIMA', async () => {
  // Modul tanpa satu pun baris module_settings: perubahan scope tidak membuat
  // baris apa pun menjadi tidak sah, jadi harus diterima. Tanpa kontrol positif
  // ini, trigger yang menolak SEMUA perubahan scope akan lolos uji.
  await db.query(
    `INSERT INTO module_definitions (id, module_key, scope, default_state, available_from)
     VALUES ($1, $2, 'TENANT', 'ACTIVE', 'R0')
     ON CONFLICT (module_key) DO NOTHING`,
    [DEF[MOD_EMPTY], MOD_EMPTY],
  );

  await db.query(`UPDATE module_definitions SET scope = 'COMPANY' WHERE module_key = $1`, [
    MOD_EMPTY,
  ]);

  const { rows } = await db.query('SELECT scope FROM module_definitions WHERE module_key = $1', [
    MOD_EMPTY,
  ]);
  assert.equal(rows[0].scope, 'COMPANY', 'kontrol positif gagal: perubahan scope yang sah ditolak');
});

test('DEF-04: scope di luar PLATFORM/TENANT/COMPANY DITOLAK', async () => {
  await assert.rejects(
    db.query(`UPDATE module_definitions SET scope = 'GLOBAL' WHERE module_key = $1`, [
      MOD_PLATFORM,
    ]),
    (err) => {
      assert.equal(err.code, '23514', `kode SQLSTATE harus 23514, dapat ${err.code}`);
      assert.match(String(err.message), /module_definitions_scope_ck/);
      return true;
    },
    'scope GLOBAL DITERIMA — constraint nilai sah hilang',
  );
});

// ---------------------------------------------------------------------------
// Bentuk objek database — trigger benar-benar terpasang, bukan hanya fungsinya
// ---------------------------------------------------------------------------
test('DEF-04: kedua trigger terpasang pada tabel yang benar', async () => {
  const { rows } = await db.query(
    `SELECT c.relname, tg.tgname
       FROM pg_trigger tg
       JOIN pg_class c ON c.oid = tg.tgrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE NOT tg.tgisinternal
        AND n.nspname = 'public'
        AND tg.tgname IN ('module_settings_scope_guard','module_definitions_scope_guard')
      ORDER BY c.relname`,
  );
  const pairs = rows.map((r) => `${r.relname}.${r.tgname}`);
  assert.deepEqual(
    pairs,
    [
      'module_definitions.module_definitions_scope_guard',
      'module_settings.module_settings_scope_guard',
    ],
    `trigger DEF-04 tidak terpasang lengkap: ${pairs.join(', ') || '(tidak ada)'}`,
  );
});
