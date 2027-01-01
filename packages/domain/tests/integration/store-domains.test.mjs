/**
 * R1a S2c PR 1 — domain custom (kontrak R1a `19` §1–§3, §5). Handler lewat `app_rw`; DNS
 * memakai pengganti, tanpa jaringan.
 *
 *   AT-DOM-01  tambah: bentuk yang ditolak, konfigurasi kosong, satu per storefront, izin,
 *              isolasi company/tenant, dua tenant boleh menunggu domain yang sama.
 *   AT-DOM-02  periksa DNS: tiap alasan gagal, resolver tidak menjawab, batas satu menit,
 *              7 hari → FAILED dan ulang, hanya satu pemegang domain.
 *   AT-DOM-06  domain utama dan hapus (bagian database): gerbang Turnstile, event, subdomain
 *              platform kembali utama.
 *   AT-DOM-03  fungsi izin sertifikat: hanya VERIFIED/ACTIVE pada toko yang aktif.
 *   AT-DOM-04  aktivasi: probe pengganti dan probe TLS asli ke server lokal; jeda setelah gagal.
 *   AT-DOM-05  verifikasi ulang: hitungan per tanggal, resolver diam, 7 hari → DISABLED, email.
 *   grant      `app_rw` tidak dapat mengubah domain/token atau menghapus subdomain platform.
 *
 * PostgreSQL nyata, data sintetis.
 *   DATABASE_URL=… APP_DATABASE_URL=… pnpm --filter @solva/domain test:store-domains
 */
/* global process */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { randomBytes, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer as createTlsServer } from 'node:tls';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Pool } from 'pg';
import {
  PLATFORM_DOMAIN,
  addDomain,
  createTlsProbe,
  handleNotificationEvent,
  isTlsIssuanceAllowed,
  runDomainActivationJob,
  runDomainReverifyJob,
  runDomainVerifyJob,
  runNotificationSendJob,
  listDomains,
  parseCustomDomain,
  provisionTenant,
  readCustomDomainConfig,
  removeDomain,
  resolveStorefrontHost,
  seedRegistry,
  setPrimaryDomain,
  verificationRecordName,
  verifyDomain,
} from '../../dist/index.js';

const ADMIN_URL = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:5432/solva';
const APP_URL = process.env.APP_DATABASE_URL ?? 'postgres://app_rw:app_rw@127.0.0.1:5432/solva';

const RUN = randomUUID().slice(0, 8);
const ACTOR = randomUUID();
const IPV4 = '203.0.113.10';
const MANAGE = ['storefront.read@COMPANY', 'storefront.domain.manage@COMPANY'];
let admin;
let pool;

/** Isi DNS uji; `down` = resolver tidak menjawab. */
const zone = { txt: new Map(), a: new Map(), aaaa: new Map(), down: false };
const answer = (map) => async (name) => {
  if (zone.down) throw Object.assign(new Error('timeout'), { code: 'ETIMEOUT' });
  return map.get(name) ?? [];
};
const config = {
  cnameTarget: 'toko.platform.test',
  ipv4: IPV4,
  turnstileHostnames: [],
  captchaActive: false,
  resolver: { txt: answer(zone.txt), a: answer(zone.a), aaaa: answer(zone.aaaa) },
};

const host = (name) => `${name}-${RUN}.example.com`;
const q = (sql, params) => admin.query(sql, params);

async function makeTenant(key) {
  const tenantId = randomUUID();
  const plan = randomUUID();
  await q(`INSERT INTO plans (id, code, name) VALUES ($1, $2, 'DOM')`, [
    plan,
    `DOM-${plan.slice(0, 8)}`,
  ]);
  await q(
    `INSERT INTO tenants (id, slug, name, plan_id, status) VALUES ($1, $2, $2, $3, 'ACTIVE')`,
    [tenantId, `dom-${key}-${RUN}`, plan],
  );
  return tenantId;
}

async function makeCompany(tenantId, key) {
  const companyId = randomUUID();
  const channelId = randomUUID();
  const storefrontId = randomUUID();
  const platformId = randomUUID();
  await q(
    `INSERT INTO companies (id, tenant_id, legal_name, display_name, status, created_by)
     VALUES ($1, $2, $3, $3, 'ACTIVE', $4)`,
    [companyId, tenantId, `PT DOM ${key} ${RUN}`, ACTOR],
  );
  await q(
    `INSERT INTO channels (id, tenant_id, company_id, code, name, created_by)
     VALUES ($1, $2, $3, 'WEBSITE', 'Web', $4)`,
    [channelId, tenantId, companyId, ACTOR],
  );
  await q(
    `INSERT INTO storefronts (id, tenant_id, company_id, channel_id, name, status, created_by)
     VALUES ($1, $2, $3, $4, $5, 'ACTIVE', $6)`,
    [storefrontId, tenantId, companyId, channelId, `Toko ${key}`, ACTOR],
  );
  const platformHost = `${key}-${RUN}.${PLATFORM_DOMAIN}`;
  await q(
    `INSERT INTO storefront_domains (id, tenant_id, company_id, storefront_id, domain, domain_type,
        status, is_primary, verified_at, activated_at, created_by)
     VALUES ($1, $2, $3, $4, $5, 'PLATFORM_SUBDOMAIN', 'ACTIVE', true, now(), now(), $6)`,
    [platformId, tenantId, companyId, storefrontId, platformHost, ACTOR],
  );
  return { tenantId, companyId, storefrontId, platformId, platformHost };
}

const call = (co, permissions = MANAGE) => ({
  pool,
  ctx: {
    correlationId: randomUUID(),
    audience: 'STAFF',
    userId: ACTOR,
    tenantId: co.tenantId,
    companyId: co.companyId,
    storefrontId: null,
    customerAccountId: null,
    permissions: new Set(permissions),
    platformRoles: new Set(),
    mfaSatisfied: true,
  },
});

const add = (co, domain, cfg = config, permissions = MANAGE) =>
  addDomain(call(co, permissions), cfg, {
    storefrontId: co.storefrontId,
    domain,
    idempotencyKey: randomUUID(),
  });

/** Lepaskan batas satu menit sebelum memeriksa. */
async function verify(co, id) {
  await q(`UPDATE storefront_domains SET last_checked_at = NULL WHERE id = $1`, [id]);
  return verifyDomain(call(co), config, { domainId: id });
}

async function rejectsCode(promise, code) {
  await assert.rejects(promise, (err) => {
    assert.equal(err.code, code, `${code} diharapkan, dapat ${err.code} (${err.message})`);
    return true;
  });
}

before(async () => {
  admin = new Pool({ connectionString: ADMIN_URL, max: 4 });
  pool = new Pool({ connectionString: APP_URL, max: 8 });
  await seedRegistry(admin);
});

after(async () => {
  await admin?.end();
  await pool?.end();
});

describe('R1a S2c — domain custom', () => {
  let tenantA;
  let tenantB;
  let A;
  let A2;
  let B;
  let domainA;

  before(async () => {
    tenantA = await makeTenant('a');
    tenantB = await makeTenant('b');
    A = await makeCompany(tenantA, 'toko-a');
    A2 = await makeCompany(tenantA, 'toko-a2');
    B = await makeCompany(tenantB, 'toko-b');
  });

  it('AT-DOM-01: bentuk yang ditolak', () => {
    for (const bad of [
      'https://contoh.com',
      'contoh.com/a',
      'contoh.com:443',
      '*.contoh.com',
      '203.0.113.10',
      '1.2.3',
      'satulabel',
      PLATFORM_DOMAIN,
      `apa.${PLATFORM_DOMAIN}`,
      `APA.${PLATFORM_DOMAIN}.`,
      'a_b.contoh.com',
      '',
      42,
    ]) {
      assert.equal(parseCustomDomain(bad), null, String(bad));
    }
    assert.equal(parseCustomDomain(' Toko.Contoh.COM. '), 'toko.contoh.com');
    assert.equal(parseCustomDomain('kopi-ë.example'), 'xn--kopi--rsa.example');
  });

  it('AT-DOM-01: tambah, satu per storefront, izin, isolasi', async () => {
    await rejectsCode(add(A, host('a'), { ...config, ipv4: null }), 'INTEGRATION_NOT_CONFIGURED');
    await rejectsCode(add(A, host('a'), config, ['storefront.read@COMPANY']), 'FORBIDDEN');
    await rejectsCode(add(A, `x.${PLATFORM_DOMAIN}`), 'VALIDATION_FAILED');
    await rejectsCode(add({ ...A2, storefrontId: A.storefrontId }, host('a')), 'NOT_FOUND');
    await rejectsCode(add({ ...B, storefrontId: A.storefrontId }, host('a')), 'NOT_FOUND');

    domainA = await add(A, host('a'));
    assert.equal(domainA.status, 'PENDING_VERIFICATION');
    assert.equal(domainA.isPrimary, false);
    assert.deepEqual(
      domainA.dnsRecords.map((r) => [r.type, r.name]),
      [
        ['TXT', `_solva-verify.${host('a')}`],
        ['CNAME', host('a')],
        ['A', host('a')],
      ],
    );
    await rejectsCode(add(A, host('lain')), 'CONFLICT');
    const listed = await listDomains(call(B), config, {});
    assert.deepEqual(
      listed.map((d) => d.domain),
      [B.platformHost],
      'domain tenant lain tidak terlihat',
    );
  });

  it('AT-DOM-02: tiap alasan gagal, batas satu menit, resolver diam', async () => {
    const name = verificationRecordName(domainA.domain);
    assert.equal((await verify(A, domainA.id)).failureReason, 'TXT_MISSING');
    await rejectsCode(verifyDomain(call(A), config, { domainId: domainA.id }), 'RATE_LIMITED');
    zone.txt.set(name, ['salah']);
    assert.equal((await verify(A, domainA.id)).failureReason, 'TXT_MISMATCH');
    zone.txt.set(name, [domainA.dnsRecords[0].value]);
    assert.equal((await verify(A, domainA.id)).failureReason, 'NOT_POINTED');
    zone.a.set(domainA.domain, [IPV4, '198.51.100.7']);
    assert.equal((await verify(A, domainA.id)).failureReason, 'NOT_POINTED');
    zone.a.set(domainA.domain, [IPV4]);
    zone.aaaa.set(domainA.domain, ['2001:db8::1']);
    assert.equal((await verify(A, domainA.id)).failureReason, 'NOT_POINTED');
    zone.aaaa.delete(domainA.domain);
    zone.down = true;
    const silent = await verify(A, domainA.id);
    zone.down = false;
    assert.equal(silent.status, 'PENDING_VERIFICATION');
    assert.equal(silent.failureReason, 'NOT_POINTED', 'alasan lama tidak diganti');
    await rejectsCode(verifyDomain(call(B), config, { domainId: domainA.id }), 'NOT_FOUND');
  });

  it('AT-DOM-02: 7 hari → FAILED, "Periksa sekarang" membuka jendela baru', async () => {
    const other = await add(A2, host('a2'));
    await q(
      `UPDATE storefront_domains SET verification_started_at = now() - interval '8 days'
        WHERE id = $1`,
      [other.id],
    );
    assert.equal((await verify(A2, other.id)).status, 'FAILED');
    const retried = await verify(A2, other.id);
    assert.equal(retried.status, 'PENDING_VERIFICATION');
    assert.equal(retried.failureReason, 'TXT_MISSING');
  });

  it('AT-DOM-02: hanya pemilik DNS yang lolos; domain terbukti tidak dapat diklaim lagi', async () => {
    // Tenant B menunggu domain yang sama (klaim belum terbukti tidak mengunci).
    const domainB = await add(B, host('a'));
    assert.equal((await verify(B, domainB.id)).failureReason, 'TXT_MISMATCH');

    const verified = await verify(A, domainA.id);
    assert.equal(verified.status, 'VERIFIED');
    assert.equal(verified.failureReason, null);
    await rejectsCode(
      verifyDomain(call(A), config, { domainId: domainA.id }),
      'INVALID_STATE_TRANSITION',
    );
    assert.equal(
      (await resolveStorefrontHost(pool, domainA.domain)).kind,
      'NOT_FOUND',
      'VERIFIED belum dilayani',
    );

    zone.txt.set(verificationRecordName(domainB.domain), [
      domainA.dnsRecords[0].value,
      domainB.dnsRecords[0].value,
    ]);
    const taken = await verify(B, domainB.id);
    assert.equal(taken.status, 'PENDING_VERIFICATION');
    assert.equal(taken.failureReason, 'IN_USE');
  });

  it('AT-DOM-06: domain utama — hanya ACTIVE, gerbang Turnstile, event', async () => {
    const primary = (co, id, cfg = config) =>
      setPrimaryDomain(call(co), cfg, { domainId: id, idempotencyKey: randomUUID() });
    await rejectsCode(primary(A, domainA.id), 'INVALID_STATE_TRANSITION');
    // Aktivasi dikerjakan worker (PR 2).
    await q(`UPDATE storefront_domains SET status = 'ACTIVE', activated_at = now() WHERE id = $1`, [
      domainA.id,
    ]);
    await rejectsCode(primary(A, domainA.id, { ...config, captchaActive: true }), 'CONFLICT');
    await rejectsCode(primary(B, domainA.id), 'NOT_FOUND');
    const after = await primary(A, domainA.id, {
      ...config,
      captchaActive: true,
      turnstileHostnames: [domainA.domain],
    });
    assert.equal(after.isPrimary, true);
    const site = await resolveStorefrontHost(pool, A.platformHost);
    assert.equal(site.kind === 'FOUND' && site.site.isPrimaryHost, false);
    const { rows } = await q(
      `SELECT count(*)::int AS n FROM outbox_events
        WHERE tenant_id = $1 AND event_type = 'storefront_domain.status_changed'
          AND aggregate_id = $2`,
      [tenantA, domainA.id],
    );
    assert.equal(rows[0].n, 1);
  });

  it('AT-DOM-06: hapus domain utama mengembalikan subdomain platform', async () => {
    const remove = (co, id) =>
      removeDomain(call(co), { domainId: id, idempotencyKey: randomUUID() });
    await rejectsCode(remove(A, A.platformId), 'INVALID_STATE_TRANSITION');
    await rejectsCode(remove(B, domainA.id), 'NOT_FOUND');
    await remove(A, domainA.id);
    const left = await listDomains(call(A), config, { storefrontId: A.storefrontId });
    assert.deepEqual(
      left.map((d) => [d.domain, d.isPrimary]),
      [[A.platformHost, true]],
    );
    const { rows } = await q(
      `SELECT action FROM audit_logs WHERE tenant_id = $1 AND resource_id = $2 ORDER BY action`,
      [tenantA, domainA.id],
    );
    assert.deepEqual(
      [...new Set(rows.map((r) => r.action))],
      [
        'storefront.domain.add',
        'storefront.domain.remove',
        'storefront.domain.set_primary',
        'storefront.domain.verify',
      ],
    );
  });

  it('AT-DOM-01: company lain satu tenant → NOT_FOUND; tanpa izin kelola → FORBIDDEN', async () => {
    const mine = await add(A, host('iso'));
    const read = ['storefront.read@COMPANY'];
    const key = () => ({ domainId: mine.id, idempotencyKey: randomUUID() });
    await rejectsCode(verifyDomain(call(A2), config, { domainId: mine.id }), 'NOT_FOUND');
    await rejectsCode(setPrimaryDomain(call(A2), config, key()), 'NOT_FOUND');
    await rejectsCode(removeDomain(call(A2), key()), 'NOT_FOUND');
    await rejectsCode(verifyDomain(call(A, read), config, { domainId: mine.id }), 'FORBIDDEN');
    await rejectsCode(setPrimaryDomain(call(A, read), config, key()), 'FORBIDDEN');
    await rejectsCode(removeDomain(call(A, read), key()), 'FORBIDDEN');

    // Replay key yang sama: hasil sama, tanpa baris atau audit kedua.
    const removal = key();
    await removeDomain(call(A), removal);
    await removeDomain(call(A), removal);
    const input = {
      storefrontId: A.storefrontId,
      domain: host('ulang'),
      idempotencyKey: randomUUID(),
    };
    const first = await addDomain(call(A), config, input);
    assert.equal((await addDomain(call(A), config, input)).id, first.id);
    await removeDomain(call(A), { domainId: first.id, idempotencyKey: randomUUID() });
  });

  it('AT-DOM-02: dua tenant memeriksa bersamaan → satu VERIFIED, satu IN_USE', async () => {
    await removeDomain(call(B), {
      domainId: (await listDomains(call(B), config, {})).find((d) => d.domainType === 'CUSTOM').id,
      idempotencyKey: randomUUID(),
    });
    const a = await add(A, host('balap'));
    const b = await add(B, host('balap'));
    zone.txt.set(verificationRecordName(a.domain), [a.dnsRecords[0].value, b.dnsRecords[0].value]);
    zone.a.set(a.domain, [IPV4]);
    const results = await Promise.all([verify(A, a.id), verify(B, b.id)]);
    assert.deepEqual(results.map((r) => r.status).sort(), ['PENDING_VERIFICATION', 'VERIFIED']);
    assert.deepEqual(results.map((r) => r.failureReason).sort(), ['IN_USE', null].sort());

    // Klik ganda pada domain yang sama: batas satu menit dipegang kunci baris.
    const pending = results[0].status === 'VERIFIED' ? { co: B, id: b.id } : { co: A, id: a.id };
    await q(`UPDATE storefront_domains SET last_checked_at = NULL WHERE id = $1`, [pending.id]);
    // Baris ditahan dulu supaya kedua permintaan pasti berjalan bersamaan.
    const holder = await admin.connect();
    let running;
    try {
      await holder.query('BEGIN');
      await holder.query(`SELECT 1 FROM storefront_domains WHERE id = $1 FOR UPDATE`, [pending.id]);
      running = Promise.allSettled(
        [0, 1].map(() => verifyDomain(call(pending.co), config, { domainId: pending.id })),
      );
      await delay(500);
    } finally {
      await holder.query('COMMIT');
      holder.release();
    }
    const twice = await running;
    assert.deepEqual(twice.map((r) => r.reason?.code ?? 'OK').sort(), ['OK', 'RATE_LIMITED']);
  });

  it('AT-DOM-02: subdomain platform yang sudah dipakai → CONFLICT provisioning', async () => {
    const userId = randomUUID();
    await q(
      `INSERT INTO users (id, email_normalized, display_name, status) VALUES ($1, $2, 'O', 'ACTIVE')`,
      [userId, `dom-${userId}@example.test`],
    );
    const { rows } = await q(
      `SELECT p.code FROM plans p JOIN tenants t ON t.plan_id = p.id WHERE t.id = $1`,
      [tenantA],
    );
    // Gerbang tenant kedua (3.1.15.11): data uji, bukan review akuntan sungguhan. Status asal
    // dikembalikan agar suite lain di DB yang sama tidak terpengaruh.
    const before = await q(
      `SELECT review_status, accountant_name, accountant_reviewed_at, accountant_report_ref
         FROM posting_policy_versions WHERE version_no = 1`,
    );
    const review = (row) =>
      q(
        `UPDATE posting_policy_versions
            SET review_status = $1, accountant_name = $2, accountant_reviewed_at = $3,
                accountant_report_ref = $4
          WHERE version_no = 1`,
        [
          row.review_status,
          row.accountant_name,
          row.accountant_reviewed_at,
          row.accountant_report_ref,
        ],
      );
    await review({
      review_status: 'ACCOUNTANT_REVIEWED',
      accountant_name: 'Akuntan Sintetis (uji)',
      accountant_reviewed_at: new Date(),
      accountant_report_ref: 'test-fixture',
    });
    try {
      const slug = `ambil-${RUN}`;
      await rejectsCode(
        provisionTenant(admin, {
          idempotencyKey: randomUUID(),
          slug,
          tenantName: 'DOM Ambil',
          planCode: rows[0].code,
          company: { legalName: 'PT Ambil', displayName: 'Ambil' },
          owner: { userId },
          storefront: { name: 'Toko', subdomain: B.platformHost.split('.')[0] },
          correlationId: randomUUID(),
        }),
        'CONFLICT',
      );
    } finally {
      await review(before.rows[0]);
    }
  });

  it('konfigurasi: hostname dinormalkan; nilai tidak sah menggagalkan start', () => {
    const read = (env) => readCustomDomainConfig(env, true);
    assert.deepEqual(read({ TURNSTILE_HOSTNAMES: ' Toko-Ë.com. ,' }).turnstileHostnames, [
      parseCustomDomain('toko-ë.com'),
    ]);
    assert.throws(() => read({ CUSTOM_DOMAIN_CNAME_TARGET: 'https://x.test/y' }));
    assert.throws(() => read({ TURNSTILE_HOSTNAMES: 'a b' }));
  });

  it('grant: app_rw tidak dapat mengubah domain/token atau menghapus subdomain platform', async () => {
    const asApp = async (sql, params) => {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        await c.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantA]);
        await c.query(`SELECT set_config('app.company_id', $1, true)`, [A.companyId]);
        await c.query(sql, params);
      } finally {
        await c.query('ROLLBACK');
        c.release();
      }
    };
    for (const column of ['domain', 'domain_type', 'verification_token', 'storefront_id']) {
      await rejectsCode(
        asApp(`UPDATE storefront_domains SET ${column} = ${column} WHERE id = $1`, [A.platformId]),
        '42501',
      );
    }
    await rejectsCode(
      asApp(`DELETE FROM storefront_domains WHERE id = $1`, [A.platformId]),
      '23001',
    );

    // Role anggota app_rw terkena penjaga yang sama. Dibuat di transaksi yang dibatalkan.
    const c = await admin.connect();
    try {
      await c.query('BEGIN');
      await c.query(`CREATE ROLE dom_member_${RUN} IN ROLE app_rw`);
      await c.query(`SET LOCAL ROLE dom_member_${RUN}`);
      await c.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantA]);
      await c.query(`SELECT set_config('app.company_id', $1, true)`, [A.companyId]);
      await rejectsCode(
        c.query(`DELETE FROM storefront_domains WHERE id = $1`, [A.platformId]),
        '23001',
      );
    } finally {
      await c.query('ROLLBACK');
      c.release();
    }
  });
});

describe('R1a S2c — job domain custom (worker)', () => {
  const identityKey = randomBytes(32);
  const secrets = { identityKey, orderTokenKey: randomBytes(32) };
  const errors = [];
  const options = { onError: (_c, e) => errors.push(e) };
  let tenant;
  let A;
  let domain;

  const row = async (id) =>
    (await q(`SELECT * FROM storefront_domains WHERE id = $1`, [id])).rows[0];
  const events = async (id) =>
    (
      await q(`SELECT payload FROM outbox_events WHERE aggregate_id = $1 ORDER BY recorded_at`, [
        id,
      ])
    ).rows.map((r) => r.payload);
  const audits = async (id) =>
    (
      await q(
        `SELECT after_snapshot->>'status' AS status FROM audit_logs
          WHERE resource_id = $1 AND action = 'storefront.domain.status_changed' ORDER BY created_at, id`,
        [id],
      )
    ).rows.map((r) => r.status);

  before(async () => {
    tenant = await makeTenant('job');
    A = await makeCompany(tenant, 'toko-job');
    domain = await add(A, host('job'));
    zone.txt.set(verificationRecordName(domain.domain), [domain.dnsRecords[0].value]);
    zone.a.set(domain.domain, [IPV4]);
  });

  it('AT-DOM-02: job verifikasi meloloskan domain yang menunggu', async () => {
    await runDomainVerifyJob(pool, config, options);
    assert.deepEqual(errors, []);
    assert.equal((await row(domain.id)).status, 'VERIFIED');
    assert.deepEqual(await audits(domain.id), ['VERIFIED']);
  });

  it('AT-DOM-03 [K]: izin sertifikat hanya untuk VERIFIED/ACTIVE pada toko aktif', async () => {
    const allowed = () => isTlsIssuanceAllowed(pool, domain.domain.toUpperCase());
    assert.equal(await allowed(), true, 'VERIFIED');
    assert.equal((await resolveStorefrontHost(pool, domain.domain)).kind, 'NOT_FOUND');
    for (const status of ['PENDING_VERIFICATION', 'FAILED', 'DISABLED']) {
      await q(`UPDATE storefront_domains SET status = $2 WHERE id = $1`, [domain.id, status]);
      assert.equal(await allowed(), false, status);
    }
    await q(`UPDATE storefront_domains SET status = 'VERIFIED' WHERE id = $1`, [domain.id]);
    await q(`UPDATE storefronts SET status = 'DISABLED' WHERE id = $1`, [A.storefrontId]);
    assert.equal(await allowed(), false, 'toko nonaktif');
    await q(`UPDATE storefronts SET status = 'ACTIVE' WHERE id = $1`, [A.storefrontId]);
    await q(`UPDATE tenants SET status = 'SUSPENDED' WHERE id = $1`, [tenant]);
    assert.equal(await allowed(), true, 'tenant SUSPENDED tetap dilayani');
    await q(`UPDATE tenants SET status = 'OFFBOARDING' WHERE id = $1`, [tenant]);
    assert.equal(await allowed(), true, 'tenant OFFBOARDING tetap dilayani');
    await q(`UPDATE tenants SET status = 'ACTIVE' WHERE id = $1`, [tenant]);
    await q(`UPDATE companies SET status = 'SUSPENDED' WHERE id = $1`, [A.companyId]);
    assert.equal(await allowed(), false, 'company tidak aktif');
    await q(`UPDATE companies SET status = 'ACTIVE' WHERE id = $1`, [A.companyId]);
    assert.equal(await isTlsIssuanceAllowed(pool, host('tidak-ada')), false);
  });

  it('AT-DOM-04 [K]: gagal → TLS_FAILED dan jeda 1 jam; koneksi hanya ke IP platform', async () => {
    const targets = [];
    let ok = false;
    const probe = async (target) => {
      targets.push(target);
      return target.servername === domain.domain && ok;
    };
    const mine = () => targets.filter((t) => t.servername === domain.domain);
    await runDomainActivationJob(pool, config, probe, options);
    assert.equal((await row(domain.id)).status, 'VERIFIED');
    assert.equal((await row(domain.id)).failure_reason, 'TLS_FAILED');
    ok = true;
    await runDomainActivationJob(pool, config, probe, options);
    assert.equal(mine().length, 1, 'belum satu jam');
    await q(
      `UPDATE storefront_domains SET last_tls_attempt_at = now() - interval '61 minutes'
        WHERE id = $1`,
      [domain.id],
    );
    await runDomainActivationJob(pool, config, probe, options);
    assert.deepEqual(errors, []);
    assert.deepEqual(mine().at(-1), { ip: IPV4, servername: domain.domain });
    assert.ok(targets.every((t) => t.ip === IPV4));
    const active = await row(domain.id);
    assert.equal(active.status, 'ACTIVE');
    assert.equal(active.failure_reason, null);
    assert.ok(active.activated_at);
    assert.deepEqual(await audits(domain.id), ['VERIFIED', 'ACTIVE']);
    assert.equal((await events(domain.id)).at(-1).payload.status, 'ACTIVE');
  });

  it('AT-DOM-04: probe TLS asli — hanya sertifikat sah untuk nama itu', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'solva-tls-'));
    let server;
    try {
      const name = 'probe.example.com';
      execFileSync('openssl', [
        ...['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1'],
        ...['-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem')],
        ...['-subj', `/CN=${name}`, '-addext', `subjectAltName=DNS:${name}`],
      ]);
      const cert = readFileSync(join(dir, 'cert.pem'), 'utf8');
      server = createTlsServer({ cert, key: readFileSync(join(dir, 'key.pem')) }, (s) => s.end());
      server.on('tlsClientError', () => {});
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address();
      const at = { ip: '127.0.0.1', servername: name };
      assert.equal(await createTlsProbe({ port, ca: cert })(at), true);
      assert.equal(await createTlsProbe({ port })(at), false, 'rantai tidak tepercaya');
      assert.equal(
        await createTlsProbe({ port, ca: cert })({ ...at, servername: 'lain.example.com' }),
        false,
        'nama tidak cocok',
      );
    } finally {
      server?.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('AT-DOM-05 [K]: hitungan per tanggal, resolver diam, 7 hari → DISABLED dan email', async () => {
    const staff = randomUUID();
    const roleId = randomUUID();
    const email = `dom-${RUN}@contoh.test`;
    await q(
      `INSERT INTO users (id, email_normalized, display_name, status) VALUES ($1, $2, 'Dom', 'ACTIVE')`,
      [staff, email],
    );
    await q(
      `INSERT INTO tenant_memberships (id, tenant_id, user_id, status, created_by)
       VALUES ($1, $2, $3, 'ACTIVE', $3)`,
      [randomUUID(), tenant, staff],
    );
    await q(
      `INSERT INTO company_memberships (id, tenant_id, company_id, user_id, status, created_by)
       VALUES ($1, $2, $3, $4, 'ACTIVE', $4)`,
      [randomUUID(), tenant, A.companyId, staff],
    );
    await q(
      `INSERT INTO roles (id, tenant_id, key, name, created_by) VALUES ($1, $2, $3, $3, $4)`,
      [roleId, tenant, `DOM_${RUN}`, staff],
    );
    await q(
      `INSERT INTO role_permissions (id, tenant_id, role_id, permission_key, scope, created_by)
       VALUES ($1, $2, $3, 'storefront.domain.manage', 'COMPANY', $4)`,
      [randomUUID(), tenant, roleId, staff],
    );
    await q(
      `INSERT INTO role_assignments (id, tenant_id, company_id, user_id, role_id, scope_type, created_by)
       VALUES ($1, $2, $3, $4, $5, 'COMPANY', $4)`,
      [randomUUID(), tenant, A.companyId, staff, roleId],
    );
    await setPrimaryDomain(call(A), config, { domainId: domain.id, idempotencyKey: randomUUID() });

    const unregistered = [];
    const reverify = (cfg = config) =>
      runDomainReverifyJob(pool, cfg, {
        ...options,
        onUnregisteredPrimary: (_c, name) => unregistered.push(name),
      });
    const nextDay = () =>
      q(
        `UPDATE storefront_domains SET last_failure_counted_on = last_failure_counted_on - 1
          WHERE id = $1`,
        [domain.id],
      );
    const failures = async () => (await row(domain.id)).consecutive_verification_failures;

    await reverify({ ...config, captchaActive: true });
    assert.ok(unregistered.includes(domain.domain));
    assert.equal(await failures(), 0);

    zone.a.set(domain.domain, ['198.51.100.7']);
    await reverify();
    await reverify();
    assert.equal(await failures(), 1, 'sekali per tanggal');
    assert.equal((await row(domain.id)).failure_reason, 'NOT_POINTED');
    await nextDay();
    zone.down = true;
    await reverify();
    zone.down = false;
    assert.equal(await failures(), 1, 'resolver diam tidak dihitung');

    zone.a.set(domain.domain, [IPV4]);
    await q(`UPDATE storefront_domains SET last_verified_at = NULL WHERE id = $1`, [domain.id]);
    await reverify();
    assert.ok((await row(domain.id)).last_verified_at, 'waktu verifikasi sukses diperbarui');
    assert.equal(await failures(), 0, 'sukses mengembalikan ke 0');
    assert.equal((await row(domain.id)).failure_reason, null);

    zone.a.set(domain.domain, ['198.51.100.7']);
    for (let day = 1; day <= 6; day += 1) {
      await nextDay();
      await reverify();
      assert.equal(await failures(), day);
      assert.equal((await row(domain.id)).status, 'ACTIVE');
    }
    await nextDay();
    await reverify();
    assert.deepEqual(errors, []);
    const disabled = await row(domain.id);
    assert.equal(disabled.status, 'DISABLED');
    assert.equal(disabled.is_primary, false);
    assert.equal((await row(A.platformId)).is_primary, true, 'subdomain platform kembali utama');
    assert.equal((await audits(domain.id)).at(-1), 'DISABLED');
    assert.equal(await isTlsIssuanceAllowed(pool, domain.domain), false);

    const all = await events(domain.id);
    const notify = all.filter(
      (e) => e.event_name === 'storefront_domain.check_failed' || e.payload.status === 'DISABLED',
    );
    // Satu per rangkaian kegagalan (dua rangkaian) ditambah satu DISABLED.
    assert.deepEqual(
      notify.map((e) => e.event_name.split('.')[1]),
      ['check_failed', 'check_failed', 'status_changed'],
    );
    const activated = all.find((e) => e.payload.status === 'ACTIVE');
    assert.equal(await handleNotificationEvent(pool, identityKey, activated), 'SKIPPED');
    for (const e of notify.slice(1)) {
      assert.deepEqual(await handleNotificationEvent(pool, identityKey, e), { created: 1 });
    }
    const sent = [];
    const sender = {
      send(message) {
        sent.push(message);
        return Promise.resolve({ kind: 'SENT', messageId: `m-${randomUUID()}` });
      },
    };
    await runNotificationSendJob(pool, { sender, secrets });
    const mine = sent.filter((m) => m.to === email);
    assert.equal(mine.length, 2);
    for (const message of mine) {
      assert.ok(message.text.includes(domain.domain), 'nama domain di email');
      assert.ok(!message.text.includes(domain.dnsRecords[0].value), 'tanpa token');
    }
  });
});
