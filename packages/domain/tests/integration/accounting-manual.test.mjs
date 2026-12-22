/**
 * R1a S6b — jurnal MANUAL dan reversal manual (kontrak docs/contracts/r1a/06-erd-akuntansi.md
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
/* global process */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { randomUUID, createHash } from 'node:crypto';
import { Pool } from 'pg';
import {
  approveManualJournal,
  cancelManualJournal,
  createManualJournal,
  ensureCompanyWarehouses,
  getJournal,
  listJournals,
  rejectManualJournal,
  reverseManualJournal,
  seedRegistry,
  submitManualJournal,
  updateManualDraft,
} from '../../dist/index.js';

const ADMIN_URL = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:5432/solva';
const APP_URL = process.env.APP_DATABASE_URL ?? 'postgres://app_rw:app_rw@127.0.0.1:5432/solva';

let admin;
let pool;
let tenantId;
const PLAN_CODE = `ACM_${randomUUID().slice(0, 8)}`;
const FINANCE = [
  'accounting.read@COMPANY',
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

async function posted(co) {
  const d = await draft(co);
  const s = await step(submitManualJournal, co, co.u1, d);
  return step(approveManualJournal, co, co.u2, s);
}

async function events(entryId) {
  const { rows } = await admin.query(
    `SELECT event_type FROM outbox_events WHERE aggregate_id = $1 ORDER BY occurred_at`,
    [entryId],
  );
  return rows.map((r) => r.event_type);
}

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

describe('S6b jurnal manual', () => {
  it('AT-ACC-11: alur penuh, dimensi kas/bank, nomor saat approve, outbox', async () => {
    const co = await companyFixture();
    const d = await draft(co);
    assert.equal(d.status, 'DRAFT');
    assert.equal(d.journalNumber, null);
    const bankLine = d.lines.find((l) => l.accountCode === '1-1100');
    assert.ok(bankLine.cashBankAccountId, 'dimensi kas/bank diisi server');
    assert.equal(d.lines.find((l) => l.accountCode === '6-1300').cashBankAccountId, null);

    // Hanya pembuat; versi basi → CONFLICT.
    await rejectsCode(
      step(updateManualDraft, co, co.u2, d, { description: 'x' }),
      'FORBIDDEN',
      'ubah oleh bukan pembuat',
    );
    const u = await step(updateManualDraft, co, co.u1, d, { description: 'Biaya admin bank' });
    await rejectsCode(
      step(updateManualDraft, co, co.u1, d, { description: 'y' }),
      'CONFLICT',
      'versi basi',
    );

    // Draft tak seimbang boleh; submit ditolak.
    const unbalanced = await step(updateManualDraft, co, co.u1, u, {
      lines: [
        { accountId: await acc(co, '6-1300'), debit: '100', credit: '0' },
        { accountId: await acc(co, '1-1100'), debit: '0', credit: '90' },
      ],
    });
    await rejectsCode(
      step(submitManualJournal, co, co.u1, unbalanced),
      'VALIDATION_FAILED',
      'tidak seimbang',
    );
    const fixed = await step(updateManualDraft, co, co.u1, unbalanced, {
      lines: await bankChargeLines(co, '100'),
    });
    await rejectsCode(
      step(submitManualJournal, co, co.u2, fixed),
      'FORBIDDEN',
      'ajukan oleh bukan pembuat',
    );
    const s = await step(submitManualJournal, co, co.u1, fixed);
    assert.equal(s.status, 'PENDING_APPROVAL');
    assert.equal(s.submittedBy, co.u1);
    await rejectsCode(
      step(approveManualJournal, co, co.u1, s),
      'FORBIDDEN',
      'pengaju menyetujui (ada pemegang lain)',
    );
    await rejectsCode(
      step(updateManualDraft, co, co.u1, s, { description: 'z' }),
      'INVALID_STATE_TRANSITION',
      'ubah setelah submit',
    );
    const p = await step(approveManualJournal, co, co.u2, s);
    assert.equal(p.status, 'POSTED');
    assert.match(p.journalNumber, /^JU-\d{4}-\d{6}$/);
    assert.ok(p.accountingDate);
    assert.equal(p.approvalFlag, null);
    assert.equal(p.decidedBy, co.u2);
    assert.deepEqual(await events(p.id), ['journal.posted']);
    // Replay idempotency approve tetap hasil asal; approve kedua dengan versi baru → state.
    await rejectsCode(
      step(approveManualJournal, co, co.u2, p),
      'INVALID_STATE_TRANSITION',
      'approve POSTED',
    );
  });

  it('AT-ACC-11: tolak, batal, SELF_APPROVED, tanggal, control account', async () => {
    const co = await companyFixture();
    // Tolak (alasan wajib) → beku.
    const d = await draft(co);
    const s = await step(submitManualJournal, co, co.u1, d);
    await rejectsCode(
      step(rejectManualJournal, co, co.u2, s, { reason: '' }),
      'VALIDATION_FAILED',
      'tolak tanpa alasan',
    );
    const r = await step(rejectManualJournal, co, co.u2, s, { reason: 'Salah akun beban' });
    assert.equal(r.status, 'REJECTED');
    assert.equal(r.decisionReason, 'Salah akun beban');

    // Batal: hanya pembuat, hanya DRAFT.
    const d2 = await draft(co);
    await rejectsCode(
      step(cancelManualJournal, co, co.u2, d2, { reason: 'x' }),
      'FORBIDDEN',
      'batal oleh bukan pembuat',
    );
    const c2 = await step(cancelManualJournal, co, co.u1, d2, { reason: 'Duplikat' });
    assert.equal(c2.status, 'CANCELLED');
    await rejectsCode(
      step(submitManualJournal, co, co.u1, c2),
      'INVALID_STATE_TRANSITION',
      'ajukan CANCELLED',
    );

    // Tanggal masa depan ditolak.
    await rejectsCode(
      createManualJournal(call(co), {
        description: 'x',
        documentDate: '2099-01-01',
        lines: await bankChargeLines(co),
        idempotencyKey: key(),
      }),
      'VALIDATION_FAILED',
      'masa depan',
    );

    // Tanggal tidak ada di kalender dan nilai melebihi NUMERIC(19,4) → VALIDATION_FAILED.
    await rejectsCode(
      createManualJournal(call(co), {
        description: 'x',
        documentDate: '2026-02-30',
        lines: await bankChargeLines(co),
        idempotencyKey: key(),
      }),
      'VALIDATION_FAILED',
      'tanggal 30 Februari',
    );
    await rejectsCode(
      createManualJournal(call(co), {
        description: 'x',
        lines: await bankChargeLines(co, '1234567890123456'),
        idempotencyKey: key(),
      }),
      'VALIDATION_FAILED',
      '16 digit',
    );
    // Jurnal tidak ada → NOT_FOUND walau input lain tidak sah.
    await rejectsCode(
      updateManualDraft(call(co), {
        journalEntryId: randomUUID(),
        lines: [],
        expectedUpdatedAt: new Date().toISOString(),
        idempotencyKey: key(),
      }),
      'NOT_FOUND',
      'NOT_FOUND sebelum validasi',
    );

    // Control account saat draft.
    await rejectsCode(
      createManualJournal(call(co), {
        description: 'x',
        lines: [
          { accountId: await acc(co, '1-1400'), debit: '10', credit: '0' },
          { accountId: await acc(co, '1-1100'), debit: '0', credit: '10' },
        ],
        idempotencyKey: key(),
      }),
      'CONTROL_ACCOUNT_LOCKED',
      'INVENTORY control',
    );

    // Control account saat approve: akun 1-1410 menjadi control setelah submit.
    const d3 = await draft(co, co.u1, [
      { accountId: await acc(co, '1-1410'), debit: '10', credit: '0' },
      { accountId: await acc(co, '1-1100'), debit: '0', credit: '10' },
    ]);
    const s3 = await step(submitManualJournal, co, co.u1, d3);
    await admin.query(
      `INSERT INTO account_mappings (id, tenant_id, company_id, purpose, account_id, version, created_by)
       VALUES ($1, $2, $3, 'INVENTORY_IN_TRANSIT', $4, 1, $5)`,
      [randomUUID(), co.tenantId, co.companyId, await acc(co, '1-1410'), co.u1],
    );
    await rejectsCode(
      step(approveManualJournal, co, co.u2, s3),
      'CONTROL_ACCOUNT_LOCKED',
      'control dicek ulang saat approve',
    );

    // SELF_APPROVED: satu pemegang.
    const solo = await companyFixture({ holders: 1 });
    const sd = await draft(solo);
    const ss = await step(submitManualJournal, solo, solo.u1, sd);
    const sp = await step(approveManualJournal, solo, solo.u1, ss);
    assert.equal(sp.approvalFlag, 'SELF_APPROVED');
    // Tolak oleh satu-satunya pemegang ditandai juga (jejak audit S10).
    const sd2 = await draft(solo);
    const ss2 = await step(submitManualJournal, solo, solo.u1, sd2);
    const sr2 = await step(rejectManualJournal, solo, solo.u1, ss2, { reason: 'Salah' });
    assert.equal(sr2.approvalFlag, 'SELF_APPROVED');
  });

  it('AT-ACC-15: reversal manual', async () => {
    const co = await companyFixture();
    const orig = await posted(co);

    // Jurnal SYSTEM tidak dapat dibalik lewat jurnal manual.
    const sysId = randomUUID();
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
            effective_period_id, document_date, posted_at, description, source_type, source_id,
            source_version, posting_purpose, policy_version_id, request_hash, correlation_id, created_by)
         VALUES ($1, $2, $3, 'JU-2026-990001', 'SYSTEM', 'POSTED', $4, current_date, now(), 'sys',
            'TEST', $1, 1, 'P-12', $5, $6, $1, $7)`,
        [
          sysId,
          co.tenantId,
          co.companyId,
          per[0].id,
          pol[0].id,
          createHash('sha256').update(sysId).digest('hex'),
          co.u1,
        ],
      );
      for (const [n, code, d, k] of [
        [1, '6-1300', '5', '0'],
        [2, '1-1201', '0', '5'],
      ]) {
        await c.query(
          `INSERT INTO journal_lines (id, tenant_id, company_id, journal_entry_id, line_no,
              account_id, debit, credit, created_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [randomUUID(), co.tenantId, co.companyId, sysId, n, await acc(co, code), d, k, co.u1],
        );
      }
      await c.query('COMMIT');
    } finally {
      c.release();
    }
    await rejectsCode(
      reverseManualJournal(call(co), {
        journalEntryId: sysId,
        description: 'x',
        idempotencyKey: key(),
      }),
      'REVERSAL_NOT_ALLOWED',
      'SYSTEM',
    );

    const rev = await reverseManualJournal(call(co), {
      journalEntryId: orig.id,
      description: 'Pembalikan biaya admin',
      idempotencyKey: key(),
    });
    assert.equal(rev.status, 'PENDING_APPROVAL');
    assert.equal(rev.reversalOfEntryId, orig.id);
    const o = orig.lines.find((l) => l.accountCode === '1-1100');
    const rl = rev.lines.find((l) => l.accountCode === '1-1100');
    assert.equal(rl.debit, o.credit);
    assert.equal(rl.cashBankAccountId, o.cashBankAccountId);
    assert.equal(
      (await getJournal(call(co), { journalEntryId: orig.id })).reversedByEntryId,
      rev.id,
    );

    await rejectsCode(
      reverseManualJournal(call(co), {
        journalEntryId: orig.id,
        description: 'lagi',
        idempotencyKey: key(),
      }),
      'REVERSAL_NOT_ALLOWED',
      'reversal aktif kedua',
    );
    // Tanpa accounting.journal.reverse tidak dapat memutuskan pembalik.
    await rejectsCode(
      approveManualJournal(
        call(co, co.u2, ['accounting.read@COMPANY', 'accounting.journal.approve@COMPANY']),
        { journalEntryId: rev.id, expectedUpdatedAt: rev.updatedAt, idempotencyKey: key() },
      ),
      'FORBIDDEN',
      'approve tanpa reverse',
    );
    await rejectsCode(step(approveManualJournal, co, co.u1, rev), 'FORBIDDEN', 'pengusul');
    const rj = await step(rejectManualJournal, co, co.u2, rev, { reason: 'Belum perlu' });
    assert.equal((await getJournal(call(co), { journalEntryId: orig.id })).reversedByEntryId, null);

    // Ditolak → boleh diajukan ulang, lalu disetujui.
    void rj;
    const rev2 = await reverseManualJournal(call(co), {
      journalEntryId: orig.id,
      description: 'Pembalikan biaya admin',
      idempotencyKey: key(),
    });
    const done = await step(approveManualJournal, co, co.u2, rev2);
    assert.equal(done.status, 'POSTED');
    assert.deepEqual(await events(done.id), ['journal.reversed']);
    await rejectsCode(
      reverseManualJournal(call(co), {
        journalEntryId: done.id,
        description: 'x',
        idempotencyKey: key(),
      }),
      'REVERSAL_NOT_ALLOWED',
      'pembalik dibalik',
    );
    const page = await listJournals(call(co), { status: 'REJECTED', createdBy: 'me' });
    assert.ok(page.items.some((i) => i.id === rev.id));
  });

  it('AT-ACC-09: permission sebelum keberadaan, isolasi company', async () => {
    const co = await companyFixture();
    const other = await companyFixture();
    const d = await draft(co);
    await rejectsCode(
      approveManualJournal(call(co, co.u2, ['accounting.read@COMPANY']), {
        journalEntryId: randomUUID(),
        expectedUpdatedAt: new Date().toISOString(),
        idempotencyKey: key(),
      }),
      'FORBIDDEN',
      'tanpa permission',
    );
    await rejectsCode(
      createManualJournal(call(co, co.u1, ['accounting.read@COMPANY']), {
        description: 'x',
        lines: await bankChargeLines(co),
        idempotencyKey: key(),
      }),
      'FORBIDDEN',
      'create tanpa permission',
    );
    await rejectsCode(step(submitManualJournal, other, other.u1, d), 'NOT_FOUND', 'company lain');
    await rejectsCode(
      createManualJournal(call(other), {
        description: 'x',
        lines: await bankChargeLines(co),
        idempotencyKey: key(),
      }),
      'VALIDATION_FAILED',
      'akun company lain',
    );
  });
});
