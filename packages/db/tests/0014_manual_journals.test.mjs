/**
 * R1a S6b — migration 0014 (jurnal MANUAL, reversal manual, tanggal akuntansi).
 * Kontrak: docs/contracts/r1a/06-erd-akuntansi.md §7.1, §8.
 *
 *   AT-MJ-01  0014 pada DB berisi jurnal SYSTEM POSTED: accounting_date ter-backfill
 *             (tanggal posted_at di zona waktu company); run kedua idempotent; migrator
 *             tanpa superuser/BYPASSRLS ditolak.
 *   AT-MJ-02  Alur MANUAL DRAFT → PENDING_APPROVAL → POSTED; accounting_date diisi trigger;
 *             POSTED wajib decided_by = approved_by; SYSTEM baru tetap lolos tanpa
 *             accounting_date eksplisit.
 *   AT-MJ-03  Transisi tidak sah ditolak (journal_manual_transition); header
 *             PENDING_APPROVAL beku; CANCELLED wajib alasan dan decided_by = created_by,
 *             lalu beku; REJECTED wajib alasan; SYSTEM dengan kolom keputusan ditolak.
 *   AT-MJ-04  Unik reversal parsial: reversal REJECTED tidak menghalangi pengajuan ulang;
 *             dua reversal aktif ditolak (journal_entries_reversal_uq).
 *
 * Database sekali pakai; data sintetis.
 *   DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/solva \
 *     node --test tests/0014_manual_journals.test.mjs
 */
import process from 'node:process';
import console from 'node:console';
import { randomUUID, createHash } from 'node:crypto';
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
const FILE = '0014_manual_journals.sql';
const DB_MAIN = `solva_mj_${process.pid}`;
const ACTOR = randomUUID();
const CHECKER = randomUUID();
const PLAN = randomUUID();

let admin;
let db;
let dbUrl;
let f;

function migrationSql(file) {
  return readFileSync(join(MIGRATIONS, file), 'utf8')
    .split('\n')
    .filter((line) => !line.startsWith('\\'))
    .join('\n');
}

async function rejects(promise, constraint, label) {
  await assert.rejects(promise, (e) => {
    assert.equal(e.constraint, constraint, `${label}: ${e.message}`);
    return true;
  });
}

async function seed(c) {
  const tenant = randomUUID();
  const co = randomUUID();
  await c.query(`INSERT INTO plans (id, code, name) VALUES ($1, $2, 'MJ')`, [
    PLAN,
    `MJ-${PLAN.slice(0, 6)}`,
  ]);
  await c.query(
    `INSERT INTO tenants (id, slug, name, plan_id, status) VALUES ($1, $2, $2, $3, 'ACTIVE')`,
    [tenant, `mj-${tenant.slice(0, 6)}`, PLAN],
  );
  await c.query(
    `INSERT INTO companies (id, tenant_id, legal_name, display_name, status, timezone, created_by)
     VALUES ($1, $2, 'PT MJ', 'PT MJ', 'ACTIVE', 'Pacific/Kiritimati', $3)`,
    [co, tenant, ACTOR],
  );
  await c.query(`SELECT accounting_provision_company($1, $2, $3)`, [tenant, co, ACTOR]);
  // Dua akun detail ACTIVE yang bukan control account.
  const { rows: acc } = await c.query(
    `SELECT a.id FROM accounts a
      WHERE a.tenant_id = $1 AND a.company_id = $2 AND NOT a.is_header AND a.status = 'ACTIVE'
        AND NOT EXISTS (
          SELECT 1 FROM account_mappings m JOIN accounting_purposes() p ON p.purpose = m.purpose
           WHERE m.tenant_id = a.tenant_id AND m.company_id = a.company_id
             AND m.account_id = a.id AND m.valid_to IS NULL AND p.is_control)
      ORDER BY a.code LIMIT 2`,
    [tenant, co],
  );
  const { rows: per } = await c.query(
    `SELECT id FROM accounting_periods WHERE tenant_id = $1 AND company_id = $2
       AND start_date <= (now() AT TIME ZONE 'Pacific/Kiritimati')::date
     ORDER BY start_date DESC LIMIT 1`,
    [tenant, co],
  );
  const { rows: pol } = await c.query(
    `SELECT id FROM posting_policy_versions WHERE version_no = 1`,
  );
  return { tenant, co, a1: acc[0].id, a2: acc[1].id, period: per[0].id, policy: pol[0].id };
}

let seq = 0;
const nextNumber = () => `JU-2026-${String((seq += 1)).padStart(6, '0')}`;

/** Jurnal SYSTEM POSTED lengkap (pola mesin jurnal S6a), dalam satu transaksi. */
async function systemJournal(c, { accountingDate } = {}) {
  const id = randomUUID();
  await c.query('BEGIN');
  await c.query(
    `INSERT INTO journal_entries (id, tenant_id, company_id, journal_number, entry_type, status,
        effective_period_id, document_date, posted_at, description, source_type, source_id,
        source_version, posting_purpose, policy_version_id, request_hash, correlation_id,
        created_by${accountingDate ? ', accounting_date' : ''})
     VALUES ($1, $2, $3, $4, 'SYSTEM', 'POSTED', $5, current_date, now(), 'sistem', 'TEST', $6, 1,
        'P-12', $7, $8, $9, $10${accountingDate ? ', $11' : ''})`,
    [
      id,
      f.tenant,
      f.co,
      nextNumber(),
      f.period,
      randomUUID(),
      f.policy,
      createHash('sha256').update(id).digest('hex'),
      randomUUID(),
      ACTOR,
      ...(accountingDate ? [accountingDate] : []),
    ],
  );
  await lines(c, id, 1);
  await c.query('COMMIT');
  return id;
}

async function lines(c, entryId, sign) {
  const [d, k] = sign > 0 ? [f.a1, f.a2] : [f.a2, f.a1];
  let n = 0;
  for (const [acc, debit, credit] of [
    [d, '100', '0'],
    [k, '0', '100'],
  ]) {
    await c.query(
      `INSERT INTO journal_lines (id, tenant_id, company_id, journal_entry_id, line_no, account_id,
          debit, credit, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [randomUUID(), f.tenant, f.co, entryId, (n += 1), acc, debit, credit, ACTOR],
    );
  }
}

/** Jurnal MANUAL DRAFT dengan dua baris seimbang. */
async function draft(c, { reversalOf = null } = {}) {
  const id = randomUUID();
  await c.query('BEGIN');
  await c.query(
    `INSERT INTO journal_entries (id, tenant_id, company_id, entry_type, status, document_date,
        description, reversal_of_entry_id, correlation_id, created_by)
     VALUES ($1, $2, $3, 'MANUAL', 'DRAFT', current_date, 'manual', $4, $5, $6)`,
    [id, f.tenant, f.co, reversalOf, randomUUID(), ACTOR],
  );
  await lines(c, id, reversalOf ? -1 : 1);
  await c.query('COMMIT');
  return id;
}

const submit = (c, id) =>
  c.query(
    `UPDATE journal_entries SET status = 'PENDING_APPROVAL', submitted_by = $2,
        submitted_at = now(), updated_at = now() WHERE id = $1`,
    [id, ACTOR],
  );

const approve = (c, id, decidedBy = CHECKER) =>
  c.query(
    `UPDATE journal_entries SET status = 'POSTED', approved_by = $2, decided_by = $3,
        decided_at = now(), journal_number = $4, effective_period_id = $5, posted_at = now(),
        updated_at = now() WHERE id = $1`,
    [id, CHECKER, decidedBy, nextNumber(), f.period],
  );

const reject = (c, id) =>
  c.query(
    `UPDATE journal_entries SET status = 'REJECTED', decided_by = $2, decided_at = now(),
        decision_reason = 'salah akun', updated_at = now() WHERE id = $1`,
    [id, CHECKER],
  );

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
    .filter((x) => /^\d{4}_.*\.sql$/.test(x) && x < '0014')
    .sort();
  for (const x of files) await db.query(migrationSql(x));
  f = await seed(db);
});

after(async () => {
  await db?.end();
  await admin?.query(`DROP DATABASE IF EXISTS ${DB_MAIN}`);
  await admin?.end();
});

test('AT-MJ-01: backfill accounting_date, idempotent, migrator wajib superuser', async () => {
  const sys = await systemJournal(db);
  // posted_at tetap 2026-12-20 23:30 UTC = 2026-12-21 13:30 Kiritimati (UTC+14): zona salah
  // (UTC/Jakarta) memberi tanggal 20 atau 21 06:30 — hanya zona company yang memberi 21.
  await db.query(`ALTER TABLE journal_entries DISABLE TRIGGER journal_entries_guard`);
  await db.query(`UPDATE journal_entries SET posted_at = '2026-12-20T23:30:00Z' WHERE id = $1`, [
    sys,
  ]);
  await db.query(`ALTER TABLE journal_entries ENABLE TRIGGER journal_entries_guard`);
  // Migrator tanpa superuser/BYPASSRLS ditolak sebelum mengubah apa pun.
  const role = `mj_plain_${process.pid}`;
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
  const { rows } = await db.query(
    `SELECT accounting_date::text AS d FROM journal_entries WHERE id = $1`,
    [sys],
  );
  assert.equal(rows[0].d, '2026-12-21');
  // Semua trigger jurnal aktif kembali setelah migration.
  const { rows: trg } = await db.query(
    `SELECT tgname, tgenabled FROM pg_trigger
      WHERE tgrelid = 'journal_entries'::regclass AND NOT tgisinternal`,
  );
  assert.ok(trg.length >= 4);
  for (const t of trg) assert.equal(t.tgenabled, 'O', t.tgname);
});

test('AT-MJ-02: alur MANUAL sampai POSTED; accounting_date dari trigger', async () => {
  const id = await draft(db);
  await submit(db, id);
  await rejects(approve(db, id, ACTOR), 'journal_entries_manual_decision_ck', 'decided ≠ approved');
  await approve(db, id);
  const { rows } = await db.query(
    `SELECT status, accounting_date IS NOT NULL AS has_date FROM journal_entries WHERE id = $1`,
    [id],
  );
  assert.deepEqual(rows[0], { status: 'POSTED', has_date: true });
  // SYSTEM baru tanpa accounting_date eksplisit tetap lolos; nilai eksplisit dipertahankan.
  const sys = await systemJournal(db);
  const sys2 = await systemJournal(db, { accountingDate: '2026-01-31' });
  const { rows: s } = await db.query(
    `SELECT id, accounting_date::text AS d FROM journal_entries WHERE id = ANY ($1)`,
    [[sys, sys2]],
  );
  assert.ok(s.find((r) => r.id === sys).d);
  assert.equal(s.find((r) => r.id === sys2).d, '2026-01-31');
});

test('AT-MJ-03: transisi, header beku, CANCELLED/REJECTED, SYSTEM tanpa kolom keputusan', async () => {
  // MANUAL wajib lahir DRAFT.
  await rejects(
    db.query(
      `INSERT INTO journal_entries (id, tenant_id, company_id, entry_type, status, document_date,
          description, submitted_at, decided_by, decided_at, decision_reason, correlation_id, created_by)
       VALUES ($1, $2, $3, 'MANUAL', 'REJECTED', current_date, 'x', now(), $4, now(), 'x', $1, $4)`,
      [randomUUID(), f.tenant, f.co, ACTOR],
    ),
    'journal_manual_transition',
    'INSERT REJECTED',
  );
  // DRAFT tanpa kolom keputusan.
  await rejects(
    db.query(
      `INSERT INTO journal_entries (id, tenant_id, company_id, entry_type, status, document_date,
          description, decided_by, correlation_id, created_by)
       VALUES ($1, $2, $3, 'MANUAL', 'DRAFT', current_date, 'x', $4, $1, $4)`,
      [randomUUID(), f.tenant, f.co, ACTOR],
    ),
    'journal_entries_manual_decision_ck',
    'DRAFT dengan decided_by',
  );
  const id = await draft(db);
  // DRAFT → POSTED langsung ditolak.
  await rejects(approve(db, id), 'journal_manual_transition', 'DRAFT → POSTED');
  await submit(db, id);
  await rejects(
    db.query(`UPDATE journal_entries SET status = 'DRAFT' WHERE id = $1`, [id]),
    'journal_manual_transition',
    'PENDING → DRAFT',
  );
  for (const [col, val] of [
    ['description', `'ubah'`],
    ['document_date', `current_date - 1`],
    ['reversal_of_entry_id', `'${randomUUID()}'`],
    ['submitted_at', `now() - interval '1 day'`],
    ['submitted_by', `'${CHECKER}'`],
    ['company_id', `'${randomUUID()}'`],
  ]) {
    await rejects(
      db.query(`UPDATE journal_entries SET ${col} = ${val} WHERE id = $1`, [id]),
      'journal_append_only',
      `header PENDING beku: ${col}`,
    );
  }
  await rejects(
    db.query(
      `UPDATE journal_entries SET status = 'REJECTED', decided_by = $2, decided_at = now()
        WHERE id = $1`,
      [id, CHECKER],
    ),
    'journal_entries_manual_decision_ck',
    'REJECTED tanpa alasan',
  );
  await rejects(
    db.query(
      `UPDATE journal_entries SET status = 'REJECTED', decided_by = $2, decided_at = now(),
          decision_reason = repeat('x', 501) WHERE id = $1`,
      [id, CHECKER],
    ),
    'journal_entries_decision_reason_ck',
    'alasan > 500',
  );
  await reject(db, id);
  await rejects(
    db.query(`UPDATE journal_entries SET decision_reason = 'lain' WHERE id = $1`, [id]),
    'journal_append_only',
    'REJECTED beku',
  );

  const d2 = await draft(db);
  await rejects(
    db.query(
      `UPDATE journal_entries SET status = 'CANCELLED', decided_by = $2, decided_at = now(),
          decision_reason = 'batal' WHERE id = $1`,
      [d2, CHECKER],
    ),
    'journal_entries_manual_decision_ck',
    'CANCELLED oleh bukan pembuat',
  );
  await db.query(
    `UPDATE journal_entries SET status = 'CANCELLED', decided_by = $2, decided_at = now(),
        decision_reason = 'batal' WHERE id = $1`,
    [d2, ACTOR],
  );
  await rejects(
    db.query(`UPDATE journal_entries SET status = 'DRAFT' WHERE id = $1`, [d2]),
    'journal_append_only',
    'CANCELLED beku',
  );
  await rejects(
    db.query(`DELETE FROM journal_entries WHERE id = $1`, [d2]),
    'journal_append_only',
    'tidak pernah dihapus',
  );
  // Baris draft yang dibatalkan juga beku.
  await rejects(
    db.query(`DELETE FROM journal_lines WHERE journal_entry_id = $1`, [d2]),
    'journal_append_only',
    'baris CANCELLED',
  );

  await rejects(
    (async () => {
      const sysId = randomUUID();
      await db.query('BEGIN');
      try {
        await db.query(
          `INSERT INTO journal_entries (id, tenant_id, company_id, journal_number, entry_type, status,
              effective_period_id, document_date, posted_at, description, source_type, source_id,
              source_version, posting_purpose, policy_version_id, request_hash, correlation_id,
              created_by, submitted_at)
           VALUES ($1, $2, $3, $4, 'SYSTEM', 'POSTED', $5, current_date, now(), 'x', 'TEST', $6, 1,
              'P-12', $7, $8, $9, $10, now())`,
          [
            sysId,
            f.tenant,
            f.co,
            nextNumber(),
            f.period,
            randomUUID(),
            f.policy,
            createHash('sha256').update(sysId).digest('hex'),
            randomUUID(),
            ACTOR,
          ],
        );
      } finally {
        await db.query('ROLLBACK');
      }
    })(),
    'journal_entries_system_ck',
    'SYSTEM dengan submitted_at',
  );
});

test('AT-MJ-04: unik reversal parsial', async () => {
  const orig = await draft(db);
  await submit(db, orig);
  await approve(db, orig);

  const r1 = await draft(db, { reversalOf: orig });
  await submit(db, r1);
  await reject(db, r1);
  // Reversal ditolak tidak menghalangi pengajuan ulang.
  // Reversal draft yang dibatalkan juga tidak menghalangi.
  const rc = await draft(db, { reversalOf: orig });
  await db.query(
    `UPDATE journal_entries SET status = 'CANCELLED', decided_by = $2, decided_at = now(),
        decision_reason = 'batal' WHERE id = $1`,
    [rc, ACTOR],
  );
  const r2 = await draft(db, { reversalOf: orig });
  await submit(db, r2);
  // Reversal aktif kedua ditolak.
  await rejects(draft(db, { reversalOf: orig }), 'journal_entries_reversal_uq', 'dua aktif');
  await db.query('ROLLBACK').catch(() => {});
  await approve(db, r2);
  const { rows } = await db.query(
    `SELECT count(*)::int AS n FROM journal_entries
      WHERE reversal_of_entry_id = $1 AND status NOT IN ('REJECTED', 'CANCELLED')`,
    [orig],
  );
  assert.equal(rows[0].n, 1);
});
