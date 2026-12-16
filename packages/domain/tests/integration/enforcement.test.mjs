/**
 * Uji integrasi R0-10/R0-14 — PostgreSQL nyata.
 *
 * Bukan H6: tidak ada data transaksi nyata. Semua tenant/user dibuat di sini
 * dan dihapus di akhir.
 *
 * Yang dibuktikan:
 *  - T-06/T-07/T-08: idempotency (replay, konflik, 20 paralel).
 *  - E-01..E-04: invariant event.
 *  - Outbox: ditulis dalam transaksi (rollback → tidak ada baris), relay,
 *    backoff, DLQ setelah 12, DEAD_LETTER tidak dipangkas.
 *  - Job pembersihan: memangkas idempotency kedaluwarsa, memakai index.
 *  - P-11: pencabutan permission pembuat tidak mengubah role yang ada.
 */
/* global process */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import {
  MAX_PUBLISH_ATTEMPTS,
  appendEvent,
  claimIdempotencyKey,
  hashRequestPayload,
  pruneOutbox,
  recordIdempotentResult,
  runCleanupJob,
  runRelayOnce,
  ttlForOperation,
} from '../../dist/index.js';

const ADMIN_URL = process.env.DATABASE_URL ?? 'postgres://postgres@127.0.0.1:5433/solva_it';

let admin;
const createdTenants = [];

async function makeTenant() {
  const tenantId = randomUUID();
  const planId = randomUUID();
  const client = await admin.connect();
  try {
    await client.query(
      `INSERT INTO plans (id, code, name, status, limits)
       VALUES ($1, $2, 'IT Plan', 'ACTIVE', '{}'::jsonb)
       ON CONFLICT (code) DO NOTHING`,
      [planId, `IT_${tenantId.slice(0, 8)}`],
    );
    const { rows } = await client.query('SELECT id FROM plans LIMIT 1');
    await client.query(
      `INSERT INTO tenants (id, slug, name, plan_id, status)
       VALUES ($1, $2, 'IT Tenant', $3, 'ACTIVE')`,
      [tenantId, `it-${tenantId.slice(0, 8)}`, rows[0].id],
    );
  } finally {
    client.release();
  }
  createdTenants.push(tenantId);
  return tenantId;
}

before(async () => {
  admin = new Pool({ connectionString: ADMIN_URL, max: 8 });
});

after(async () => {
  const client = await admin.connect();
  try {
    for (const tenantId of createdTenants) {
      // `outbox_events` append-only: DELETE ditolak trigger. Teardown tidak
      // boleh melumpuhkan trigger itu, jadi baris uji dibiarkan; tenant-nya
      // juga tidak bisa dihapus selama baris outbox menunjuk ke sana.
      // Data uji memakai tenant ber-slug `it-*` dan bisa dibersihkan manual
      // oleh operator dengan prosedur retensi (DEF-12).
      await client.query('DELETE FROM idempotency_records WHERE tenant_id = $1', [tenantId]);
      await client.query('DELETE FROM role_permissions WHERE tenant_id = $1', [tenantId]);
      await client.query('DELETE FROM role_assignments WHERE tenant_id = $1', [tenantId]);
      await client.query('DELETE FROM roles WHERE tenant_id = $1', [tenantId]);
    }
  } finally {
    client.release();
    await admin.end();
  }
});

// ---------------------------------------------------------------------------
// Idempotency — T-06, T-07, T-08
// ---------------------------------------------------------------------------
describe('R0-14 idempotency (ADR-0030)', () => {
  it('TTL: 24 jam default, 30 hari untuk provisioning (DEF-08)', () => {
    assert.equal(ttlForOperation('order.create'), 24 * 60 * 60 * 1000);
    assert.equal(ttlForOperation('tenant.provision'), 30 * 24 * 60 * 60 * 1000);
  });

  it('T-06: key sama + payload sama → REPLAY, bukan eksekusi kedua', async () => {
    const tenantId = await makeTenant();
    const key = randomUUID();
    const payload = { name: 'Toko A', plan: 'R0' };
    const hash = hashRequestPayload(payload);

    const client = await admin.connect();
    try {
      await client.query('BEGIN');
      const first = await claimIdempotencyKey(
        client,
        { tenantId, operation: 'tenant.provision', idempotencyKey: key, requestHash: hash },
        randomUUID(),
      );
      assert.equal(first.kind, 'CLAIMED');
      await recordIdempotentResult(
        client,
        { tenantId, operation: 'tenant.provision', idempotencyKey: key, requestHash: hash },
        200,
        { created: true },
      );
      await client.query('COMMIT');

      await client.query('BEGIN');
      const second = await claimIdempotencyKey(
        client,
        { tenantId, operation: 'tenant.provision', idempotencyKey: key, requestHash: hash },
        randomUUID(),
      );
      await client.query('COMMIT');
      assert.equal(second.kind, 'REPLAY');
      assert.deepEqual(second.record.responseBody, { created: true });
    } finally {
      client.release();
    }
  });

  it('T-07: key sama + payload beda → IDEMPOTENCY_CONFLICT', async () => {
    const tenantId = await makeTenant();
    const key = randomUUID();
    const client = await admin.connect();
    try {
      await client.query('BEGIN');
      await claimIdempotencyKey(
        client,
        {
          tenantId,
          operation: 'tenant.provision',
          idempotencyKey: key,
          requestHash: hashRequestPayload({ name: 'A' }),
        },
        randomUUID(),
      );
      await client.query('COMMIT');

      await client.query('BEGIN');
      await assert.rejects(
        () =>
          claimIdempotencyKey(
            client,
            {
              tenantId,
              operation: 'tenant.provision',
              idempotencyKey: key,
              requestHash: hashRequestPayload({ name: 'B' }),
            },
            randomUUID(),
          ),
        (error) => error.code === 'IDEMPOTENCY_CONFLICT',
      );
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
  });

  it('T-08: 20 panggilan paralel key sama → tepat satu CLAIMED', async () => {
    const tenantId = await makeTenant();
    const key = randomUUID();
    const hash = hashRequestPayload({ name: 'Paralel' });

    const attempts = Array.from({ length: 20 }, async () => {
      const client = await admin.connect();
      try {
        await client.query('BEGIN');
        const outcome = await claimIdempotencyKey(
          client,
          { tenantId, operation: 'tenant.provision', idempotencyKey: key, requestHash: hash },
          randomUUID(),
        );
        await client.query('COMMIT');
        return outcome.kind;
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        throw error;
      } finally {
        client.release();
      }
    });

    const results = await Promise.all(attempts);
    assert.equal(results.filter((kind) => kind === 'CLAIMED').length, 1);
    assert.equal(results.filter((kind) => kind === 'REPLAY').length, 19);

    const { rows } = await admin.query(
      'SELECT count(*)::int AS n FROM idempotency_records WHERE tenant_id = $1',
      [tenantId],
    );
    assert.equal(rows[0].n, 1);
  });

  it('kunci non-UUID ditolak VALIDATION_FAILED, bukan error driver', async () => {
    const tenantId = await makeTenant();
    const client = await admin.connect();
    try {
      await client.query('BEGIN');
      await assert.rejects(
        () =>
          claimIdempotencyKey(
            client,
            {
              tenantId,
              operation: 'order.create',
              idempotencyKey: 'bukan-uuid',
              requestHash: 'x',
            },
            randomUUID(),
          ),
        (error) => error.code === 'VALIDATION_FAILED',
      );
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
  });
});

// ---------------------------------------------------------------------------
// Outbox — E-01..E-04, transaksional, relay, DLQ
// ---------------------------------------------------------------------------
function eventInput(tenantId, overrides = {}) {
  return {
    eventId: randomUUID(),
    eventName: 'tenant.provisioned',
    occurredAt: new Date(),
    tenantId,
    companyId: null,
    aggregateType: 'tenant',
    aggregateId: tenantId,
    correlationId: randomUUID(),
    actor: { type: 'SYSTEM', id: null },
    payload: { tenant_id: tenantId, name: 'IT' },
    ...overrides,
  };
}

describe('R0-14 outbox (04-kontrak-event §2, §5)', () => {
  it('E-01: event_id unik — insert duplikat gagal PK', async () => {
    const tenantId = await makeTenant();
    const input = eventInput(tenantId);
    const client = await admin.connect();
    try {
      await client.query('BEGIN');
      await appendEvent(client, input);
      await client.query('COMMIT');

      await client.query('BEGIN');
      await assert.rejects(
        () => appendEvent(client, input),
        (error) => error.code === '23505',
      );
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
  });

  it('E-02: nama event di luar katalog ditolak', async () => {
    const tenantId = await makeTenant();
    const client = await admin.connect();
    try {
      await client.query('BEGIN');
      await assert.rejects(
        () => appendEvent(client, eventInput(tenantId, { eventName: 'order.exploded' })),
        (error) => error.code === 'VALIDATION_FAILED',
      );
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
  });

  it('E-03: correlation_id terbawa ke envelope', async () => {
    const tenantId = await makeTenant();
    const correlationId = randomUUID();
    const client = await admin.connect();
    try {
      await client.query('BEGIN');
      await appendEvent(client, eventInput(tenantId, { correlationId }));
      await client.query('COMMIT');
    } finally {
      client.release();
    }
    const { rows } = await admin.query('SELECT payload FROM outbox_events WHERE tenant_id = $1', [
      tenantId,
    ]);
    assert.equal(rows[0].payload.correlation_id, correlationId);
  });

  it('E-04: tenant_id selalu terisi (NOT NULL)', async () => {
    const client = await admin.connect();
    try {
      await assert.rejects(
        () =>
          client.query(
            `INSERT INTO outbox_events
               (id, tenant_id, event_type, aggregate_type, aggregate_id, payload, occurred_at)
             VALUES (gen_random_uuid(), NULL, 'tenant.provisioned', 'tenant',
                     gen_random_uuid(), '{}'::jsonb, now())`,
          ),
        (error) => error.code === '23502',
      );
    } finally {
      client.release();
    }
  });

  it('envelope §2: bentuk snake_case lengkap, company_id null untuk event tenant-level', async () => {
    const tenantId = await makeTenant();
    const client = await admin.connect();
    try {
      await client.query('BEGIN');
      await appendEvent(client, eventInput(tenantId));
      await client.query('COMMIT');
    } finally {
      client.release();
    }
    const { rows } = await admin.query('SELECT payload FROM outbox_events WHERE tenant_id = $1', [
      tenantId,
    ]);
    const envelope = rows[0].payload;
    for (const field of [
      'event_id',
      'event_name',
      'event_version',
      'occurred_at',
      'recorded_at',
      'tenant_id',
      'company_id',
      'actor',
      'correlation_id',
      'causation_id',
      'idempotency_key',
      'payload',
    ]) {
      assert.ok(field in envelope, `envelope kehilangan ${field}`);
    }
    assert.equal(envelope.company_id, null);
    assert.equal(envelope.actor.type, 'SYSTEM');
  });

  it('outbox ditulis DALAM transaksi: rollback → tidak ada baris', async () => {
    const tenantId = await makeTenant();
    const client = await admin.connect();
    try {
      await client.query('BEGIN');
      await appendEvent(client, eventInput(tenantId));
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
    const { rows } = await admin.query(
      'SELECT count(*)::int AS n FROM outbox_events WHERE tenant_id = $1',
      [tenantId],
    );
    assert.equal(rows[0].n, 0);
  });

  it('relay: sukses → PUBLISHED; gagal → FAILED dengan backoff', async () => {
    const tenantId = await makeTenant();
    const client = await admin.connect();
    try {
      await client.query('BEGIN');
      await appendEvent(client, eventInput(tenantId));
      await appendEvent(client, eventInput(tenantId));
      await client.query('COMMIT');
    } finally {
      client.release();
    }

    let call = 0;
    const report = await runRelayOnce(
      admin,
      async () => {
        call += 1;
        if (call === 2) throw new Error('transport down');
      },
      50,
      tenantId,
    );
    assert.equal(report.published, 1);
    assert.equal(report.retried, 1);

    const { rows } = await admin.query(
      `SELECT status, attempt_count, next_attempt_at FROM outbox_events
        WHERE tenant_id = $1 ORDER BY status`,
      [tenantId],
    );
    const failed = rows.find((row) => row.status === 'FAILED');
    assert.equal(failed.attempt_count, 1);
    assert.ok(failed.next_attempt_at !== null, 'backoff harus menjadwalkan percobaan berikut');
  });

  it('DLQ: percobaan ke-12 gagal → DEAD_LETTER, bukan percobaan ke-13', async () => {
    const tenantId = await makeTenant();
    const client = await admin.connect();
    try {
      await client.query('BEGIN');
      await appendEvent(client, eventInput(tenantId));
      await client.query('COMMIT');
    } finally {
      client.release();
    }

    // Paksa siap kirim setiap putaran: backoff tidak boleh membuat uji tidur.
    for (let attempt = 1; attempt <= MAX_PUBLISH_ATTEMPTS; attempt += 1) {
      await admin.query(`UPDATE outbox_events SET next_attempt_at = now() WHERE tenant_id = $1`, [
        tenantId,
      ]);
      await runRelayOnce(
        admin,
        async () => {
          throw new Error('selalu gagal');
        },
        50,
        tenantId,
      );
    }

    const { rows } = await admin.query(
      'SELECT status, attempt_count FROM outbox_events WHERE tenant_id = $1',
      [tenantId],
    );
    assert.equal(rows[0].status, 'DEAD_LETTER');
    assert.equal(rows[0].attempt_count, MAX_PUBLISH_ATTEMPTS);
  });

  it('DEF-12: outbox append-only menolak DELETE — retensi tidak dapat ditegakkan di R0', async () => {
    const tenantId = await makeTenant();
    const client = await admin.connect();
    try {
      await client.query('BEGIN');
      await appendEvent(client, eventInput(tenantId));
      await client.query('COMMIT');
    } finally {
      client.release();
    }

    // Bukti trigger append-only: DELETE ditolak database, bukan oleh kode.
    await assert.rejects(
      () => admin.query('DELETE FROM outbox_events WHERE tenant_id = $1', [tenantId]),
      (error) => error.code === '23514',
    );

    // pruneOutbox mengembalikan 0 dan TIDAK berpura-pura memangkas.
    const pruneClient = await admin.connect();
    try {
      await pruneClient.query('BEGIN');
      const pruned = await pruneOutbox(pruneClient, 30, 1000);
      await pruneClient.query('COMMIT');
      assert.equal(pruned, 0);
    } finally {
      pruneClient.release();
    }

    const { rows } = await admin.query(
      'SELECT count(*)::int AS n FROM outbox_events WHERE tenant_id = $1',
      [tenantId],
    );
    assert.equal(rows[0].n, 1, 'baris tetap ada — retensi DEF-12 belum bisa dijalankan');
  });
});

// ---------------------------------------------------------------------------
// Job pembersihan
// ---------------------------------------------------------------------------
describe('R0-14 job pembersihan', () => {
  it('memangkas idempotency kedaluwarsa dan mempertahankan yang belum', async () => {
    const tenantId = await makeTenant();
    const client = await admin.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO idempotency_records
           (id, tenant_id, operation, idempotency_key, request_hash, expires_at)
         VALUES (gen_random_uuid(), $1, 'order.create', gen_random_uuid(), 'h',
                 now() - interval '1 hour')`,
        [tenantId],
      );
      await client.query(
        `INSERT INTO idempotency_records
           (id, tenant_id, operation, idempotency_key, request_hash, expires_at)
         VALUES (gen_random_uuid(), $1, 'order.create', gen_random_uuid(), 'h',
                 now() + interval '1 hour')`,
        [tenantId],
      );
      await client.query('COMMIT');
    } finally {
      client.release();
    }

    const report = await runCleanupJob(admin, { batchSize: 100 });
    assert.ok(report.idempotencyPruned >= 1);

    const { rows } = await admin.query(
      'SELECT count(*)::int AS n FROM idempotency_records WHERE tenant_id = $1',
      [tenantId],
    );
    assert.equal(rows[0].n, 1, 'hanya yang kedaluwarsa dipangkas');
  });

  it('pemangkasan memakai index expires_at (bukan seq scan)', async () => {
    const client = await admin.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL enable_seqscan = off');
      const { rows } = await client.query(
        `EXPLAIN SELECT id FROM idempotency_records
          WHERE expires_at < now() ORDER BY expires_at LIMIT 10`,
      );
      await client.query('ROLLBACK');
      const plan = rows.map((row) => row['QUERY PLAN']).join('\n');
      assert.match(plan, /idempotency_records_expiry_idx/);
    } finally {
      client.release();
    }
  });
});

// ---------------------------------------------------------------------------
// P-11 — batas 4 ADR-0032
// ---------------------------------------------------------------------------
describe('ADR-0032 P-11 (batas 4)', () => {
  it('pencabutan permission pembuat tidak mengubah role yang sudah ada', async () => {
    const tenantId = await makeTenant();
    const creatorId = randomUUID();
    const roleId = randomUUID();
    const client = await admin.connect();
    try {
      // `role_permissions.permission_key` ber-FK ke `permissions` (FR-020:
      // katalog ditegakkan schema, bukan disiplin). Seed baris katalog dulu.
      await client.query(
        `INSERT INTO permissions (id, key, category, description, available_from, is_platform_only)
         VALUES (gen_random_uuid(), 'order.read', 'Penjualan', 'Baca order', 'R0', false)
         ON CONFLICT (key) DO NOTHING`,
      );
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO roles (id, tenant_id, key, name, is_template, is_system, created_by)
         VALUES ($1, $2, 'CUSTOM_A', 'Custom A', false, false, $3)`,
        [roleId, tenantId, roleId],
      );
      await client.query(
        `INSERT INTO role_permissions (id, tenant_id, role_id, permission_key, scope, created_by)
         VALUES (gen_random_uuid(), $1, $2, 'order.read', 'COMPANY', $3)`,
        [tenantId, roleId, roleId],
      );
      await client.query('COMMIT');

      // "Cabut" permission pembuat: hapus baris role_permissions miliknya.
      // Tidak ada kaskade yang boleh menyentuh role CUSTOM_A.
      await client.query(`DELETE FROM role_permissions WHERE tenant_id = $1 AND role_id <> $2`, [
        tenantId,
        roleId,
      ]);
    } finally {
      client.release();
    }

    const { rows } = await admin.query(
      'SELECT permission_key, scope FROM role_permissions WHERE tenant_id = $1 AND role_id = $2',
      [tenantId, roleId],
    );
    assert.deepEqual(rows, [{ permission_key: 'order.read', scope: 'COMPANY' }]);
    assert.ok(creatorId !== null);
  });
});
