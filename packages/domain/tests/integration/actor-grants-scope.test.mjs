/**
 * Uji integrasi — isolasi scope assignment pada `loadActorGrants` (R0-10).
 *
 * Temuan review PR #51: `loadActorGrants` mengambil `role_permissions.scope`
 * tetapi mengabaikan `role_assignments.scope_type` / `company_id` /
 * `branch_id` / `warehouse_id`. Akibatnya penugasan ber-scope COMPANY di
 * Company A menghasilkan grant yang sama saat konteks Company B, padahal
 * `05-matriks-permission.md` §1 menetapkan
 *   allow = ∃ assignment aktif ... AND assignment.scope mencakup resource
 *
 * Berkas ini membuktikan PERILAKU terhadap PostgreSQL nyata. Uji unit di
 * `tests/unit/enforcement.test.mjs` hanya mengunci SQL + parameter; semantik
 * `ra.company_id = $3` (termasuk NULL) hanya bisa dibuktikan di sini.
 *
 * Bukan H6: tidak ada data transaksi nyata. Semua tenant/user/company dibuat
 * di sini dan dibersihkan di akhir.
 */
/* global process */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { loadActorGrants } from '../../dist/index.js';

const ADMIN_URL = process.env.DATABASE_URL ?? 'postgres://postgres@127.0.0.1:5433/solva_it';

let admin;
const createdTenants = [];
const createdUsers = [];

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
  admin = new Pool({ connectionString: ADMIN_URL, max: 4 });
});

after(async () => {
  const client = await admin.connect();
  try {
    for (const tenantId of createdTenants) {
      await client.query('DELETE FROM role_assignments WHERE tenant_id = $1', [tenantId]);
      await client.query('DELETE FROM role_permissions WHERE tenant_id = $1', [tenantId]);
      await client.query('DELETE FROM roles WHERE tenant_id = $1', [tenantId]);
      await client.query('DELETE FROM companies WHERE tenant_id = $1', [tenantId]);
    }
    for (const userId of createdUsers) {
      await client.query('DELETE FROM users WHERE id = $1', [userId]);
    }
  } finally {
    client.release();
    await admin.end();
  }
});

/**
 * Satu tenant, dua company (A dan B), satu user, satu role yang memegang
 * `order.read@COMPANY`. Assignment-nya ditambahkan per uji.
 */
async function seedScopeFixture() {
  const tenantId = await makeTenant();
  const companyA = randomUUID();
  const companyB = randomUUID();
  const userId = randomUUID();
  const roleId = randomUUID();
  const client = await admin.connect();
  try {
    // `role_permissions.permission_key` ber-FK ke `permissions` (FR-020).
    await client.query(
      `INSERT INTO permissions (id, key, category, description, available_from, is_platform_only)
       VALUES (gen_random_uuid(), 'order.read', 'Penjualan', 'Baca order', 'R0', false)
       ON CONFLICT (key) DO NOTHING`,
    );
    await client.query(
      `INSERT INTO users (id, email_normalized, display_name, status)
       VALUES ($1, $2, 'IT Scope User', 'ACTIVE')`,
      [userId, `it-scope-${userId.slice(0, 8)}@example.test`],
    );
    createdUsers.push(userId);

    await client.query(
      `INSERT INTO companies (id, tenant_id, legal_name, display_name, status, created_by)
       VALUES ($1, $3, 'IT Co A', 'IT Co A', 'ACTIVE', $4),
              ($2, $3, 'IT Co B', 'IT Co B', 'ACTIVE', $4)`,
      [companyA, companyB, tenantId, userId],
    );
    await client.query(
      `INSERT INTO roles (id, tenant_id, key, name, is_template, is_system, created_by)
       VALUES ($1, $2, 'CUSTOM_SCOPE', 'Custom Scope', false, false, $3)`,
      [roleId, tenantId, userId],
    );
    await client.query(
      `INSERT INTO role_permissions (id, tenant_id, role_id, permission_key, scope, created_by)
       VALUES (gen_random_uuid(), $1, $2, 'order.read', 'COMPANY', $3)`,
      [tenantId, roleId, userId],
    );
  } finally {
    client.release();
  }
  return { tenantId, companyA, companyB, userId, roleId };
}

/**
 * `role_assignments_tenant_scope_ck` menuntut `company_id IS NULL` untuk
 * scope TENANT, jadi `companyId` sengaja `null` di kasus itu.
 */
async function assignScope(tenantId, companyId, userId, roleId, scopeType) {
  const client = await admin.connect();
  try {
    await client.query(
      `INSERT INTO role_assignments (id, tenant_id, company_id, user_id, role_id, scope_type, created_by)
       VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6)`,
      [tenantId, companyId, userId, roleId, scopeType, userId],
    );
  } finally {
    client.release();
  }
}

async function grantsFor(tenantId, userId, companyId) {
  const client = await admin.connect();
  try {
    const actor = await loadActorGrants(client, tenantId, userId, { companyId });
    return actor.grants.map((grant) => `${grant.permissionKey}@${grant.scope}`).sort();
  } finally {
    client.release();
  }
}

describe('R0-10 loadActorGrants — isolasi scope assignment', () => {
  it('COMPANY@A TIDAK berlaku di Company B', async () => {
    const { tenantId, companyA, companyB, userId, roleId } = await seedScopeFixture();
    await assignScope(tenantId, companyA, userId, roleId, 'COMPANY');

    // Konteks Company A: grant terlihat.
    assert.deepEqual(await grantsFor(tenantId, userId, companyA), ['order.read@COMPANY']);
    // Konteks Company B: TIDAK terlihat. Inilah temuan PR #51.
    assert.deepEqual(await grantsFor(tenantId, userId, companyB), []);
  });

  it('TENANT tetap berlaku di Company A DAN Company B', async () => {
    const { tenantId, companyA, companyB, userId, roleId } = await seedScopeFixture();
    await assignScope(tenantId, null, userId, roleId, 'TENANT');

    assert.deepEqual(await grantsFor(tenantId, userId, companyA), ['order.read@COMPANY']);
    assert.deepEqual(await grantsFor(tenantId, userId, companyB), ['order.read@COMPANY']);
  });

  it('konteks tenant-level (companyId null) hanya melihat assignment TENANT', async () => {
    const { tenantId, companyA, userId, roleId } = await seedScopeFixture();
    await assignScope(tenantId, companyA, userId, roleId, 'COMPANY');

    // `ra.company_id = NULL` bukan true → assignment COMPANY tidak lolos.
    assert.deepEqual(await grantsFor(tenantId, userId, null), []);
  });

  it('assignment dicabut (revoked_at) tidak lagi menghasilkan grant', async () => {
    const { tenantId, companyA, userId, roleId } = await seedScopeFixture();
    await assignScope(tenantId, companyA, userId, roleId, 'COMPANY');

    const client = await admin.connect();
    try {
      await client.query(
        `UPDATE role_assignments SET revoked_at = now()
          WHERE tenant_id = $1 AND user_id = $2`,
        [tenantId, userId],
      );
    } finally {
      client.release();
    }

    assert.deepEqual(await grantsFor(tenantId, userId, companyA), []);
  });
});
