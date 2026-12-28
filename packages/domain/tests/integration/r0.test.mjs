/**
 * Test integrasi R0 — PostgreSQL nyata, data sintetis.
 *
 * Bukan H6: tidak ada data transaksi nyata. Semua tenant/user dibuat di sini
 * dan dihapus di akhir.
 *
 * Yang dibuktikan:
 *  - R0-09: login seragam, rate limit, recovery code sekali pakai, tiga CHECK sesi.
 *  - R0-13: modul tak terdaftar ditolak, modul non-disableable ditolak,
 *           parameter tak terdaftar ditolak, nilai di luar batas ditolak.
 *  - R0-15: provisioning idempotent (replay), payload beda → IDEMPOTENCY_CONFLICT,
 *           rollback penuh saat gagal, nomor dokumen tidak dipakai ulang.
 */
/* global process, URL */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { randomBytes, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import {
  TotpSecret,
  confirmMfaEnrollment,
  createInMemoryRateLimiter,
  enrollMfa,
  hashPassword,
  login,
  provisionTenant,
  resolveSession,
  seedRegistry,
  setModuleState,
  setParameter,
  TENANT_ROLE_TEMPLATES,
  scopeCovers,
  totpCodeAt,
  useRecoveryCode,
  verifyProvisionedTenant,
  allocateDocumentNumbers,
} from '../../dist/index.js';

const CORRELATION_ID = randomUUID();
const ADMIN_URL = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:5432/solva';
const APP_URL = process.env.APP_DATABASE_URL ?? 'postgres://app_rw:app_rw@127.0.0.1:5432/solva';
const AUTH_URL =
  process.env.AUTH_DATABASE_URL ?? 'postgres://app_auth:app_auth@127.0.0.1:5432/solva';

let admin;
let appPool;
const TEST_MFA_KEY = randomBytes(32);
let authPool;
const createdTenants = [];

before(async () => {
  admin = new Pool({ connectionString: ADMIN_URL, max: 2 });
  // Gerbang tenant kedua (DEF-R1A-30): DB uji berisi banyak tenant sintetis, jadi versi
  // kebijakan 1 ditandai sudah direview akuntan (data uji, bukan review sungguhan).
  await admin.query(
    `UPDATE posting_policy_versions
        SET review_status = 'ACCOUNTANT_REVIEWED', accountant_name = 'Akuntan Sintetis (uji)',
            accountant_reviewed_at = coalesce(accountant_reviewed_at, now()),
            accountant_report_ref = 'test-fixture'
      WHERE version_no = 1`,
  );
  appPool = new Pool({ connectionString: APP_URL, max: 4 });
  authPool = new Pool({ connectionString: AUTH_URL, max: 4 });

  // Seed registry + satu plan untuk provisioning.
  const client = await admin.connect();
  try {
    await client.query('BEGIN');
    await seedRegistry(client);
    await client.query(
      `INSERT INTO plans (id, code, name, status, limits)
       VALUES (gen_random_uuid(), 'R0_TEST', 'R0 Test', 'ACTIVE', '{}'::jsonb)
       ON CONFLICT (code) DO NOTHING`,
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
});

after(async () => {
  const client = await admin.connect();
  try {
    for (const tenantId of createdTenants) {
      // Urutan mengikuti FK.
      await client.query('DELETE FROM config_parameters WHERE tenant_id = $1', [tenantId]);
      await client.query('DELETE FROM module_settings WHERE tenant_id = $1', [tenantId]);
      await client.query('DELETE FROM document_sequences WHERE tenant_id = $1', [tenantId]);
      // sessions mereferensikan company_id → hapus sebelum companies.
      await client.query('DELETE FROM sessions WHERE tenant_id = $1', [tenantId]);
      await client.query('DELETE FROM storefront_domains WHERE tenant_id = $1', [tenantId]);
      await client.query('DELETE FROM storefronts WHERE tenant_id = $1', [tenantId]);
      await client.query('DELETE FROM channels WHERE tenant_id = $1', [tenantId]);
      await client.query('DELETE FROM role_assignments WHERE tenant_id = $1', [tenantId]);
      // R1a S6a: provisioning membuat COA, kas/bank, mapping, periode. Mapping/jurnal
      // append-only lewat trigger: dimatikan (replica, superuser) hanya untuk bersih-bersih uji.
      await client.query('SET session_replication_role = replica');
      try {
        for (const table of [
          'journal_lines',
          'journal_entries',
          'journal_number_counters',
          'account_mapping_change_requests',
          'account_mappings',
          'company_policy_approvals',
          'cash_bank_accounts',
          'accounting_periods',
          'audit_logs',
          'accounts',
        ]) {
          await client.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [tenantId]);
        }
      } finally {
        await client.query('SET session_replication_role = origin');
      }
      // R1a S3a: provisioning membuat gudang IN_TRANSIT + MAIN (+ lokasi).
      await client.query('DELETE FROM warehouse_locations WHERE tenant_id = $1', [tenantId]);
      await client.query('DELETE FROM warehouses WHERE tenant_id = $1', [tenantId]);
      await client.query('DELETE FROM roles WHERE tenant_id = $1', [tenantId]);
      await client.query('DELETE FROM company_memberships WHERE tenant_id = $1', [tenantId]);
      await client.query('DELETE FROM tenant_memberships WHERE tenant_id = $1', [tenantId]);
      // idempotency_records mereferensikan company_id → hapus sebelum companies.
      await client.query('DELETE FROM idempotency_records WHERE tenant_id = $1', [tenantId]);
      await client.query('DELETE FROM companies WHERE tenant_id = $1', [tenantId]);
      await client.query('DELETE FROM tenants WHERE id = $1', [tenantId]);
    }
  } finally {
    client.release();
    await admin.end();
    await appPool.end();
    await authPool.end();
  }
});

async function createUser(email, password) {
  const client = await admin.connect();
  try {
    const userId = randomUUID();
    await client.query(
      `INSERT INTO users (id, email_normalized, display_name, status)
       VALUES ($1, $2, $3, 'ACTIVE')`,
      [userId, email.toLowerCase(), email],
    );
    await client.query(
      `INSERT INTO user_credentials (user_id, password_hash, password_updated_at)
       VALUES ($1, $2, now())`,
      [userId, await hashPassword(password)],
    );
    return userId;
  } finally {
    client.release();
  }
}

function authDeps(limiter = createInMemoryRateLimiter()) {
  return {
    authPool,
    appPool,
    rateLimiter: limiter,
    // ADR-0044: kunci enkripsi secret TOTP — acak per proses uji, bukan secret.
    mfaSecretKey: TEST_MFA_KEY,
    // Resolver membership untuk TEST saja: memakai koneksi admin supaya bisa
    // membaca lintas tenant. Di produksi port ini harus diisi implementasi
    // resmi (ketergantungan R0-11) — lihat MembershipResolutionUnavailableError.
    membershipResolver: {
      async resolvePrimaryMembership(userId) {
        const client = await admin.connect();
        try {
          const { rows } = await client.query(
            `SELECT tm.tenant_id,
                    (SELECT cm.company_id FROM company_memberships cm
                      WHERE cm.tenant_id = tm.tenant_id AND cm.user_id = tm.user_id
                        AND cm.status = 'ACTIVE'
                      ORDER BY cm.created_at LIMIT 1) AS company_id
               FROM tenant_memberships tm
              WHERE tm.user_id = $1 AND tm.status = 'ACTIVE'
              ORDER BY tm.created_at LIMIT 1`,
            [userId],
          );
          const row = rows[0];
          return row === undefined ? null : { tenantId: row.tenant_id, companyId: row.company_id };
        } finally {
          client.release();
        }
      },
    },
  };
}

describe('R0-09 — identity & session', () => {
  it('login gagal SERAGAM: email tidak ada vs password salah → UNAUTHORIZED identik', async () => {
    const email = `uniform-${randomUUID()}@example.com`;
    await createUser(email, 'KataSandiBenar123!');

    const deps = authDeps();
    const missing = await login(deps, {
      email: `tidak-ada-${randomUUID()}@example.com`,
      password: 'apa saja',
      audience: 'STAFF',
      correlationId: 'c1',
    }).catch((error) => error);

    const wrong = await login(deps, {
      email,
      password: 'KataSandiSalah',
      audience: 'STAFF',
      correlationId: 'c2',
    }).catch((error) => error);

    assert.equal(missing.code, 'UNAUTHORIZED');
    assert.equal(wrong.code, 'UNAUTHORIZED');
    assert.equal(missing.message, wrong.message);
    assert.equal(missing.httpStatus, 401);
  });

  it('T-18: 11 panggilan auth.login → RATE_LIMITED', async () => {
    const email = `ratelimit-${randomUUID()}@example.com`;
    await createUser(email, 'KataSandiBenar123!');
    const deps = authDeps();

    for (let i = 0; i < 10; i += 1) {
      await login(deps, {
        email,
        password: 'salah',
        audience: 'STAFF',
        correlationId: `c${i}`,
      }).catch(() => {});
    }

    const error = await login(deps, {
      email,
      password: 'salah',
      audience: 'STAFF',
      correlationId: 'c11',
    }).catch((e) => e);

    assert.equal(error.code, 'RATE_LIMITED');
    assert.equal(error.httpStatus, 429);
    assert.equal(typeof error.details.retryAfterSeconds, 'number');
  });

  it('login sukses membuat session STAFF dengan tenant dari membership', async () => {
    const email = `ok-${randomUUID()}@example.com`;
    const userId = await createUser(email, 'KataSandiBenar123!');

    // Session STAFF wajib punya tenant_id (CHECK), dan tenant diturunkan dari
    // membership — bukan dari input klien.
    const provisioned = await provisionTenant(admin, {
      idempotencyKey: randomUUID(),
      slug: `login-${randomUUID().slice(0, 8)}`,
      tenantName: 'Login Test',
      planCode: 'R0_TEST',
      company: { legalName: 'PT Login', displayName: 'Login' },
      owner: { userId },
      storefront: { name: 'Toko Login', subdomain: `login-${randomUUID().slice(0, 8)}` },
      correlationId: CORRELATION_ID,
    });
    createdTenants.push(provisioned.tenantId);

    const deps = authDeps();
    const result = await login(deps, {
      email,
      password: 'KataSandiBenar123!',
      audience: 'STAFF',
      correlationId: CORRELATION_ID,
    });

    assert.equal(result.mfaRequired, false);
    assert.ok(result.sessionToken);

    const session = await resolveSession(deps, result.sessionToken, provisioned.tenantId);
    assert.ok(session);
    assert.equal(session.userId, userId);
    assert.equal(session.audience, 'STAFF');
    assert.equal(session.tenantId, provisioned.tenantId);
  });

  // ADR-0044: resolusi session tanpa tenantId kini berjalan lewat fungsi
  // SECURITY DEFINER `auth_find_session` (sebelumnya error eksplisit karena
  // ketergantungan R0-11 belum ada). Token tak dikenal → null, bukan error.
  it('resolusi session tanpa tenantId: token tak dikenal → null (ADR-0044)', async () => {
    const deps = authDeps();
    assert.equal(await resolveSession(deps, 'token-apa-saja'), null);
  });

  it('user tanpa membership tidak mendapat session STAFF', async () => {
    const email = `nomember-${randomUUID()}@example.com`;
    await createUser(email, 'KataSandiBenar123!');
    const deps = authDeps();

    const error = await login(deps, {
      email,
      password: 'KataSandiBenar123!',
      audience: 'STAFF',
      correlationId: CORRELATION_ID,
    }).catch((e) => e);

    assert.equal(error.code, 'UNAUTHORIZED');
  });

  it('recovery code hanya bisa dipakai SEKALI', async () => {
    const email = `recovery-${randomUUID()}@example.com`;
    const userId = await createUser(email, 'KataSandiBenar123!');

    const provisioned = await provisionTenant(admin, {
      idempotencyKey: randomUUID(),
      slug: `rec-${randomUUID().slice(0, 8)}`,
      tenantName: 'Recovery Test',
      planCode: 'R0_TEST',
      company: { legalName: 'PT Rec', displayName: 'Rec' },
      owner: { userId },
      storefront: { name: 'Toko Rec', subdomain: `rec-${randomUUID().slice(0, 8)}` },
      correlationId: CORRELATION_ID,
    });
    createdTenants.push(provisioned.tenantId);

    const deps = authDeps();

    const enrollment = await enrollMfa(deps, {
      userId,
      accountName: email,
      correlationId: CORRELATION_ID,
      currentPassword: 'KataSandiBenar123!',
    });
    assert.equal(enrollment.recoveryCodes.length, 10);
    assert.ok(enrollment.otpauthUri.startsWith('otpauth://'));
    // ADR-0044 (review #81 S4): enrolment berlaku setelah dikonfirmasi.
    const enrolledSecret = TotpSecret.fromBase32(
      new URL(enrollment.otpauthUri).searchParams.get('secret'),
    );
    await confirmMfaEnrollment(deps, {
      session: { userId, tenantId: provisioned.tenantId, audience: 'STAFF', mfaSatisfied: true },
      totpCode: totpCodeAt(enrolledSecret, Math.floor(Date.now() / 1000)),
      correlationId: CORRELATION_ID,
    });

    const first = await login(deps, {
      email,
      password: 'KataSandiBenar123!',
      audience: 'STAFF',
      correlationId: CORRELATION_ID,
    });
    assert.equal(first.mfaRequired, true);

    const code = enrollment.recoveryCodes[0];
    const used = await useRecoveryCode(deps, {
      challengeToken: first.challengeToken,
      recoveryCode: code,
      correlationId: CORRELATION_ID,
    });
    assert.ok(used.sessionToken);
    assert.equal(used.remainingCodes, 9);

    // Pakai kode yang sama lagi → UNAUTHORIZED.
    const second = await login(deps, {
      email,
      password: 'KataSandiBenar123!',
      audience: 'STAFF',
      correlationId: CORRELATION_ID,
    });
    const replay = await useRecoveryCode(deps, {
      challengeToken: second.challengeToken,
      recoveryCode: code,
      correlationId: CORRELATION_ID,
    }).catch((e) => e);

    assert.equal(replay.code, 'UNAUTHORIZED');
  });

  it('CHECK database menolak session PLATFORM yang punya tenant_id', async () => {
    const client = await admin.connect();
    try {
      await assert.rejects(
        () =>
          client.query(
            `INSERT INTO sessions
               (id, user_id, audience, tenant_id, token_hash, csrf_secret_hash, mfa_satisfied, expires_at)
             VALUES (gen_random_uuid(), gen_random_uuid(), 'PLATFORM', gen_random_uuid(),
                     'x', 'y', false, now() + interval '1 hour')`,
          ),
        /sessions_platform_scope_ck|violates check constraint/,
      );
    } finally {
      client.release();
    }
  });

  it('CHECK database menolak session CUSTOMER tanpa storefront_id', async () => {
    const client = await admin.connect();
    try {
      await assert.rejects(
        () =>
          client.query(
            `INSERT INTO sessions
               (id, user_id, audience, tenant_id, company_id, token_hash, csrf_secret_hash, mfa_satisfied, expires_at)
             VALUES (gen_random_uuid(), gen_random_uuid(), 'CUSTOMER', gen_random_uuid(), gen_random_uuid(),
                     'x', 'y', false, now() + interval '1 hour')`,
          ),
        /sessions_customer_scope_ck|violates check constraint/,
      );
    } finally {
      client.release();
    }
  });
});

describe('R0-13 — registry modul & parameter', () => {
  let tenantId;
  let companyId;

  before(async () => {
    const owner = await createUser(`owner-${randomUUID()}@example.com`, 'KataSandiBenar123!');
    const result = await provisionTenant(admin, {
      idempotencyKey: randomUUID(),
      slug: `reg-${randomUUID().slice(0, 8)}`,
      tenantName: 'Registry Test',
      planCode: 'R0_TEST',
      company: { legalName: 'PT Registry', displayName: 'Registry' },
      owner: { userId: owner },
      storefront: { name: 'Toko', subdomain: `reg-${randomUUID().slice(0, 8)}` },
      correlationId: CORRELATION_ID,
    });
    createdTenants.push(result.tenantId);
    tenantId = result.tenantId;
    companyId = result.companyId;
  });

  it('modul tak terdaftar → VALIDATION_FAILED', async () => {
    const client = await admin.connect();
    try {
      const error = await setModuleState(client, {
        tenantId,
        companyId,
        moduleKey: 'modul.karangan',
        state: 'ACTIVE',
        updatedBy: null,
        correlationId: CORRELATION_ID,
      }).catch((e) => e);
      assert.equal(error.code, 'VALIDATION_FAILED');
    } finally {
      client.release();
    }
  });

  it('accounting.basic tidak dapat dinonaktifkan → FORBIDDEN', async () => {
    const client = await admin.connect();
    try {
      const error = await setModuleState(client, {
        tenantId,
        companyId,
        moduleKey: 'accounting.basic',
        state: 'DISABLED',
        updatedBy: null,
        correlationId: CORRELATION_ID,
      }).catch((e) => e);
      assert.equal(error.code, 'FORBIDDEN');
    } finally {
      client.release();
    }
  });

  it('modul yang dapat dinonaktifkan bisa diubah', async () => {
    const client = await admin.connect();
    try {
      const result = await setModuleState(client, {
        tenantId,
        companyId,
        moduleKey: 'cms',
        state: 'DISABLED',
        updatedBy: null,
        correlationId: CORRELATION_ID,
      });
      assert.equal(result.state, 'DISABLED');
    } finally {
      client.release();
    }
  });

  it('parameter tak terdaftar → VALIDATION_FAILED', async () => {
    const client = await admin.connect();
    try {
      const error = await setParameter(client, {
        tenantId,
        companyId,
        storefrontId: null,
        parameterKey: 'parameter.karangan',
        value: 1,
        updatedBy: null,
        correlationId: CORRELATION_ID,
      }).catch((e) => e);
      assert.equal(error.code, 'VALIDATION_FAILED');
    } finally {
      client.release();
    }
  });

  it('nilai di luar batas → VALIDATION_FAILED dengan fieldErrors', async () => {
    const client = await admin.connect();
    try {
      const error = await setParameter(client, {
        tenantId,
        companyId,
        storefrontId: null,
        parameterKey: 'payments.manual_transfer.deadline_hours',
        value: 999,
        updatedBy: null,
        correlationId: CORRELATION_ID,
      }).catch((e) => e);
      assert.equal(error.code, 'VALIDATION_FAILED');
      assert.ok(Array.isArray(error.details.fieldErrors.value));
    } finally {
      client.release();
    }
  });

  it('nilai sah tersimpan dan versinya naik', async () => {
    const client = await admin.connect();
    try {
      // Provisioning sudah menulis default (version 1), jadi set pertama → 2.
      const first = await setParameter(client, {
        tenantId,
        companyId,
        storefrontId: null,
        parameterKey: 'payments.manual_transfer.deadline_hours',
        value: 24,
        updatedBy: null,
        correlationId: CORRELATION_ID,
      });
      const second = await setParameter(client, {
        tenantId,
        companyId,
        storefrontId: null,
        parameterKey: 'payments.manual_transfer.deadline_hours',
        value: 48,
        updatedBy: null,
        correlationId: CORRELATION_ID,
      });
      assert.equal(second.version, first.version + 1);
      assert.equal(second.value, 48);
    } finally {
      client.release();
    }
  });
});

describe('R0-15 — provisioning idempotent', () => {
  it('key sama + payload sama → replay, tidak menggandakan tenant', async () => {
    const owner = await createUser(`prov-${randomUUID()}@example.com`, 'KataSandiBenar123!');
    const slug = `prov-${randomUUID().slice(0, 8)}`;
    const key = randomUUID();
    const input = {
      idempotencyKey: key,
      slug,
      tenantName: 'Provisioning Test',
      planCode: 'R0_TEST',
      company: { legalName: 'PT Prov', displayName: 'Prov' },
      owner: { userId: owner },
      storefront: { name: 'Toko Prov', subdomain: slug },
      correlationId: CORRELATION_ID,
    };

    const first = await provisionTenant(admin, input);
    createdTenants.push(first.tenantId);
    assert.equal(first.replayed, false);

    const second = await provisionTenant(admin, input);
    assert.equal(second.replayed, true);
    assert.equal(second.tenantId, first.tenantId);

    const client = await admin.connect();
    try {
      const { rows } = await client.query(
        'SELECT count(*)::int AS n FROM tenants WHERE slug = $1',
        [slug],
      );
      assert.equal(rows[0].n, 1);
    } finally {
      client.release();
    }
  });

  it('key sama + payload BEDA → IDEMPOTENCY_CONFLICT', async () => {
    const owner = await createUser(`conf-${randomUUID()}@example.com`, 'KataSandiBenar123!');
    const slug = `conf-${randomUUID().slice(0, 8)}`;
    const key = randomUUID();

    const first = await provisionTenant(admin, {
      idempotencyKey: key,
      slug,
      tenantName: 'A',
      planCode: 'R0_TEST',
      company: { legalName: 'PT A', displayName: 'A' },
      owner: { userId: owner },
      storefront: { name: 'Toko A', subdomain: slug },
      correlationId: CORRELATION_ID,
    });
    createdTenants.push(first.tenantId);

    const error = await provisionTenant(admin, {
      idempotencyKey: key,
      slug,
      tenantName: 'B', // beda
      planCode: 'R0_TEST',
      company: { legalName: 'PT A', displayName: 'A' },
      owner: { userId: owner },
      storefront: { name: 'Toko A', subdomain: slug },
      correlationId: CORRELATION_ID,
    }).catch((e) => e);

    assert.equal(error.code, 'IDEMPOTENCY_CONFLICT');
  });

  it('gagal di tengah → rollback penuh, tidak ada tenant setengah jadi', async () => {
    const owner = await createUser(`rb-${randomUUID()}@example.com`, 'KataSandiBenar123!');
    const slug = `rb-${randomUUID().slice(0, 8)}`;

    const error = await provisionTenant(admin, {
      idempotencyKey: randomUUID(),
      slug,
      tenantName: 'Rollback',
      planCode: 'PLAN_TIDAK_ADA',
      company: { legalName: 'PT RB', displayName: 'RB' },
      owner: { userId: owner },
      storefront: { name: 'Toko RB', subdomain: slug },
      correlationId: CORRELATION_ID,
    }).catch((e) => e);

    assert.equal(error.code, 'VALIDATION_FAILED');

    const client = await admin.connect();
    try {
      const { rows } = await client.query(
        'SELECT count(*)::int AS n FROM tenants WHERE slug = $1',
        [slug],
      );
      assert.equal(rows[0].n, 0, 'tenant tidak boleh tersisa setelah rollback');
    } finally {
      client.release();
    }
  });

  it('semua artefak R0 ada setelah provisioning (DEF-01: hanya tabel yang ADA)', async () => {
    const owner = await createUser(`ver-${randomUUID()}@example.com`, 'KataSandiBenar123!');
    const slug = `ver-${randomUUID().slice(0, 8)}`;
    const result = await provisionTenant(admin, {
      idempotencyKey: randomUUID(),
      slug,
      tenantName: 'Verify',
      planCode: 'R0_TEST',
      company: { legalName: 'PT Ver', displayName: 'Ver' },
      owner: { userId: owner },
      storefront: { name: 'Toko Ver', subdomain: slug },
      correlationId: CORRELATION_ID,
    });
    createdTenants.push(result.tenantId);

    const client = await admin.connect();
    try {
      const missing = await verifyProvisionedTenant(client, result.tenantId);
      assert.deepEqual(missing, []);
    } finally {
      client.release();
    }
  });

  it('P-01: 10 template role dengan set permission sama dengan matriks, dalam maxScope; replay idempoten', async () => {
    const owner = await createUser(`p01-${randomUUID()}@example.com`, 'KataSandiBenar123!');
    const slug = `p01-${randomUUID().slice(0, 8)}`;
    const input = {
      idempotencyKey: randomUUID(),
      slug,
      tenantName: 'P01',
      planCode: 'R0_TEST',
      company: { legalName: 'PT P01', displayName: 'P01' },
      owner: { userId: owner },
      storefront: { name: 'Toko P01', subdomain: slug },
      correlationId: CORRELATION_ID,
    };
    const result = await provisionTenant(admin, input);
    createdTenants.push(result.tenantId);

    const grantsOf = async () => {
      const { rows } = await admin.query(
        `SELECT r.key, rp.permission_key, rp.scope
           FROM roles r
           LEFT JOIN role_permissions rp ON rp.tenant_id = r.tenant_id AND rp.role_id = r.id
          WHERE r.tenant_id = $1`,
        [result.tenantId],
      );
      const map = new Map();
      for (const row of rows) {
        const set = map.get(row.key) ?? new Set();
        if (row.permission_key !== null) set.add(`${row.permission_key}@${row.scope}`);
        map.set(row.key, set);
      }
      return map;
    };

    const actual = await grantsOf();
    assert.equal(TENANT_ROLE_TEMPLATES.length, 10);
    assert.equal(actual.size, TENANT_ROLE_TEMPLATES.length, 'role di luar matriks');
    for (const template of TENANT_ROLE_TEMPLATES) {
      const expected = new Set(template.permissions.map((p) => `${p.permissionKey}@${p.scope}`));
      assert.deepEqual(actual.get(template.key), expected, `role ${template.key}`);
      for (const p of template.permissions) {
        assert.ok(
          scopeCovers(template.maxScope, p.scope),
          `${template.key}: ${p.permissionKey}@${p.scope} melebihi maxScope ${template.maxScope}`,
        );
      }
    }

    const replay = await provisionTenant(admin, input);
    assert.equal(replay.replayed, true);
    assert.equal(replay.tenantId, result.tenantId);
    assert.deepEqual(await grantsOf(), actual);
  });

  it('DEF-05: nomor dokumen tidak pernah dipakai ulang', async () => {
    const owner = await createUser(`seq-${randomUUID()}@example.com`, 'KataSandiBenar123!');
    const slug = `seq-${randomUUID().slice(0, 8)}`;
    const result = await provisionTenant(admin, {
      idempotencyKey: randomUUID(),
      slug,
      tenantName: 'Sequence',
      planCode: 'R0_TEST',
      company: { legalName: 'PT Seq', displayName: 'Seq' },
      owner: { userId: owner },
      storefront: { name: 'Toko Seq', subdomain: slug },
      correlationId: CORRELATION_ID,
    });
    createdTenants.push(result.tenantId);

    const client = await admin.connect();
    try {
      const { rows } = await client.query(
        `SELECT period_key FROM document_sequences
          WHERE tenant_id = $1 AND doc_type = 'INVOICE'`,
        [result.tenantId],
      );
      const periodKey = rows[0].period_key;

      const first = await allocateDocumentNumbers(client, {
        tenantId: result.tenantId,
        companyId: result.companyId,
        docType: 'INVOICE',
        periodKey,
        prefix: 'INV-',
      });
      const second = await allocateDocumentNumbers(client, {
        tenantId: result.tenantId,
        companyId: result.companyId,
        docType: 'INVOICE',
        periodKey,
        prefix: 'INV-',
      });

      assert.equal(first[0].value, 1);
      assert.equal(second[0].value, 2);
      assert.notEqual(first[0].formatted, second[0].formatted);
    } finally {
      client.release();
    }
  });
});
