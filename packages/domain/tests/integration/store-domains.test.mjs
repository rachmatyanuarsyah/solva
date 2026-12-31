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
 *   grant      `app_rw` tidak dapat mengubah domain/token atau menghapus subdomain platform.
 *
 * PostgreSQL nyata, data sintetis.
 *   DATABASE_URL=… APP_DATABASE_URL=… pnpm --filter @solva/domain test:store-domains
 */
/* global process */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Pool } from 'pg';
import {
  PLATFORM_DOMAIN,
  addDomain,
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
