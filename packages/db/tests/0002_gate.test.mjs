/**
 * Gate skema R0 — L-4, L-7, INV-15, E-07, nama constraint.
 *
 * Sebelum revisi ini, `schema-lint.mjs` memakai penomoran yang BERTABRAKAN
 * dengan kontrak 06-checklist-dor.md §5:
 *   lint L-4 = "kolom quantity* di inventory_cost_balances"  (kontrak: FK tenant_id)
 *   lint L-7 = "RLS aktif + FORCE + policy"                  (kontrak: UNIQUE komposit)
 * Akibatnya "0 pelanggaran" tidak membuktikan L-4/L-7 kontrak, dan 7 tabel
 * company_id-nullable tanpa FK tenant_id + 11 tabel tanpa UNIQUE komposit
 * lolos tanpa terdeteksi. File ini mengunci arti kontrak dengan uji langsung
 * ke katalog PostgreSQL, bukan ke teks migration.
 *
 * Prasyarat: migration 0001 + 0002 sudah diterapkan.
 *   DATABASE_URL=postgres://postgres@127.0.0.1:5432/solva_gate node --test tests/0002_gate.test.mjs
 *
 * Dijalankan sebagai role privileged: yang diperiksa adalah KATALOG, dan
 * INSERT INV-15 harus bisa mencapai constraint (bukan ditolak RLS lebih dulu).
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

before(async () => {
  db = new Client({ connectionString: url });
  await db.connect();
});

after(async () => {
  await db?.end().catch(() => {});
});

// ---------------------------------------------------------------------------
// Helper katalog
// ---------------------------------------------------------------------------
async function fkColumns(table, target) {
  const { rows } = await db.query(
    `SELECT con.conname,
            ARRAY(
              SELECT a.attname
                FROM unnest(con.conkey) WITH ORDINALITY AS k(attnum, ord)
                JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.attnum
               ORDER BY k.ord
            ) AS cols
       FROM pg_constraint con
       JOIN pg_class c ON c.oid = con.conrelid
       JOIN pg_class t ON t.oid = con.confrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE con.contype = 'f' AND n.nspname = 'public'
        AND c.relname = $1 AND t.relname = $2`,
    [table, target],
  );
  return rows.map((r) => ({
    name: r.conname,
    cols: Array.isArray(r.cols)
      ? r.cols
      : String(r.cols)
          .replace(/^\{|\}$/g, '')
          .split(',')
          .filter(Boolean),
  }));
}

async function uniqueColumnSets(table) {
  const { rows } = await db.query(
    `SELECT ARRAY(
              SELECT a.attname
                FROM unnest(ix.indkey) WITH ORDINALITY AS k(attnum, ord)
                JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = k.attnum
               ORDER BY k.ord
            ) AS cols
       FROM pg_index ix
       JOIN pg_class c ON c.oid = ix.indrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname = $1 AND ix.indisunique`,
    [table],
  );
  return rows.map((r) =>
    Array.isArray(r.cols)
      ? r.cols
      : String(r.cols)
          .replace(/^\{|\}$/g, '')
          .split(',')
          .filter(Boolean),
  );
}

// ---------------------------------------------------------------------------
// L-4 — FK terpisah tenant_id → tenants(id) pada tabel company_id nullable
// ---------------------------------------------------------------------------
const L4_TABLES = [
  'audit_logs',
  'config_parameters',
  'idempotency_records',
  'module_settings',
  'outbox_events',
  'role_assignments',
  'sessions',
];

for (const t of L4_TABLES) {
  test(`L-4 ${t}: punya FK satu kolom tenant_id → tenants(id)`, async () => {
    const fks = await fkColumns(t, 'tenants');
    const single = fks.find((f) => f.cols.length === 1 && f.cols[0] === 'tenant_id');
    assert.ok(
      single,
      `${t} tidak punya FK (tenant_id) → tenants(id). FK komposit (tenant_id, company_id) ` +
        `memakai MATCH SIMPLE: saat company_id NULL, tenant_id tidak diperiksa sama sekali (INV-15).`,
    );
  });
}

// ---------------------------------------------------------------------------
// L-7 — UNIQUE (tenant_id, company_id, id) pada setiap tabel company-scoped
// ---------------------------------------------------------------------------
const L7_TABLES = [
  'audit_logs',
  'company_memberships',
  'config_parameters',
  'document_sequences',
  'idempotency_records',
  'job_runs',
  'module_settings',
  'outbox_events',
  'role_assignments',
  'sessions',
  'storefront_domains',
];

test('L-7: 11 tabel company-scoped punya UNIQUE (tenant_id, company_id, id)', async () => {
  const missing = [];
  for (const t of L7_TABLES) {
    const sets = await uniqueColumnSets(t);
    const ok = sets.some(
      (c) => c.length === 3 && c[0] === 'tenant_id' && c[1] === 'company_id' && c[2] === 'id',
    );
    if (!ok) missing.push(t);
  }
  assert.deepEqual(
    missing,
    [],
    `tabel tanpa UNIQUE (tenant_id, company_id, id): ${missing.join(', ')} — ` +
      `unique ini adalah target FK komposit; tanpanya isolasi company hanya janji di kode`,
  );
});

// ---------------------------------------------------------------------------
// INV-15 — tenant_id palsu + company_id NULL harus DITOLAK
// ---------------------------------------------------------------------------
test('INV-15: module_settings (tenant_id palsu, company_id NULL) ditolak', async () => {
  const FAKE_TENANT = '01900000-0000-7000-8000-00000000dead';
  const MODULE = 'gate-inv15';
  const ID = '01900000-0000-7000-8000-000000000a15';

  // Modul scope TENANT: company_id NULL SAH, jadi yang diuji murni FK tenant_id.
  await db.query(
    `INSERT INTO module_definitions (id, module_key, scope, default_state, available_from)
     VALUES ('01900000-0000-7000-8000-0000000000d1', $1, 'TENANT', 'ACTIVE', 'R0')
     ON CONFLICT (module_key) DO NOTHING`,
    [MODULE],
  );

  await assert.rejects(
    db.query(
      `INSERT INTO module_settings (id, tenant_id, company_id, module_key, state, created_by)
       VALUES ($1, $2, NULL, $3, 'ACTIVE', $4)`,
      [ID, FAKE_TENANT, MODULE, ID],
    ),
    (err) => {
      assert.match(String(err.message), /foreign key constraint|violates foreign key/i);
      return true;
    },
    'INSERT dengan tenant_id yang tidak ada di tenants DITERIMA — celah MATCH SIMPLE masih terbuka',
  );
});

test('INV-15 kontrol positif: tenant_id sah + company_id NULL diterima', async () => {
  const MODULE = 'gate-inv15';
  const TENANT = '01900000-0000-7000-8000-0000000000a1';
  const ID = '01900000-0000-7000-8000-000000000a16';

  await db.query(
    `INSERT INTO plans (id, code, name) VALUES ('01900000-0000-7000-8000-000000000001','STARTER','Starter')
     ON CONFLICT (id) DO NOTHING`,
  );
  await db.query(
    `INSERT INTO tenants (id, slug, name, plan_id, status)
     VALUES ($1, 'gate-a', 'Gate A', '01900000-0000-7000-8000-000000000001', 'ACTIVE')
     ON CONFLICT (id) DO NOTHING`,
    [TENANT],
  );

  await db.query(
    `INSERT INTO module_settings (id, tenant_id, company_id, module_key, state, created_by)
     VALUES ($1, $2, NULL, $3, 'ACTIVE', $4)
     ON CONFLICT (id) DO NOTHING`,
    [ID, TENANT, MODULE, ID],
  );

  const { rows } = await db.query('SELECT count(*)::int AS n FROM module_settings WHERE id = $1', [
    ID,
  ]);
  assert.equal(rows[0].n, 1, 'kontrol positif gagal: baris sah tidak tersimpan — FK terlalu ketat');
});

// ---------------------------------------------------------------------------
// E-07 — recorded_at tidak boleh mendahului occurred_at
// ---------------------------------------------------------------------------
test('E-07: outbox_events recorded_at < occurred_at ditolak', async () => {
  const TENANT = '01900000-0000-7000-8000-0000000000a1';
  const ID = '01900000-0000-7000-8000-000000000e07';

  await assert.rejects(
    db.query(
      `INSERT INTO outbox_events
         (id, tenant_id, company_id, event_type, aggregate_type, aggregate_id, payload, occurred_at, recorded_at)
       VALUES ($1, $2, NULL, 'gate.e07', 'agg', $3, '{}'::jsonb, now(), now() - interval '1 hour')`,
      [ID, TENANT, '01900000-0000-7000-8000-000000000e08'],
    ),
    (err) => {
      assert.match(String(err.message), /recorded_after_occurred|check constraint/i);
      return true;
    },
    'INSERT recorded_at=now()-1h DITERIMA — CHECK recorded_at >= occurred_at hilang',
  );
});

test('E-07 kontrol positif: recorded_at = occurred_at diterima', async () => {
  const TENANT = '01900000-0000-7000-8000-0000000000a1';
  const ID = '01900000-0000-7000-8000-000000000e09';

  await db.query(
    `INSERT INTO outbox_events
       (id, tenant_id, company_id, event_type, aggregate_type, aggregate_id, payload, occurred_at, recorded_at)
     VALUES ($1, $2, NULL, 'gate.e07', 'agg', $3, '{}'::jsonb, now(), now())
     ON CONFLICT (id) DO NOTHING`,
    [ID, TENANT, '01900000-0000-7000-8000-000000000e0a'],
  );

  const { rows } = await db.query('SELECT count(*)::int AS n FROM outbox_events WHERE id = $1', [
    ID,
  ]);
  assert.equal(rows[0].n, 1, 'kontrol positif gagal: event sah tidak tersimpan');
});

// ---------------------------------------------------------------------------
// Nama constraint eksplisit (08-verifikasi.md §3)
// ---------------------------------------------------------------------------
test('config_parameters_parameter_key_fk: nama eksplisit, tidak terpotong 63 karakter', async () => {
  const { rows } = await db.query(
    `SELECT con.conname, length(con.conname) AS len
       FROM pg_constraint con
       JOIN pg_class c ON c.oid = con.conrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE con.contype = 'f' AND n.nspname = 'public' AND c.relname = 'config_parameters'
        AND con.conname = 'config_parameters_parameter_key_fk'`,
  );
  assert.equal(
    rows.length,
    1,
    'constraint config_parameters_parameter_key_fk tidak ada dengan nama eksplisit',
  );
  assert.ok(rows[0].len <= 63, `nama constraint ${rows[0].len} karakter — melewati batas 63`);
});
