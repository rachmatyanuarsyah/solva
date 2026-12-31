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
import { Pool } from 'pg';
import {
  PLATFORM_DOMAIN,
  addDomain,
  listDomains,
  parseCustomDomain,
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
  });
});
