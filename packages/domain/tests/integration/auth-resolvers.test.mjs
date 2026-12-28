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
 *            user (AAD), tanpa kunci / kunci salah gagal bertipe; app_rw tidak
 *            dapat membaca tabel.
 *   AUTH-07  Alur MFA: enrol tertunda tidak mengaktifkan MFA → confirm → login
 *            minta MFA → kode benar menghasilkan session; kode salah UNAUTHORIZED.
 *   AUTH-08  Anti-replay: kode TOTP yang sama ditolak pada login berikutnya.
 *   AUTH-09  Brute force: challenge gugur setelah 3 kegagalan; user terkunci
 *            setelah 5 kegagalan berturut-turut, kode benar pun ditolak.
 *   AUTH-10  Enrol ulang wajib kode saat ini (step-up); secret & recovery code
 *            lama berlaku sampai confirm; setelah confirm batch lama dicabut.
 *   AUTH-11  Enrolment pertama tanpa/dengan password salah ditolak (ADR-0045).
 *
 * PostgreSQL nyata, data sintetis.
 */
/* global process, setTimeout, URL */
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
  MfaSecretUndecryptableError,
  TOTP_PERIOD_SECONDS,
  confirmMfaEnrollment,
  enrollMfa,
  findMfaStatus,
  hashPassword,
  hashToken,
  loadActiveTotpSecret,
  login,
  resolveContext,
  resolveSession,
  totpCodeAt,
  useRecoveryCode,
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

/** Sesi yang sudah memenuhi MFA: `confirm` tidak menerbitkan sesi baru. */
const satisfiedSession = (userId) => ({
  userId,
  tenantId: randomUUID(),
  audience: 'STAFF',
  mfaSatisfied: true,
});

async function enrollAndConfirm(userId, email) {
  const enrolled = await enrollMfa(deps(), {
    userId,
    accountName: email,
    correlationId: 'c',
    currentPassword: PASSWORD,
  });
  const secret = TotpSecret.fromBase32(new URL(enrolled.otpauthUri).searchParams.get('secret'));
  // Konfirmasi memakai langkah SEBELUMNYA supaya langkah sekarang tetap bebas
  // untuk login di test (anti-replay hanya menerima langkah yang lebih baru).
  await awayFromTotpBoundary();
  const prev = Math.floor(Date.now() / 1000) - TOTP_PERIOD_SECONDS;
  await confirmMfaEnrollment(deps(), {
    session: satisfiedSession(userId),
    totpCode: totpCodeAt(secret, prev),
    correlationId: 'c',
  });
  return { secret, recoveryCodes: enrolled.recoveryCodes };
}

async function challengeFor(email, d = deps()) {
  const r = await login(d, { email, password: PASSWORD, audience: 'STAFF', correlationId: 'c' });
  assert.equal(r.mfaRequired, true);
  return r.challengeToken;
}

/**
 * Tunggu bila periode TOTP hampir habis: kode langkah sebelumnya hanya diterima selama periode
 * sekarang, jadi pergantian periode di antara hitung dan kirim membuat uji gagal acak.
 */
async function awayFromTotpBoundary() {
  const period = TOTP_PERIOD_SECONDS * 1000;
  const left = period - (Date.now() % period);
  if (left < 5000) await new Promise((r) => setTimeout(r, left + 50));
}

const nowCode = (secret) => totpCodeAt(secret, Math.floor(Date.now() / 1000));

describe('Secret TOTP (ADR-0044, DEF-41)', () => {
  it('AUTH-06: terenkripsi, terikat user (AAD), tanpa kunci gagal eksplisit, kunci salah gagal bertipe', async () => {
    const t = await makeTenant();
    const { userId, email } = await makeUser(t);
    const { userId: other } = await makeUser(t);
    const { secret } = await enrollAndConfirm(userId, email);
    const stored = await admin.query(
      `SELECT active_ciphertext FROM user_mfa_totp_secrets WHERE user_id = $1`,
      [userId],
    );
    assert.notDeepEqual(
      stored.rows[0].active_ciphertext,
      secret.reveal(),
      'secret tersimpan polos',
    );

    const client = await authPool.connect();
    try {
      const loaded = await loadActiveTotpSecret(client, KEY, userId);
      assert.equal(loaded.toBase32(), secret.toBase32());

      // Ciphertext user A dipindah ke user B → gagal dekripsi (AAD).
      await admin.query(
        `INSERT INTO user_mfa_totp_secrets
           (user_id, active_ciphertext, active_nonce, active_auth_tag, active_key_version, confirmed_at)
         SELECT $2, active_ciphertext, active_nonce, active_auth_tag, active_key_version, now()
           FROM user_mfa_totp_secrets WHERE user_id = $1`,
        [userId, other],
      );
      await assert.rejects(loadActiveTotpSecret(client, KEY, other), MfaSecretUndecryptableError);
      await assert.rejects(loadActiveTotpSecret(client, undefined, userId), MfaKeyUnavailableError);
      await assert.rejects(
        loadActiveTotpSecret(client, randomBytes(32), userId),
        MfaSecretUndecryptableError,
      );
    } finally {
      client.release();
    }
    await assert.rejects(appPool.query(`SELECT * FROM user_mfa_totp_secrets`), { code: '42501' });
  });

  it('AUTH-07: enrol tertunda tidak mengaktifkan MFA; setelah confirm login minta MFA; kode benar → session', async () => {
    const t = await makeTenant();
    const { userId, email } = await makeUser(t);
    await enrollMfa(deps(), {
      userId,
      accountName: email,
      correlationId: 'c',
      currentPassword: PASSWORD,
    });
    const before = await login(deps(), {
      email,
      password: PASSWORD,
      audience: 'STAFF',
      correlationId: 'c',
    });
    assert.equal(before.mfaRequired, false, 'enrolment tertunda tidak boleh mengaktifkan MFA');

    const { secret } = await enrollAndConfirm(userId, email);
    const first = await challengeFor(email);
    await assert.rejects(
      verifyMfa(deps(), { challengeToken: first, totpCode: '000000', correlationId: 'c' }),
      { code: 'UNAUTHORIZED' },
    );
    const second = await challengeFor(email);
    const verified = await verifyMfa(deps(), {
      challengeToken: second,
      totpCode: nowCode(secret),
      correlationId: 'c',
    });
    const session = await resolveSession(deps(), verified.sessionToken);
    assert.equal(session.mfaSatisfied, true);
    assert.equal(session.tenantId, t.tenantId);
  });

  it('AUTH-08: kode TOTP yang sama tidak dapat dipakai dua kali (anti-replay, review #81 S1)', async () => {
    const t = await makeTenant();
    const { userId, email } = await makeUser(t);
    const { secret } = await enrollAndConfirm(userId, email);
    const code = nowCode(secret);
    await verifyMfa(deps(), {
      challengeToken: await challengeFor(email),
      totpCode: code,
      correlationId: 'c',
    });
    await assert.rejects(
      verifyMfa(deps(), {
        challengeToken: await challengeFor(email),
        totpCode: code,
        correlationId: 'c',
      }),
      { code: 'UNAUTHORIZED' },
    );
  });

  it('AUTH-09: challenge gugur setelah 3 kegagalan; user terkunci setelah 5 kegagalan (review #81 S2)', async () => {
    const t = await makeTenant();
    const { userId, email } = await makeUser(t);
    const { secret } = await enrollAndConfirm(userId, email);
    const d = deps();
    const token = await challengeFor(email, d);
    for (let i = 0; i < 3; i += 1) {
      await assert.rejects(
        verifyMfa(d, { challengeToken: token, totpCode: '000000', correlationId: 'c' }),
        { code: 'UNAUTHORIZED' },
      );
    }
    // Challenge sudah gugur: kode benar pun ditolak.
    await assert.rejects(
      verifyMfa(d, { challengeToken: token, totpCode: nowCode(secret), correlationId: 'c' }),
      { code: 'UNAUTHORIZED' },
    );
    const token2 = await challengeFor(email, d);
    for (let i = 0; i < 2; i += 1) {
      await assert.rejects(
        verifyMfa(d, { challengeToken: token2, totpCode: '000000', correlationId: 'c' }),
        { code: 'UNAUTHORIZED' },
      );
    }
    const locked = await admin.query(
      `SELECT failed_attempts, locked_until > now() AS locked FROM user_mfa_totp_secrets WHERE user_id = $1`,
      [userId],
    );
    assert.equal(locked.rows[0].failed_attempts, 5);
    assert.equal(locked.rows[0].locked, true);
    // Terkunci: kode benar ditolak dengan jawaban yang sama.
    await assert.rejects(
      verifyMfa(deps(), {
        challengeToken: await challengeFor(email),
        totpCode: nowCode(secret),
        correlationId: 'c',
      }),
      { code: 'UNAUTHORIZED' },
    );
  });

  it('AUTH-10: enrol ulang wajib kode saat ini; secret lama tetap berlaku sampai confirm (review #81 S4)', async () => {
    const t = await makeTenant();
    const { userId, email } = await makeUser(t);
    const { secret: oldSecret, recoveryCodes: oldCodes } = await enrollAndConfirm(userId, email);

    await assert.rejects(enrollMfa(deps(), { userId, accountName: email, correlationId: 'c' }), {
      code: 'UNAUTHORIZED',
    });
    const re = await enrollMfa(deps(), {
      userId,
      accountName: email,
      correlationId: 'c',
      currentTotpCode: nowCode(oldSecret),
    });
    const newSecret = TotpSecret.fromBase32(new URL(re.otpauthUri).searchParams.get('secret'));

    // Belum dikonfirmasi: recovery code lama masih berlaku, kode baru belum.
    const remainingOld = await admin.query(
      `SELECT count(*)::int AS n FROM mfa_recovery_codes WHERE user_id = $1 AND used_at IS NULL`,
      [userId],
    );
    assert.equal(remainingOld.rows[0].n, oldCodes.length);
    await assert.rejects(
      useRecoveryCode(deps(), {
        challengeToken: await challengeFor(email),
        recoveryCode: re.recoveryCodes[0],
        correlationId: 'c',
      }),
      { code: 'UNAUTHORIZED' },
    );

    await confirmMfaEnrollment(deps(), {
      session: satisfiedSession(userId),
      totpCode: nowCode(newSecret),
      correlationId: 'c',
    });
    const client = await authPool.connect();
    try {
      const active = await loadActiveTotpSecret(client, KEY, userId);
      assert.equal(active.toBase32(), newSecret.toBase32());
    } finally {
      client.release();
    }
    // Batch lama dicabut, batch baru berlaku.
    await assert.rejects(
      useRecoveryCode(deps(), {
        challengeToken: await challengeFor(email),
        recoveryCode: oldCodes[0],
        correlationId: 'c',
      }),
      { code: 'UNAUTHORIZED' },
    );
    const used = await useRecoveryCode(deps(), {
      challengeToken: await challengeFor(email),
      recoveryCode: re.recoveryCodes[0],
      correlationId: 'c',
    });
    assert.equal(used.remainingCodes, re.recoveryCodes.length - 1);
  });

  it('AUTH-11: enrolment pertama wajib password ulang (ADR-0045)', async () => {
    const t = await makeTenant();
    const { userId, email } = await makeUser(t);
    await assert.rejects(enrollMfa(deps(), { userId, accountName: email, correlationId: 'c' }), {
      code: 'UNAUTHORIZED',
    });
    await assert.rejects(
      enrollMfa(deps(), {
        userId,
        accountName: email,
        correlationId: 'c',
        currentPassword: 'KataSandiSalah1!',
      }),
      { code: 'UNAUTHORIZED' },
    );
    const pending = await admin.query(
      `SELECT count(*)::int AS n FROM user_mfa_totp_secrets WHERE user_id = $1`,
      [userId],
    );
    assert.equal(pending.rows[0].n, 0, 'enrolment gagal tidak boleh menyimpan secret');
    const ok = await enrollMfa(deps(), {
      userId,
      accountName: email,
      correlationId: 'c',
      currentPassword: PASSWORD,
    });
    assert.equal(ok.recoveryCodes.length, 10);
  });

  it('AUTH-12: enrol dengan password saja tidak dapat menyusul confirm yang sedang berjalan', async () => {
    const t = await makeTenant();
    const { userId, email } = await makeUser(t);
    const input = { userId, accountName: email, correlationId: 'c', currentPassword: PASSWORD };
    const enrolled = await enrollMfa(deps(), input);
    const secret = TotpSecret.fromBase32(new URL(enrolled.otpauthUri).searchParams.get('secret'));
    const holder = await admin.connect();
    const waiters = async (n) => {
      for (let i = 0; i < 100; i += 1) {
        const { rows } = await admin.query(
          `SELECT count(*)::int AS n FROM pg_stat_activity
            WHERE usename = 'app_auth' AND datname = current_database()
              AND wait_event_type = 'Lock' AND query LIKE '%FOR NO KEY UPDATE%'`,
        );
        if (rows[0].n === n) return;
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.fail(`tidak ada ${String(n)} penunggu kunci`);
    };
    let confirm;
    let late;
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [userId]);
      confirm = confirmMfaEnrollment(deps(), {
        session: satisfiedSession(userId),
        totpCode: totpCodeAt(secret, Math.floor(Date.now() / 1000)),
        correlationId: 'c',
      });
      await waiters(1);
      late = enrollMfa(deps(), input).catch((e) => e);
      await waiters(2);
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
    await confirm;
    assert.equal((await late).code, 'UNAUTHORIZED');
    const { rows } = await admin.query(
      `SELECT pending_ciphertext IS NULL AS none FROM user_mfa_totp_secrets WHERE user_id = $1`,
      [userId],
    );
    assert.equal(rows[0].none, true);
  });

  it('AUTH-13: login PLATFORM tanpa MFA ditolak, juga tanpa role platform (ADR-0049 §6)', async () => {
    const { email } = await makeUser(await makeTenant());
    await assert.rejects(
      login(deps(), { email, password: PASSWORD, audience: 'PLATFORM', correlationId: 'c' }),
      (e) => e.code === 'FORBIDDEN' && e.details?.reason === 'MFA_ENROLLMENT_REQUIRED',
    );
  });

  it('AUTH-14: status MFA user yang tidak ada gagal tertutup', async () => {
    const client = await appPool.connect();
    try {
      assert.equal((await findMfaStatus(client, randomUUID(), randomUUID())).required, true);
    } finally {
      client.release();
    }
  });
});
