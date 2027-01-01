/**
 * R1a S6a — migration 0012 (akuntansi inti), bagian database.
 *
 * Kontrak docs/contracts/r1a/06-erd-akuntansi.md §2 dan §9, dibuktikan LANGSUNG di PostgreSQL:
 *   AT-ACC-01  Provisioning akuntansi: akun Lampiran B (saldo normal/kontra), KAS + BANK-1,
 *              mapping wajib R1a, periode dari first_period_start s.d. akhir tahun buku
 *              (tahun buku pertama pendek); idempotent.
 *   AT-ACC-02  Mapping (DB): tipe/kontra sesuai purpose, akun detail ACTIVE, control eksklusif,
 *              satu akun per kas/bank, append-only kecuali penutupan, purpose wajib selalu
 *              terpetakan saat commit, maker-checker usulan.
 *   AT-ACC-03  Akun (DB): struktur beku, kelompok/parent/saldo normal/kontra, nonaktif ditolak
 *              bila dipetakan atau header berisi akun aktif, tidak ada DELETE.
 *   AT-ACC-07  Jurnal (DB): tidak seimbang, satu baris, akun header/nonaktif, UPDATE/DELETE
 *              POSTED, baris tambahan ke jurnal lama, MANUAL ke control account — ditolak.
 *              Kunci posting sumber dan satu reversal per jurnal.
 *   AT-ACC-08  Kunci tahun buku: posting pertama mengunci; kunci tidak dapat dilepas;
 *              bulan tahun buku dan first_period_start beku setelah terkunci.
 *   AT-ACC-09  RLS: akun/jurnal company/tenant lain tidak terlihat dan tidak dapat ditulis;
 *              posting_policy_versions baca-saja untuk app_rw; pengesahan append-only.
 *
 * Prasyarat: bootstrap-roles + migration 0001…0012.
 *   DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/solva \
 *     node --test tests/0012_accounting_core.test.mjs
 *
 * Fixture di-commit di `before` (id …c12…, idempotent); tiap uji di transaksi yang di-ROLLBACK.
 * Data sintetis.
 */
import process from 'node:process';
import console from 'node:console';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomInt, randomUUID } from 'node:crypto';
import pg from 'pg';

const { Client } = pg;

const url = process.env.DATABASE_URL;
if (!url) {
  console.error('DATABASE_URL wajib di-set');
  process.exit(2);
}

let db;
const q = (sql, params) => db.query(sql, params);

const id = (n) => `01900000-0000-7000-8000-000000c12${String(n).padStart(3, '0')}`;
const PLAN = id(1);
const TENANT_A = id(2);
const TENANT_B = id(3);
const CO_A1 = id(4);
const CO_A2 = id(5);
const CO_B1 = id(6);
const ACTOR = id(7);
const ACTOR_2 = id(8);
const POLICY_V1 = '00000000-0000-7000-8000-0000000001a1';
const TENANTS = [
  [TENANT_A, CO_A1],
  [TENANT_A, CO_A2],
  [TENANT_B, CO_B1],
];
const tenantOf = (co) => (co === CO_B1 ? TENANT_B : TENANT_A);

let seq = 100;
const nextId = () => id(seq++);

before(async () => {
  db = new Client({ connectionString: url });
  await db.connect();
  await q('BEGIN');
  await q(
    `INSERT INTO plans (id, code, name) VALUES ($1, 'C12', 'S6a fixture') ON CONFLICT (id) DO NOTHING`,
    [PLAN],
  );
  for (const [t, slug] of [
    [TENANT_A, 'c12-a'],
    [TENANT_B, 'c12-b'],
  ]) {
    await q(
      `INSERT INTO tenants (id, slug, name, plan_id, status) VALUES ($1, $2, $2, $3, 'ACTIVE')
       ON CONFLICT (id) DO NOTHING`,
      [t, slug, PLAN],
    );
  }
  for (const [tenant, co] of TENANTS) {
    await q(
      `INSERT INTO companies (id, tenant_id, legal_name, display_name, status, created_by)
       VALUES ($1, $2, $3, $3, 'ACTIVE', $4) ON CONFLICT (id) DO NOTHING`,
      [co, tenant, `PT C12 ${co.slice(-3)}`, ACTOR],
    );
    await q(`SELECT accounting_provision_company($1, $2, $3, DATE '2026-12-10')`, [
      tenant,
      co,
      ACTOR,
    ]);
  }
  await q('COMMIT');
});

after(async () => {
  await db?.end().catch(() => {});
});

async function asApp(ctx) {
  await q('SET LOCAL ROLE app_rw');
  if (ctx.tenant) await q(`SELECT set_config('app.tenant_id', $1, true)`, [ctx.tenant]);
  if (ctx.company) await q(`SELECT set_config('app.company_id', $1, true)`, [ctx.company]);
}

async function rejects(promise, code, message, constraint) {
  await assert.rejects(
    promise,
    (err) => {
      assert.equal(
        err.code,
        code,
        `${message}: SQLSTATE ${code} diharapkan, dapat ${err.code} (${err.message})`,
      );
      if (constraint) {
        assert.equal(
          err.constraint,
          constraint,
          `${message}: constraint ${err.constraint} (${err.message})`,
        );
      }
      return true;
    },
    message,
  );
}

async function rejectsSp(fn, code, message, constraint) {
  await q('SAVEPOINT sp');
  try {
    await rejects(fn(), code, message, constraint);
  } finally {
    await q('ROLLBACK TO SAVEPOINT sp');
  }
}

/** Uji di transaksi yang selalu di-ROLLBACK. */
async function inTx(fn) {
  await q('BEGIN');
  try {
    await fn();
  } finally {
    await q('ROLLBACK');
  }
}

async function acc(co, code) {
  const { rows } = await q(`SELECT id FROM accounts WHERE company_id = $1 AND code = $2`, [
    co,
    code,
  ]);
  assert.equal(rows.length, 1, `akun ${code}`);
  return rows[0].id;
}

async function period(co) {
  const { rows } = await q(
    `SELECT id FROM accounting_periods WHERE company_id = $1 ORDER BY start_date LIMIT 1`,
    [co],
  );
  return rows[0].id;
}

/** Jurnal SYSTEM POSTED dengan baris [[kode akun, debit, kredit], …]. */
async function postSystem(co, lines, opts = {}) {
  const tenant = tenantOf(co);
  // Id acak: sebagian jurnal di-COMMIT, jadi run ulang di DB yang sama tidak boleh bentrok.
  const entryId = randomUUID();
  await q(
    `INSERT INTO journal_entries (id, tenant_id, company_id, journal_number, entry_type, status,
       effective_period_id, document_date, posted_at, description, source_type, source_id, source_version,
       posting_purpose, policy_version_id, request_hash, reversal_of_entry_id, correlation_id, created_by)
     VALUES ($1, $2, $3, $4, 'SYSTEM', 'POSTED', $5, DATE '2026-12-10', now(), 'uji', $6, $7, 1,
             $8, $9, repeat('a', 64), $10, $1, $11)`,
    [
      entryId,
      tenant,
      co,
      `JU-2026-${String(randomInt(1, 999999)).padStart(6, '0')}`,
      opts.periodId ?? (await period(co)),
      opts.sourceType ?? 'TEST',
      opts.sourceId ?? entryId,
      opts.purpose ?? 'P-12',
      POLICY_V1,
      opts.reversalOf ?? null,
      ACTOR,
    ],
  );
  await insertLines(co, entryId, lines);
  return entryId;
}

async function insertLines(co, entryId, lines, startNo = 1) {
  let n = startNo;
  for (const [code, debit, credit] of lines) {
    await q(
      `INSERT INTO journal_lines (id, tenant_id, company_id, journal_entry_id, line_no, account_id,
         debit, credit, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [randomUUID(), tenantOf(co), co, entryId, n++, await acc(co, code), debit, credit, ACTOR],
    );
  }
}

/** Jalankan constraint deferred sekarang, lalu kembalikan ke DEFERRED (mode bertahan lintas savepoint). */
async function immediate() {
  try {
    await q('SET CONSTRAINTS ALL IMMEDIATE');
  } finally {
    await q('SET CONSTRAINTS ALL DEFERRED').catch(() => {});
  }
}

/**
 * Periode yang diharapkan untuk tahun buku April: dari Desember 2026 s.d. akhir tahun buku yang
 * memuat hari ini di zona default company. Provisioning dan rebuild mengikuti tanggal berjalan,
 * jadi harapannya tidak boleh ditulis tetap. "Hari ini" dibaca dari database: `now()` tetap
 * sepanjang transaksi, sama dengan yang dipakai fungsi yang diuji.
 */
async function aprilPeriodsFromDec2026() {
  const { rows } = await q(`SELECT (now() AT TIME ZONE 'Asia/Jakarta')::date::text AS today`);
  const [year, month] = rows[0].today.split('-').map(Number);
  const lastStart = Date.UTC(month >= 4 ? year + 1 : year, 2, 1);
  const periods = [];
  for (let i = 0; Date.UTC(2026, 11 + i, 1) <= lastStart; i += 1) {
    const start = new Date(Date.UTC(2026, 11 + i, 1));
    const end = new Date(Date.UTC(2026, 12 + i, 0));
    const m = start.getUTCMonth() + 1;
    periods.push({
      fiscalYear: m >= 4 ? start.getUTCFullYear() : start.getUTCFullYear() - 1,
      periodNo: ((m + 8) % 12) + 1,
      start: start.toISOString().slice(0, 10),
      end: end.toISOString().slice(0, 10),
    });
  }
  return periods;
}

// ---------------------------------------------------------------------------
test('AT-ACC-01: provisioning akun, kas/bank, mapping wajib, periode; idempotent', async () => {
  const a = await q(
    `SELECT code, account_type, normal_balance, is_contra, is_header, parent_id IS NULL AS top,
            (SELECT p.code FROM accounts p WHERE p.id = a.parent_id) AS parent
       FROM accounts a WHERE company_id = $1 ORDER BY code`,
    [CO_A1],
  );
  assert.equal(a.rowCount, 54);
  const by = Object.fromEntries(a.rows.map((r) => [r.code, r]));
  assert.equal(by['8-0000'].normal_balance, null);
  assert.equal(by['8-0000'].is_header, true);
  assert.equal(by['8-1900'].normal_balance, 'BOTH');
  assert.equal(by['1-2190'].is_contra, true);
  assert.equal(by['1-2190'].normal_balance, 'CREDIT');
  assert.equal(by['4-1100'].is_contra, true);
  assert.equal(by['4-1100'].normal_balance, 'DEBIT');
  assert.equal(by['1-1400'].parent, '1-0000');
  assert.ok(a.rows.every((r) => r.is_header === r.top));

  const m = await q(
    `SELECT m.purpose, a.code, cb.code AS cb FROM account_mappings m
       JOIN accounts a ON a.id = m.account_id
       LEFT JOIN cash_bank_accounts cb ON cb.id = m.cash_bank_account_id
      WHERE m.company_id = $1 AND m.valid_to IS NULL ORDER BY m.purpose, cb.code`,
    [CO_A1],
  );
  assert.equal(m.rowCount, 18);
  const pm = m.rows.map((r) => `${r.purpose}:${r.code}${r.cb ? `:${r.cb}` : ''}`);
  for (const want of [
    'BANK:1-1201:BANK-1',
    'BANK:1-1100:KAS',
    'INVENTORY:1-1400',
    'ACCOUNTS_PAYABLE:2-1100',
    'ROUNDING_DIFFERENCE:8-1900',
    'OPENING_BALANCE_EQUITY:3-2000',
  ]) {
    assert.ok(pm.includes(want), `mapping ${want}`);
  }
  assert.ok(!pm.some((x) => x.startsWith('SALES_RETURNS') || x.startsWith('ACCOUNTS_RECEIVABLE')));

  const c = await q(`SELECT first_period_start::text FROM companies WHERE id = $1`, [CO_A1]);
  assert.equal(c.rows[0].first_period_start, '2026-12-01');

  // Tahun buku April: tahun buku pertama pendek Des 2026 – Mar 2027 (period_no 9–12).
  await inTx(async () => {
    const co = nextId();
    await q(
      `INSERT INTO companies (id, tenant_id, legal_name, display_name, status, fiscal_year_start_month, created_by)
       VALUES ($1, $2, $3, $3, 'ACTIVE', 4, $4)`,
      [co, TENANT_A, `PT C12 FY${co.slice(-4)}`, ACTOR],
    );
    await q(`SELECT accounting_provision_company($1, $2, $3, DATE '2026-12-20')`, [
      TENANT_A,
      co,
      ACTOR,
    ]);
    const before = await q(
      `SELECT (SELECT count(*) FROM accounts WHERE company_id = $1)::int AS a,
              (SELECT count(*) FROM account_mappings WHERE company_id = $1)::int AS m,
              (SELECT count(*) FROM cash_bank_accounts WHERE company_id = $1)::int AS cb`,
      [co],
    );
    const p = await q(
      `SELECT fiscal_year, period_no, start_date::text, end_date::text FROM accounting_periods
        WHERE company_id = $1 ORDER BY start_date`,
      [co],
    );
    assert.deepEqual(
      p.rows.map((r) => `${r.fiscal_year}/${r.period_no}:${r.start_date}..${r.end_date}`),
      (await aprilPeriodsFromDec2026()).map(
        (x) => `${x.fiscalYear}/${x.periodNo}:${x.start}..${x.end}`,
      ),
    );
    // Idempotent; parameter tanggal kedua diabaikan karena first_period_start sudah ada.
    await q(`SELECT accounting_provision_company($1, $2, $3, DATE '2025-01-01')`, [
      TENANT_A,
      co,
      ACTOR,
    ]);
    const after2 = await q(
      `SELECT (SELECT count(*) FROM accounts WHERE company_id = $1)::int AS a,
              (SELECT count(*) FROM account_mappings WHERE company_id = $1)::int AS m,
              (SELECT count(*) FROM cash_bank_accounts WHERE company_id = $1)::int AS cb`,
      [co],
    );
    assert.deepEqual(after2.rows[0], before.rows[0]);
    assert.deepEqual(before.rows[0], { a: 54, m: 18, cb: 2 });
  });
});

// ---------------------------------------------------------------------------
test('AT-ACC-02: mapping — tipe, kontra, control eksklusif, BANK unik, append-only, wajib', async () => {
  await inTx(async () => {
    const t = TENANT_A;
    const co = CO_A1;
    const ins = async (purpose, code, extra = {}) =>
      q(
        `INSERT INTO account_mappings (id, tenant_id, company_id, purpose, warehouse_id,
           cash_bank_account_id, account_id, version, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          nextId(),
          t,
          co,
          purpose,
          extra.wh ?? null,
          extra.cb ?? null,
          await acc(co, code),
          extra.version ?? 1,
          ACTOR,
        ],
      );

    await rejectsSp(
      () => ins('SALES_REVENUE', '6-1300'),
      '23514',
      'tipe salah',
      'account_mapping_type_match',
    );
    await rejectsSp(
      () => ins('SALES_RETURNS', '4-1000'),
      '23514',
      'kontra wajib',
      'account_mapping_type_match',
    );
    await rejectsSp(
      () => ins('COGS', '5-0000'),
      '23514',
      'akun header',
      'account_mapping_type_match',
    );
    await rejectsSp(
      () => ins('GRNI', '2-1100'),
      '23514',
      'dua purpose control',
      'account_mapping_control_exclusive',
    );
    await rejectsSp(
      () => ins('VAT_OUTPUT', '2-1300'),
      '23514',
      'non-control ke akun control',
      'account_mapping_control_exclusive',
    );
    await ins('SALES_RETURNS', '4-1100'); // R1b: boleh dipetakan, kontra sesuai

    // Override INVENTORY per gudang ke akun control INVENTORY yang sama: sah.
    const wh = await q(`SELECT id FROM warehouses WHERE company_id = $1 LIMIT 1`, [co]);
    if (wh.rowCount) await ins('INVENTORY', '1-1400', { wh: wh.rows[0].id });

    // Satu akun GL hanya untuk satu kas/bank.
    const cb = nextId();
    await q(
      `INSERT INTO cash_bank_accounts (id, tenant_id, company_id, code, kind, name, created_by)
       VALUES ($1, $2, $3, 'BANK-2', 'BANK', 'Bank 2', $4)`,
      [cb, t, co, ACTOR],
    );
    await rejectsSp(
      () => ins('BANK', '1-1100', { cb }),
      '23505',
      'akun BANK dipakai',
      'account_mappings_bank_account_uq',
    );
    await rejectsSp(
      () => ins('BANK', '1-1100'),
      '23514',
      'BANK tanpa kas/bank',
      'account_mappings_dimension_ck',
    );

    // Append-only.
    const inv = await q(
      `SELECT id FROM account_mappings WHERE company_id = $1 AND purpose = 'INVENTORY'
          AND warehouse_id IS NULL AND valid_to IS NULL`,
      [co],
    );
    const invId = inv.rows[0].id;
    await rejectsSp(
      async () =>
        q(`UPDATE account_mappings SET account_id = $2 WHERE id = $1`, [
          invId,
          await acc(co, '1-1410'),
        ]),
      '23514',
      'ubah akun',
      'account_mapping_append_only',
    );
    await rejectsSp(
      () => q(`DELETE FROM account_mappings WHERE id = $1`, [invId]),
      '23514',
      'hapus',
      'account_mapping_append_only',
    );

    // Tutup tanpa pengganti → ditolak saat commit (deferred).
    await rejectsSp(
      async () => {
        await q(`UPDATE account_mappings SET valid_to = now() WHERE id = $1`, [invId]);
        await immediate();
      },
      '23514',
      'purpose wajib tanpa mapping',
      'account_mapping_required',
    );
    // Tutup + versi baru: sah; penutupan kedua ditolak.
    await q('SAVEPOINT ok');
    await q(`UPDATE account_mappings SET valid_to = now() WHERE id = $1`, [invId]);
    await ins('INVENTORY', '1-1410', { version: 2 });
    await immediate();
    await rejectsSp(
      () => q(`UPDATE account_mappings SET valid_to = now() WHERE id = $1`, [invId]),
      '23514',
      'tutup dua kali',
      'account_mapping_append_only',
    );
    await q('ROLLBACK TO SAVEPOINT ok');

    // Maker-checker usulan.
    const req = nextId();
    await q(
      `INSERT INTO account_mapping_change_requests (id, tenant_id, company_id, purpose, account_id,
         reason, requested_by, created_by)
       VALUES ($1, $2, $3, 'COGS', $4, 'uji', $5, $5)`,
      [req, t, co, await acc(co, '5-1100'), ACTOR],
    );
    await rejectsSp(
      async () =>
        q(
          `INSERT INTO account_mapping_change_requests (id, tenant_id, company_id, purpose, account_id,
             reason, requested_by, created_by)
           VALUES ($1, $2, $3, 'COGS', $4, 'uji', $5, $5)`,
          [nextId(), t, co, await acc(co, '5-1000'), ACTOR],
        ),
      '23505',
      'dua usulan PENDING',
      'account_mapping_change_requests_pending_uq',
    );
    await rejectsSp(
      () =>
        q(
          `UPDATE account_mapping_change_requests
              SET status = 'REJECTED', decided_by = $2, decided_at = now() WHERE id = $1`,
          [req, ACTOR],
        ).then(() =>
          q(`UPDATE account_mapping_change_requests SET status = 'CANCELLED' WHERE id = $1`, [req]),
        ),
      '23514',
      'keputusan kedua',
      'account_mapping_change_request_immutable',
    );
    // Terapkan versi COGS baru yang sesuai usulan (5-1100), lalu uji keputusan.
    await q(
      `UPDATE account_mappings SET valid_to = now()
        WHERE company_id = $1 AND purpose = 'COGS' AND valid_to IS NULL`,
      [co],
    );
    await ins('COGS', '5-1100', { version: 2 });
    const applied = (
      await q(
        `SELECT id FROM account_mappings WHERE company_id = $1 AND purpose = 'COGS' AND valid_to IS NULL`,
        [co],
      )
    ).rows[0].id;
    const other = (
      await q(
        `SELECT id FROM account_mappings WHERE company_id = $1 AND purpose = 'SALES_REVENUE'`,
        [co],
      )
    ).rows[0].id;
    await rejectsSp(
      () =>
        q(
          `UPDATE account_mapping_change_requests SET status = 'APPLIED', decided_by = requested_by,
              decided_at = now(), applied_mapping_id = $2 WHERE id = $1`,
          [req, applied],
        ),
      '23514',
      'pengusul menyetujui sendiri tanpa SELF_APPROVED',
      'account_mapping_change_requests_maker_checker_ck',
    );
    await rejectsSp(
      () =>
        q(
          `UPDATE account_mapping_change_requests SET status = 'APPLIED', decided_by = $2,
              decided_at = now(), applied_mapping_id = $3 WHERE id = $1`,
          [req, ACTOR_2, other],
        ),
      '23514',
      'mapping diterapkan tidak sesuai usulan',
      'account_mapping_change_request_applied_match',
    );
    await q(
      `UPDATE account_mapping_change_requests SET status = 'APPLIED', decided_by = $2,
          decided_at = now(), applied_mapping_id = $3 WHERE id = $1`,
      [req, ACTOR_2, applied],
    );
  });
});

// ---------------------------------------------------------------------------
test('AT-ACC-03: akun — struktur beku, nonaktif terbatas, tanpa DELETE', async () => {
  await inTx(async () => {
    const t = TENANT_A;
    const co = CO_A1;
    const newAcc = (code, parentCode, extra = {}) =>
      acc(co, parentCode).then((parent) =>
        q(
          `INSERT INTO accounts (id, tenant_id, company_id, code, name, account_type, normal_balance,
             is_contra, is_header, parent_id, created_by)
           VALUES ($1, $2, $3, $4, 'Uji', $5, $6, $7, false, $8, $9)`,
          [nextId(), t, co, code, extra.type, extra.nb, extra.contra ?? false, parent, ACTOR],
        ),
      );
    await newAcc('6-3950', '6-0000', { type: 'EXPENSE', nb: 'DEBIT' });
    await newAcc('1-2290', '1-0000', { type: 'ASSET', nb: 'CREDIT', contra: true });
    await newAcc('8-1400', '8-0000', { type: 'OTHER', nb: 'CREDIT' });
    await rejectsSp(
      () => newAcc('6-3960', '1-0000', { type: 'EXPENSE', nb: 'DEBIT' }),
      '23514',
      'parent beda kelompok',
      'accounts_parent_header',
    );
    await rejectsSp(
      () => newAcc('6-3970', '6-3100', { type: 'EXPENSE', nb: 'DEBIT' }),
      '23514',
      'parent bukan header',
      'accounts_parent_header',
    );
    await rejectsSp(
      () => newAcc('6-3980', '6-0000', { type: 'ASSET', nb: 'DEBIT' }),
      '23514',
      'tipe ≠ kelompok',
      'accounts_type_ck',
    );
    await rejectsSp(
      () => newAcc('1-2390', '1-0000', { type: 'ASSET', nb: 'CREDIT' }),
      '23514',
      'saldo normal bukan kontra',
      'accounts_normal_balance_ck',
    );
    await rejectsSp(
      () => newAcc('8-1500', '8-0000', { type: 'OTHER', nb: 'DEBIT', contra: true }),
      '23514',
      'kontra kelompok 8',
      'accounts_contra_ck',
    );
    await rejectsSp(
      () => newAcc('8-1600', '8-0000', { type: 'OTHER', nb: null }),
      '23514',
      'detail tanpa saldo normal',
      'accounts_normal_balance_ck',
    );
    await rejectsSp(
      () =>
        q(
          `INSERT INTO accounts (id, tenant_id, company_id, code, name, account_type, normal_balance, is_header, created_by)
           VALUES ($1, $2, $3, '7-0000', 'x', 'OTHER', NULL, true, $4)`,
          [nextId(), t, co, ACTOR],
        ),
      '23514',
      'kelompok 7',
      'accounts_code_ck',
    );

    const inv = await acc(co, '1-1400');
    await q(`UPDATE accounts SET name = 'Persediaan Kopi' WHERE id = $1`, [inv]);
    await rejectsSp(
      () => q(`UPDATE accounts SET code = '1-1401' WHERE id = $1`, [inv]),
      '23514',
      'ubah kode',
      'accounts_immutable',
    );
    await rejectsSp(
      () => q(`UPDATE accounts SET status = 'INACTIVE' WHERE id = $1`, [inv]),
      '23514',
      'nonaktif dipetakan',
      'accounts_mapped_active',
    );
    await rejectsSp(
      async () =>
        q(`UPDATE accounts SET status = 'INACTIVE' WHERE id = $1`, [await acc(co, '6-0000')]),
      '23514',
      'header berisi akun aktif',
      'accounts_header_has_active_children',
    );
    await q(`UPDATE accounts SET status = 'INACTIVE' WHERE id = $1`, [await acc(co, '6-3900')]);

    await q('SAVEPOINT app');
    await asApp({ tenant: t, company: co });
    await rejects(q(`DELETE FROM accounts WHERE id = $1`, [inv]), '42501', 'app_rw DELETE akun');
    await q('ROLLBACK TO SAVEPOINT app');
  });
});

// ---------------------------------------------------------------------------
test('AT-ACC-07: jurnal — seimbang, akun postable, append-only, control, kunci sumber', async () => {
  await inTx(async () => {
    const co = CO_A1;
    await rejectsSp(
      async () => {
        await postSystem(co, [
          ['1-1400', '100', '0'],
          ['6-2100', '0', '90'],
        ]);
        await immediate();
      },
      '23514',
      'tidak seimbang',
      'journal_entry_balanced',
    );
    await rejectsSp(
      async () => {
        // Pemeriksaan header dijalankan lebih awal; baris sesudahnya tetap diperiksa (B-A).
        await postSystem(co, [
          ['1-1400', '50', '0'],
          ['6-2100', '0', '50'],
        ]);
        await q('SET CONSTRAINTS ALL IMMEDIATE');
        await insertLines(
          co,
          (
            await q(
              `SELECT id FROM journal_entries WHERE company_id = $1
                                          ORDER BY created_at DESC, id LIMIT 1`,
              [co],
            )
          ).rows[0].id,
          [['1-1400', '999', '0']],
          3,
        );
        await q('SET CONSTRAINTS ALL DEFERRED');
        await immediate();
      },
      '23514',
      'IMMEDIATE lalu baris tak seimbang',
      'journal_entry_balanced',
    );
    await rejectsSp(
      async () => {
        await postSystem(co, [['1-1400', '100', '0']]);
        await immediate();
      },
      '23514',
      'satu baris',
      'journal_entry_balanced',
    );
    await rejectsSp(
      () =>
        postSystem(co, [
          ['1-0000', '100', '0'],
          ['6-2100', '0', '100'],
        ]),
      '23514',
      'akun header',
      'journal_line_account_postable',
    );
    await rejectsSp(
      async () => {
        await q(`UPDATE accounts SET status = 'INACTIVE' WHERE id = $1`, [await acc(co, '6-3900')]);
        await postSystem(co, [
          ['6-3900', '100', '0'],
          ['1-1100', '0', '100'],
        ]);
      },
      '23514',
      'akun nonaktif',
      'journal_line_account_postable',
    );
    await rejectsSp(
      () =>
        postSystem(co, [
          ['1-1400', '100', '100'],
          ['6-2100', '0', '100'],
        ]),
      '23514',
      'debit dan kredit sekaligus',
      'journal_lines_amount_ck',
    );

    const e1 = await postSystem(
      co,
      [
        ['1-1400', '100.5', '0'],
        ['6-2100', '0', '100.5'],
      ],
      { sourceId: id(900) },
    );
    await immediate();
    await q('SAVEPOINT posted');
    await rejectsSp(
      () => q(`UPDATE journal_entries SET description = 'x' WHERE id = $1`, [e1]),
      '23514',
      'UPDATE posted',
      'journal_append_only',
    );
    await rejectsSp(
      () => q(`DELETE FROM journal_entries WHERE id = $1`, [e1]),
      '23514',
      'DELETE posted',
      'journal_append_only',
    );
    await rejectsSp(
      () => q(`DELETE FROM journal_lines WHERE journal_entry_id = $1`, [e1]),
      '23514',
      'DELETE baris',
      'journal_append_only',
    );
    await rejectsSp(
      () => q(`UPDATE journal_lines SET debit = 1 WHERE journal_entry_id = $1 AND debit > 0`, [e1]),
      '23514',
      'UPDATE baris',
      'journal_append_only',
    );
    // Kunci posting sumber dan satu reversal per jurnal.
    await rejectsSp(
      () =>
        postSystem(
          co,
          [
            ['1-1400', '1', '0'],
            ['6-2100', '0', '1'],
          ],
          { sourceId: id(900) },
        ),
      '23505',
      'kunci sumber ganda',
      'journal_entries_source_uq',
    );
    await postSystem(
      co,
      [
        ['6-2100', '100.5', '0'],
        ['1-1400', '0', '100.5'],
      ],
      { sourceId: id(901), reversalOf: e1 },
    );
    await rejectsSp(
      () =>
        postSystem(
          co,
          [
            ['6-2100', '1', '0'],
            ['1-1400', '0', '1'],
          ],
          { sourceId: id(902), reversalOf: e1 },
        ),
      '23505',
      'reversal kedua',
      'journal_entries_reversal_uq',
    );
  });

  // Baris tambahan ke jurnal POSTED dari transaksi lain ditolak.
  await q('BEGIN');
  let entry;
  try {
    entry = await postSystem(
      CO_A2,
      [
        ['1-1400', '5', '0'],
        ['6-2100', '0', '5'],
      ],
      { sourceId: randomUUID() },
    );
    await q('COMMIT');
  } catch (err) {
    await q('ROLLBACK');
    throw err;
  }
  await inTx(async () => {
    await rejectsSp(
      () =>
        insertLines(
          CO_A2,
          entry,
          [
            ['1-1400', '5', '0'],
            ['6-2100', '0', '5'],
          ],
          3,
        ),
      '23514',
      'baris ke jurnal lama',
      'journal_append_only',
    );
  });

  // MANUAL: control account ditolak, non-control sah (draft).
  await inTx(async () => {
    const co = CO_A1;
    const m = nextId();
    await q(
      `INSERT INTO journal_entries (id, tenant_id, company_id, entry_type, status, document_date,
         description, correlation_id, created_by)
       VALUES ($1, $2, $3, 'MANUAL', 'DRAFT', DATE '2026-12-10', 'manual', $1, $4)`,
      [m, TENANT_A, co, ACTOR],
    );
    await rejectsSp(
      () => insertLines(co, m, [['2-1100', '10', '0']]),
      '23514',
      'MANUAL ke control account',
      'journal_line_control_locked',
    );
    await insertLines(co, m, [
      ['6-3200', '10', '0'],
      ['1-1100', '0', '10'],
    ]);
    await q(`DELETE FROM journal_lines WHERE journal_entry_id = $1 AND line_no = 2`, [m]);
  });
});

// ---------------------------------------------------------------------------
test('AT-ACC-07b: append-only tidak dapat diakali; SYSTEM lengkap; MANUAL maker-checker', async () => {
  // Jurnal POSTED dari transaksi lain.
  await q('BEGIN');
  let entry;
  try {
    entry = await postSystem(
      CO_A1,
      [
        ['1-1400', '7', '0'],
        ['6-2100', '0', '7'],
      ],
      { sourceId: randomUUID() },
    );
    await q('COMMIT');
  } catch (err) {
    await q('ROLLBACK');
    throw err;
  }
  await inTx(async () => {
    await asApp({ tenant: TENANT_A, company: CO_A1 });
    // Replay ON CONFLICT DO NOTHING dengan id lama tidak membuka jurnal untuk baris baru.
    await q(
      `INSERT INTO journal_entries (id, tenant_id, company_id, journal_number, entry_type, status,
         effective_period_id, document_date, posted_at, description, source_type, source_id, source_version,
         posting_purpose, policy_version_id, request_hash, correlation_id, created_by)
       SELECT id, tenant_id, company_id, journal_number, entry_type, status, effective_period_id,
              document_date, posted_at, description, source_type, source_id, source_version,
              posting_purpose, policy_version_id, request_hash, correlation_id, created_by
         FROM journal_entries WHERE id = $1
       ON CONFLICT DO NOTHING`,
      [entry],
    );
    await rejectsSp(
      () =>
        insertLines(
          CO_A1,
          entry,
          [
            ['1-1400', '9', '0'],
            ['6-2100', '0', '9'],
          ],
          3,
        ),
      '23514',
      'baris setelah replay ON CONFLICT',
      'journal_append_only',
    );
    // posted_txid dari klien diabaikan.
    await rejectsSp(
      () =>
        q(`UPDATE journal_entries SET posted_txid = pg_current_xact_id() WHERE id = $1`, [entry]),
      '23514',
      'ubah posted_txid',
      'journal_append_only',
    );
  });

  await inTx(async () => {
    const co = CO_A1;
    const period = await (async () =>
      (await q(`SELECT id FROM accounting_periods WHERE company_id = $1 LIMIT 1`, [co])).rows[0]
        .id)();
    // SYSTEM tanpa source_version atau hash bukan SHA-256 hex.
    for (const [sv, hash, what] of [
      [null, 'a'.repeat(64), 'tanpa source_version'],
      [1, 'h', 'hash tidak sah'],
    ]) {
      await rejectsSp(
        () =>
          q(
            `INSERT INTO journal_entries (id, tenant_id, company_id, journal_number, entry_type, status,
               effective_period_id, document_date, posted_at, description, source_type, source_id, source_version,
               posting_purpose, policy_version_id, request_hash, correlation_id, created_by)
             VALUES ($1, $2, $3, 'JU-2026-900001', 'SYSTEM', 'POSTED', $4, current_date, now(), 'x', 'T', $1, $5,
                     'P', $6, $7, $1, $8)`,
            [nextId(), TENANT_A, co, period, sv, POLICY_V1, hash, ACTOR],
          ),
        '23514',
        what,
        'journal_entries_system_ck',
      );
    }
    // MANUAL langsung POSTED tanpa pengajuan/persetujuan.
    await rejectsSp(
      () =>
        q(
          `INSERT INTO journal_entries (id, tenant_id, company_id, journal_number, entry_type, status,
             effective_period_id, document_date, posted_at, description, correlation_id, created_by)
           VALUES ($1, $2, $3, 'JU-2026-900002', 'MANUAL', 'POSTED', $4, current_date, now(), 'x', $1, $5)`,
          [nextId(), TENANT_A, co, period, ACTOR],
        ),
      '23514',
      'MANUAL POSTED tanpa approval',
      // Sejak 0014 MANUAL wajib lahir sebagai DRAFT (trigger) sebelum CHECK approval.
      'journal_manual_transition',
    );
    // Draft → baris ke akun yang kemudian menjadi control → POSTED ditolak.
    const m = nextId();
    await q(
      `INSERT INTO journal_entries (id, tenant_id, company_id, entry_type, status, document_date,
         description, correlation_id, created_by)
       VALUES ($1, $2, $3, 'MANUAL', 'DRAFT', current_date, 'manual', $1, $4)`,
      [m, TENANT_A, co, ACTOR],
    );
    await insertLines(co, m, [
      ['1-1410', '10', '0'],
      ['1-1100', '0', '10'],
    ]);
    await q(
      `UPDATE journal_entries SET status = 'PENDING_APPROVAL', submitted_by = $2, submitted_at = now()
        WHERE id = $1`,
      [m, ACTOR],
    );
    await rejectsSp(
      () => insertLines(co, m, [['6-3200', '1', '0']], 3),
      '23514',
      'baris ke PENDING_APPROVAL',
      'journal_append_only',
    );
    await rejectsSp(
      () =>
        q(
          `UPDATE journal_entries SET status = 'POSTED', approved_by = $2, decided_by = $2,
              decided_at = now(), journal_number = 'JU-2026-900003',
              effective_period_id = $3, posted_at = now() WHERE id = $1`,
          [m, ACTOR, period],
        ),
      '23514',
      'penyetuju = pengaju tanpa SELF_APPROVED',
      'journal_entries_manual_approval_ck',
    );
    await q(
      `INSERT INTO account_mappings (id, tenant_id, company_id, purpose, account_id, version, created_by)
       VALUES ($1, $2, $3, 'INVENTORY_IN_TRANSIT', $4, 1, $5)`,
      [nextId(), TENANT_A, co, await acc(co, '1-1410'), ACTOR],
    );
    await rejectsSp(
      () =>
        q(
          `UPDATE journal_entries SET status = 'POSTED', approved_by = $2, decided_by = $2,
              decided_at = now(), journal_number = 'JU-2026-900003',
              effective_period_id = $3, posted_at = now() WHERE id = $1`,
          [m, ACTOR_2, period],
        ),
      '23514',
      'control dicek ulang saat posting',
      'journal_line_control_locked',
    );
  });
});

// ---------------------------------------------------------------------------
test('AT-ACC-08b: periode konsisten dengan tahun buku; perubahan bulan sebelum terkunci membangun ulang', async () => {
  await inTx(async () => {
    const co = nextId();
    await q(
      `INSERT INTO companies (id, tenant_id, legal_name, display_name, status, created_by)
       VALUES ($1, $2, $3, $3, 'ACTIVE', $4)`,
      [co, TENANT_A, `PT C12 R${co.slice(-4)}`, ACTOR],
    );
    await q(`SELECT accounting_provision_company($1, $2, $3, DATE '2026-12-05')`, [
      TENANT_A,
      co,
      ACTOR,
    ]);
    await q('SAVEPOINT app');
    await asApp({ tenant: TENANT_A, company: co });
    const ins = (start, fy, no) =>
      q(
        `INSERT INTO accounting_periods (id, tenant_id, company_id, fiscal_year, period_no, start_date, end_date, created_by)
         VALUES ($1, $2, $3, $4, $5, $6::date, ($6::date + interval '1 month' - interval '1 day')::date, $7)`,
        [nextId(), TENANT_A, co, fy, no, start, ACTOR],
      );
    // Jauh di depan periode yang dibuat provisioning (s.d. akhir tahun buku berjalan).
    const far = new Date().getUTCFullYear() + 5;
    await rejectsSp(
      () => ins(`${far}-01-01`, 1999, 7),
      '23514',
      'fy/period_no salah',
      'accounting_periods_consistent',
    );
    await rejectsSp(
      () => ins('2026-11-01', 2026, 11),
      '23514',
      'sebelum periode pertama',
      'accounting_periods_consistent',
    );
    await ins(`${far}-01-01`, far, 1);

    // Dari konteks company lain: ditolak (periode tak terlihat RLS → rebuild terlewat).
    await q(`SELECT set_config('app.company_id', $1, true)`, [CO_A1]);
    await rejectsSp(
      () => q(`UPDATE companies SET fiscal_year_start_month = 4 WHERE id = $1`, [co]),
      '23514',
      'konteks company lain',
      'companies_fiscal_year_context',
    );
    await q(`SELECT set_config('app.company_id', $1, true)`, [co]);
    await q(`UPDATE companies SET fiscal_year_start_month = 4 WHERE id = $1`, [co]);
    const p = await q(
      `SELECT fiscal_year, period_no, start_date::text FROM accounting_periods WHERE company_id = $1 ORDER BY start_date`,
      [co],
    );
    assert.deepEqual(
      p.rows.map((r) => `${r.fiscal_year}/${r.period_no}:${r.start_date}`),
      (await aprilPeriodsFromDec2026()).map((x) => `${x.fiscalYear}/${x.periodNo}:${x.start}`),
    );
    await q(`SELECT accounting_provision_company($1, $2, $3)`, [TENANT_A, co, ACTOR]);
    await q('ROLLBACK TO SAVEPOINT app');
  });
});

// ---------------------------------------------------------------------------
test('AT-ACC-08: kunci tahun buku diisi sekali; bulan dan periode pertama beku', async () => {
  await inTx(async () => {
    const co = nextId();
    await q(
      `INSERT INTO companies (id, tenant_id, legal_name, display_name, status, created_by)
       VALUES ($1, $2, $3, $3, 'ACTIVE', $4)`,
      [co, TENANT_A, `PT C12 L${co.slice(-4)}`, ACTOR],
    );
    await q(`SELECT accounting_provision_company($1, $2, $3, DATE '2026-12-05')`, [
      TENANT_A,
      co,
      ACTOR,
    ]);
    await q('SAVEPOINT app');
    await asApp({ tenant: TENANT_A, company: co });
    // Belum terkunci: boleh diubah.
    await q(`UPDATE companies SET first_period_start = DATE '2026-11-01' WHERE id = $1`, [co]);
    await rejectsSp(
      () => q(`UPDATE companies SET first_period_start = DATE '2026-11-02' WHERE id = $1`, [co]),
      '23514',
      'bukan tanggal 1',
      'companies_first_period_start_ck',
    );
    await q(`SELECT accounting_ensure_periods($1, $2, DATE '2026-11-01', DATE '2026-11-30', $3)`, [
      TENANT_A,
      co,
      ACTOR,
    ]);
    const p = await q(
      `SELECT id FROM accounting_periods WHERE company_id = $1 AND start_date = '2026-11-01'`,
      [co],
    );
    await postSystem(
      co,
      [
        ['1-1400', '1', '0'],
        ['6-2100', '0', '1'],
      ],
      { periodId: p.rows[0].id },
    );
    const locked = await q(`SELECT fiscal_year_locked_at FROM companies WHERE id = $1`, [co]);
    assert.ok(locked.rows[0].fiscal_year_locked_at, 'posting pertama mengunci');
    for (const [sql, what] of [
      [`UPDATE companies SET fiscal_year_locked_at = NULL WHERE id = $1`, 'lepas kunci'],
      [
        `UPDATE companies SET fiscal_year_locked_at = now() + interval '1 day' WHERE id = $1`,
        'ubah kunci',
      ],
      [`UPDATE companies SET fiscal_year_start_month = 4 WHERE id = $1`, 'ubah bulan'],
      [
        `UPDATE companies SET first_period_start = DATE '2026-10-01' WHERE id = $1`,
        'ubah periode pertama',
      ],
    ]) {
      await rejectsSp(() => q(sql, [co]), '23514', what, 'companies_fiscal_year_lock');
    }
    await rejectsSp(
      () => q(`DELETE FROM accounting_periods WHERE id = $1`, [p.rows[0].id]),
      '23503',
      'hapus periode berjurnal',
    );
    await rejectsSp(
      () =>
        q(`UPDATE accounting_periods SET end_date = end_date - 1 WHERE id = $1`, [p.rows[0].id]),
      '23514',
      'ubah kunci periode',
    );
    await rejectsSp(
      () => q(`UPDATE accounting_periods SET status = 'CLOSED' WHERE id = $1`, [p.rows[0].id]),
      '23514',
      'R1a hanya OPEN',
      'accounting_periods_r1a_open_ck',
    );
    await q('ROLLBACK TO SAVEPOINT app');
  });
});

// ---------------------------------------------------------------------------
test('AT-ACC-09: RLS dan hak app_rw', async () => {
  await inTx(async () => {
    await asApp({ tenant: TENANT_B, company: CO_B1 });
    const vis = await q(`SELECT DISTINCT company_id FROM accounts`);
    assert.deepEqual(
      vis.rows.map((r) => r.company_id),
      [CO_B1],
    );
    const jm = await q(`SELECT count(*)::int AS n FROM account_mappings WHERE company_id = $1`, [
      CO_A1,
    ]);
    assert.equal(jm.rows[0].n, 0);
    await rejectsSp(
      () =>
        q(
          `INSERT INTO accounts (id, tenant_id, company_id, code, name, account_type, normal_balance, is_header, created_by)
           VALUES ($1, $2, $3, '6-9000', 'x', 'EXPENSE', 'DEBIT', true, $4)`,
          [nextId(), TENANT_A, CO_A1, ACTOR],
        ),
      '42501',
      'tulis ke tenant lain',
    );
    const pv = await q(`SELECT version_no, review_status FROM posting_policy_versions`);
    assert.equal(pv.rows[0].review_status, 'NOT_REVIEWED');
    await rejectsSp(
      () => q(`UPDATE posting_policy_versions SET review_status = 'ACCOUNTANT_REVIEWED'`),
      '42501',
      'app_rw ubah versi kebijakan',
    );
    const ap = nextId();
    await q(
      `INSERT INTO company_policy_approvals (id, tenant_id, company_id, policy_version_id, approval_kind,
         approved_by, signer_title, build_ref, checklist_ref, created_by)
       VALUES ($1, $2, $3, $4, 'PRE_SIGNOFF_TEST', $5, 'Direktur', 'test', 'C.1', $5)`,
      [ap, TENANT_B, CO_B1, POLICY_V1, ACTOR],
    );
    await q(
      `INSERT INTO company_policy_approvals (id, tenant_id, company_id, policy_version_id, approval_kind,
         approved_by, signer_title, build_ref, checklist_ref, created_by)
       VALUES ($1, $2, $3, $4, 'INTERNAL', $5, 'Direktur', 'test', 'C.1', $5)`,
      [nextId(), TENANT_B, CO_B1, POLICY_V1, ACTOR],
    );
    await rejectsSp(
      () => q(`UPDATE company_policy_approvals SET signer_title = 'x' WHERE id = $1`, [ap]),
      '42501',
      'app_rw UPDATE pengesahan',
    );
  });
  await inTx(async () => {
    await q(
      `INSERT INTO company_policy_approvals (id, tenant_id, company_id, policy_version_id, approval_kind,
         approved_by, signer_title, build_ref, checklist_ref, created_by)
       VALUES ($1, $2, $3, $4, 'INTERNAL', $5, 'Direktur', 'test', 'C.1', $5)`,
      [nextId(), TENANT_A, CO_A1, POLICY_V1, ACTOR],
    );
    await rejectsSp(
      () => q(`DELETE FROM company_policy_approvals`),
      '23514',
      'superuser DELETE pengesahan',
      'journal_append_only',
    );
  });
});
