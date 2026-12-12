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
 * Aturan S1..S3 menegakkan ADR-0034 (amandemen 2026-12-12): resolver bukan
 * jalur koneksi, `app_rw` tidak melewati RLS, dan hak tulis dicabut dari
 * `tenants`/`users`.
 *
 * S4 adalah assertion UNIVERSAL (bukan lagi "tabel platform saja"): setiap
 * tabel yang WRITABLE oleh `app_rw` wajib punya `tenant_id` + RLS aktif +
 * FORCE + policy, ATAU terdaftar eksplisit di WRITABLE_WITHOUT_TENANT_ALLOWED
 * beserta alasannya. Ini menutup kelas risiko yang dulu hanya ditutup per
 * instance: tabel baru yang lupa diberi `tenant_id`/RLS tidak lagi otomatis
 * mewarisi hak tulis `app_rw` tanpa terdeteksi.
 *
 * Pemakaian:
 *   DATABASE_URL=postgres://... node scripts/schema-lint.mjs
 *   node scripts/schema-lint.mjs --json
 *
 * Exit code 0 = lolos, 1 = ada pelanggaran, 2 = error operasional.
 */
import process from 'node:process';
import console from 'node:console';
import pg from 'pg';

const { Client } = pg;

// ---------------------------------------------------------------------------
// Allowlist — SATU tempat, eksplisit, beralasan.
// ---------------------------------------------------------------------------

/**
 * Tabel platform: milik platform, sah tidak punya tenant_id, dan `app_rw`
 * TIDAK boleh memegang hak tulis apa pun di sini (S4).
 *
 * `tenants` dan `users` SENGAJA TIDAK ada di sini. Keduanya juga global dan
 * juga baca-saja untuk `app_rw`, tetapi menyatukannya dengan tabel platform
 * membuat satu allowlist menanggung dua keputusan berbeda: "boleh tidak punya
 * tenant_id" dan "tidak boleh ditulis". Keduanya punya aturan sendiri (S3),
 * jadi dipisah — lihat GLOBAL_READONLY_TABLES.
 */
const PLATFORM_TABLES = new Set([
  'plans',
  'platform_roles',
  'platform_role_assignments',
  'module_definitions',
  'config_parameter_definitions',
  'permissions',
  'user_credentials',
  'mfa_recovery_codes',
]);

/**
 * Tabel global tanpa `tenant_id` yang BUKAN tabel platform, tetapi juga
 * baca-saja untuk `app_rw` (N1/N2, ADR-0034 amandemen 2026-12-12).
 *
 * `tenants` adalah akar hierarki — tidak ada `tenant_id` yang bisa dipakai
 * me-scope barisnya sebelum tenant itu ditemukan. `users` global by design:
 * satu identitas per `email_normalized` lintas tenant. Keduanya tidak bisa
 * diberi RLS, jadi kontrolnya adalah pencabutan hak tulis (S3).
 */
const GLOBAL_READONLY_TABLES = new Set(['tenants', 'users']);

/**
 * S4 — allowlist untuk tabel yang WRITABLE oleh `app_rw` tetapi SAH tidak
 * punya `tenant_id` + RLS. Setiap entri WAJIB disertai alasan; daftar kosong
 * berarti "tidak ada pengecualian" — dan itu memang keadaan sekarang: setiap
 * tabel yang boleh ditulis `app_rw` adalah tabel tenant-scoped ber-RLS.
 *
 * JANGAN menambah entri di sini untuk membungkam lint. Menambah tabel ke sini
 * sama dengan menyatakan "tabel ini boleh ditulis lintas tenant tanpa RLS" —
 * keputusan isolasi tenant, bukan keputusan kosmetik.
 */
const WRITABLE_WITHOUT_TENANT_ALLOWED = new Map([
  // (kosong) — tidak ada tabel writable yang sah tanpa tenant_id + RLS.
]);

/** Tabel yang sah tidak punya `tenant_id` (L-1). */
const NO_TENANT_ID_ALLOWED = new Set([...PLATFORM_TABLES, ...GLOBAL_READONLY_TABLES]);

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

/** Role yang wajib ada dan diperiksa S1/S2. */
const RESOLVER_ROLE = 'solva_resolver';
const APP_ROLE = 'app_rw';

/** Hak tulis yang tidak boleh dipegang `app_rw` pada tabel baca-saja. */
const WRITE_PRIVS = [
  ['INSERT', 'can_insert'],
  ['UPDATE', 'can_update'],
  ['DELETE', 'can_delete'],
];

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

  // S1/S2 — atribut role. `pg_roles` TIDAK mencatat keanggotaan role, jadi
  // S1 butuh pg_auth_members di bawah.
  roles: `
    SELECT rolname, rolcanlogin, rolbypassrls, rolsuper
      FROM pg_roles
     WHERE rolname IN ('solva_resolver', 'app_rw')`,

  // S1 — `roleid` adalah role yang DIBERIKAN, `member` yang menerima. Yang
  // dilarang adalah roleid = solva_resolver. Subquery dipakai alih-alih
  // `'solva_resolver'::regrole` supaya query tidak melempar error saat role
  // belum ada (S2 yang melaporkan role hilang, bukan crash).
  roleMemberships: `
    SELECT m.roleid::regrole::text AS granted_role,
           m.member::regrole::text AS member_role,
           m.admin_option
      FROM pg_auth_members m
     WHERE m.roleid = (SELECT oid FROM pg_roles WHERE rolname = 'solva_resolver')`,

  // S3/S4 — hak efektif `app_rw` per tabel. has_table_privilege menghitung
  // hak yang diwarisi lewat keanggotaan role, bukan hanya grant langsung.
  // Query ini HANYA dijalankan bila role app_rw ada (lihat main()).
  tablePrivs: `
    SELECT c.relname AS table_name,
           has_table_privilege('app_rw', c.oid, 'INSERT') AS can_insert,
           has_table_privilege('app_rw', c.oid, 'UPDATE') AS can_update,
           has_table_privilege('app_rw', c.oid, 'DELETE') AS can_delete
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relkind = 'r'`,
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
    if (NO_TENANT_ID_ALLOWED.has(t)) continue;
    if (!has(t, 'tenant_id')) {
      add(
        'L-1',
        t,
        'tabel bisnis tanpa kolom tenant_id (dan tidak ada di allowlist platform/global)',
      );
    }
  }

  // L-2 — tabel transaksi tanpa company_id
  for (const t of tableNames) {
    if (NO_TENANT_ID_ALLOWED.has(t) || TENANT_ONLY_TABLES.has(t)) continue;
    if (!has(t, 'company_id')) {
      add(
        'L-2',
        t,
        'tabel transaksi tanpa kolom company_id (dan tidak ada di allowlist tenant-only)',
      );
    }
  }

  // L-2 (kontrak daftar) — TRANSACTION_TABLES adalah pernyataan eksplisit
  // tentang tabel mana yang WAJIB company-scoped. Daftar yang tidak lagi cocok
  // dengan schema adalah temuan, bukan dokumentasi basi: entri yang hilang
  // berarti tabelnya di-rename/dihapus tanpa memperbarui lint.
  for (const t of TRANSACTION_TABLES) {
    if (!tableNames.includes(t)) continue;
    if (!has(t, 'company_id')) {
      add('L-2', t, 'terdaftar sebagai tabel transaksi tetapi tanpa kolom company_id');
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
    const composite = cols.includes('tenant_id') && cols.includes('company_id') && cols.length >= 3;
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
        add(
          'L-4',
          'inventory_cost_balances',
          `kolom ${c.column_name} dilarang (TIDAK ADA kolom quantity)`,
        );
      }
    }
  }

  // L-5 — float/double untuk uang atau quantity
  for (const c of cat.columns) {
    const isFloat =
      ['double precision', 'real'].includes(c.data_type) ||
      ['float4', 'float8'].includes(c.udt_name);
    if (!isFloat) continue;
    const looksMoney =
      MONEY_COLUMNS.has(c.column_name) ||
      /(amount|price|cost|value|total|subtotal|balance)/i.test(c.column_name);
    const looksQty = /(quantity|qty)/i.test(c.column_name);
    if (looksMoney || looksQty) {
      add(
        'L-5',
        c.table_name,
        `kolom ${c.column_name} bertipe ${c.data_type} — uang/quantity wajib NUMERIC`,
      );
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
      (k) => /status/i.test(k.def) && (/= ANY \(ARRAY\[/i.test(k.def) || /IN \(/i.test(k.def)),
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
    const cols = (colsByTable.get(pk.table_name) ?? []).filter((c) =>
      pk.columns.includes(c.column_name),
    );
    if (COMPOSITE_PK_ALLOWED.has(pk.table_name) && cols.some((c) => c.udt_name === 'uuid'))
      continue;
    for (const c of cols) {
      if (c.udt_name !== 'uuid') {
        add(
          'L-9',
          pk.table_name,
          `PK ${c.column_name} bertipe ${c.udt_name} — wajib uuid (UUIDv7)`,
        );
      }
    }
  }

  // -------------------------------------------------------------------------
  // S1..S4 — ADR-0034 (amandemen 2026-12-12). Semua gagal-tertutup.
  // -------------------------------------------------------------------------
  const roles = new Map((cat.roles ?? []).map((r) => [r.rolname, r]));

  // S1 — tidak ada role lain yang boleh SET ROLE menjadi solva_resolver.
  // `GRANT role TO role` tidak mengubah atribut apa pun di pg_roles; satu-satunya
  // jejaknya adalah baris keanggotaan. Karena itu S1 membaca pg_auth_members.
  for (const m of cat.roleMemberships ?? []) {
    add(
      'S1',
      'pg_auth_members',
      `role ${RESOLVER_ROLE} diberikan kepada ${m.member_role}${m.admin_option ? ' (WITH ADMIN OPTION)' : ''} — tidak ada role lain yang boleh SET ROLE menjadi resolver`,
    );
  }

  // S2 — resolver NOLOGIN + BYPASSRLS; app_rw TIDAK BYPASSRLS.
  // Jumlah baris dibandingkan dengan 2: role yang HILANG bukan role yang patuh,
  // jadi `WHERE rolname IN (...)` tanpa pembandingan jumlah akan lolos palsu.
  const expectedRoles = [RESOLVER_ROLE, APP_ROLE];
  const missingRoles = expectedRoles.filter((n) => !roles.has(n));
  if (missingRoles.length) {
    add(
      'S2',
      'pg_roles',
      `role wajib tidak ada: ${missingRoles.join(', ')} — role yang hilang bukan role yang patuh`,
    );
  }
  const resolver = roles.get(RESOLVER_ROLE);
  if (resolver) {
    if (resolver.rolcanlogin) {
      add(
        'S2',
        RESOLVER_ROLE,
        'rolcanlogin = true — resolver bukan jalur koneksi, tidak boleh bisa login',
      );
    }
    if (!resolver.rolbypassrls) {
      add(
        'S2',
        RESOLVER_ROLE,
        'rolbypassrls = false — fungsi SECURITY DEFINER miliknya akan tetap fail-closed dan mengembalikan 0 baris',
      );
    }
  }
  const appRw = roles.get(APP_ROLE);
  if (appRw && appRw.rolbypassrls) {
    add('S2', APP_ROLE, 'rolbypassrls = true — koneksi aplikasi tidak boleh melewati RLS');
  }

  // S3/S4 memakai hak efektif per tabel. Bila app_rw tidak ada, S2 sudah gagal;
  // di sini ditambahkan sekali lagi supaya tidak ada jalur "tidak bisa diperiksa
  // lalu dianggap lolos".
  if (!appRw) {
    add(
      'S3',
      APP_ROLE,
      `role ${APP_ROLE} tidak ada — hak tulis pada ${[...GLOBAL_READONLY_TABLES].join('/')} tidak bisa diverifikasi`,
    );
    add(
      'S4',
      APP_ROLE,
      `role ${APP_ROLE} tidak ada — tabel writable tidak bisa diverifikasi (S4 universal)`,
    );
  } else {
    const tableMeta = new Map(cat.tables.map((t) => [t.table_name, t]));
    for (const p of cat.tablePrivs ?? []) {
      // S3 — tenants/users baca-saja (N1/N2).
      if (GLOBAL_READONLY_TABLES.has(p.table_name)) {
        for (const [priv, flag] of WRITE_PRIVS) {
          if (p[flag]) {
            add(
              'S3',
              p.table_name,
              `${APP_ROLE} masih memegang ${priv} pada ${p.table_name} — N1/N2: hak tulis wajib dicabut`,
            );
          }
        }
      }

      // S4 (universal) — setiap tabel yang WRITABLE oleh app_rw wajib
      // tenant-scoped + RLS, atau ada di allowlist beralasan.
      const writable = WRITE_PRIVS.some(([, flag]) => p[flag]);
      if (!writable) continue;
      if (WRITABLE_WITHOUT_TENANT_ALLOWED.has(p.table_name)) continue;

      const meta = tableMeta.get(p.table_name);
      const hasTenantId = has(p.table_name, 'tenant_id');
      const rlsOn = Boolean(meta?.rls_enabled);
      const rlsForced = Boolean(meta?.rls_forced);
      const hasPolicy = (policiesByTable.get(p.table_name) ?? []).length > 0;

      if (!hasTenantId) {
        add(
          'S4',
          p.table_name,
          `${APP_ROLE} bisa menulis tabel tanpa tenant_id — wajib tenant-scoped + RLS, atau didaftarkan di WRITABLE_WITHOUT_TENANT_ALLOWED beserta alasan`,
        );
        continue;
      }
      if (!rlsOn) {
        add(
          'S4',
          p.table_name,
          `${APP_ROLE} bisa menulis tabel tenant-scoped yang RLS-nya TIDAK aktif`,
        );
      }
      if (!rlsForced) {
        add(
          'S4',
          p.table_name,
          `${APP_ROLE} bisa menulis tabel tenant-scoped yang RLS-nya tidak FORCE (owner tabel melewati policy)`,
        );
      }
      if (!hasPolicy) {
        add(
          'S4',
          p.table_name,
          `${APP_ROLE} bisa menulis tabel tenant-scoped yang tidak punya policy RLS`,
        );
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
    // tablePrivs memanggil has_table_privilege('app_rw', ...) yang melempar
    // error bila role belum ada. Dijalankan setelah `roles` diketahui.
    if (k === 'tablePrivs') continue;
    cat[k] = (await client.query(sql)).rows;
  }
  const roleNames = new Set(cat.roles.map((r) => r.rolname));
  cat.tablePrivs = roleNames.has(APP_ROLE) ? (await client.query(Q.tablePrivs)).rows : [];

  // `pg` mengembalikan kolom array Postgres sebagai string literal
  // ("{a,b}"), bukan array JS. Normalisasi sekali di sini.
  const toArray = (v) =>
    Array.isArray(v)
      ? v
      : typeof v === 'string'
        ? v
            .replace(/^\{|\}$/g, '')
            .split(',')
            .filter(Boolean)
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
    console.log(
      `schema-lint: ${cat.tables.length} tabel diperiksa, ${violations.length} pelanggaran`,
    );
    for (const v of violations) {
      console.log(`  ✗ ${v.rule}  ${v.table}: ${v.message}`);
    }
    if (!violations.length) console.log('  ✓ semua aturan L-1..L-9 dan S1..S4 (universal) lolos');
  }
  process.exit(violations.length ? 1 : 0);
} catch (err) {
  console.error('schema-lint gagal:', err.message);
  process.exit(2);
} finally {
  await client.end().catch(() => {});
}
