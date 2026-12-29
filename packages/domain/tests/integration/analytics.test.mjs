/**
 * R1a S11 PR 1 — tujuan analytics dan catatan consent (kontrak
 * docs/contracts/r1a/17-kontrak-analytics.md §2, §3; FR-139, FR-140, DEC-R1A-125..141).
 *
 *   AT-ANL-02 [K]  Tujuan baru menanyakan ulang; penerima ikut tercatat.
 *   AT-ANL-03 [K]  consent_records: append, hash, isolasi, batas laju, teks lama, subjek dari server.
 *   AT-ANL-09 [K]  Secret, lingkungan, kode uji, permission, tenant.
 *
 *   AT-ANL-05 [K]  Atribusi order: persetujuan per kolom, nilai rusak, galat database, checkout ulang.
 *   AT-ANL-07 [K]  Penarikan dari browser, `/pesanan`, dan staf mengosongkan identitas order.
 *
 * Banner dan cookie diuji di apps/storefront; pengiriman di PR berikutnya. Data sintetis.
 * Prasyarat: migration 0001…0033, role app_rw.
 */
/* global process, setTimeout */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { randomBytes, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import {
  checkConsent,
  getConsentForOrder,
  getOrder,
  getAnalyticsSettings,
  getConsentSettings,
  getConsentSummary,
  loadActorGrants,
  placeGuestOrder,
  openIntegrationSecret,
  provisionTenant,
  recordConsent,
  seedRegistry,
  setAnalyticsServerModule,
  setCartLine,
  updateAnalyticsSettings,
  viewGuestOrder,
  withdrawConsentForOrder,
  withdrawGuestOrderConsent,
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

/** Ubah baris melewati trigger (superuser), untuk memundurkan waktu. */
async function force(sql, params) {
  const c = await admin.connect();
  try {
    await c.query('BEGIN');
    await c.query(`SET LOCAL session_replication_role = replica`);
    await c.query(sql, params);
    await c.query('COMMIT');
  } finally {
    c.release();
  }
}

/** Toko publik kedua di company yang sama. */
async function secondStore(t) {
  const id = key();
  await q(
    `INSERT INTO storefronts (id, tenant_id, company_id, channel_id, name, status, created_by)
     VALUES ($1, $2, $3, $4, 'Toko dua', 'ACTIVE', $5)`,
    [id, t.tenantId, t.companyId, t.site.channelId, t.owner],
  );
  return { ...t, storefrontId: id, site: { ...t.site, storefrontId: id } };
}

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
  // Gerbang tenant kedua (DEF-R1A-30): data uji, bukan review akuntan sungguhan.
  await q(
    `UPDATE posting_policy_versions
        SET review_status = 'ACCOUNTANT_REVIEWED', accountant_name = 'Akuntan Sintetis (uji)',
            accountant_reviewed_at = coalesce(accountant_reviewed_at, now()),
            accountant_report_ref = 'test-fixture'
      WHERE version_no = 1`,
  );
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
    const { rows } = await q(
      `SELECT after_snapshot -> 'changed' AS changed FROM audit_logs
        WHERE tenant_id = $1 AND action = 'analytics.destination.updated' ORDER BY created_at DESC, id DESC LIMIT 1`,
      [t.tenantId],
    );
    assert.deepEqual(rows[0].changed, ['secret', 'serverEnabled'], 'token yang dibuang diaudit');
    assert.equal((await viewOf(o, t)).destinations[0].secretSetAt, null);
  });

  it('AT-ANL-09: kunci hilang atau berganti → token ditandai, modul server tidak dapat aktif', async () => {
    const t = await tenant();
    const o = await as(t);
    await save(o, t, [{ ...META, secret: SECRET, serverEnabled: true }]);
    assert.equal((await viewOf(o, t)).destinations[0].secretUsable, true);
    for (const secretKey of [undefined, randomBytes(32)]) {
      const x = await as(t, t.owner, { environment: 'test', secretKey });
      const d = (await viewOf(x, t)).destinations[0];
      assert.deepEqual([d.secretSetAt !== null, d.secretUsable], [true, false]);
      await rejectsCode(
        setAnalyticsServerModule(x, { active: true, idempotencyKey: key() }),
        'INTEGRATION_NOT_CONFIGURED',
      );
    }
  });

  it('AT-ANL-09: setiap isian yang salah ditolak di kolomnya', async () => {
    const t = await tenant();
    const o = await as(t);
    const at = (d, f) => `destinations.${d}.${f}`;
    for (const [d, field] of [
      [{ ...GA4, publicId: 'UA-12345-1' }, at('GA4', 'publicId')],
      [{ ...META, publicId: 'G-ABC1234' }, at('META', 'publicId')],
      [{ ...TIKTOK, publicId: 'pendek' }, at('TIKTOK', 'publicId')],
      [{ ...META, secret: 'pendek' }, at('META', 'secret')],
      [{ ...META, secret: 'ada spasi di sini' }, at('META', 'secret')],
      [{ ...META, secret: SECRET, clearSecret: true }, at('META', 'secret')],
      [{ ...META, testEventCode: 'a b' }, at('META', 'testEventCode')],
      [{ ...META, browserEnabled: 'ya' }, at('META', 'browserEnabled')],
      [{ ...META, serverEnabled: 1 }, at('META', 'serverEnabled')],
      [{ ...META, destination: 'LAIN' }, 'destinations'],
      [null, 'destinations'],
    ])
      await rejectsField(save(o, t, [d]), field);
    await rejectsField(save(o, t, [META, META]), 'destinations');
    await rejectsField(save(o, t, 'x'), 'destinations');
    await rejectsField(save(o, t, [], { privacyPolicyUrl: 'http://a.b' }), 'privacyPolicyUrl');
    assert.equal((await viewOf(o, t)).updatedAt, null, 'tidak ada yang tertulis');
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
    // Diambil alih lingkungan ini = penerima baru di sini.
    assert.equal((await getConsentSettings(visitor(t))).policyVersion, '1.2');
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
    // Baris yang sudah ada: tanpa kunci baris, keduanya membaca versi yang sama.
    for (let i = 0; i < 5; i += 1) {
      const { updatedAt } = await viewOf(o, t);
      const again = await Promise.allSettled([
        save(o, t, [{ ...GA4, publicId: `G-AAAA${i}` }], { expectedUpdatedAt: updatedAt }),
        save(o, t, [{ ...GA4, publicId: `G-BBBB${i}` }], { expectedUpdatedAt: updatedAt }),
      ]);
      assert.deepEqual(again.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
    }
  });
});

describe('S11 consent', () => {
  it('AT-ANL-02: tujuan server saja tetap penerima, tetapi tanpa tag dan id-nya tidak publik', async () => {
    const t = await tenant();
    const o = await as(t);
    const v = visitor(t);
    await save(o, t, [GA4]);
    await save(o, t, [{ ...META, browserEnabled: false, serverEnabled: true, secret: SECRET }]);
    const s = await getConsentSettings(v);
    assert.equal(s.policyVersion, '1.2');
    assert.deepEqual(
      s.tags.map((x) => x.destination),
      ['GA4'],
    );
    assert.equal(JSON.stringify(s).includes(META.publicId), false);
    await choose(v, true, true);
    assert.deepEqual((await recordsOf(t))[0].recipients, ['GA4', 'META']);
  });

  it('AT-ANL-03: kategori yang tidak ditawarkan tidak dicatat sebagai disetujui', async () => {
    const t = await tenant();
    await save(await as(t), t, [META]);
    const r = await choose(visitor(t), true, true);
    assert.deepEqual(r.categories, { analytics: false, marketing: true });
    assert.deepEqual((await recordsOf(t))[0].categories, r.categories);
  });

  it('AT-ANL-03: menukar kategori tetap kena batas laju; penarikannya tetap tercatat', async () => {
    const t = await tenant();
    await save(await as(t), t, [GA4, META]);
    const v = visitor(t);
    const a = await choose(v, true, false);
    await choose(v, false, true, a.subjectRef);
    await choose(v, true, false, a.subjectRef);
    assert.deepEqual(v.throttled, ['grant', 'grant', 'grant']);
    const full = {
      ...v,
      throttle: () => {
        throw Object.assign(new Error('penuh'), { code: 'RATE_LIMITED' });
      },
    };
    const b = await choose(full, false, true, a.subjectRef);
    assert.deepEqual(b.categories, { analytics: false, marketing: false });
    await rejectsCode(choose(full, false, true, a.subjectRef), 'RATE_LIMITED');
    assert.equal((await recordsOf(t)).length, 4);
  });

  it('AT-ANL-03: lewat 12 bulan, pilihan yang sama dicatat ulang; ringkasan hanya 30 hari', async () => {
    const t = await tenant();
    const o = await as(t);
    await save(o, t, [GA4]);
    const v = visitor(t);
    const a = await choose(v, true, false);
    const age = (interval) =>
      force(
        `UPDATE consent_records SET granted_at = now() - $2::interval WHERE storefront_id = $1`,
        [t.storefrontId, interval],
      );
    await age('11 months');
    assert.deepEqual((await getConsentSummary(o)).items, []);
    await choose(v, true, false, a.subjectRef);
    assert.equal((await recordsOf(t)).length, 1);
    await age('12 months 1 day');
    const b = await choose(v, true, false, a.subjectRef);
    assert.equal(b.subjectRef, a.subjectRef);
    assert.equal((await recordsOf(t)).length, 2);
    assert.ok(Date.parse(b.grantedAt) > Date.now() - 60_000);
  });

  it('AT-ANL-05: persetujuan yang berlaku dibaca dari catatan, per toko dan 12 bulan', async () => {
    const t = await tenant();
    const two = await secondStore(t);
    await save(await as(t), t, [GA4, META]);
    const v = visitor(t);
    const a = await choose(v, true, true);
    const check = async (x) => (await checkConsent(x, { subjectRef: a.subjectRef })).categories;
    assert.deepEqual(await check(v), { analytics: true, marketing: true });
    assert.equal(await check(visitor(two)), null);
    assert.equal((await checkConsent(v, { subjectRef: key() })).categories, null);
    await choose(v, true, false, a.subjectRef);
    assert.deepEqual(await check(v), { analytics: true, marketing: false });
    await force(
      `UPDATE consent_records SET granted_at = now() - interval '13 months',
              withdrawn_at = CASE WHEN withdrawn_at IS NOT NULL THEN now() END
        WHERE storefront_id = $1`,
      [t.storefrontId],
    );
    assert.equal(await check(v), null);
    await rejectsCode(checkConsent(v, { subjectRef: 'x' }), 'VALIDATION_FAILED');
  });

  it('AT-ANL-03: dua toko di satu company tidak berbagi subjek', async () => {
    const t = await tenant();
    const two = await secondStore(t);
    for (const x of [t, two]) await save(await as(x), x, [GA4]);
    const a = await choose(visitor(t), true, false);
    assert.equal((await choose(visitor(two), false, false, a.subjectRef)).subjectRef, null);
    assert.equal((await recordsOf(t))[0].closed, false);
    assert.equal((await recordsOf(two)).length, 0);
  });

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
    await rejectsCode(
      choose(v, true, true, null, { ...now, policyVersion: old.policyVersion }),
      'CONFLICT',
      'NOTICE_OUTDATED',
    );
    // Penerima tetap yang disebut di teks lama, bukan TikTok yang baru ditambahkan.
    const other = await choose(v, true, true);
    await save(o, t, [{ ...TIKTOK, browserEnabled: false }]);
    const mid = await getConsentSettings(v);
    const only = await choose(v, true, true, null, mid);
    await save(o, t, [TIKTOK]);
    await choose(v, false, true, only.subjectRef, mid);
    assert.deepEqual(
      (await recordsOf(t)).find((r) => r.subject_ref === only.subjectRef && !r.closed).recipients,
      ['GA4', 'META'],
    );
    await choose(v, false, false, other.subjectRef);
    await choose(v, false, false, only.subjectRef);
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

  it('AT-ANL-02: kirim ulang penarikan tidak pernah menjadi persetujuan untuk penerima baru', async () => {
    const t = await tenant();
    const o = await as(t);
    await save(o, t, [GA4, META]);
    const v = visitor(t);
    const a = await choose(v, true, true);
    await save(o, t, [TIKTOK]);
    const retry = async (subjectRef, analytics, marketing) => {
      const now = await getConsentSettings(v);
      return recordConsent(v, {
        subjectRef,
        categories: { analytics, marketing },
        policyVersion: now.policyVersion,
        noticeHash: now.noticeHash,
        reduceOnly: true,
      });
    };
    const b = await retry(a.subjectRef, false, true);
    assert.equal(b.policyVersion, a.policyVersion);
    const current = async () => (await recordsOf(t)).filter((r) => !r.closed);
    assert.deepEqual(
      (await current()).map((r) => [r.recipients, r.policy_version]),
      [[['GA4', 'META'], a.policyVersion]],
    );
    // Jawaban pertama hilang: mengulanginya tidak mengubah apa pun, dan tidak dapat menambah.
    assert.deepEqual(await retry(a.subjectRef, false, true), b);
    assert.deepEqual((await retry(a.subjectRef, true, true)).categories, b.categories);
    for (const subject of [null, key()])
      assert.equal((await retry(subject, true, true)).subjectRef, null);
    assert.equal((await current()).length, 1);
    // Menolak atas teks lama tidak pernah gagal, juga untuk pengunjung baru.
    const old = { policyVersion: '1.1', noticeHash: 'a'.repeat(64) };
    assert.equal((await choose(v, false, false, null, old)).subjectRef, null);
    assert.deepEqual(v.throttled, ['grant', 'refuse']);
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
        for (const who of [other, { ...t, companyId: other.companyId }])
          assert.equal((await inTenant(who, `SELECT 1 FROM ${table}`)).rowCount, 0, table);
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
      await fails(`UPDATE analytics_settings SET storefront_id = gen_random_uuid()`, [], '42501');
      await fails(`UPDATE analytics_destinations SET destination = 'META'`, [], '42501');
      for (const set of [
        `server_enabled = true`,
        `secret_ciphertext = '\\x00'`,
        `public_id = 'x'`,
        `environment = 'lain'`,
        `test_event_code = 'X'`,
      ])
        await fails(`UPDATE analytics_destinations SET ${set}`, [], '23514');
      await fails(
        `INSERT INTO analytics_destinations (id, tenant_id, company_id, storefront_id, destination,
             public_id, environment, browser_enabled, created_by)
         SELECT gen_random_uuid(), tenant_id, company_id, storefront_id, 'META', '1234567', 'test',
                true, created_by FROM analytics_destinations LIMIT 1`,
        [],
        '23514',
      );
      await fails(
        `UPDATE consent_records SET withdrawn_at = granted_at - interval '1 second'`,
        [],
        '23514',
      );
      await fails(
        `INSERT INTO consent_records (id, tenant_id, company_id, storefront_id, subject_ref,
             categories, recipients, policy_version, notice_hash)
         SELECT gen_random_uuid(), tenant_id, company_id, storefront_id, subject_ref, categories,
                recipients, policy_version, notice_hash FROM consent_records LIMIT 1`,
        [],
        '23505',
      );
    } finally {
      c.release();
    }
    await save(await as(t), t, [], { privacyPolicyUrl: 'https://toko.example/baru' });
    await assert.rejects(
      q(`UPDATE analytics_settings SET policy_version = 1 WHERE storefront_id = $1`, [
        t.storefrontId,
      ]),
      { code: '23514' },
      'versi tidak pernah turun',
    );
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

// ---------------------------------------------------------------------------
// Atribusi dan consent per order (S11 PR 2b)
// ---------------------------------------------------------------------------

const SECRETS = { identityKey: randomBytes(32), orderTokenKey: randomBytes(32) };
const AGENT = 'Mozilla/5.0 (Uji) Contoh/1.0';
const TRACKING = {
  attribution: {
    utm_source: 'facebook',
    utm_medium: 'cpc',
    utm_campaign: 'promo akhir tahun',
    utm_content: '120211234567890123',
    utm_term: 'kopi',
    path: '/produk/kopi',
    referrer: 'l.facebook.com',
    gclid: 'Cj0KCQ-klik',
    fbclid: 'IwAR0-klik',
    ttclid: 'E.C.P.klik',
  },
  cookies: {
    _ga: 'GA1.1.123456789.1700000000',
    _ga_ABC1234: 'GS2.1.s1747136532$o1$g0$t1747136532$j60$l0$h0',
    _ga_LAIN999: 'GS1.1.999.1.0.0.0.0.0',
    _fbp: 'fb.1.1700000000000.1234567890',
    _fbc: 'fb.1.1700000000000.IwAR0-klik',
    _ttp: 'abcDEF-123',
  },
  userAgent: AGENT,
};
const SOURCE = {
  utm_source: 'facebook',
  utm_medium: 'cpc',
  utm_campaign: 'promo akhir tahun',
  utm_content: '120211234567890123',
  utm_term: 'kopi',
  landing_path: '/produk/kopi',
  referrer: 'l.facebook.com',
};
const GA = { ga_client_id: '123456789.1700000000', ga_session_id: '1747136532' };
const ADS = {
  gclid: 'Cj0KCQ-klik',
  fbclid: 'IwAR0-klik',
  ttclid: 'E.C.P.klik',
  fbp: 'fb.1.1700000000000.1234567890',
  fbc: 'fb.1.1700000000000.IwAR0-klik',
  ttp: 'abcDEF-123',
  user_agent: AGENT,
};

/** Toko siap checkout dengan ketiga tujuan aktif. */
async function shop() {
  const t = await tenant();
  await save(await as(t), t, [GA4, META, TIKTOK]);
  const [uom, product, sku, method] = [key(), key(), key(), key()];
  const base = [t.tenantId, t.companyId];
  await q(
    `INSERT INTO uoms (id, tenant_id, company_id, code, name, created_by)
     VALUES ($1, $2, $3, 'UJI', 'Uji', $4)`,
    [uom, ...base, t.owner],
  );
  await q(
    `INSERT INTO products (id, tenant_id, company_id, name, slug, status, created_by)
     VALUES ($1, $2, $3, 'Kopi', $4, 'ACTIVE', $5)`,
    [product, ...base, `kopi-${product.slice(0, 8)}`, t.owner],
  );
  await q(
    `INSERT INTO skus (id, tenant_id, company_id, product_id, sku_code, name, base_uom_id, base_price,
        track_inventory, created_by)
     VALUES ($1, $2, $3, $4, $5, '250 g', $6, 25000, false, $7)`,
    [sku, ...base, product, `S-${sku.slice(0, 8)}`, uom, t.owner],
  );
  await q(
    `INSERT INTO cash_bank_accounts (id, tenant_id, company_id, code, kind, name, bank_name,
        account_number, account_holder, show_for_transfer, created_by)
     VALUES ($1, $2, $3, 'BANK-UJI', 'BANK', 'Bank', 'Bank Contoh', '1234567890', 'PT', true, $4)`,
    [key(), ...base, t.owner],
  );
  await q(
    `INSERT INTO company_policy_approvals (id, tenant_id, company_id, policy_version_id,
        approval_kind, approved_by, signer_title, build_ref, checklist_ref, created_by)
     SELECT $1, $2, $3, v.id, 'INTERNAL', $4, 'Direktur', 'test', 'C.1 sintetis', $4
       FROM posting_policy_versions v
      WHERE v.effective_from <= now() ORDER BY v.version_no DESC LIMIT 1`,
    [key(), ...base, t.owner],
  );
  await q(
    `INSERT INTO shipping_methods (id, tenant_id, company_id, storefront_id, code, name, method_type,
        pickup_note, created_by)
     VALUES ($1, $2, $3, $4, 'AMBILUJI', 'Ambil', 'PICKUP', 'Jl. Contoh 1', $5)`,
    [method, ...base, t.storefrontId, t.owner],
  );
  return { ...t, sku, method };
}

let ipSeq = 0;
async function draft(t, tracking) {
  const call = { pool, site: t.site, correlationId: key() };
  const { cartToken } = await setCartLine(call, { skuId: t.sku, qty: 1 });
  ipSeq += 1;
  return [
    { ...call, secrets: SECRETS, clientIp: `10.8.0.${String(ipSeq)}`, requestHost: 'toko.test' },
    {
      cartToken,
      idempotencyKey: key(),
      customer: {
        email: `budi-${key().slice(0, 6)}@contoh.test`,
        fullName: 'Budi Santoso',
        phone: '081234567890',
      },
      shippingMethodId: t.method,
      deviceId: key(),
      expected: {
        lines: [{ skuId: t.sku, unitPrice: '25000' }],
        shippingAmount: '0',
        total: '25000',
      },
      ...(tracking === undefined ? {} : { tracking }),
    },
  ];
}
const order = async (t, tracking) => placeGuestOrder(...(await draft(t, tracking)));

const EMPTY = Object.fromEntries(Object.keys({ ...SOURCE, ...GA, ...ADS }).map((k) => [k, null]));
/** Kolom nilai saja, plus keadaan consent. */
async function row(orderId) {
  const { rows } = await q(`SELECT * FROM order_attributions WHERE order_id = $1`, [orderId]);
  assert.equal(rows.length, 1);
  return rows[0];
}
const values = (r) => Object.fromEntries(Object.keys(EMPTY).map((k) => [k, r[k]]));

describe('S11 atribusi dan consent per order', () => {
  it('AT-ANL-05: kolom terisi hanya menurut persetujuan yang tercatat, bukan kiriman klien', async () => {
    const t = await shop();
    const v = visitor(t);
    for (const [analytics, marketing, expected] of [
      [true, true, { ...SOURCE, ...GA, ...ADS }],
      [true, false, { ...SOURCE, ...GA }],
      [false, true, { ...SOURCE, ...ADS }],
      [false, false, {}],
    ]) {
      const { subjectRef } = await choose(v, analytics, marketing);
      const r = await row((await order(t, { ...TRACKING, subjectRef })).orderId);
      assert.deepEqual(values(r), { ...EMPTY, ...expected });
      assert.deepEqual(r.consent_state, { analytics, marketing });
      assert.equal(r.subject_ref, analytics || marketing ? subjectRef : null);
      assert.equal(r.storefront_id, t.storefrontId);
    }
    // Subjek karangan, milik toko lain, atau lewat 12 bulan: dianggap tidak setuju.
    const other = await secondStore(t);
    await save(await as(t), other, [GA4]);
    const foreign = await choose(visitor(other), true, false);
    const old = await choose(v, true, true);
    await force(
      `UPDATE consent_records SET granted_at = now() - interval '13 months' WHERE subject_ref = $1`,
      [old.subjectRef],
    );
    for (const subjectRef of [key(), foreign.subjectRef, old.subjectRef, undefined]) {
      const r = await row((await order(t, { ...TRACKING, subjectRef })).orderId);
      assert.deepEqual(values(r), EMPTY);
      assert.deepEqual(r.consent_state, { analytics: false, marketing: false });
      assert.equal(r.subject_ref, null);
    }
  });

  it('AT-ANL-05: nilai rusak, bertoken, atau mirip data pribadi dibuang tanpa menggagalkan checkout', async () => {
    const t = await shop();
    const { subjectRef } = await choose(visitor(t), true, true);
    const place = async (tracking) => row((await order(t, tracking)).orderId);
    const attribution = {
      utm_source: 'budi@contoh.test',
      utm_medium: 'budi%40contoh.test%',
      utm_campaign: '+62 812-3456-7890',
      utm_content: 'x'.repeat(151),
      utm_term: 'baris\u0000nul',
      referrer: 'https://situs.test/jalur?token=1',
      gclid: '6281234567890',
      fbclid: 'a b',
      ttclid: { a: 1 },
    };
    for (const path of [
      '/pesanan/akses/RAHASIA',
      '/PESANAN',
      '/%70esanan/akses/x',
      '/%2570esanan/akses/x',
      '/a@b.test',
      '/pesan%61n%/x',
      '/a%40b.test%FF',
      'tanpa-garis',
      `/${'a'.repeat(300)}`,
    ]) {
      const r = await place({
        subjectRef,
        attribution: { ...attribution, path },
        cookies: {
          _ga: 'GA1.1.budi',
          _ga_ABC1234: 'rusak',
          _fbp: 'x',
          _fbc: 'fb.1.1.<script>',
          _ttp: 'a b',
        },
        userAgent: 'x'.repeat(1001),
      });
      assert.deepEqual(values(r), EMPTY, path);
    }
    // Query dibuang; format lama cookie sesi GA4 terbaca.
    const kept = await place({
      subjectRef,
      attribution: { path: '/produk/kopi?email=budi@contoh.test#x' },
      cookies: { _ga_ABC1234: 'GS1.1.1747136532.3.1.1747136999.0.0.0' },
    });
    assert.equal(kept.landing_path, '/produk/kopi');
    assert.equal(kept.ga_session_id, '1747136532');
    for (const tracking of ['teks', 7, [], null, { subjectRef, attribution: 1, cookies: 'x' }]) {
      assert.deepEqual(values(await place(tracking)), EMPTY);
    }
  });

  it('AT-ANL-05: telepon dan email dengan pemisah atau encoding apa pun tidak tersimpan', async () => {
    const t = await shop();
    const { subjectRef } = await choose(visitor(t), true, true);
    for (const bad of [
      '0812\u20133456\u20137890',
      '0812,3456,7890',
      '0812:3456*7890',
      '62|812\u00b73456\u200b7890',
      'budi%252525252540contoh.test',
      'budi%40contoh.test%FF',
    ]) {
      const r = await row(
        (
          await order(t, {
            subjectRef,
            attribution: { utm_source: bad, path: `/${bad}` },
          })
        ).orderId,
      );
      assert.deepEqual(values(r), EMPTY, bad);
    }
    const r = await row(
      (
        await order(t, {
          subjectRef,
          attribution: {
            gclid: '0812-3456-7890',
            fbclid: 'x.0812_3456_7890',
            ttclid: '62-81234567890',
          },
          cookies: { _fbc: 'fb.1.1700000000000.0812-3456-7890', _ttp: '081234567890' },
        })
      ).orderId,
    );
    assert.deepEqual(values(r), EMPTY);
    // Yang wajar tetap tersimpan.
    const ok = { utm_campaign: 'diskon 50% 2026-12-25', utm_content: '120211234567890123' };
    const kept = await row((await order(t, { subjectRef, attribution: ok })).orderId);
    assert.deepEqual(values(kept), { ...EMPTY, ...ok });
  });

  it('AT-ANL-05: data pencocokan hanya untuk platform yang disebut di persetujuannya', async () => {
    const t = await shop();
    const placed = async (destinations) => {
      const off = [GA4, META, TIKTOK].map((d) => ({
        ...d,
        browserEnabled: destinations.includes(d),
      }));
      await save(await as(t), t, off);
      const { subjectRef } = await choose(visitor(t), true, true);
      return values(await row((await order(t, { ...TRACKING, subjectRef })).orderId));
    };
    const { gclid, fbclid, fbp, fbc, ttclid, ttp, user_agent } = ADS;
    assert.deepEqual(await placed([GA4]), { ...EMPTY, ...SOURCE, ...GA, gclid });
    assert.deepEqual(await placed([META]), {
      ...EMPTY,
      ...SOURCE,
      fbclid,
      fbp,
      fbc,
      user_agent,
    });
    assert.deepEqual(await placed([TIKTOK]), { ...EMPTY, ...SOURCE, ttclid, ttp, user_agent });
  });

  it('AT-ANL-05: galat database hanya membatalkan atribusinya', async () => {
    const t = await shop();
    const { subjectRef } = await choose(visitor(t), true, true);
    const c = await admin.connect();
    try {
      // Subjek terkunci melebihi batas tunggu 1 detik.
      await c.query('BEGIN');
      await c.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [
        `consent:${t.storefrontId}:${subjectRef}`,
      ]);
      const placed = await order(t, { ...TRACKING, subjectRef });
      const { rows } = await q(
        `SELECT (SELECT count(*)::int FROM orders WHERE id = $1) AS orders,
                (SELECT count(*)::int FROM order_attributions WHERE order_id = $1) AS attributions,
                (SELECT count(*)::int FROM outbox_events WHERE aggregate_id = $1) AS events`,
        [placed.orderId],
      );
      assert.deepEqual(rows[0], { orders: 1, attributions: 0, events: 1 });
      const [call] = await draft(t);
      const view = await viewGuestOrder(call, { orderToken: placed.orderToken });
      assert.equal(view.trackingConsent, null);
      assert.deepEqual(await withdrawGuestOrderConsent(call, { orderToken: placed.orderToken }), {
        withdrawn: false,
      });
    } finally {
      await c.query('ROLLBACK');
      c.release();
    }
  });

  it('AT-ANL-05: checkout ulang dengan kunci sama tidak menulis lagi, juga bila atribusinya berbeda', async () => {
    const t = await shop();
    const { subjectRef } = await choose(visitor(t), true, true);
    const [call, input] = await draft(t, { ...TRACKING, subjectRef });
    const first = await placeGuestOrder(call, input);
    const again = await placeGuestOrder(call, {
      ...input,
      tracking: { ...TRACKING, subjectRef, attribution: { utm_source: 'lain' } },
    });
    assert.equal(again.orderId, first.orderId);
    assert.equal((await row(first.orderId)).utm_source, 'facebook');
  });

  it('AT-ANL-07: penarikan di browser mengosongkan kategori itu di semua order subjek yang sama', async () => {
    const t = await shop();
    const v = visitor(t);
    const { subjectRef } = await choose(v, true, true);
    const mine = [
      await order(t, { ...TRACKING, subjectRef }),
      await order(t, { ...TRACKING, subjectRef }),
    ];
    const bystander = await choose(v, true, true);
    const other = await order(t, { ...TRACKING, subjectRef: bystander.subjectRef });

    await choose(v, true, false, subjectRef);
    for (const o of mine) {
      const r = await row(o.orderId);
      assert.deepEqual(values(r), { ...EMPTY, ...SOURCE, ...GA });
      assert.ok(r.marketing_withdrawn_at);
      assert.equal(r.analytics_withdrawn_at, null);
    }
    // Menyetujui lagi tidak menghidupkan order lama.
    await choose(v, true, true, subjectRef);
    assert.ok((await row(mine[0].orderId)).marketing_withdrawn_at);
    await choose(v, false, false, subjectRef);
    for (const o of mine) {
      const r = await row(o.orderId);
      assert.deepEqual(values(r), EMPTY);
      assert.ok(r.analytics_withdrawn_at);
      assert.deepEqual(r.consent_state, { analytics: true, marketing: true });
    }
    assert.deepEqual(values(await row(other.orderId)), { ...EMPTY, ...SOURCE, ...GA, ...ADS });

    // Hanya Analytics yang pernah disetujui: menariknya mengosongkan sumbernya juga.
    const single = await choose(v, true, false);
    const o = await order(t, { ...TRACKING, subjectRef: single.subjectRef });
    await choose(v, false, false, single.subjectRef);
    assert.deepEqual(values(await row(o.orderId)), EMPTY);
  });

  it('AT-ANL-07: checkout yang sedang berjalan ikut dikosongkan oleh penarikan bersamaan', async () => {
    const t = await shop();
    const v = visitor(t);
    const waiting = async (sql) => {
      for (let i = 0; i < 400; i += 1) {
        if ((await q(sql)).rows.length > 0) return;
        await new Promise((r) => setTimeout(r, 2));
      }
      assert.fail(`tidak pernah menunggu: ${sql}`);
    };
    let raced = 0;
    // Checkout ditahan sesudah membaca persetujuan; batas tunggunya pendek, jadi dapat terlewat.
    for (let i = 0; i < 10 && raced < 2; i += 1) {
      const { subjectRef } = await choose(v, true, true);
      const [call, input] = await draft(t, { ...TRACKING, subjectRef });
      const c = await admin.connect();
      let placing;
      let withdrawing;
      try {
        await c.query('BEGIN');
        await c.query('LOCK TABLE order_attributions IN EXCLUSIVE MODE');
        placing = placeGuestOrder(call, input);
        await waiting(`SELECT 1 FROM pg_locks WHERE NOT granted
                         AND relation = 'order_attributions'::regclass`);
        withdrawing = choose(v, false, false, subjectRef);
        await waiting(`SELECT 1 FROM pg_locks WHERE NOT granted AND locktype = 'advisory'`);
      } finally {
        await c.query('COMMIT');
        c.release();
      }
      const [placed] = await Promise.all([placing, withdrawing]);
      const { rows } = await q(`SELECT * FROM order_attributions WHERE order_id = $1`, [
        placed.orderId,
      ]);
      if (rows[0] === undefined) continue;
      raced += 1;
      assert.deepEqual(rows[0].consent_state, { analytics: true, marketing: true });
      assert.ok(rows[0].marketing_withdrawn_at);
      assert.deepEqual(values(rows[0]), EMPTY);
    }
    assert.ok(raced > 0, 'balapannya harus terjadi');
  });

  it('AT-ANL-07: customer menarik lewat akses pesanan, dari perangkat mana pun', async () => {
    const t = await shop();
    const v = visitor(t);
    const { subjectRef } = await choose(v, true, true);
    const a = await order(t, { ...TRACKING, subjectRef });
    const b = await order(t, { ...TRACKING, subjectRef });
    const refused = await order(t);
    const [call] = await draft(t);
    const state = async (o) => (await viewGuestOrder(call, o)).trackingConsent;
    const token = { orderToken: a.orderToken };
    assert.equal(await state(token), 'GRANTED');
    assert.equal(await state({ orderToken: refused.orderToken }), null);

    const foreign = { ...call, site: (await secondStore(t)).site };
    await rejectsCode(withdrawGuestOrderConsent(foreign, token), 'NOT_FOUND');
    await rejectsCode(withdrawGuestOrderConsent(call, { orderToken: 'x' }), 'NOT_FOUND');
    await rejectsCode(withdrawGuestOrderConsent(call, {}), 'NOT_FOUND');
    assert.equal(await state(token), 'GRANTED');

    assert.deepEqual(await withdrawGuestOrderConsent(call, token), { withdrawn: true });
    assert.deepEqual(await withdrawGuestOrderConsent(call, token), { withdrawn: false });
    for (const o of [a, b]) {
      assert.equal(await state({ orderToken: o.orderToken }), 'WITHDRAWN');
      assert.deepEqual(values(await row(o.orderId)), EMPTY);
    }
    // Browser asal membaca pilihan ini pada halaman berikutnya.
    assert.deepEqual(await checkConsent(v, { subjectRef }), {
      categories: { analytics: false, marketing: false },
    });
    const records = (await recordsOf(t)).filter((r) => r.subject_ref === subjectRef);
    assert.deepEqual(
      records.map((r) => [r.recipients, r.closed]),
      [
        [['GA4', 'META', 'TIKTOK'], true],
        [[], false],
      ],
    );
    const { rows } = await q(
      `SELECT actor_type, actor_id, resource_id, after_snapshot AS after FROM audit_logs
        WHERE tenant_id = $1 AND action = 'analytics.consent.withdrawn'`,
      [t.tenantId],
    );
    assert.deepEqual(
      rows.map((r) => [r.actor_type, r.actor_id, r.resource_id]),
      [['CUSTOMER', null, a.orderId]],
    );

    // Token kedaluwarsa 30 hari sesudah status akhir, sama dengan halaman pesanannya.
    const late = await choose(v, true, true);
    const ended = await order(t, { ...TRACKING, subjectRef: late.subjectRef });
    await force(`UPDATE orders SET status = 'CANCELLED' WHERE id = $1`, [ended.orderId]);
    await force(
      `INSERT INTO order_status_history (id, tenant_id, company_id, order_id, from_status, to_status,
          actor_type, occurred_at)
       VALUES ($1, $2, $3, $4, 'PLACED', 'CANCELLED', 'CUSTOMER', now() - interval '31 days')`,
      [key(), t.tenantId, t.companyId, ended.orderId],
    );
    await rejectsCode(
      withdrawGuestOrderConsent(call, { orderToken: ended.orderToken }),
      'NOT_FOUND',
    );
    assert.equal((await row(ended.orderId)).marketing_withdrawn_at, null);
  });

  it('AT-ANL-07: staf mencatat penarikan dengan alasan; bukti dan sumber menurut permission', async () => {
    const t = await shop();
    const v = visitor(t);
    const { subjectRef } = await choose(v, true, true);
    const { orderId } = await order(t, { ...TRACKING, subjectRef });
    const plain = await order(t);
    const owner = await as(t);
    const support = await as(t, await staff(t, 'CUSTOMER_SUPPORT'));
    const warehouse = await as(t, await staff(t, 'WAREHOUSE_OPERATOR'));

    const detail = await getOrder(owner, { orderId });
    assert.deepEqual(detail.source, {
      utmSource: 'facebook',
      utmMedium: 'cpc',
      utmCampaign: 'promo akhir tahun',
      utmContent: '120211234567890123',
      utmTerm: 'kopi',
      landingPath: '/produk/kopi',
      referrer: 'l.facebook.com',
    });
    assert.equal(detail.trackingConsent, 'GRANTED');
    const seen = await getOrder(support, { orderId });
    assert.equal(seen.source, null);
    assert.equal(seen.trackingConsent, 'GRANTED');
    const none = await getOrder(owner, { orderId: plain.orderId });
    assert.deepEqual([none.source, none.trackingConsent], [null, null]);

    const evidence = await getConsentForOrder(owner, { orderId });
    assert.deepEqual(evidence.atCheckout, { analytics: true, marketing: true });
    assert.equal(evidence.records.length, 1);
    assert.deepEqual(evidence.records[0].recipients, ['GA4', 'META', 'TIKTOK']);
    assert.equal(JSON.parse(evidence.records[0].notice).privacyPolicyUrl, POLICY);
    assert.ok(!JSON.stringify(evidence).includes(subjectRef));
    await rejectsCode(getConsentForOrder(warehouse, { orderId }), 'FORBIDDEN');

    const withdraw = (call, input = {}) =>
      withdrawConsentForOrder(call, {
        orderId,
        reason: 'Customer meminta lewat telepon',
        idempotencyKey: key(),
        ...input,
      });
    await rejectsCode(withdraw(warehouse), 'FORBIDDEN');
    // Boleh melihat pesanan dan customer, tetapi tidak mengubah datanya.
    const finance = await as(t, await staff(t, 'FINANCE'));
    assert.equal((await getOrder(finance, { orderId })).trackingConsent, null);
    await rejectsCode(withdraw(finance), 'FORBIDDEN');
    await rejectsField(withdraw(support, { reason: ' x ' }), 'reason');
    await rejectsCode(withdraw(support, { orderId: key() }), 'NOT_FOUND');
    await rejectsCode(withdraw(await as(await tenant())), 'NOT_FOUND');
    const idempotencyKey = key();
    assert.deepEqual(await withdraw(support, { idempotencyKey }), { orderId, withdrawn: true });
    assert.deepEqual(await withdraw(support, { idempotencyKey }), { orderId, withdrawn: true });
    assert.deepEqual(await withdraw(support), { orderId, withdrawn: false });
    assert.deepEqual(await withdraw(support, { orderId: plain.orderId }), {
      orderId: plain.orderId,
      withdrawn: false,
    });
    assert.deepEqual(values(await row(orderId)), EMPTY);
    assert.equal((await getOrder(owner, { orderId })).trackingConsent, 'WITHDRAWN');
    const after = await getConsentForOrder(owner, { orderId });
    assert.deepEqual(after.current, { analytics: false, marketing: false });
    assert.deepEqual(
      after.records.map((r) => [r.categories.analytics, r.endedAt === null]),
      [
        [false, true],
        [true, false],
      ],
    );
    const { rows } = await q(
      `SELECT actor_type, after_snapshot AS after FROM audit_logs
        WHERE tenant_id = $1 AND action = 'analytics.consent.withdrawn'`,
      [t.tenantId],
    );
    assert.deepEqual(
      rows.map((r) => [r.actor_type, r.after]),
      [['USER', { reasonLength: 30 }]],
    );
  });

  it('AT-ANL-07: penjaga database order_attributions: hanya dikosongkan, per kategori, dan RLS', async () => {
    const t = await shop();
    const { subjectRef } = await choose(visitor(t), true, true);
    const { orderId } = await order(t, { ...TRACKING, subjectRef });
    const refused = await order(t);
    const inTenant = async (at, sql, params) => {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        await c.query(`SELECT set_config('app.tenant_id', $1, true)`, [at.tenantId]);
        await c.query(`SELECT set_config('app.company_id', $1, true)`, [at.companyId]);
        return await c.query(sql, params);
      } finally {
        await c.query('ROLLBACK');
        c.release();
      }
    };
    const rejects = (sql, id, code) =>
      assert.rejects(inTenant(t, sql, [id]), (e) => {
        assert.equal(e.code, code, `${sql}: ${e.message}`);
        return true;
      });
    const upd = (set) => `UPDATE order_attributions SET ${set} WHERE order_id = $1`;
    await rejects(upd(`utm_source = 'lain'`), orderId, '23514');
    await rejects(upd(`consent_state = '{"analytics":true,"marketing":true}'`), orderId, '42501');
    await rejects(upd(`marketing_withdrawn_at = now()`), orderId, '23514');
    await rejects(upd(`fbclid = 'x'`), refused.orderId, '23514');
    await rejects(upd(`analytics_withdrawn_at = now()`), refused.orderId, '23514');
    await rejects(`DELETE FROM order_attributions WHERE order_id = $1`, orderId, '42501');
    assert.equal((await inTenant(t, upd('gclid = NULL'), [orderId])).rowCount, 1);
    const stranger = await tenant();
    const { rows } = await inTenant(
      stranger,
      `SELECT count(*)::int AS n FROM order_attributions WHERE order_id = $1`,
      [orderId],
    );
    assert.equal(rows[0].n, 0);
    // Superuser pun tidak dapat menghidupkan lagi penarikan.
    await withdrawConsentForOrder(await as(t), {
      orderId,
      reason: 'uji',
      idempotencyKey: key(),
    });
    await assert.rejects(q(upd('analytics_withdrawn_at = NULL'), [orderId]), { code: '23514' });
  });
});
