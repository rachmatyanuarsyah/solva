/**
 * DEF-19 — `ContextRepository` NYATA dipakai `resolve.ts` (R0-11 end-to-end).
 *
 * 1. `createSqlContextRepository()` menjalankan query nyata ke `sessions`
 *    (by `token_hash`), `tenant_memberships`, `company_memberships` — dipakai
 *    `resolveContext` terhadap PostgreSQL nyata, bukan repository palsu.
 * 2. Bentuk hash token SATU: `hashToken` (penulis `sessions.token_hash`, auth
 *    R0-09) === `hashSessionToken` (pembaca, context). Bila berbeda, gejalanya
 *    "semua user logout".
 *
 * PostgreSQL nyata, data sintetis. Bukan H6.
 */
/* global process */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import {
  createSqlContextRepository,
  hashSessionToken,
  hashToken,
  resolveContext,
} from '../../dist/index.js';

const ADMIN_URL = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:5432/solva';
const APP_URL = process.env.APP_DATABASE_URL ?? 'postgres://app_rw:app_rw@127.0.0.1:5432/solva';

let admin;
let appPool;
const created = [];

before(async () => {
  admin = new Pool({ connectionString: ADMIN_URL, max: 2 });
  appPool = new Pool({ connectionString: APP_URL, max: 4 });
});

after(async () => {
  const c = await admin.connect();
  try {
    for (const t of created) {
      for (const table of ['sessions', 'company_memberships', 'tenant_memberships', 'companies']) {
        await c.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [t.tenantId]);
      }
      await c.query('DELETE FROM tenants WHERE id = $1', [t.tenantId]);
      await c.query('DELETE FROM users WHERE id = $1', [t.userId]);
    }
  } finally {
    c.release();
    await admin.end();
    await appPool.end();
  }
});

/** Satu tenant + company + user + membership ACTIVE, dalam satu transaksi. */
async function seedTenant() {
  const c = await admin.connect();
  try {
    const tenantId = randomUUID();
    const companyId = randomUUID();
    const userId = randomUUID();
    const slug = `def19-${randomUUID().slice(0, 8)}`;
    await c.query('BEGIN');
    await c.query(
      `INSERT INTO plans (id, code, name, status, limits)
       VALUES (gen_random_uuid(), $1, 'R0 Test', 'ACTIVE', '{}'::jsonb)
       ON CONFLICT (code) DO NOTHING`,
      [`R0_${randomUUID().slice(0, 8)}`],
    );
    await c.query(
      `INSERT INTO tenants (id, slug, name, plan_id, status)
       SELECT $1, $2, 'DEF19 Tenant', p.id, 'ACTIVE' FROM plans p
        WHERE p.status = 'ACTIVE' LIMIT 1`,
      [tenantId, slug],
    );
    await c.query(
      `INSERT INTO companies (id, tenant_id, legal_name, display_name, status, created_by)
       VALUES ($1, $2, 'PT DEF19', 'DEF19', 'ACTIVE', $3)`,
      [companyId, tenantId, userId],
    );
    await c.query(
      `INSERT INTO users (id, email_normalized, display_name, status)
       VALUES ($1, $2, 'DEF19 User', 'ACTIVE')`,
      [userId, `${slug}@example.com`],
    );
    await c.query(
      `INSERT INTO tenant_memberships (id, tenant_id, user_id, status, created_by)
       VALUES (gen_random_uuid(), $1, $2, 'ACTIVE', $2)`,
      [tenantId, userId],
    );
    await c.query(
      `INSERT INTO company_memberships (id, tenant_id, company_id, user_id, status, created_by)
       VALUES (gen_random_uuid(), $1, $2, $3, 'ACTIVE', $3)`,
      [tenantId, companyId, userId],
    );
    await c.query('COMMIT');
    created.push({ tenantId, userId });
    return { tenantId, companyId, userId };
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

/** Tulis session seperti auth R0-09: token_hash = sha256 hex. */
async function writeSession({ tenantId, companyId, userId }, rawToken) {
  const c = await admin.connect();
  try {
    await c.query(
      `INSERT INTO sessions
         (id, user_id, audience, tenant_id, company_id, token_hash,
          csrf_secret_hash, mfa_satisfied, expires_at)
       VALUES (gen_random_uuid(), $1, 'STAFF', $2, $3, $4, 'x', true,
               now() + interval '1 hour')`,
      [userId, tenantId, companyId, hashToken(rawToken)],
    );
  } finally {
    c.release();
  }
}

describe('DEF-19 — ContextRepository nyata + hash token satu bentuk', () => {
  it('hash penulis (auth) dan pembaca (context) identik', () => {
    const token = `tok-${randomUUID()}`;
    assert.equal(hashToken(token), hashSessionToken(token));
    assert.match(hashSessionToken(token), /^[0-9a-f]{64}$/);
  });

  it('resolveContext menemukan session lewat repository SQL nyata', async () => {
    const seeded = await seedTenant();
    const rawToken = `tok-${randomUUID()}`;
    await writeSession(seeded, rawToken);

    const repo = createSqlContextRepository();
    const client = await appPool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT set_config($1, $2, true)', ['app.tenant_id', seeded.tenantId]);
      await client.query('SELECT set_config($1, $2, true)', ['app.company_id', '']);

      const ctx = await resolveContext(client, repo, {
        builder: 'tenant',
        correlationId: 'ctx-1',
        sessionToken: rawToken,
      });

      assert.equal(ctx.userId, seeded.userId);
      assert.equal(ctx.audience, 'STAFF');
      assert.equal(ctx.tenantId, seeded.tenantId);
      await client.query('COMMIT');
    } finally {
      client.release();
    }
  });

  it('token yang tidak pernah ditulis → UNAUTHORIZED (bukan crash)', async () => {
    const repo = createSqlContextRepository();
    const client = await appPool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT set_config($1, $2, true)', [
        'app.tenant_id',
        '00000000-0000-0000-0000-000000000000',
      ]);
      const error = await resolveContext(client, repo, {
        builder: 'tenant',
        correlationId: 'ctx-2',
        sessionToken: `tidak-ada-${randomUUID()}`,
      }).catch((e) => e);
      assert.equal(error.code, 'UNAUTHORIZED');
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
  });
});
