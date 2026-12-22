/**
 * R1a S2a — relay outbox lintas tenant + consumer invalidasi cache HTML
 * (kontrak docs/contracts/r1a/08-erd-storefront.md §5, §5.1).
 *
 *   AT-SF-07     (sisi worker) Event katalog/harga company → invalidator menerima semua
 *                storefront company itu saja; event lain dilewati; transport gagal → retry,
 *                bukan PUBLISHED. Sisi cache SSR (respons kedua dari cache, Redis mati) di
 *                PR apps/storefront.
 *   AT-SF-10 [K] Pasangan tenant/company tidak cocok (envelope dirusak di baris outbox) atau
 *                company kosong → DEAD_LETTER pada percobaan pertama (attempt_count 1),
 *                tidak ada cache dihapus; event dikirim ulang lewat relay → satu efek.
 *   RELAY-01     runRelayForPendingTenants sebagai app_rw (tanpa BYPASSRLS) melihat dan
 *                memproses outbox tenant lewat outbox_pending_tenants + app.tenant_id;
 *                hasil terlambat tidak menimpa PUBLISHED; lease klaim.
 *
 * CATATAN CI: RELAY-01 memproses outbox SEMUA tenant di DB uji bersama. Langkah ini
 * wajib berurutan dan tidak boleh ada langkah sesudahnya yang bergantung pada baris
 * outbox PENDING dari langkah sebelumnya.
 *
 * Data sintetis. Prasyarat: migration 0001…0015, role app_rw.
 */
/* global process */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import {
  appendEvent,
  consumersTransport,
  handleHtmlCacheEvent,
  htmlCachePrefix,
  HTML_CACHE_CONSUMER,
  PoisonEventError,
  perTickInvalidator,
  recordPublishResult,
  runRelayForPendingTenants,
  runRelayOnce,
} from '../../dist/index.js';

const ADMIN_URL = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:5432/solva';
const APP_URL = process.env.APP_DATABASE_URL ?? 'postgres://app_rw:app_rw@127.0.0.1:5432/solva';
const ACTOR = randomUUID();

let admin;
let pool;
let T1;
let T2;

async function tenantWithCompanies(n) {
  const tenantId = randomUUID();
  const plan = randomUUID();
  await admin.query(`INSERT INTO plans (id, code, name) VALUES ($1, $2, 'C')`, [
    plan,
    `C-${plan.slice(0, 8)}`,
  ]);
  await admin.query(
    `INSERT INTO tenants (id, slug, name, plan_id, status) VALUES ($1, $2, $2, $3, 'ACTIVE')`,
    [tenantId, `c-${tenantId.slice(0, 8)}`, plan],
  );
  const companies = [];
  for (let i = 0; i < n; i += 1) {
    const co = randomUUID();
    const channel = randomUUID();
    await admin.query(
      `INSERT INTO companies (id, tenant_id, legal_name, display_name, status, created_by)
       VALUES ($1, $2, $3, $3, 'ACTIVE', $4)`,
      [co, tenantId, `PT C ${co.slice(0, 8)}`, ACTOR],
    );
    await admin.query(
      `INSERT INTO channels (id, tenant_id, company_id, code, name, created_by)
       VALUES ($1, $2, $3, 'WEBSITE', 'Web', $4)`,
      [channel, tenantId, co, ACTOR],
    );
    const storefronts = [];
    for (const status of ['ACTIVE', 'DISABLED']) {
      const sf = randomUUID();
      await admin.query(
        `INSERT INTO storefronts (id, tenant_id, company_id, channel_id, name, status, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [sf, tenantId, co, channel, `SF ${status}`, status, ACTOR],
      );
      storefronts.push(sf);
    }
    companies.push({ co, storefronts: storefronts.sort() });
  }
  return { tenantId, companies };
}

async function emit(tenantId, companyId, eventName) {
  const eventId = randomUUID();
  const c = await admin.connect();
  try {
    await c.query('BEGIN');
    await appendEvent(c, {
      eventId,
      eventName,
      occurredAt: new Date(),
      tenantId,
      companyId,
      aggregateType: 'product',
      aggregateId: randomUUID(),
      correlationId: randomUUID(),
      actor: { type: 'SYSTEM', id: null },
      payload: { productId: randomUUID(), changedFields: ['name'] },
    });
    await c.query('COMMIT');
  } finally {
    c.release();
  }
  return eventId;
}

const status = (id) =>
  admin
    .query(`SELECT status, attempt_count FROM outbox_events WHERE id = $1`, [id])
    .then((r) => r.rows[0]);

function recorder() {
  const calls = [];
  return {
    calls,
    invalidator: {
      async invalidateStorefronts(ids) {
        calls.push([...ids].sort());
      },
    },
  };
}

function envelopeOf(tenantId, companyId, eventName = 'product.updated') {
  return {
    event_id: randomUUID(),
    event_name: eventName,
    event_version: 1,
    occurred_at: new Date().toISOString(),
    recorded_at: new Date().toISOString(),
    tenant_id: tenantId,
    company_id: companyId,
    actor: { type: 'SYSTEM', id: null },
    correlation_id: randomUUID(),
    causation_id: null,
    idempotency_key: null,
    payload: {},
  };
}

before(async () => {
  admin = new Pool({ connectionString: ADMIN_URL, max: 2 });
  pool = new Pool({ connectionString: APP_URL, max: 4 });
  T1 = await tenantWithCompanies(2);
  T2 = await tenantWithCompanies(1);
});

after(async () => {
  await pool?.end();
  await admin?.end();
});

describe('relay + invalidasi cache S2a', () => {
  it('AT-SF-07: event katalog → storefront company itu saja', async () => {
    assert.equal(htmlCachePrefix('abc'), 'html:abc:');
    const [c1, c2] = T1.companies;
    const e1 = await emit(T1.tenantId, c1.co, 'product.updated');
    const e2 = await emit(T1.tenantId, c2.co, 'price_list.activated');
    const eSkip = await emit(T1.tenantId, c1.co, 'product.created');
    const r = recorder();
    const transport = consumersTransport([(env) => handleHtmlCacheEvent(pool, r.invalidator, env)]);
    const report = await runRelayOnce(pool, transport, 50, T1.tenantId);
    assert.ok(report.published >= 3);
    assert.deepEqual(
      r.calls.map((x) => JSON.stringify(x)).sort(),
      [JSON.stringify(c1.storefronts), JSON.stringify(c2.storefronts)].sort(),
      'termasuk storefront DISABLED company itu, bukan company lain',
    );
    for (const id of [e1, e2, eSkip]) assert.equal((await status(id)).status, 'PUBLISHED');

    // Penghapus cache gagal → RETRY (FAILED), tidak dicatat sebagai sudah diproses.
    const eFail = await emit(T1.tenantId, c1.co, 'product.slug_changed');
    const failing = consumersTransport([
      (env) =>
        handleHtmlCacheEvent(
          pool,
          {
            async invalidateStorefronts() {
              throw new Error('redis mati');
            },
          },
          env,
        ),
    ]);
    await runRelayOnce(pool, failing, 50, T1.tenantId);
    assert.deepEqual(await status(eFail), { status: 'FAILED', attempt_count: 1 });
    const { rows } = await admin.query(
      `SELECT 1 FROM inbox_processed_events WHERE consumer = $1 AND event_id = $2`,
      [HTML_CACHE_CONSUMER, eFail],
    );
    assert.equal(rows.length, 0);
  });

  it('AT-SF-10 [K]: tenant/company tidak cocok → DEAD_LETTER tanpa invalidasi; duplikat → satu efek', async () => {
    const r = recorder();
    // Envelope dengan company tenant lain: ditolak sebagai poison, tidak ada cache dihapus.
    await assert.rejects(
      handleHtmlCacheEvent(pool, r.invalidator, envelopeOf(T1.tenantId, T2.companies[0].co)),
      (e) => e instanceof PoisonEventError,
    );
    await assert.rejects(
      handleHtmlCacheEvent(pool, r.invalidator, envelopeOf(T1.tenantId, null)),
      (e) => e instanceof PoisonEventError,
    );
    assert.deepEqual(r.calls, []);

    // Envelope di baris outbox dirusak (tenant/company lain) walau kolom baris sah:
    // relay menolak sebelum consumer, DEAD_LETTER percobaan pertama.
    const tampered = envelopeOf(T1.tenantId, T1.companies[0].co);
    const tamperedId = randomUUID();
    await admin.query(
      `INSERT INTO outbox_events (id, tenant_id, company_id, event_type, event_version,
          aggregate_type, aggregate_id, payload, occurred_at)
       VALUES ($1, $2, $3, 'product.updated', 1, 'product', $4, $5, now())`,
      [
        tamperedId,
        T2.tenantId,
        T2.companies[0].co,
        randomUUID(),
        JSON.stringify({ ...tampered, event_id: tamperedId }),
      ],
    );

    // Lewat relay: poison → DEAD_LETTER pada percobaan pertama.
    const ePoison = await emit(T2.tenantId, null, 'product.updated');
    const transport = consumersTransport([(env) => handleHtmlCacheEvent(pool, r.invalidator, env)]);
    const report = await runRelayOnce(pool, transport, 50, T2.tenantId);
    assert.ok(report.deadLettered >= 2);
    assert.deepEqual(await status(ePoison), { status: 'DEAD_LETTER', attempt_count: 1 });
    assert.deepEqual(await status(tamperedId), { status: 'DEAD_LETTER', attempt_count: 1 });
    assert.deepEqual(r.calls, [], 'tidak ada cache dihapus');
    // Id bukan UUID → poison (bukan retry 12 kali).
    await assert.rejects(
      handleHtmlCacheEvent(pool, r.invalidator, envelopeOf('bukan-uuid', T2.companies[0].co)),
      (e) => e instanceof PoisonEventError,
    );

    // Kirim ulang lewat relay (mis. proses mati setelah consumer, sebelum PUBLISHED).
    const eAgain = await emit(T2.tenantId, T2.companies[0].co, 'product.updated');
    await runRelayOnce(pool, transport, 50, T2.tenantId);
    assert.equal(r.calls.length, 1);
    await admin.query(
      `UPDATE outbox_events SET status = 'PENDING', published_at = NULL, next_attempt_at = NULL
        WHERE id = $1`,
      [eAgain],
    );
    await runRelayOnce(pool, transport, 50, T2.tenantId);
    assert.equal(r.calls.length, 1, 'kiriman ulang tidak menghapus cache lagi');
    assert.equal((await status(eAgain)).status, 'PUBLISHED');
    r.calls.length = 0;

    // Duplikat (at-least-once): envelope yang sama dua kali → satu invalidasi.
    const env = envelopeOf(T2.tenantId, T2.companies[0].co, 'product.slug_changed');
    assert.equal(await handleHtmlCacheEvent(pool, r.invalidator, env), 'INVALIDATED');
    assert.equal(await handleHtmlCacheEvent(pool, r.invalidator, env), 'DUPLICATE');
    assert.equal(r.calls.length, 1);
    assert.equal(
      await handleHtmlCacheEvent(
        pool,
        r.invalidator,
        envelopeOf(T2.tenantId, T2.companies[0].co, 'order.placed'),
      ),
      'SKIPPED',
    );
  });

  it('RELAY-01: relay lintas tenant sebagai app_rw', async () => {
    // app_rw tanpa konteks tidak melihat outbox sama sekali.
    const { rows } = await pool.query(`SELECT count(*)::int AS n FROM outbox_events`);
    assert.equal(rows[0].n, 0);
    const [c1] = T1.companies;
    const a = await emit(T1.tenantId, c1.co, 'product.updated');
    const b = await emit(T2.tenantId, T2.companies[0].co, 'product.updated');
    const r = recorder();
    const report = await runRelayForPendingTenants(
      pool,
      consumersTransport([(env) => handleHtmlCacheEvent(pool, r.invalidator, env)]),
      { tenantLimit: 1000 },
    );
    assert.ok(report.tenants >= 2);
    assert.equal((await status(a)).status, 'PUBLISHED');
    assert.equal((await status(b)).status, 'PUBLISHED');
    const flat = r.calls.map((x) => JSON.stringify(x));
    assert.ok(flat.includes(JSON.stringify(c1.storefronts)));
    assert.ok(flat.includes(JSON.stringify(T2.companies[0].storefronts)));

    // Hasil terlambat (replika lain) tidak menimpa PUBLISHED.
    const c = await admin.connect();
    try {
      await c.query('BEGIN');
      const late = await recordPublishResult(c, a, 1, 'terlambat');
      await c.query('COMMIT');
      assert.deepEqual(late, { kind: 'STALE' });
    } finally {
      c.release();
    }
    assert.equal((await status(a)).status, 'PUBLISHED');

    // Lease: event yang sedang diklaim tidak jatuh tempo untuk replika lain.
    const leased = await emit(T1.tenantId, c1.co, 'product.updated');
    let seenDuring = null;
    await runRelayOnce(
      pool,
      async () => {
        const { rows: due } = await admin.query(
          `SELECT next_attempt_at > now() + interval '200 seconds' AS leased
             FROM outbox_events WHERE id = $1`,
          [leased],
        );
        seenDuring = due[0].leased;
      },
      50,
      T1.tenantId,
    );
    assert.equal(seenDuring, true);
    assert.equal((await status(leased)).status, 'PUBLISHED');
  });

  it('perTickInvalidator: satu penghapusan per storefront per putaran', async () => {
    const r = recorder();
    const tick = perTickInvalidator(r.invalidator);
    await tick.invalidateStorefronts(['a', 'b']);
    await tick.invalidateStorefronts(['b', 'c']);
    await tick.invalidateStorefronts(['a']);
    assert.deepEqual(r.calls, [['a', 'b'], ['c']]);
    // Gagal → tidak ditandai selesai.
    const failing = perTickInvalidator({
      async invalidateStorefronts() {
        throw new Error('x');
      },
    });
    await assert.rejects(failing.invalidateStorefronts(['z']));
  });
});
