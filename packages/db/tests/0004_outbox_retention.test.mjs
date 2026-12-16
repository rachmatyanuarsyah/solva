/**
 * DEF-12 (ADR-0042 §4) — retensi tabel event.
 *
 * Yang dibuktikan di sini, langsung ke PostgreSQL (bukan membaca teks migration):
 *   * `outbox_events` PUBLISHED yang `published_at`-nya lebih tua dari 30 hari
 *     DIHAPUS oleh `pruneOutbox()`.
 *   * PUBLISHED yang masih di dalam 30 hari TIDAK tersentuh.
 *   * DEAD_LETTER TIDAK PERNAH dihapus, berapa pun umurnya.
 *   * PENDING/FAILED yang lebih tua dari 30 hari TIDAK dihapus — itu tanda
 *     consumer mati, bukan sampah (ADR-0042 §4).
 *   * PUBLISHED tanpa `published_at` TIDAK dihapus (fail-closed).
 *   * UPDATE pada `outbox_events` tetap ditolak — pengecualian 0004 hanya
 *     membuka DELETE, bukan melumpuhkan append-only.
 *   * `inbox_processed_events` lebih tua dari 30 hari dihapus, yang baru tidak.
 *   * Retensi < 30 hari ditolak, bukan dilayani.
 *
 * Prasyarat: migration 0001 + 0002 + 0003 + 0004 sudah diterapkan, dan
 * `tsx` tersedia (devDependency) — test mengimpor sumber `@solva/domain`.
 *   DATABASE_URL=postgres://postgres@127.0.0.1:5432/solva_it \
 *     node --test tests/0004_outbox_retention.test.mjs
 *
 * Dijalankan sebagai role privileged: yang diuji adalah perilaku trigger dan
 * DELETE, dan fixture harus bisa mencapai trigger (bukan ditolak RLS lebih dulu).
 *
 * Catatan fixture: id outbox dibuat acak per run. Id tetap akan bentrok dengan
 * baris run sebelumnya yang — menurut desain — TIDAK boleh dihapus (DEAD_LETTER,
 * PENDING, PUBLISHED baru). Membersihkannya berarti melumpuhkan trigger yang
 * justru sedang diuji, jadi id acak adalah cara yang jujur.
 */
import process from 'node:process';
import console from 'node:console';
import { randomUUID } from 'node:crypto';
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

// Fixture tetap untuk tenant/company; id outbox acak per run.
// Tenant/company juga acak per run: baris outbox dari run sebelumnya yang
// sengaja TIDAK boleh dihapus (DEAD_LETTER/PENDING) menahan FK ke company-nya.
const PLAN = randomUUID();
const TENANT = randomUUID();
const COMPANY = randomUUID();
const SLUG = `def12-${randomUUID().slice(0, 8)}`;

const OLD_PUBLISHED = randomUUID();
const NEW_PUBLISHED = randomUUID();
const OLD_DEAD = randomUUID();
const OLD_PENDING = randomUUID();
const OLD_FAILED = randomUUID();
const PUBLISHED_NO_TS = randomUUID();

const INBOX_OLD = randomUUID();
const INBOX_NEW = randomUUID();

before(async () => {
  db = new Client({ connectionString: url });
  await db.connect();

  await db.query(
    `INSERT INTO plans (id, code, name, status, created_at, updated_at)
     VALUES ($1, $2, 'DEF-12 plan', 'ACTIVE', now(), now())`,
    [PLAN, `def12-plan-${PLAN.slice(0, 8)}`],
  );
  await db.query(
    `INSERT INTO tenants (id, plan_id, slug, name, status, created_at, updated_at)
     VALUES ($1, $2, $3, 'DEF-12 tenant', 'ACTIVE', now(), now())`,
    [TENANT, PLAN, SLUG],
  );
  await db.query(
    `INSERT INTO companies (id, tenant_id, legal_name, display_name, status, created_at, updated_at, created_by)
     VALUES ($1, $2, 'DEF-12 company', 'DEF-12 company', 'ACTIVE', now(), now(), $1)`,
    [COMPANY, TENANT],
  );

  // Fixture outbox: satu baris per kasus retensi.
  const rows = [
    // id, status, published_at SQL, recorded_at SQL
    [OLD_PUBLISHED, 'PUBLISHED', "now() - interval '31 days'", "now() - interval '31 days'"],
    [NEW_PUBLISHED, 'PUBLISHED', "now() - interval '1 day'", "now() - interval '1 day'"],
    [OLD_DEAD, 'DEAD_LETTER', 'NULL', "now() - interval '90 days'"],
    [OLD_PENDING, 'PENDING', 'NULL', "now() - interval '90 days'"],
    [OLD_FAILED, 'FAILED', 'NULL', "now() - interval '90 days'"],
    [PUBLISHED_NO_TS, 'PUBLISHED', 'NULL', "now() - interval '90 days'"],
  ];

  for (const [id, status, publishedAt, recordedAt] of rows) {
    await db.query(
      `INSERT INTO outbox_events
         (id, tenant_id, company_id, event_type, event_version, aggregate_type,
          aggregate_id, payload, headers, occurred_at, recorded_at, published_at,
          attempt_count, status)
       VALUES ($1, $2, $3, 'tenant.provisioned', 1, 'tenant', $2,
               '{}'::jsonb, '{}'::jsonb, ${recordedAt}, ${recordedAt},
               ${publishedAt}, 0, $4)`,
      [id, TENANT, COMPANY, status],
    );
  }

  // Fixture inbox: satu lama, satu baru.
  await db.query(
    `INSERT INTO inbox_processed_events (consumer, event_id, tenant_id, processed_at)
     VALUES ('def12.old', $1, $2, now() - interval '31 days'),
            ('def12.new', $3, $2, now() - interval '1 day')`,
    [INBOX_OLD, TENANT, INBOX_NEW],
  );
});

after(async () => {
  await db?.end().catch(() => {});
});

async function exists(table, id) {
  const { rows } = await db.query(`SELECT 1 FROM ${table} WHERE id = $1`, [id]);
  return rows.length === 1;
}

// ---------------------------------------------------------------------------
// Outbox
// ---------------------------------------------------------------------------
test('pruneOutbox menghapus PUBLISHED yang lebih tua dari 30 hari', async () => {
  const { pruneOutbox } = await import('../../domain/src/outbox/outbox.js');
  const removed = await pruneOutbox(db, 30, 1000);
  assert.ok(removed >= 1, `harus menghapus minimal 1 baris, dapat ${removed}`);
  assert.equal(
    await exists('outbox_events', OLD_PUBLISHED),
    false,
    'PUBLISHED 31 hari harus terhapus',
  );
});

test('pruneOutbox TIDAK menyentuh PUBLISHED yang masih di dalam 30 hari', async () => {
  assert.equal(
    await exists('outbox_events', NEW_PUBLISHED),
    true,
    'PUBLISHED 1 hari harus tetap ada',
  );
});

test('pruneOutbox TIDAK menghapus DEAD_LETTER berapa pun umurnya', async () => {
  assert.equal(
    await exists('outbox_events', OLD_DEAD),
    true,
    'DEAD_LETTER 90 hari harus tetap ada',
  );
});

test('pruneOutbox TIDAK menghapus PENDING/FAILED yang lebih tua dari 30 hari', async () => {
  assert.equal(await exists('outbox_events', OLD_PENDING), true, 'PENDING 90 hari harus tetap ada');
  assert.equal(await exists('outbox_events', OLD_FAILED), true, 'FAILED 90 hari harus tetap ada');
});

test('pruneOutbox TIDAK menghapus PUBLISHED tanpa published_at (fail-closed)', async () => {
  assert.equal(
    await exists('outbox_events', PUBLISHED_NO_TS),
    true,
    'PUBLISHED tanpa published_at harus tetap ada',
  );
});

test('pruneOutbox menolak retensi lebih pendek dari 30 hari', async () => {
  const { pruneOutbox } = await import('../../domain/src/outbox/outbox.js');
  await assert.rejects(() => pruneOutbox(db, 7, 1000), /minimal 30 hari/);
});

test('DELETE langsung pada DEAD_LETTER tetap ditolak trigger', async () => {
  await assert.rejects(
    () => db.query('DELETE FROM outbox_events WHERE id = $1', [OLD_DEAD]),
    /append-only/,
  );
});

test('DELETE langsung pada PUBLISHED yang masih baru tetap ditolak trigger', async () => {
  await assert.rejects(
    () => db.query('DELETE FROM outbox_events WHERE id = $1', [NEW_PUBLISHED]),
    /append-only/,
  );
});

test('UPDATE pada outbox_events tetap ditolak — 0004 hanya membuka DELETE', async () => {
  await assert.rejects(
    () =>
      db.query('UPDATE outbox_events SET payload = \'{"x":1}\'::jsonb WHERE id = $1', [
        NEW_PUBLISHED,
      ]),
    /append-only/,
  );
});

// ---------------------------------------------------------------------------
// Inbox
// ---------------------------------------------------------------------------
test('pruneInbox menghapus baris lebih tua dari 30 hari dan menyisakan yang baru', async () => {
  const { pruneInbox } = await import('../../domain/src/outbox/outbox.js');
  const removed = await pruneInbox(db, 30, 1000);
  assert.ok(removed >= 1, `harus menghapus minimal 1 baris, dapat ${removed}`);

  const { rows } = await db.query(
    'SELECT event_id FROM inbox_processed_events WHERE consumer LIKE $1 ORDER BY consumer',
    ['def12.%'],
  );
  const ids = rows.map((r) => r.event_id);
  assert.equal(ids.includes(INBOX_OLD), false, 'baris inbox 31 hari harus terhapus');
  assert.equal(ids.includes(INBOX_NEW), true, 'baris inbox 1 hari harus tetap ada');
});

test('pruneInbox menolak retensi lebih pendek dari 30 hari', async () => {
  const { pruneInbox } = await import('../../domain/src/outbox/outbox.js');
  await assert.rejects(() => pruneInbox(db, 7, 1000), /minimal 30 hari/);
});
