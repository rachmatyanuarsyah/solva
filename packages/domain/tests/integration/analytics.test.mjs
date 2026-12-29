/**
 * R1a S11 PR 1 — tujuan analytics dan catatan consent (kontrak
 * docs/contracts/r1a/17-kontrak-analytics.md §2, §3; FR-139, FR-140, DEC-R1A-125..141).
 *
 *   AT-ANL-02 [K]  Tujuan baru menanyakan ulang; penerima ikut tercatat.
 *   AT-ANL-03 [K]  consent_records: append, hash, isolasi, batas laju, teks lama, subjek dari server.
 *   AT-ANL-09 [K]  Secret, lingkungan, kode uji, permission, tenant.
 *
 * Banner, cookie, dan pengiriman diuji di PR berikutnya. Data sintetis.
 * Prasyarat: migration 0001…0032, role app_rw.
 */
/* global process */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { randomBytes, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import {
  getAnalyticsSettings,
  getConsentSettings,
  getConsentSummary,
  loadActorGrants,
  openIntegrationSecret,
  provisionTenant,
  recordConsent,
  seedRegistry,
  setAnalyticsServerModule,
  updateAnalyticsSettings,
} from '../../dist/index.js';

const ADMIN_URL = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:5432/solva';
const APP_URL = process.env.APP_DATABASE_URL ?? 'postgres://app_rw:app_rw@127.0.0.1:5432/solva';
const PLAN = `ANL-${randomUUID().slice(0, 8)}`;
const KEY = randomBytes(32);
const SECRET = 'token-sintetis-123456';
const POLICY = 'https://toko.example/privasi';

let admin;
let pool;
const key = () => randomUUID();
const q = (sql, params) => admin.query(sql, params);

const rejectsCode = (promise, code, reason) =>
  assert.rejects(promise, (err) => {
    assert.equal(err.code, code, err.message);
    if (reason !== undefined) assert.equal(err.details?.reason, reason);
    return true;
  });
const rejectsField = (promise, field) =>
  assert.rejects(promise, (err) => {
    assert.equal(err.code, 'VALIDATION_FAILED', err.message);
    assert.deepEqual(Object.keys(err.details.fieldErrors), [field]);
    return true;
  });

async function makeUser() {
  const id = key();
  await q(
    `INSERT INTO users (id, email_normalized, display_name, status) VALUES ($1, $2, 'Uji', 'ACTIVE')`,
    [id, `anl-${id.slice(0, 8)}@contoh.test`],
  );
  return id;
}

async function tenant() {
  const owner = await makeUser();
  const slug = `anl-${key().slice(0, 8)}`;
  const p = await provisionTenant(admin, {
    idempotencyKey: key(),
    slug,
    tenantName: 'Tenant Analytics',
    planCode: PLAN,
    company: { legalName: 'PT Analytics', displayName: 'Toko' },
    owner: { userId: owner },
    storefront: { name: 'Toko', subdomain: slug },
    correlationId: key(),
  });
  const { rows } = await q(
    `SELECT id, channel_id, kind FROM storefronts WHERE company_id = $1 ORDER BY kind DESC`,
    [p.companyId],
  );
  const site = rows.find((r) => r.kind === 'PUBLIC');
  return {
    tenantId: p.tenantId,
    companyId: p.companyId,
    owner,
    storefrontId: site.id,
    manualId: rows.find((r) => r.kind === 'MANUAL_ORDER')?.id,
    site: {
      tenantId: p.tenantId,
      companyId: p.companyId,
      storefrontId: site.id,
      channelId: site.channel_id,
      isPrimaryHost: true,
    },
  };
}

async function staff(t, role) {
  const id = await makeUser();
  for (const [table, extra, params] of [
    ['tenant_memberships', '', []],
    ['company_memberships', ', company_id', [t.companyId]],
  ])
    await q(
      `INSERT INTO ${table} (id, tenant_id, user_id, status, created_by${extra})
       VALUES ($1, $2, $3, 'ACTIVE', $3${params.length ? ', $4' : ''})`,
      [key(), t.tenantId, id, ...params],
    );
  await q(
    `INSERT INTO role_assignments (id, tenant_id, company_id, user_id, role_id, scope_type, created_by)
     SELECT $1, $2, $3, $4, id, 'COMPANY', $4 FROM roles WHERE tenant_id = $2 AND key = $5`,
    [key(), t.tenantId, t.companyId, id, role],
  );
  return id;
}

/** Izin nyata dari role, seperti `resolveContext`. */
async function as(t, userId = t.owner, analytics = { environment: 'test', secretKey: KEY }) {
  const c = await pool.connect();
  let grants;
  try {
    await c.query('BEGIN');
    await c.query(`SELECT set_config('app.tenant_id', $1, true)`, [t.tenantId]);
    ({ grants } = await loadActorGrants(c, t.tenantId, userId, { companyId: t.companyId }));
  } finally {
    await c.query('ROLLBACK');
    c.release();
  }
  return {
    pool,
    analytics,
    ctx: {
      correlationId: key(),
      audience: 'STAFF',
      userId,
      tenantId: t.tenantId,
      companyId: t.companyId,
      storefrontId: null,
      customerAccountId: null,
      permissions: new Set(grants.map((g) => `${g.permissionKey}@${g.scope}`)),
      platformRoles: new Set(),
      mfaSatisfied: true,
    },
  };
}

const GA4 = {
  destination: 'GA4',
  publicId: 'G-ABC1234',
  browserEnabled: true,
  serverEnabled: false,
};
const META = {
  destination: 'META',
  publicId: '1234567890',
  testEventCode: 'TEST123',
  browserEnabled: true,
  serverEnabled: false,
};
const TIKTOK = {
  destination: 'TIKTOK',
  publicId: 'CABCDEF1234567',
  testEventCode: 'TEST9',
  browserEnabled: true,
  serverEnabled: false,
};

const viewOf = async (call, t) =>
  (await getAnalyticsSettings(call)).storefronts.find((s) => s.storefrontId === t.storefrontId);

/** Simpan dengan versi terbaru yang terlihat. */
async function save(call, t, destinations, extra = {}) {
  const { updatedAt } = await viewOf(call, t);
  return updateAnalyticsSettings(call, {
    storefrontId: t.storefrontId,
    privacyPolicyUrl: POLICY,
    expectedUpdatedAt: updatedAt,
    destinations,
    idempotencyKey: key(),
    ...extra,
  });
}

const visitor = (t, environment = 'test') => {
  const throttled = [];
  return {
    pool,
    site: t.site,
    correlationId: key(),
    environment,
    throttled,
    throttle: (kind) => throttled.push(kind),
  };
};
const choose = async (v, analytics, marketing, subjectRef = null, notice) => {
  const s = notice ?? (await getConsentSettings(v));
  return recordConsent(v, {
    subjectRef,
    categories: { analytics, marketing },
    policyVersion: s.policyVersion,
    noticeHash: s.noticeHash,
  });
};
const recordsOf = async (t) =>
  (
    await q(
      `SELECT subject_ref, categories, recipients, policy_version, withdrawn_at IS NOT NULL AS closed
         FROM consent_records WHERE storefront_id = $1 ORDER BY granted_at, id`,
      [t.storefrontId],
    )
  ).rows;

before(async () => {
  admin = new Pool({ connectionString: ADMIN_URL, max: 4 });
  pool = new Pool({ connectionString: APP_URL, max: 6 });
  await seedRegistry(admin);
  await q(`INSERT INTO plans (id, code, name) VALUES ($1, $2, 'Analytics')`, [key(), PLAN]);
});
after(async () => {
  await pool?.end();
  await admin?.end();
});

describe('S11 tujuan analytics', () => {
  it('AT-ANL-09: simpan, baca, dan audit tanpa pernah mengeluarkan secret', async () => {
    const t = await tenant();
    const o = await as(t);
    assert.deepEqual((await viewOf(o, t)).destinations, []);
    const input = {
      storefrontId: t.storefrontId,
      privacyPolicyUrl: POLICY,
      expectedUpdatedAt: null,
      destinations: [{ ...META, secret: SECRET, serverEnabled: true }, GA4],
      idempotencyKey: key(),
    };
    const first = await updateAnalyticsSettings(o, input);
    assert.deepEqual(await updateAnalyticsSettings(o, input), first, 'replay');
    await rejectsCode(
      updateAnalyticsSettings(o, {
        ...input,
        destinations: [{ ...META, secret: `${SECRET}x`, serverEnabled: true }, GA4],
      }),
      'IDEMPOTENCY_CONFLICT',
    );

    const view = await getAnalyticsSettings(o);
    const mine = view.storefronts.find((s) => s.storefrontId === t.storefrontId);
    const meta = mine.destinations.find((d) => d.destination === 'META');
    assert.notEqual(meta.secretSetAt, null);
    assert.deepEqual(
      view.storefronts.map((s) => s.storefrontId),
      [t.storefrontId],
      'storefront order manual tidak tampil',
    );

    // Secret tidak ada di mana pun selain ciphertext-nya.
    const { rows } = await q(
      `SELECT (SELECT string_agg(a::text, ' ') FROM audit_logs a WHERE tenant_id = $1)
           || (SELECT string_agg(i::text, ' ') FROM idempotency_records i WHERE tenant_id = $1)
           || (SELECT coalesce(string_agg(e::text, ' '), '') FROM outbox_events e WHERE tenant_id = $1)
           || (SELECT string_agg(d::text, ' ') FROM analytics_destinations d WHERE tenant_id = $1)
              AS everything`,
      [t.tenantId],
    );
    assert.equal(rows[0].everything.includes(SECRET), false);
    assert.equal(JSON.stringify(view).includes(SECRET), false);

    const { rows: d } = await q(
      `SELECT * FROM analytics_destinations WHERE storefront_id = $1 AND destination = 'META'`,
      [t.storefrontId],
    );
    const sealed = {
      ciphertext: d[0].secret_ciphertext,
      nonce: d[0].secret_nonce,
      authTag: d[0].secret_auth_tag,
      keyVersion: d[0].secret_key_version,
    };
    const owner = { ...t.site, destination: 'META' };
    assert.equal(openIntegrationSecret(KEY, owner, sealed), SECRET);
    assert.equal(openIntegrationSecret(KEY, { ...owner, destination: 'TIKTOK' }, sealed), null);

    const { rows: log } = await q(
      `SELECT action, after_snapshot FROM audit_logs
        WHERE tenant_id = $1 AND action LIKE 'analytics.%' ORDER BY action, id`,
      [t.tenantId],
    );
    assert.deepEqual(
      log.map((l) => [l.action, l.after_snapshot.destination, l.after_snapshot.changed]),
      [
        [
          'analytics.destination.updated',
          'META',
          ['publicId', 'secret', 'testEventCode', 'browserEnabled', 'serverEnabled'],
        ],
        ['analytics.destination.updated', 'GA4', ['publicId', 'browserEnabled']],
        ['analytics.settings.updated', undefined, ['privacyPolicyUrl']],
      ],
    );
  });

  it('AT-ANL-09: token dipertahankan, dihapus, dan dibuang saat id berganti', async () => {
    const t = await tenant();
    const o = await as(t);
    const server = { ...META, serverEnabled: true };
    await rejectsField(save(o, t, [server]), 'destinations.META.secret');
    await save(o, t, [{ ...server, secret: SECRET }]);
    const setAt = (await viewOf(o, t)).destinations[0].secretSetAt;
    await save(o, t, [{ ...server, browserEnabled: false }]);
    assert.equal((await viewOf(o, t)).destinations[0].secretSetAt, setAt, 'tidak disentuh');
    // Token lama bukan milik pixel baru.
    await rejectsField(
      save(o, t, [{ ...server, publicId: '99999999' }]),
      'destinations.META.secret',
    );
    await rejectsField(save(o, t, [{ ...server, clearSecret: true }]), 'destinations.META.secret');
    await save(o, t, [{ ...META, publicId: '99999999' }]);
    assert.equal((await viewOf(o, t)).destinations[0].secretSetAt, null);
    await save(o, t, [{ ...server, publicId: '99999999', secret: SECRET }]);
    await save(o, t, [{ ...META, publicId: '99999999', clearSecret: true }]);
    assert.equal((await viewOf(o, t)).destinations[0].secretSetAt, null);
  });

  it('AT-ANL-09: tanpa kunci enkripsi, hanya token yang ditolak', async () => {
    const t = await tenant();
    const o = await as(t, t.owner, { environment: 'test' });
    assert.equal((await getAnalyticsSettings(o)).secretsAvailable, false);
    await rejectsCode(save(o, t, [{ ...META, secret: SECRET }]), 'INTEGRATION_NOT_CONFIGURED');
    await save(o, t, [META]);
  });

  it('AT-ANL-09: kode uji wajib di luar production dan ditolak di production', async () => {
    const t = await tenant();
    const o = await as(t);
    await rejectsField(
      save(o, t, [{ ...META, testEventCode: null }]),
      'destinations.META.testEventCode',
    );
    await rejectsField(
      save(o, t, [{ ...GA4, testEventCode: 'X' }]),
      'destinations.GA4.testEventCode',
    );
    const prod = await as(t, t.owner, { environment: 'production', secretKey: KEY });
    await rejectsField(save(prod, t, [META]), 'destinations.META.testEventCode');
    await save(prod, t, [{ ...META, testEventCode: null }]);
  });

  it('AT-ANL-09: baris lingkungan lain tidak dipakai, tidak tampil, dan token-nya tidak terbawa', async () => {
    const t = await tenant();
    const prod = await as(t, t.owner, { environment: 'production', secretKey: KEY });
    const live = { ...META, testEventCode: null, serverEnabled: true };
    await save(prod, t, [{ ...live, secret: SECRET }]);
    // Database production dipulihkan ke lingkungan uji.
    const test = await as(t);
    const seen = await viewOf(test, t);
    assert.deepEqual([seen.destinations, seen.otherEnvironment], [[], ['META']]);
    assert.deepEqual(await getConsentSettings(visitor(t)), { enabled: false });
    assert.equal((await getConsentSettings(visitor(t, 'production'))).enabled, true);
    await rejectsCode(
      setAnalyticsServerModule(test, { active: true, idempotencyKey: key() }),
      'INTEGRATION_NOT_CONFIGURED',
    );
    await rejectsField(
      save(test, t, [{ ...META, serverEnabled: true }]),
      'destinations.META.secret',
    );
    await save(test, t, [META]);
    assert.equal((await viewOf(test, t)).destinations[0].secretSetAt, null);
  });

  it('AT-ANL-09: permission per role, modul server, dan tenant lain', async () => {
    const [t, other] = [await tenant(), await tenant()];
    const marketing = await as(t, await staff(t, 'MARKETING'));
    const support = await as(t, await staff(t, 'CUSTOMER_SUPPORT'));
    const finance = await as(t, await staff(t, 'FINANCE'));
    const o = await as(t);
    const on = (call, active = true) =>
      setAnalyticsServerModule(call, { active, idempotencyKey: key() });

    await rejectsCode(on(o), 'INTEGRATION_NOT_CONFIGURED');
    await save(marketing, t, [{ ...META, secret: SECRET, serverEnabled: true }]);
    await rejectsCode(on(marketing), 'FORBIDDEN');
    assert.equal((await getAnalyticsSettings(marketing)).serverModuleActive, false);
    await on(o);
    assert.equal((await getAnalyticsSettings(finance)).serverModuleActive, true);
    await on(o, false);
    assert.equal((await getAnalyticsSettings(o)).serverModuleActive, false);
    const { rows } = await q(
      `SELECT after_snapshot ->> 'status' AS status FROM audit_logs
        WHERE tenant_id = $1 AND action = 'analytics.server_module.changed' ORDER BY id`,
      [t.tenantId],
    );
    assert.deepEqual(
      rows.map((r) => r.status),
      ['ACTIVE', 'DISABLED'],
    );

    await rejectsCode(save(finance, t, [META]), 'FORBIDDEN');
    await rejectsCode(getAnalyticsSettings(support), 'FORBIDDEN');
    await rejectsCode(getConsentSummary(finance), 'FORBIDDEN');
    await getConsentSummary(marketing);

    for (const storefrontId of [other.storefrontId, t.manualId ?? key()])
      await rejectsCode(
        updateAnalyticsSettings(o, {
          storefrontId,
          privacyPolicyUrl: POLICY,
          expectedUpdatedAt: null,
          destinations: [],
          idempotencyKey: key(),
        }),
        'NOT_FOUND',
      );
  });

  it('perubahan bersamaan: versi lama ditolak, satu yang menang', async () => {
    const t = await tenant();
    const o = await as(t);
    const both = await Promise.allSettled([
      save(o, t, [GA4], { expectedUpdatedAt: null }),
      save(o, t, [META], { expectedUpdatedAt: null }),
    ]);
    assert.deepEqual(both.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
    assert.equal(both.find((r) => r.status === 'rejected').reason.details.reason, 'STALE_VERSION');
  });
});

describe('S11 consent', () => {
  it('AT-ANL-02: penerima bertambah atau URL berubah → versi naik; berkurang → tidak', async () => {
    const t = await tenant();
    const o = await as(t);
    const v = visitor(t);
    assert.deepEqual(await getConsentSettings(v), { enabled: false });
    const version = async () => (await getConsentSettings(v)).policyVersion;
    await save(o, t, [META]);
    assert.equal(await version(), '1.1');
    await save(o, t, [TIKTOK]);
    assert.equal(await version(), '1.2');
    await save(o, t, [{ ...TIKTOK, browserEnabled: false }]);
    assert.equal(await version(), '1.2', 'berkurang');
    await save(o, t, [{ ...META, testEventCode: 'LAIN' }]);
    assert.equal(await version(), '1.2', 'bukan penerima baru');
    await save(o, t, [TIKTOK]);
    assert.equal(await version(), '1.3', 'aktif lagi');
    await save(o, t, [], { privacyPolicyUrl: 'https://toko.example/privasi-2' });
    assert.equal(await version(), '1.4');

    const s = await getConsentSettings(v);
    assert.deepEqual(s.tags, [
      { destination: 'META', publicId: META.publicId },
      { destination: 'TIKTOK', publicId: TIKTOK.publicId },
    ]);
    assert.deepEqual(
      s.notice.categories.map((c) => c.key),
      ['marketing'],
      'Analytics tanpa tujuan tidak ditampilkan',
    );
    assert.equal(JSON.stringify(s).includes('TEST9'), false, 'kode uji tidak publik');
  });

  it('AT-ANL-03: pilihan baru menutup yang lama; penerima dan teksnya tercatat', async () => {
    const t = await tenant();
    await save(await as(t), t, [GA4, META]);
    const v = visitor(t);
    const a = await choose(v, true, true);
    assert.deepEqual(a.categories, { analytics: true, marketing: true });
    const same = await choose(v, true, true, a.subjectRef);
    assert.deepEqual(same, a, 'pilihan sama tidak ditulis ulang dan tidak memperpanjang');
    const b = await choose(v, true, false, a.subjectRef);
    assert.equal(b.subjectRef, a.subjectRef);
    const c = await choose(v, false, false, a.subjectRef);
    assert.deepEqual(c.categories, { analytics: false, marketing: false });
    assert.deepEqual(
      (await recordsOf(t)).map((r) => [r.recipients, r.closed]),
      [
        [['GA4', 'META'], true],
        [['GA4'], true],
        [[], false],
      ],
    );
    assert.deepEqual(v.throttled, ['grant'], 'penarikan tidak dibatasi');
    const { rows } = await q(
      `SELECT body, notice_hash FROM consent_notices WHERE storefront_id = $1`,
      [t.storefrontId],
    );
    assert.equal(rows.length, 1);
    assert.equal(JSON.parse(rows[0].body).privacyPolicyUrl, POLICY);
    assert.deepEqual(await getConsentSummary(await as(t)), {
      days: 30,
      items: [{ storefrontId: t.storefrontId, total: 1, analytics: 0, marketing: 0 }],
    });
  });

  it('AT-ANL-03: subjek selalu dari server; id karangan klien tidak dipakai', async () => {
    const [t, other] = [await tenant(), await tenant()];
    for (const x of [t, other]) await save(await as(x), x, [GA4]);
    const forged = key();
    const a = await choose(visitor(t), true, false, forged);
    assert.notEqual(a.subjectRef, forged);
    // Subjek toko lain tidak dikenal di sini, dan tidak berubah di sana.
    const b = await choose(visitor(other), true, false, a.subjectRef);
    assert.notEqual(b.subjectRef, a.subjectRef);
    const none = await choose(visitor(other), false, false, a.subjectRef);
    assert.equal(none.subjectRef, null, 'penarikan tak dikenal tidak menulis');
    assert.equal((await recordsOf(other)).length, 1);
    assert.equal((await recordsOf(t))[0].closed, false);
  });

  it('AT-ANL-03: teks lama ditolak untuk persetujuan, tetapi penarikan tetap berlaku', async () => {
    const t = await tenant();
    const o = await as(t);
    await save(o, t, [GA4, META]);
    const v = visitor(t);
    const old = await getConsentSettings(v);
    const a = await choose(v, true, true);
    await save(o, t, [TIKTOK]);
    await rejectsCode(choose(v, true, true, null, old), 'CONFLICT', 'NOTICE_OUTDATED');
    await rejectsCode(choose(v, true, true, a.subjectRef, old), 'CONFLICT', 'NOTICE_OUTDATED');
    const now = await getConsentSettings(v);
    await rejectsCode(
      choose(v, true, true, null, { ...now, noticeHash: old.noticeHash }),
      'CONFLICT',
      'NOTICE_OUTDATED',
    );
    const b = await choose(v, true, false, a.subjectRef, old);
    assert.deepEqual(b.categories, { analytics: true, marketing: false });
    assert.equal(b.policyVersion, old.policyVersion, 'bukti tetap teks yang dilihat');
    // Mencabut satu kategori tidak dapat menyelundupkan kategori lain.
    const s = await choose(v, false, true, b.subjectRef, old);
    assert.deepEqual(s.categories, { analytics: false, marketing: false });
    // Semua tujuan dimatikan: penarikan tetap tercatat.
    const c = await choose(v, true, false);
    await save(
      o,
      t,
      [GA4, META, TIKTOK].map((d) => ({ ...d, browserEnabled: false })),
    );
    await choose(v, false, false, c.subjectRef, old);
    assert.equal(
      (await recordsOf(t)).filter((r) => !r.closed && r.recipients.length > 0).length,
      0,
    );
  });

  it('AT-ANL-03: batas laju menahan persetujuan dan penolakan baru, tanpa menulis', async () => {
    const t = await tenant();
    await save(await as(t), t, [GA4]);
    const v = {
      ...visitor(t),
      throttle: (kind) => {
        throw Object.assign(new Error(kind), { code: 'RATE_LIMITED' });
      },
    };
    await rejectsCode(choose(v, true, false), 'RATE_LIMITED');
    await rejectsCode(choose(v, false, false), 'RATE_LIMITED');
    assert.equal((await recordsOf(t)).length, 0);
    const a = await choose(visitor(t), true, false);
    await choose(v, false, false, a.subjectRef);
    assert.equal((await recordsOf(t)).at(-1).recipients.length, 0);
  });

  it('AT-ANL-03: dua tab bersamaan → satu pilihan berlaku', async () => {
    const t = await tenant();
    await save(await as(t), t, [GA4, META]);
    const v = visitor(t);
    const a = await choose(v, true, true);
    await Promise.all([
      choose(v, false, false, a.subjectRef),
      choose(v, true, false, a.subjectRef),
      choose(v, false, true, a.subjectRef),
    ]);
    const rows = await recordsOf(t);
    assert.equal(rows.filter((r) => !r.closed).length, 1);
    assert.equal(new Set(rows.map((r) => r.subject_ref)).size, 1);
  });

  it('AT-ANL-03: input rusak ditolak', async () => {
    const t = await tenant();
    await save(await as(t), t, [GA4]);
    const v = visitor(t);
    for (const bad of [
      { categories: null },
      { categories: { analytics: 'ya', marketing: false } },
      { categories: { analytics: true } },
      { categories: { analytics: true, marketing: false }, subjectRef: 'x' },
    ])
      await rejectsCode(recordConsent(v, bad), 'VALIDATION_FAILED');
  });

  it('AT-ANL-03: penjaga database: append, hash, penerima, grant, dan RLS', async () => {
    const [t, other] = [await tenant(), await tenant()];
    await save(await as(t), t, [GA4]);
    const a = await choose(visitor(t), true, false);
    const c = await pool.connect();
    const inTenant = async (who, sql, params = []) => {
      await c.query('BEGIN');
      try {
        await c.query(`SELECT set_config('app.tenant_id', $1, true)`, [who.tenantId]);
        await c.query(`SELECT set_config('app.company_id', $1, true)`, [who.companyId]);
        return await c.query(sql, params);
      } finally {
        await c.query('ROLLBACK');
      }
    };
    const fails = (sql, params, code) =>
      assert.rejects(inTenant(t, sql, params), (e) => e.code === code, sql);
    try {
      for (const table of [
        'analytics_settings',
        'analytics_destinations',
        'consent_notices',
        'consent_records',
      ])
        assert.equal((await inTenant(other, `SELECT 1 FROM ${table}`)).rowCount, 0, table);
      const id = [a.subjectRef];
      await fails(
        `UPDATE consent_records SET recipients = '{}' WHERE subject_ref = $1`,
        id,
        '42501',
      );
      await fails(`DELETE FROM consent_records WHERE subject_ref = $1`, id, '42501');
      await fails(`UPDATE consent_notices SET body = 'x'`, [], '42501');
      await fails(`DELETE FROM analytics_destinations`, [], '42501');
      const copy = (change) =>
        `INSERT INTO consent_records (id, tenant_id, company_id, storefront_id, subject_ref,
             categories, recipients, policy_version, notice_hash)
         SELECT gen_random_uuid(), tenant_id, company_id, storefront_id, gen_random_uuid(),
                ${change}, policy_version, notice_hash FROM consent_records LIMIT 1`;
      await inTenant(t, copy(`categories, recipients`));
      for (const bad of [
        `categories, '{}'`,
        `'{"analytics":false,"marketing":false}', recipients`,
        `'{"analytics":true}', recipients`,
        `'{"analytics":true,"marketing":false,"lain":true}', recipients`,
        `categories, '{LAIN}'`,
      ])
        await fails(copy(bad), [], '23514');
      await fails(
        `INSERT INTO consent_notices (id, tenant_id, company_id, storefront_id, notice_hash, body)
         SELECT gen_random_uuid(), tenant_id, company_id, storefront_id, notice_hash, 'teks lain'
           FROM consent_notices LIMIT 1`,
        [],
        '23514',
      );
      await fails(`UPDATE analytics_settings SET policy_version = 0`, [], '23514');
    } finally {
      c.release();
    }
    // Superuser pun tertahan trigger.
    await assert.rejects(
      q(`UPDATE consent_records SET recipients = '{META}' WHERE subject_ref = $1`, [a.subjectRef]),
      { code: '23514' },
    );
    await assert.rejects(
      q(`DELETE FROM consent_notices WHERE storefront_id = $1`, [t.storefrontId]),
      {
        code: '23514',
      },
    );
    if (t.manualId !== undefined)
      await assert.rejects(
        q(
          `INSERT INTO analytics_settings (id, tenant_id, company_id, storefront_id, privacy_policy_url, created_by)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [key(), t.tenantId, t.companyId, t.manualId, POLICY, t.owner],
        ),
        { code: '23514' },
      );
  });
});
