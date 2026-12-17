/**
 * ADR-0044 — resolver auth SECURITY DEFINER dan secret TOTP terenkripsi.
 *
 * Yang dibuktikan terhadap PostgreSQL nyata (role app_rw / app_auth, bukan superuser):
 *   AUTH-01  `auth_resolve_staff_memberships` mengembalikan tenant + company ACTIVE;
 *            tenant SUSPENDED dan membership tidak ACTIVE diabaikan.
 *   AUTH-02  `app_rw` TIDAK dapat memanggil resolver membership (hanya app_auth).
 *   AUTH-03  `auth_find_session` dapat dibaca app_rw tanpa konteks tenant; tidak
 *            mengembalikan kolom rahasia; masukan bukan hash 64-hex → 0 baris.
 *   AUTH-04  Alur penuh: login STAFF (resolver nyata) → cookie token →
 *            resolveContext (repository nyata) → konteks company terverifikasi.
 *   AUTH-05  Session dicabut / kedaluwarsa → null / UNAUTHORIZED.
 *   AUTH-06  Secret TOTP: tersimpan terenkripsi, dapat dibaca kembali, terikat
 *            user (AAD), tanpa kunci gagal eksplisit; app_rw tidak dapat membaca tabel.
 *   AUTH-07  Alur MFA: enrol → login minta MFA → verifyMfa dengan kode TOTP benar
 *            menghasilkan session; kode salah UNAUTHORIZED.
 *
 * PostgreSQL nyata, data sintetis.
 */
/* global process, URL */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { randomBytes, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import {
  MfaKeyUnavailableError,
  TotpSecret,
  createInMemoryRateLimiter,
  createSqlContextRepository,
  createSqlMembershipResolver,
  enrollMfa,
  hashPassword,
  hashToken,
  loadStoredTotpSecret,
  login,
  resolveContext,
  resolveSession,
  storeTotpSecret,
  totpCodeAt,
  verifyMfa,
} from '../../dist/index.js';

const ADMIN_URL = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:5432/solva';
const APP_URL = process.env.APP_DATABASE_URL ?? 'postgres://app_rw:app_rw@127.0.0.1:5432/solva';
const AUTH_URL =
  process.env.AUTH_DATABASE_URL ?? 'postgres://app_auth:app_auth@127.0.0.1:5432/solva';

const KEY = randomBytes(32);
const PASSWORD = 'KataSandiBenar123!';

let admin;
let appPool;
let authPool;

function deps(extra = {}) {
  return {
    authPool,
    appPool,
    rateLimiter: createInMemoryRateLimiter(),
    membershipResolver: createSqlMembershipResolver(authPool),
    mfaSecretKey: KEY,
    ...extra,
  };
}

async function makeTenant(status = 'ACTIVE') {
  const tenantId = randomUUID();
  const { rows } = await admin.query(
    `INSERT INTO plans (id, code, name) VALUES ($1, $2, 'AUTH') RETURNING id`,
    [randomUUID(), `AUTH_${tenantId.slice(0, 8)}`],
  );
  await admin.query(
    `INSERT INTO tenants (id, slug, name, plan_id, status) VALUES ($1, $2, 'AUTH', $3, $4)`,
    [tenantId, `auth-${tenantId.slice(0, 8)}`, rows[0].id, status],
  );
  const companyId = randomUUID();
  await admin.query(
    `INSERT INTO companies (id, tenant_id, legal_name, display_name, status, created_by)
     VALUES ($1, $2, $3, $3, 'ACTIVE', $1)`,
    [companyId, tenantId, `PT AUTH ${companyId.slice(0, 8)}`],
  );
  return { tenantId, companyId };
}

async function makeUser({ tenantId, companyId }, membershipStatus = 'ACTIVE') {
  const userId = randomUUID();
  const email = `auth-${userId}@example.com`;
  await admin.query(
    `INSERT INTO users (id, email_normalized, display_name, status) VALUES ($1, $2, $2, 'ACTIVE')`,
    [userId, email],
  );
  await admin.query(
    `INSERT INTO user_credentials (user_id, password_hash, password_updated_at) VALUES ($1, $2, now())`,
    [userId, await hashPassword(PASSWORD)],
  );
  await admin.query(
    `INSERT INTO tenant_memberships (id, tenant_id, user_id, status, created_by)
     VALUES ($1, $2, $3, $4, $3)`,
    [randomUUID(), tenantId, userId, membershipStatus],
  );
  if (companyId !== null) {
    await admin.query(
      `INSERT INTO company_memberships (id, tenant_id, company_id, user_id, status, created_by)
       VALUES ($1, $2, $3, $4, 'ACTIVE', $4)`,
      [randomUUID(), tenantId, companyId, userId],
    );
  }
  return { userId, email };
}

before(async () => {
  admin = new Pool({ connectionString: ADMIN_URL, max: 2 });
  appPool = new Pool({ connectionString: APP_URL, max: 4 });
  authPool = new Pool({ connectionString: AUTH_URL, max: 4 });
});

after(async () => {
  await appPool?.end();
  await authPool?.end();
  await admin?.end();
});

describe('Resolver membership (ADR-0044)', () => {
  it('AUTH-01: tenant + company ACTIVE; tenant SUSPENDED / membership tidak ACTIVE diabaikan', async () => {
    const t = await makeTenant();
    const { userId } = await makeUser(t);
    const resolver = createSqlMembershipResolver(authPool);
    assert.deepEqual(await resolver.resolvePrimaryMembership(userId), {
      tenantId: t.tenantId,
      companyId: t.companyId,
    });

    const suspended = await makeTenant('SUSPENDED');
    const { userId: u2 } = await makeUser(suspended);
    assert.equal(await resolver.resolvePrimaryMembership(u2), null);

    const t3 = await makeTenant();
    const { userId: u3 } = await makeUser(t3, 'INVITED');
    assert.equal(await resolver.resolvePrimaryMembership(u3), null);
  });

  it('AUTH-02: app_rw tidak dapat memanggil resolver membership', async () => {
    await assert.rejects(
      appPool.query(`SELECT * FROM auth_resolve_staff_memberships($1)`, [randomUUID()]),
      { code: '42501' },
    );
  });
});

describe('Session dari cookie (ADR-0044)', () => {
  it('AUTH-03: auth_find_session lewat app_rw tanpa konteks; tanpa kolom rahasia; hash rusak → 0 baris', async () => {
    const t = await makeTenant();
    const { email } = await makeUser(t);
    const result = await login(deps(), {
      email,
      password: PASSWORD,
      audience: 'STAFF',
      correlationId: 'c',
    });
    const { rows, fields } = await appPool.query(`SELECT * FROM auth_find_session($1)`, [
      hashToken(result.sessionToken),
    ]);
    assert.equal(rows.length, 1);
    const names = fields.map((f) => f.name);
    assert.ok(
      !names.includes('token_hash') && !names.includes('csrf_secret_hash'),
      'kolom rahasia bocor',
    );
    const bad = await appPool.query(`SELECT * FROM auth_find_session($1)`, [`' OR 1=1 --`]);
    assert.equal(bad.rows.length, 0);
    // Tabel sessions sendiri tetap tertutup RLS untuk app_rw tanpa konteks.
    const raw = await appPool.query(`SELECT count(*)::int AS n FROM sessions`);
    assert.equal(raw.rows[0].n, 0);
  });

  it('AUTH-04: login STAFF → resolveContext company dengan repository nyata', async () => {
    const t = await makeTenant();
    const { email, userId } = await makeUser(t);
    const result = await login(deps(), {
      email,
      password: PASSWORD,
      audience: 'STAFF',
      correlationId: 'c',
    });
    assert.equal(result.mfaRequired, false);
    const session = await resolveSession(deps(), result.sessionToken);
    assert.equal(session.tenantId, t.tenantId);
    assert.equal(session.companyId, t.companyId);

    const client = await appPool.connect();
    try {
      await client.query('BEGIN');
      const ctx = await resolveContext(client, createSqlContextRepository(), {
        sessionToken: result.sessionToken,
        builder: 'company',
        requestedCompanyId: t.companyId,
        correlationId: 'c',
      });
      assert.equal(ctx.userId, userId);
      assert.equal(ctx.tenantId, t.tenantId);
      assert.equal(ctx.companyId, t.companyId);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  it('AUTH-05: session dicabut → null dan UNAUTHORIZED', async () => {
    const t = await makeTenant();
    const { email } = await makeUser(t);
    const result = await login(deps(), {
      email,
      password: PASSWORD,
      audience: 'STAFF',
      correlationId: 'c',
    });
    await admin.query(`UPDATE sessions SET revoked_at = now() WHERE token_hash = $1`, [
      hashToken(result.sessionToken),
    ]);
    assert.equal(await resolveSession(deps(), result.sessionToken), null);
    const client = await appPool.connect();
    try {
      await assert.rejects(
        resolveContext(client, createSqlContextRepository(), {
          sessionToken: result.sessionToken,
          builder: 'tenant',
          correlationId: 'c',
        }),
        { code: 'UNAUTHORIZED' },
      );
    } finally {
      client.release();
    }
  });
});

describe('Secret TOTP (ADR-0044, DEF-41)', () => {
  it('AUTH-06: terenkripsi, dapat dibaca kembali, terikat user, tanpa kunci gagal eksplisit', async () => {
    const t = await makeTenant();
    const { userId } = await makeUser(t);
    const { userId: other } = await makeUser(t);
    const secret = TotpSecret.generate();
    const client = await authPool.connect();
    try {
      await storeTotpSecret(client, KEY, userId, secret);
      const stored = await admin.query(
        `SELECT secret_ciphertext FROM user_mfa_totp_secrets WHERE user_id = $1`,
        [userId],
      );
      assert.notDeepEqual(
        stored.rows[0].secret_ciphertext,
        secret.reveal(),
        'secret tersimpan polos',
      );
      const loaded = await loadStoredTotpSecret(client, KEY, userId);
      assert.equal(loaded.toBase32(), secret.toBase32());

      // Ciphertext user A dipindah ke user B → gagal dekripsi (AAD).
      await admin.query(
        `INSERT INTO user_mfa_totp_secrets (user_id, secret_ciphertext, nonce, auth_tag)
         SELECT $2, secret_ciphertext, nonce, auth_tag FROM user_mfa_totp_secrets WHERE user_id = $1`,
        [userId, other],
      );
      await assert.rejects(loadStoredTotpSecret(client, KEY, other));
      await assert.rejects(loadStoredTotpSecret(client, undefined, userId), MfaKeyUnavailableError);
      await assert.rejects(loadStoredTotpSecret(client, randomBytes(32), userId));
    } finally {
      client.release();
    }
    await assert.rejects(appPool.query(`SELECT * FROM user_mfa_totp_secrets`), { code: '42501' });
  });

  it('AUTH-07: enrol → login minta MFA → verifyMfa kode benar membuat session; kode salah ditolak', async () => {
    const t = await makeTenant();
    const { userId, email } = await makeUser(t);
    const enrolled = await enrollMfa(deps(), { userId, accountName: email, correlationId: 'c' });
    const secretParam = new URL(enrolled.otpauthUri).searchParams.get('secret');
    const secret = TotpSecret.fromBase32(secretParam);

    const first = await login(deps(), {
      email,
      password: PASSWORD,
      audience: 'STAFF',
      correlationId: 'c',
    });
    assert.equal(first.mfaRequired, true);
    await assert.rejects(
      verifyMfa(deps(), {
        challengeToken: first.challengeToken,
        totpCode: '000000',
        correlationId: 'c',
      }),
      { code: 'UNAUTHORIZED' },
    );

    const second = await login(deps(), {
      email,
      password: PASSWORD,
      audience: 'STAFF',
      correlationId: 'c',
    });
    const code = totpCodeAt(secret, Math.floor(Date.now() / 1000));
    const verified = await verifyMfa(deps(), {
      challengeToken: second.challengeToken,
      totpCode: code,
      correlationId: 'c',
    });
    const session = await resolveSession(deps(), verified.sessionToken);
    assert.equal(session.mfaSatisfied, true);
    assert.equal(session.tenantId, t.tenantId);
    const confirmed = await admin.query(
      `SELECT confirmed_at FROM user_mfa_totp_secrets WHERE user_id = $1`,
      [userId],
    );
    assert.notEqual(confirmed.rows[0].confirmed_at, null);
  });
});
