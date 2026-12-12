#!/usr/bin/env node
/**
 * Schema lint — R0-07.
 *
 * Membaca katalog PostgreSQL (bukan file migration), sehingga yang diperiksa
 * adalah schema yang BENAR-BENAR terpasang. Dipakai di CI setelah migration
 * diterapkan ke database sementara.
 *
 * Aturan L-1..L-5 berasal dari docs/data-model.md §9.8 (daftar wajib gagal).
 * Aturan L-6..L-9 berasal dari invariant ERD §6 (trigger) dan §7 (RLS) yang
 * tidak bisa ditegakkan CHECK dan karenanya harus dijaga lint.
 *
 * Pemakaian:
 *   DATABASE_URL=postgres://... node scripts/schema-lint.mjs
 *   node scripts/schema-lint.mjs --json
 *
 * Exit code 0 = lolos, 1 = ada pelanggaran, 2 = error operasional.
 */
import pg from 'pg';

const { Client } = pg;

// ---------------------------------------------------------------------------
// Allowlist — SATU tempat, eksplisit, beralasan.
// ---------------------------------------------------------------------------

/** Tabel platform: sah tidak punya tenant_id. */
const PLATFORM_TABLES = new Set([
  'plans',
  'tenants',
  'platform_roles',
  'platform_role_assignments',
  'module_definitions',
  'config_parameter_definitions',
  'permissions',
  'users',
  'user_credentials',
  'mfa_recovery_codes',
]);

/** Tabel tenant-scoped yang sah tidak punya company_id (bukan tabel transaksi). */
const TENANT_ONLY_TABLES = new Set([
  // `companies` ADALAH tabel company: ia tenant-scoped dan tidak punya company_id.
  'companies',
  'tenant_entitlements',
  'tenant_memberships',
  'roles',
  'role_permissions',
  'role_assignments',
  'sessions',
  'inbox_processed_events',
]);

/** Tabel transaksi: WAJIB punya company_id. */
const TRANSACTION_TABLES = new Set([
  'company_memberships',
  'branches',
  'channels',
  'storefronts',
  'storefront_domains',
  'module_settings',
  'config_parameters',
  'document_sequences',
  'outbox_events',
  'idempotency_records',
  'audit_logs',
  'job_runs',
]);

/** Tabel yang WAJIB punya trigger append-only (ERD §6). */
const APPEND_ONLY_TABLES = new Set(['audit_logs', 'outbox_events', 'mfa_recovery_codes']);

/** Tabel yang WAJIB RLS aktif + FORCE (ERD §7). */
const RLS_REQUIRED_TABLES = new Set([
  'tenant_entitlements',
  'companies',
  'tenant_memberships',
  'company_memberships',
  'roles',
  'role_permissions',
  'role_assignments',
  'sessions',
  'branches',
  'channels',
  'storefronts',
  'storefront_domains',
  'module_settings',
  'config_parameters',
  'document_sequences',
  'outbox_events',
  'inbox_processed_events',
  'idempotency_records',
  'audit_logs',
  'job_runs',
]);

/** Kolom uang: presisi wajib NUMERIC(19,4). */
const MONEY_COLUMNS = new Set([
  'total_amount',
  'subtotal',
  'amount',
  'value',
  'inventory_value',
  'average_cost',
  'unit_cost',
  'balance_value_after',
  'value_delta',
]);

// ---------------------------------------------------------------------------
// Query katalog
// ---------------------------------------------------------------------------
const Q = {
  tables: `
    SELECT c.relname AS table_name,
           c.relrowsecurity AS rls_enabled,
           c.relforcerowsecurity AS rls_forced
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relkind = 'r'
     ORDER BY c.relname`,

  // pg_attribute, BUKAN information_schema.columns: information_schema hanya
  // menampilkan kolom tabel yang boleh diakses role yang terhubung. Lint harus
  // melihat schema apa adanya, termasuk tabel yang baru dibuat role lain.
  columns: `
    SELECT c.relname AS table_name,
           a.attname AS column_name,
           format_type(a.atttypid, a.atttypmod) AS data_type,
           t.typname AS udt_name,
           CASE WHEN t.typname = 'numeric' THEN
             (a.atttypmod - 4) / 65536
           END AS numeric_precision,
           CASE WHEN t.typname = 'numeric' THEN
             (a.atttypmod - 4) % 65536
           END AS numeric_scale
      FROM pg_attribute a
      JOIN pg_class c ON c.oid = a.attrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_type t ON t.oid = a.atttypid
     WHERE n.nspname = 'public'
       AND c.relkind = 'r'
       AND a.attnum > 0
       AND NOT a.attisdropped`,

  fks: `
    SELECT con.conname AS constraint_name,
           src.relname AS table_name,
           ARRAY(
             SELECT a.attname
               FROM unnest(con.conkey) WITH ORDINALITY AS k(attnum, ord)
               JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.attnum
              ORDER BY k.ord
           ) AS columns,
           tgt.relname AS target_table,
           ARRAY(
             SELECT a.attname
               FROM unnest(con.confkey) WITH ORDINALITY AS k(attnum, ord)
               JOIN pg_attribute a ON a.attrelid = con.confrelid AND a.attnum = k.attnum
              ORDER BY k.ord
           ) AS target_columns
      FROM pg_constraint con
      JOIN pg_class src ON src.oid = con.conrelid
      JOIN pg_class tgt ON tgt.oid = con.confrelid
      JOIN pg_namespace n ON n.oid = src.relnamespace
     WHERE con.contype = 'f' AND n.nspname = 'public'`,

  triggers: `
    SELECT c.relname AS table_name, t.tgname
      FROM pg_trigger t
      JOIN pg_class c ON c.oid = t.tgrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE NOT t.tgisinternal AND n.nspname = 'public'`,

  policies: `
    SELECT tablename AS table_name, policyname
      FROM pg_policies WHERE schemaname = 'public'`,

  checks: `
    SELECT c.relname AS table_name, con.conname AS constraint_name, pg_get_constraintdef(con.oid) AS def
      FROM pg_constraint con
      JOIN pg_class c ON c.oid = con.conrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE con.contype = 'c' AND n.nspname = 'public'`,

  pks: `
    SELECT c.relname AS table_name,
           ARRAY(
             SELECT a.attname
               FROM unnest(con.conkey) WITH ORDINALITY AS k(attnum, ord)
               JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.attnum
              ORDER BY k.ord
           ) AS columns
      FROM pg_constraint con
      JOIN pg_class c ON c.oid = con.conrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE con.contype = 'p' AND n.nspname = 'public'`,
};

// ---------------------------------------------------------------------------
// Aturan
// ---------------------------------------------------------------------------
function runLint(cat) {
  const violations = [];
  const add = (rule, table, message) => violations.push({ rule, table, message });

  const colsByTable = new Map();
  for (const c of cat.columns) {
    if (!colsByTable.has(c.table_name)) colsByTable.set(c.table_name, []);
    colsByTable.get(c.table_name).push(c);
  }
  const has = (t, col) => (colsByTable.get(t) ?? []).some((c) => c.column_name === col);
  const tableNames = cat.tables.map((t) => t.table_name);

  // L-1 — tabel bisnis tanpa tenant_id
  for (const t of tableNames) {
    if (PLATFORM_TABLES.has(t)) continue;
    if (!has(t, 'tenant_id')) {
      add('L-1', t, 'tabel bisnis tanpa kolom tenant_id (dan tidak ada di allowlist platform)');
    }
  }

  // L-2 — tabel transaksi tanpa company_id
  for (const t of tableNames) {
    if (PLATFORM_TABLES.has(t) || TENANT_ONLY_TABLES.has(t)) continue;
    if (!has(t, 'company_id')) {
      add('L-2', t, 'tabel transaksi tanpa kolom company_id (dan tidak ada di allowlist tenant-only)');
    }
  }

  // L-3 — FK ke tabel company-scoped wajib komposit (tenant_id, company_id, ...)
  const companyScoped = new Set(
    tableNames.filter((t) => has(t, 'tenant_id') && has(t, 'company_id')),
  );
  for (const fk of cat.fks) {
    if (!companyScoped.has(fk.target_table)) continue;
    if (!companyScoped.has(fk.table_name)) continue; // sumber platform-scoped: bukan urusan L-3
    const cols = fk.columns;
    const composite =
      cols.includes('tenant_id') && cols.includes('company_id') && cols.length >= 3;
    if (!composite) {
      add(
        'L-3',
        fk.table_name,
        `FK ${fk.constraint_name} → ${fk.target_table} tidak komposit (kolom: ${cols.join(', ')})`,
      );
    }
  }

  // L-4 — kolom quantity* di inventory_cost_balances
  if (colsByTable.has('inventory_cost_balances')) {
    for (const c of colsByTable.get('inventory_cost_balances')) {
      if (/^quantity/i.test(c.column_name)) {
        add('L-4', 'inventory_cost_balances', `kolom ${c.column_name} dilarang (TIDAK ADA kolom quantity)`);
      }
    }
  }

  // L-5 — float/double untuk uang atau quantity
  for (const c of cat.columns) {
    const isFloat = ['double precision', 'real'].includes(c.data_type) || ['float4', 'float8'].includes(c.udt_name);
    if (!isFloat) continue;
    const looksMoney = MONEY_COLUMNS.has(c.column_name) || /(amount|price|cost|value|total|subtotal|balance)/i.test(c.column_name);
    const looksQty = /(quantity|qty)/i.test(c.column_name);
    if (looksMoney || looksQty) {
      add('L-5', c.table_name, `kolom ${c.column_name} bertipe ${c.data_type} — uang/quantity wajib NUMERIC`);
    }
  }

  // L-6 — tabel append-only wajib punya trigger
  const triggersByTable = new Map();
  for (const t of cat.triggers) {
    if (!triggersByTable.has(t.table_name)) triggersByTable.set(t.table_name, []);
    triggersByTable.get(t.table_name).push(t.tgname);
  }
  for (const t of APPEND_ONLY_TABLES) {
    if (!tableNames.includes(t)) continue;
    if (!(triggersByTable.get(t) ?? []).length) {
      add('L-6', t, 'tabel append-only tanpa trigger penjaga UPDATE/DELETE');
    }
  }

  // L-7 — RLS aktif + FORCE + minimal satu policy
  const policiesByTable = new Map();
  for (const p of cat.policies) {
    if (!policiesByTable.has(p.table_name)) policiesByTable.set(p.table_name, []);
    policiesByTable.get(p.table_name).push(p.policyname);
  }
  for (const t of RLS_REQUIRED_TABLES) {
    const meta = cat.tables.find((x) => x.table_name === t);
    if (!meta) continue;
    if (!meta.rls_enabled) add('L-7', t, 'RLS tidak aktif');
    if (!meta.rls_forced) add('L-7', t, 'RLS tidak FORCE (owner tabel akan melewati policy)');
    if (!(policiesByTable.get(t) ?? []).length) add('L-7', t, 'RLS aktif tetapi tidak ada policy');
  }

  // L-8 — kolom status wajib punya CHECK yang menyebut daftar nilai
  for (const c of cat.columns) {
    if (c.column_name !== 'status') continue;
    const checks = (cat.checks ?? []).filter((k) => k.table_name === c.table_name);
    // pg_get_constraintdef menormalkan `status IN ('A','B')` menjadi
    // `CHECK ((status = ANY (ARRAY['A'::text, 'B'::text])))`, jadi yang dicari
    // adalah pembandingan terhadap daftar literal, bukan kata "IN".
    const guarded = checks.some(
      (k) =>
        /status/i.test(k.def) &&
        (/= ANY \(ARRAY\[/i.test(k.def) || /IN \(/i.test(k.def)),
    );
    if (!guarded) {
      add('L-8', c.table_name, 'kolom status tanpa CHECK (status IN (...))');
    }
  }

  // L-9 — PK wajib uuid (kecuali tabel ledger berurutan yang memakai bigint identity)
  const BIGINT_PK_ALLOWED = new Set(['inventory_cost_ledger']);
  // PK komposit sah bila salah satu kolomnya uuid (tabel dedupe/join).
  const COMPOSITE_PK_ALLOWED = new Set(['inbox_processed_events']);
  for (const pk of cat.pks) {
    if (BIGINT_PK_ALLOWED.has(pk.table_name)) continue;
    const cols = (colsByTable.get(pk.table_name) ?? []).filter((c) => pk.columns.includes(c.column_name));
    if (COMPOSITE_PK_ALLOWED.has(pk.table_name) && cols.some((c) => c.udt_name === 'uuid')) continue;
    for (const c of cols) {
      if (c.udt_name !== 'uuid') {
        add('L-9', pk.table_name, `PK ${c.column_name} bertipe ${c.udt_name} — wajib uuid (UUIDv7)`);
      }
    }
  }

  return violations;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
const url = process.env.DATABASE_URL;
if (!url) {
  console.error('DATABASE_URL wajib di-set');
  process.exit(2);
}

const client = new Client({ connectionString: url });
try {
  await client.connect();
  const cat = {};
  for (const [k, sql] of Object.entries(Q)) {
    cat[k] = (await client.query(sql)).rows;
  }
  // `pg` mengembalikan kolom array Postgres sebagai string literal
  // ("{a,b}"), bukan array JS. Normalisasi sekali di sini.
  const toArray = (v) =>
    Array.isArray(v)
      ? v
      : typeof v === 'string'
        ? v.replace(/^\{|\}$/g, '').split(',').filter(Boolean)
        : [];
  for (const fk of cat.fks) {
    fk.columns = toArray(fk.columns);
    fk.target_columns = toArray(fk.target_columns);
  }
  for (const pk of cat.pks) pk.columns = toArray(pk.columns);
  const violations = runLint(cat);
  const asJson = process.argv.includes('--json');

  if (asJson) {
    console.log(JSON.stringify({ tables: cat.tables.length, violations }, null, 2));
  } else {
    console.log(`schema-lint: ${cat.tables.length} tabel diperiksa, ${violations.length} pelanggaran`);
    for (const v of violations) {
      console.log(`  ✗ ${v.rule}  ${v.table}: ${v.message}`);
    }
    if (!violations.length) console.log('  ✓ semua aturan L-1..L-9 lolos');
  }
  process.exit(violations.length ? 1 : 0);
} catch (err) {
  console.error('schema-lint gagal:', err.message);
  process.exit(2);
} finally {
  await client.end().catch(() => {});
}
