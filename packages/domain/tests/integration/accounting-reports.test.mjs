/**
 * R1a S6b — laporan dan ekspor (kontrak docs/contracts/r1a/06-erd-akuntansi.md §8,
 * 07-kontrak-trpc-akuntansi.md §2.2).
 *
 *   AT-ACC-12  GL/TB/buku kas konsisten dengan baris jurnal POSTED (SYSTEM dan MANUAL), basis
 *              accounting_date; saldo awal + mutasi = saldo akhir; paginasi tidak mengubah saldo
 *              berjalan; draft/ditolak tidak muncul; TB seimbang [K].
 *   AT-ACC-13  Ekspor CSV: isi = laporan untuk rentang sama; label 3.1.15.1; formula di-escape;
 *              batas → EXPORT_TOO_LARGE; company lain tidak ikut; tanpa permission → FORBIDDEN.
 *
 * (Bagian header di bawah disalin dari accounting-manual.test.mjs.)
 *
 * — asal: R1a S6b — jurnal MANUAL dan reversal manual (kontrak docs/contracts/r1a/06-erd-akuntansi.md
 * §7, 07-kontrak-trpc-akuntansi.md §2.2).
 *
 *   AT-ACC-11  Alur DRAFT → PENDING_APPROVAL → POSTED / REJECTED, DRAFT → CANCELLED; hanya
 *              pembuat mengubah/mengajukan/membatalkan; approver ≠ pengaju (SELF_APPROVED bila
 *              satu pemegang); control account → CONTROL_ACCOUNT_LOCKED saat draft dan saat
 *              approve (mapping berubah sesudah submit); submit tak seimbang → VALIDATION_FAILED;
 *              dimensi kas/bank diisi server; nomor, periode, accounting_date saat approve;
 *              outbox journal.posted; tanggal masa depan ditolak; versi basi → CONFLICT.
 *   AT-ACC-15  Reversal manual: hanya MANUAL POSTED; SYSTEM → REVERSAL_NOT_ALLOWED; diputuskan
 *              pemegang accounting.journal.reverse ≠ pengusul; ditolak → boleh diajukan ulang;
 *              reversal aktif kedua dan pembalik dibalik → REVERSAL_NOT_ALLOWED; reversedByEntryId
 *              asal = reversal aktif; outbox journal.reversed.
 *   AT-ACC-09  Tanpa permission → FORBIDDEN sebelum keberadaan; company lain → NOT_FOUND.
 *
 * Data sintetis. Prasyarat: migration 0001…0014, role app_rw.
 */
/* global process, Buffer */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { randomUUID, createHash } from 'node:crypto';
import { Pool } from 'pg';
import {
  approveManualJournal,
  cashBook,
  exportAccounting,
  generalLedger,
  trialBalance,
  createManualJournal,
  ensureCompanyWarehouses,
  rejectManualJournal,
  seedRegistry,
  submitManualJournal,
} from '../../dist/index.js';

const ADMIN_URL = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:5432/solva';
const APP_URL = process.env.APP_DATABASE_URL ?? 'postgres://app_rw:app_rw@127.0.0.1:5432/solva';

let admin;
let pool;
let tenantId;
const PLAN_CODE = `ACR_${randomUUID().slice(0, 8)}`;
const FINANCE = [
  'accounting.read@COMPANY',
  'accounting.export.create@COMPANY',
  'accounting.journal.createManual@COMPANY',
  'accounting.journal.approve@COMPANY',
  'accounting.journal.reverse@COMPANY',
];
const DB_GRANTS = FINANCE.map((p) => p.split('@')[0]);

function ctxOf(co, permissions, userId) {
  return {
    correlationId: randomUUID(),
    audience: 'STAFF',
    userId,
    tenantId: co.tenantId,
    companyId: co.companyId,
    storefrontId: null,
    customerAccountId: null,
    permissions: new Set(permissions),
    platformRoles: new Set(),
    mfaSatisfied: true,
  };
}
const call = (co, userId = co.u1, permissions = FINANCE) => ({
  pool,
  ctx: ctxOf(co, permissions, userId),
});
const key = () => randomUUID();

async function rejectsCode(promise, code, message) {
  await assert.rejects(promise, (err) => {
    assert.equal(
      err.code,
      code,
      `${message}: ${code} diharapkan, dapat ${err.code} (${err.message})`,
    );
    return true;
  });
}

async function makeUser() {
  const id = randomUUID();
  await admin.query(
    `INSERT INTO users (id, email_normalized, display_name, status) VALUES ($1, $2, $2, 'ACTIVE')`,
    [id, `acm-${id.slice(0, 8)}@example.test`],
  );
  return id;
}

/** Membership + role berisi `keys` (grant COMPANY) di company. */
async function grant(co, userId, keys) {
  await admin.query(
    `INSERT INTO tenant_memberships (id, tenant_id, user_id, status, created_by)
     VALUES ($1, $2, $3, 'ACTIVE', $3) ON CONFLICT (tenant_id, user_id) DO NOTHING`,
    [randomUUID(), tenantId, userId],
  );
  await admin.query(
    `INSERT INTO company_memberships (id, tenant_id, company_id, user_id, status, created_by)
     VALUES ($1, $2, $3, $4, 'ACTIVE', $4) ON CONFLICT (tenant_id, company_id, user_id) DO NOTHING`,
    [randomUUID(), tenantId, co.companyId, userId],
  );
  const roleId = randomUUID();
  await admin.query(
    `INSERT INTO roles (id, tenant_id, key, name, created_by) VALUES ($1, $2, $3, $3, $4)`,
    [roleId, tenantId, `ACM_${roleId.slice(0, 8)}`, userId],
  );
  for (const k of keys) {
    await admin.query(
      `INSERT INTO role_permissions (id, tenant_id, role_id, permission_key, scope, created_by)
       VALUES ($1, $2, $3, $4, 'COMPANY', $5)`,
      [randomUUID(), tenantId, roleId, k, userId],
    );
  }
  await admin.query(
    `INSERT INTO role_assignments (id, tenant_id, company_id, user_id, role_id, scope_type, created_by)
     VALUES ($1, $2, $3, $4, $5, 'COMPANY', $4)`,
    [randomUUID(), tenantId, co.companyId, userId, roleId],
  );
}

async function companyFixture({ holders = 2 } = {}) {
  const companyId = randomUUID();
  const u1 = await makeUser();
  const u2 = await makeUser();
  const c = await admin.connect();
  try {
    await c.query('BEGIN');
    await c.query(
      `INSERT INTO companies (id, tenant_id, legal_name, display_name, status, created_by)
       VALUES ($1, $2, $3, $3, 'ACTIVE', $4)`,
      [companyId, tenantId, `PT ACM ${companyId.slice(0, 8)}`, u1],
    );
    await ensureCompanyWarehouses(c, { tenantId, companyId, createdBy: u1 });
    await c.query(`SELECT accounting_provision_company($1, $2, $3, DATE '2026-01-01')`, [
      tenantId,
      companyId,
      u1,
    ]);
    await c.query('COMMIT');
  } catch (e) {
    await c.query('ROLLBACK');
    throw e;
  } finally {
    c.release();
  }
  const co = { tenantId, companyId, u1, u2 };
  await grant(co, u1, DB_GRANTS);
  if (holders > 1) await grant(co, u2, DB_GRANTS);
  return co;
}

async function acc(co, code) {
  const { rows } = await admin.query(
    `SELECT id FROM accounts WHERE company_id = $1 AND code = $2`,
    [co.companyId, code],
  );
  return rows[0].id;
}

/** Biaya bank: Dr beban (6-1300) / Cr bank (1-1100, mapping BANK). */
async function bankChargeLines(co, value = '15000') {
  return [
    { accountId: await acc(co, '6-1300'), debit: value, credit: '0', description: 'Biaya admin' },
    { accountId: await acc(co, '1-1100'), debit: '0', credit: value },
  ];
}

async function draft(co, user = co.u1, lines) {
  return createManualJournal(call(co, user), {
    description: 'Biaya admin bank Desember',
    lines: lines ?? (await bankChargeLines(co)),
    idempotencyKey: key(),
  });
}

const step = (fn, co, user, j, extra = {}) =>
  fn(call(co, user), {
    journalEntryId: j.id,
    expectedUpdatedAt: j.updatedAt,
    idempotencyKey: key(),
    ...extra,
  });

before(async () => {
  admin = new Pool({ connectionString: ADMIN_URL, max: 4 });
  pool = new Pool({ connectionString: APP_URL, max: 6 });
  const c = await admin.connect();
  try {
    await c.query('BEGIN');
    await seedRegistry(c);
    await c.query(
      `INSERT INTO plans (id, code, name, status, limits) VALUES (gen_random_uuid(), $1, $1, 'ACTIVE', '{}'::jsonb)`,
      [PLAN_CODE],
    );
    tenantId = randomUUID();
    await c.query(
      `INSERT INTO tenants (id, slug, name, plan_id, status)
       SELECT $1, $2, $2, id, 'ACTIVE' FROM plans WHERE code = $3`,
      [tenantId, `acm-${tenantId.slice(0, 8)}`, PLAN_CODE],
    );
    await c.query('COMMIT');
  } finally {
    c.release();
  }
});

after(async () => {
  await pool?.end();
  await admin?.end();
});

/** Jurnal SYSTEM POSTED dengan accounting_date eksplisit (mis. saldo awal di masa lalu). */
async function systemJournal(co, date, lines) {
  const id = randomUUID();
  const c = await admin.connect();
  try {
    await c.query('BEGIN');
    const { rows: per } = await c.query(
      `SELECT id FROM accounting_periods WHERE company_id = $1 AND start_date <= current_date
        ORDER BY start_date DESC LIMIT 1`,
      [co.companyId],
    );
    const { rows: pol } = await c.query(
      `SELECT id FROM posting_policy_versions WHERE version_no = 1`,
    );
    await c.query(
      `INSERT INTO journal_entries (id, tenant_id, company_id, journal_number, entry_type, status,
          effective_period_id, document_date, posted_at, accounting_date, description, source_type,
          source_id, source_version, posting_purpose, policy_version_id, request_hash,
          correlation_id, created_by)
       VALUES ($1, $2, $3, $4, 'SYSTEM', 'POSTED', $5, $6::date, now(), $6::date, '=SUM(A1)', 'TEST',
          $1, 1, 'P-16', $7, $8, $1, $9)`,
      [
        id,
        co.tenantId,
        co.companyId,
        `JU-2026-${String(Math.floor(Math.random() * 900000) + 100000)}`,
        per[0].id,
        date,
        pol[0].id,
        createHash('sha256').update(id).digest('hex'),
        co.u1,
      ],
    );
    let n = 0;
    for (const [code, d, k, cb] of lines) {
      await c.query(
        `INSERT INTO journal_lines (id, tenant_id, company_id, journal_entry_id, line_no, account_id,
            debit, credit, cash_bank_account_id, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [
          randomUUID(),
          co.tenantId,
          co.companyId,
          id,
          (n += 1),
          await acc(co, code),
          d,
          k,
          cb ?? null,
          co.u1,
        ],
      );
    }
    await c.query('COMMIT');
  } catch (e) {
    await c.query('ROLLBACK');
    throw e;
  } finally {
    c.release();
  }
  return id;
}

async function cashBankId(co, accountCode) {
  const { rows } = await admin.query(
    `SELECT m.cash_bank_account_id AS id FROM account_mappings m JOIN accounts a ON a.id = m.account_id
      WHERE m.company_id = $1 AND a.code = $2 AND m.purpose = 'BANK' AND m.valid_to IS NULL`,
    [co.companyId, accountCode],
  );
  return rows[0].id;
}

async function today(co) {
  const { rows } = await admin.query(
    `SELECT to_char((now() AT TIME ZONE timezone)::date, 'YYYY-MM-DD') AS d FROM companies WHERE id = $1`,
    [co.companyId],
  );
  return rows[0].d;
}

async function postManual(co, value) {
  const d = await draft(co, co.u1, await bankChargeLines(co, value));
  const s = await step(submitManualJournal, co, co.u1, d);
  return step(approveManualJournal, co, co.u2, s);
}

describe('S6b laporan dan ekspor', () => {
  it('AT-ACC-12: GL, buku kas, TB, paginasi, hanya POSTED', async () => {
    const co = await companyFixture();
    const bank = await cashBankId(co, '1-1100');
    // Saldo awal (SYSTEM, tanggal lampau): Dr bank 1.000.000 / Cr ekuitas saldo awal.
    await systemJournal(co, '2026-01-15', [
      ['1-1100', '1000000', '0', bank],
      ['3-2000', '0', '1000000'],
    ]);
    await postManual(co, '15000');
    await postManual(co, '5000');
    // Draft dan ditolak tidak ikut.
    await draft(co);
    const rd = await draft(co);
    const rs = await step(submitManualJournal, co, co.u1, rd);
    await step(rejectManualJournal, co, co.u2, rs, { reason: 'x' });

    const t = await today(co);
    const bankAcc = await acc(co, '1-1100');
    const gl = await generalLedger(call(co), { accountId: bankAcc, from: '2026-02-01', to: t });
    assert.equal(gl.openingBalance, '1000000.0000');
    assert.equal(gl.lines.length, 2);
    assert.equal(gl.closingBalance, '980000.0000');
    assert.ok(gl.label.startsWith('Laporan operasional platform'));
    // Paginasi limit 1: saldo berjalan sama.
    const p1 = await generalLedger(call(co), {
      accountId: bankAcc,
      from: '2026-02-01',
      to: t,
      limit: 1,
    });
    assert.equal(p1.closingBalance, null);
    const p2 = await generalLedger(call(co), {
      accountId: bankAcc,
      from: '2026-02-01',
      to: t,
      limit: 1,
      cursor: p1.nextCursor,
    });
    assert.equal(p2.openingBalance, p1.lines[0].runningBalance);
    assert.equal(p2.lines[0].runningBalance, gl.lines[1].runningBalance);
    assert.equal(p2.closingBalance, '980000.0000');
    // Akun saldo normal kredit: kredit − debit.
    const eq = await generalLedger(call(co), {
      accountId: await acc(co, '3-2000'),
      from: '2026-01-01',
      to: t,
    });
    assert.equal(eq.closingBalance, '1000000.0000');

    const cb = await cashBook(call(co), { cashBankAccountId: bank, from: '2026-01-01', to: t });
    assert.equal(cb.lines.length, 3);
    assert.equal(cb.closingBalance, '980000.0000');

    const tb = await trialBalance(call(co), { asOf: t });
    assert.equal(tb.totalDebit, tb.totalCredit);
    assert.equal(tb.totalDebit, '1000000.0000');
    const before = await trialBalance(call(co), { asOf: '2026-01-14' });
    assert.equal(before.rows.length, 0);
    await rejectsCode(
      generalLedger(call(co), { accountId: bankAcc, from: '2026-03-01', to: '2026-02-01' }),
      'VALIDATION_FAILED',
      'from > to',
    );
    await rejectsCode(
      generalLedger(call(co), { accountId: randomUUID(), from: '2026-01-01', to: t }),
      'NOT_FOUND',
      'akun tidak ada',
    );
    await rejectsCode(
      generalLedger(call(co), { accountId: await acc(co, '1-0000'), from: '2026-01-01', to: t }),
      'VALIDATION_FAILED',
      'akun header',
    );
    const other = await companyFixture();
    await rejectsCode(
      generalLedger(call(other), { accountId: bankAcc, from: '2026-01-01', to: t }),
      'NOT_FOUND',
      'akun company lain',
    );
    await rejectsCode(
      cashBook(call(co), { cashBankAccountId: randomUUID(), from: '2026-01-01', to: t }),
      'NOT_FOUND',
      'kas/bank tidak ada',
    );
    // Cursor rakitan → VALIDATION_FAILED, bukan error database.
    const forged = Buffer.from(
      JSON.stringify(['2026-03-10', 'Tue, 10 Mar 2026 10:00:00 GMT+0700 (x)', 'JU-2026-000001', 1]),
    ).toString('base64url');
    await rejectsCode(
      generalLedger(call(co), { accountId: bankAcc, from: '2026-01-01', to: t, cursor: forged }),
      'VALIDATION_FAILED',
      'cursor rakitan',
    );
  });

  it('AT-ACC-13: ekspor CSV, label, escape, batas, isolasi, permission', async () => {
    const co = await companyFixture();
    const other = await companyFixture();
    const bank = await cashBankId(co, '1-1100');
    // Tanggal relatif terhadap hari ini: ekspor dibatasi 366 hari, jadi tanggal tetap akan
    // membuat uji ini gagal begitu kalender melewatinya.
    const t = await today(co);
    const daysBefore = (n) => new Date(Date.parse(t) - n * 86_400_000).toISOString().slice(0, 10);
    const from = daysBefore(365);
    await systemJournal(co, daysBefore(30), [
      ['1-1100', '1000000', '0', bank],
      ['3-2000', '0', '1000000'],
    ]);
    await postManual(co, '15000');
    await postManual(other, '777');
    const j = await exportAccounting(call(co), { kind: 'JOURNAL', from, to: t });
    assert.equal(j.contentType, 'text/csv');
    assert.equal(j.rowCount, 4);
    const lines = j.content
      .replace(/^\uFEFF/, '')
      .trim()
      .split('\r\n');
    assert.ok(lines[0].includes('Laporan operasional platform'));
    assert.ok(lines[1].startsWith('accounting_date,journal_number'));
    assert.equal(lines.length, 2 + 4);
    assert.ok(j.content.includes("'=SUM(A1)"), 'formula di-escape');
    // Cocokkan per kolom nominal, bukan substring: CSV memuat UUID/stempel waktu acak yang
    // kadang berisi "777" (gagal acak di CI PR #143).
    const fields = lines.slice(2).flatMap((l) => l.split(','));
    assert.ok(!fields.includes('777.0000'), 'company lain tidak ikut');
    assert.ok(fields.includes('15000.0000'), 'jurnal company sendiri ada');

    const g = await exportAccounting(call(co), {
      kind: 'GENERAL_LEDGER',
      from: daysBefore(10),
      to: t,
      accountId: await acc(co, '1-1100'),
    });
    const gl = g.content.trim().split('\r\n');
    assert.ok(gl.some((l) => l.includes('OPENING') && l.endsWith('1000000.0000')));
    assert.ok(gl.some((l) => l.includes('CLOSING') && l.endsWith('985000.0000')));

    await assert.rejects(
      exportAccounting(call(co), { kind: 'JOURNAL', from: '2025-01-01', to: '2026-12-31' }),
      (e) => e.code === 'VALIDATION_FAILED' && e.details?.reason === 'EXPORT_TOO_LARGE',
    );
    // Tepat 366 hari (tahun kabisat 2024) lolos.
    await exportAccounting(call(co), { kind: 'JOURNAL', from: '2024-01-01', to: '2024-12-31' });
    // Hanya accounting.export.create (tanpa accounting.read) cukup.
    await exportAccounting(call(co, co.u1, ['accounting.export.create@COMPANY']), {
      kind: 'JOURNAL',
      from,
      to: t,
    });
    // Kutip RFC 4180 dan angka negatif tidak di-escape.
    const d = await createManualJournal(call(co), {
      description: 'Biaya "bank", Desember\nbaris 2',
      lines: await bankChargeLines(co, '1'),
      idempotencyKey: key(),
    });
    const sd = await step(submitManualJournal, co, co.u1, d);
    await step(approveManualJournal, co, co.u2, sd);
    const q = await exportAccounting(call(co), { kind: 'JOURNAL', from, to: t });
    assert.ok(q.content.includes('"Biaya ""bank"", Desember\nbaris 2"'));
    // Bank company lain tanpa saldo awal: saldo negatif −777, tidak di-escape.
    const neg = await exportAccounting(call(other), {
      kind: 'GENERAL_LEDGER',
      from,
      to: t,
      accountId: await acc(other, '1-1100'),
    });
    assert.ok(neg.content.includes(',-777.0000'));
    assert.ok(!neg.content.includes("'-"), 'angka tidak di-escape');
    // Akun tanpa riwayat: tetap baris saldo awal/akhir 0.
    const empty = await exportAccounting(call(co), {
      kind: 'GENERAL_LEDGER',
      from,
      to: t,
      accountId: await acc(co, '6-1200'),
    });
    assert.equal(empty.rowCount, 2);
    await rejectsCode(
      exportAccounting(call(co, co.u1, ['accounting.read@COMPANY']), {
        kind: 'JOURNAL',
        from,
        to: t,
      }),
      'FORBIDDEN',
      'tanpa accounting.export.create',
    );
  });
});
