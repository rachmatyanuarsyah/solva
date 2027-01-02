/**
 * Konten CMS dan pengaturan SEO — kontrak R1a `20` §3 dan §5, AT-CMS-01 dan AT-CMS-03.
 * AT-CMS-02 (HTML mentah dan skema tautan) diuji di `packages/shared`.
 */
/* global process */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import {
  archiveContent,
  createShippingMethod,
  updateShippingMethod,
  HTML_CACHE_EVENTS,
  findRedirect,
  getArticleList,
  getContent,
  getAnalyticsSettings,
  getContentPage,
  getSitemap,
  getStorefrontShell,
  resolveStorefrontHost,
  getSeoSettings,
  listContent,
  listContentMedia,
  plannedFiles,
  publishContent,
  saveContent,
  saveSeoSettings,
  withResolvedContext,
} from '../../dist/index.js';

const ADMIN_URL = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:5432/solva';
const APP_URL = process.env.APP_DATABASE_URL ?? 'postgres://app_rw:app_rw@127.0.0.1:5432/solva';

const ALL = [
  'cms.read@COMPANY',
  'cms.manage@COMPANY',
  'cms.publish@COMPANY',
  'storefront.read@COMPANY',
  'storefront.manage@COMPANY',
];
const ACTOR = randomUUID();

let admin;
let pool;
let A1;
let A2;
let B1;

const key = () => randomUUID();

function call(company, permissions = ALL) {
  return {
    pool,
    ctx: {
      correlationId: randomUUID(),
      audience: 'STAFF',
      userId: ACTOR,
      tenantId: company.tenantId,
      companyId: company.companyId,
      storefrontId: null,
      customerAccountId: null,
      permissions: new Set(permissions),
      platformRoles: new Set(),
      mfaSatisfied: true,
    },
  };
}

async function makeStorefront(company, name) {
  const id = randomUUID();
  await admin.query(
    `INSERT INTO storefronts (id, tenant_id, company_id, channel_id, name, status, created_by)
     VALUES ($1, $2, $3, $4, $5, 'ACTIVE', $6)`,
    [id, company.tenantId, company.companyId, company.channelId, name, ACTOR],
  );
  return id;
}

async function makeCompany(tenantId) {
  const company = { tenantId, companyId: randomUUID(), channelId: randomUUID() };
  await admin.query(
    `INSERT INTO companies (id, tenant_id, legal_name, display_name, status, created_by)
     VALUES ($1, $2, $3, $3, 'ACTIVE', $4)`,
    [company.companyId, tenantId, `PT CMS ${company.companyId.slice(0, 8)}`, ACTOR],
  );
  await admin.query(
    `INSERT INTO channels (id, tenant_id, company_id, code, name, created_by)
     VALUES ($1, $2, $3, 'WEBSITE', 'Website', $4)`,
    [company.channelId, tenantId, company.companyId, ACTOR],
  );
  company.storefrontId = await makeStorefront(company, 'Toko');
  return company;
}

async function makeTenant() {
  const tenantId = randomUUID();
  const { rows } = await admin.query(
    `INSERT INTO plans (id, code, name) VALUES ($1, $2, 'IT') RETURNING id`,
    [randomUUID(), `CMS_${tenantId.slice(0, 8)}`],
  );
  await admin.query(
    `INSERT INTO tenants (id, slug, name, plan_id, status) VALUES ($1, $2, 'IT', $3, 'ACTIVE')`,
    [tenantId, `cms-${tenantId.slice(0, 8)}`, rows[0].id],
  );
  return tenantId;
}

async function makeImage(company, status = 'READY', purpose = 'CONTENT') {
  const id = randomUUID();
  await admin.query(
    `INSERT INTO media_assets (id, tenant_id, company_id, purpose, object_key, content_type,
        size_bytes, width, height, sha256, status, created_by)
     VALUES ($1, $2, $3, $4, $5, 'image/png', 10, 10, 10, $6, $7, $8)`,
    [
      id,
      company.tenantId,
      company.companyId,
      purpose,
      `k/${id}`,
      id.replaceAll('-', '').padEnd(64, '0'),
      status,
      ACTOR,
    ],
  );
  return id;
}

const rejects = (promise, code, reason) =>
  assert.rejects(promise, (err) => {
    assert.equal(err.code, code, err.message);
    if (reason !== undefined) assert.equal(err.details.reason, reason);
    return true;
  });

const create = (company, fields = {}, permissions) =>
  saveContent(call(company, permissions), {
    storefrontId: fields.storefrontId ?? company.storefrontId,
    kind: 'PAGE',
    title: `Halaman ${randomUUID().slice(0, 8)}`,
    body: 'Isi',
    idempotencyKey: key(),
    ...fields,
  });

const edit = (company, item, fields = {}, permissions) => {
  const source = item.draft ?? item.published;
  return saveContent(call(company, permissions), {
    contentId: item.id,
    expectedUpdatedAt: item.updatedAt,
    title: source.title,
    body: source.body,
    slug: source.slug,
    pageRole: source.pageRole,
    idempotencyKey: key(),
    ...fields,
  });
};

const transition = (fn) => (company, item, permissions) =>
  fn(call(company, permissions), {
    contentId: item.id,
    expectedUpdatedAt: item.updatedAt,
    idempotencyKey: key(),
  });
const publish = transition(publishContent);
const archive = transition(archiveContent);

const redirect = (company, path, storefrontId = company.storefrontId) =>
  withResolvedContext(pool, call(company).ctx, (tx) => findRedirect(tx, { storefrontId, path }));

before(async () => {
  admin = new Pool({ connectionString: ADMIN_URL, max: 2 });
  pool = new Pool({ connectionString: APP_URL, max: 4 });
  const tenantA = await makeTenant();
  A1 = await makeCompany(tenantA);
  A2 = await makeCompany(tenantA);
  B1 = await makeCompany(await makeTenant());
});

after(async () => {
  await pool?.end();
  await admin?.end();
});

describe('S2d konten', () => {
  it('AT-CMS-01: perubahan tidak mengubah yang terbit sebelum diterbitkan', async () => {
    const draft = await create(A1, { title: 'Tentang Kami', body: 'Versi 1' });
    assert.equal(draft.status, 'DRAFT');
    assert.equal(draft.published, null);
    assert.equal(draft.slug, null);
    const live = await publish(A1, draft);
    assert.equal(live.status, 'PUBLISHED');
    assert.equal(live.slug, 'tentang-kami');
    assert.equal(live.draft, null);

    const edited = await edit(A1, live, { body: 'Versi 2', slug: 'profil' });
    assert.equal(edited.published.body, 'Versi 1');
    assert.equal(edited.draft.body, 'Versi 2');
    // Alamat publik belum berubah dan tidak ada redirect.
    assert.equal(edited.slug, 'tentang-kami');
    assert.equal(await redirect(A1, '/halaman/tentang-kami'), null);
  });

  it('AT-CMS-01: izin diperiksa per aksi', async () => {
    const draft = await create(A1);
    await rejects(create(A1, {}, ['cms.read@COMPANY']), 'FORBIDDEN');
    await rejects(publish(A1, draft, ['cms.read@COMPANY', 'cms.manage@COMPANY']), 'FORBIDDEN');
    const live = await publish(A1, draft);
    await rejects(archive(A1, live, ['cms.manage@COMPANY']), 'FORBIDDEN');
    await rejects(listContent(call(A1, []), {}), 'FORBIDDEN');
    await rejects(
      saveSeoSettings(call(A1, ['cms.publish@COMPANY']), {
        storefrontId: A1.storefrontId,
        homeTitle: 'X',
        homeDescription: null,
        blockAiCrawlers: false,
        idempotencyKey: key(),
      }),
      'FORBIDDEN',
    );
  });

  it('AT-CMS-01: terisolasi antar tenant, company, dan toko', async () => {
    const item = await create(A1, { slug: 'rahasia' });
    for (const other of [A2, B1]) {
      await rejects(getContent(call(other), { contentId: item.id }), 'NOT_FOUND');
      await rejects(edit(other, item), 'NOT_FOUND');
      await rejects(publish(other, item), 'NOT_FOUND');
      await rejects(create(other, { storefrontId: A1.storefrontId }), 'NOT_FOUND');
      await rejects(listContent(call(other), { storefrontId: A1.storefrontId }), 'NOT_FOUND');
    }
    const second = await makeStorefront(A1, 'Toko Dua');
    const list = await listContent(call(A1), { storefrontId: second });
    assert.equal(list.items.length, 0);
    // Alamat yang sama boleh dipakai toko lain, dan redirect tetap per toko.
    const first = await publish(A1, await create(A1, { slug: 'kontak' }));
    await publish(A1, await create(A1, { storefrontId: second, slug: 'kontak' }));
    await archive(A1, first);
    assert.deepEqual(await redirect(A1, '/halaman/kontak'), { status: 410 });
    assert.equal(await redirect(A1, '/halaman/kontak', second), null);
  });

  it('AT-CMS-03: slug berubah → 301 satu langkah; diarsipkan → 410', async () => {
    let item = await publish(A1, await create(A1, { kind: 'ARTICLE', slug: 'satu' }));
    item = await publish(A1, await edit(A1, item, { slug: 'dua' }));
    item = await publish(A1, await edit(A1, item, { slug: 'tiga' }));
    assert.deepEqual(await redirect(A1, '/blog/satu'), { status: 301, to: '/blog/tiga' });
    assert.deepEqual(await redirect(A1, '/blog/dua'), { status: 301, to: '/blog/tiga' });
    const gone = await archive(A1, item);
    assert.deepEqual(await redirect(A1, '/blog/satu'), { status: 410 });
    assert.deepEqual(await redirect(A1, '/blog/tiga'), { status: 410 });
    await publish(A1, gone);
    assert.equal(await redirect(A1, '/blog/tiga'), null);
  });

  it('AT-CMS-03: slug terbit unik; slug lama milik konten lain tidak dibelokkan', async () => {
    const old = await publish(A1, await create(A1, { slug: 'promo' }));
    await rejects(
      publish(A1, await create(A1, { slug: 'promo' })),
      'VALIDATION_FAILED',
      'SLUG_TAKEN',
    );
    const archived = await archive(A1, old);
    await publish(A1, await create(A1, { slug: 'promo' }));
    await publish(A1, await edit(A1, archived, { slug: 'promo-lama' }));
    assert.equal(await redirect(A1, '/halaman/promo'), null);
  });

  it('AT-CMS-03: satu halaman per peran per toko', async () => {
    await publish(A1, await create(A1, { pageRole: 'RETURN' }));
    const second = await create(A1, { pageRole: 'RETURN' });
    await rejects(publish(A1, second), 'VALIDATION_FAILED', 'ROLE_TAKEN');
    await rejects(create(A1, { kind: 'ARTICLE', pageRole: 'PRIVACY' }), 'VALIDATION_FAILED');
  });

  it('gambar: hanya gambar konten milik sendiri, dan siap saat diterbitkan', async () => {
    for (const id of [await makeImage(A2), await makeImage(A1, 'READY', 'PRODUCT')]) {
      await rejects(
        create(A1, { body: `![a](media:${id})` }),
        'VALIDATION_FAILED',
        'IMAGE_NOT_FOUND',
      );
      await rejects(create(A1, { coverAssetId: id }), 'VALIDATION_FAILED', 'IMAGE_NOT_FOUND');
    }
    const pending = await makeImage(A1, 'PENDING');
    const draft = await create(A1, { body: `![a](media:${pending})` });
    await rejects(publish(A1, draft), 'VALIDATION_FAILED', 'IMAGE_NOT_READY');
    const images = await listContentMedia(call(A1));
    assert.ok(images.some((i) => i.mediaAssetId === pending));
    assert.equal((await listContentMedia(call(B1))).length, 0);
  });

  it('versi lama ditolak; kunci idempotency mengulang hasil', async () => {
    const draft = await create(A1);
    await edit(A1, draft);
    await rejects(publish(A1, draft), 'CONFLICT');
    await rejects(edit(A1, draft), 'CONFLICT');
    const input = {
      storefrontId: A1.storefrontId,
      kind: 'PAGE',
      title: 'Sekali',
      body: '',
      idempotencyKey: key(),
    };
    const first = await saveContent(call(A1), input);
    assert.equal((await saveContent(call(A1), input)).id, first.id);
  });

  it('SEO toko, audit, dan event cache tercatat tanpa isi', async () => {
    const saved = await saveSeoSettings(call(A1), {
      storefrontId: A1.storefrontId,
      homeTitle: 'Toko Kopi',
      homeDescription: '',
      blockAiCrawlers: true,
      idempotencyKey: key(),
    });
    assert.deepEqual(saved, {
      homeTitle: 'Toko Kopi',
      homeDescription: null,
      blockAiCrawlers: true,
    });
    assert.deepEqual(await getSeoSettings(call(A1), { storefrontId: A1.storefrontId }), saved);
    const live = await publish(A1, await create(A1, { body: 'ISI-RAHASIA-123' }));
    await archive(A1, live);
    const audit = await admin.query(
      `SELECT action, after_snapshot::text AS after FROM audit_logs
        WHERE company_id = $1 AND resource_id = ANY($2::uuid[])`,
      [A1.companyId, [live.id, A1.storefrontId]],
    );
    for (const action of ['save', 'publish', 'archive']) {
      assert.ok(
        audit.rows.some((r) => r.action === `cms.content.${action}`),
        action,
      );
    }
    assert.ok(audit.rows.some((r) => r.action === 'cms.seo.save'));
    assert.ok(!audit.rows.some((r) => r.after.includes('ISI-RAHASIA')));
    const events = await admin.query(
      `SELECT DISTINCT event_type FROM outbox_events WHERE company_id = $1`,
      [A1.companyId],
    );
    const names = events.rows.map((r) => r.event_type);
    for (const name of ['content.published', 'content.archived', 'storefront.seo_updated']) {
      assert.ok(names.includes(name), name);
    }
  });

  it('ekspor data: hanya revisi yang sedang terbit', async () => {
    const live = await publish(A1, await create(A1, { body: 'TERBIT' }));
    await edit(A1, live, { body: 'DRAF-BELUM-TERBIT' });
    const gone = await publish(A1, await create(A1, { body: 'DIARSIPKAN' }));
    await archive(A1, gone);
    const file = plannedFiles(['content']).find((f) => f.table === 'content_revisions');
    const rows = await withResolvedContext(pool, call(A1).ctx, async (tx) => {
      const found = await tx.query(
        `SELECT body FROM content_revisions WHERE content_item_id = ANY($1::uuid[]) AND ${file.where}`,
        [[live.id, gone.id]],
      );
      return found.rows;
    });
    assert.deepEqual(rows, [{ body: 'TERBIT' }]);
  });

  it('AT-CMS-03: terbit ulang tidak merebut redirect milik konten lain', async () => {
    const a = await archive(A1, await publish(A1, await create(A1, { slug: 'musim' })));
    let b = await publish(A1, await create(A1, { slug: 'musim' }));
    b = await publish(A1, await edit(A1, b, { slug: 'musim-baru' }));
    await publish(A1, await edit(A1, a, { slug: 'musim-lama' }));
    assert.deepEqual(await redirect(A1, '/halaman/musim'), {
      status: 301,
      to: '/halaman/musim-baru',
    });
    await archive(A1, b);
    assert.deepEqual(await redirect(A1, '/halaman/musim'), { status: 410 });
  });

  it('AT-CMS-03: sesudah terbit ulang, semua alamat lama menuju alamat sekarang', async () => {
    let item = await publish(A1, await create(A1, { slug: 'c1' }));
    item = await publish(A1, await edit(A1, item, { slug: 'c2' }));
    await publish(A1, await archive(A1, item));
    assert.deepEqual(await redirect(A1, '/halaman/c1'), { status: 301, to: '/halaman/c2' });
    assert.equal(await redirect(A1, '/halaman/c2'), null);
  });

  it('judul panjang tanpa slug dapat disimpan; isi melebihi batas byte ditolak per field', async () => {
    const draft = await create(A1, { title: `${'a'.repeat(119)} bcd` });
    assert.equal(draft.draft.slug, 'a'.repeat(119));
    await rejects(create(A1, { body: '界'.repeat(20_000) }), 'VALIDATION_FAILED');
  });

  async function siteOf(company, storefrontId) {
    const host = `cms-${storefrontId.slice(0, 12)}.sf.test`;
    await admin.query(
      `INSERT INTO storefront_domains (id, tenant_id, company_id, storefront_id, domain,
          domain_type, status, is_primary, verified_at, activated_at, created_by)
       VALUES ($1, $2, $3, $4, $5, 'PLATFORM_SUBDOMAIN', 'ACTIVE', true, now(), now(), $6)`,
      [randomUUID(), company.tenantId, company.companyId, storefrontId, host, ACTOR],
    );
    const found = await resolveStorefrontHost(pool, host);
    assert.equal(found.kind, 'FOUND');
    return { pool, site: found.site, correlationId: randomUUID() };
  }

  async function publicCompany() {
    const company = await makeCompany(A1.tenantId);
    company.sf = await siteOf(company, company.storefrontId);
    return company;
  }

  it('AT-CMS-01: publik hanya melihat revisi terbit milik tokonya', async () => {
    const c = await publicCompany();
    const other = await makeStorefront(c, 'Toko lain');
    const otherSite = await siteOf(c, other);
    let item = await publish(c, await create(c, { slug: 'retur', body: 'TERBIT' }));
    await edit(c, item, { title: 'JUDUL-DRAF', body: 'DRAF', slug: 'retur-baru' });
    await create(c, { slug: 'belum' });

    const found = await getContentPage(c.sf, 'PAGE', { slug: 'retur' });
    assert.equal(found.content.body, 'TERBIT');
    assert.ok(!JSON.stringify(found).includes('DRAF'));
    for (const slug of ['retur-baru', 'belum']) {
      assert.equal((await getContentPage(c.sf, 'PAGE', { slug })).kind, 'NOT_FOUND', slug);
    }
    assert.equal((await getContentPage(otherSite, 'PAGE', { slug: 'retur' })).kind, 'NOT_FOUND');
    assert.equal((await getContentPage(c.sf, 'ARTICLE', { slug: 'retur' })).kind, 'NOT_FOUND');

    item = await getContent(call(c), { contentId: item.id });
    await archive(c, item);
    assert.equal((await getContentPage(c.sf, 'PAGE', { slug: 'retur' })).kind, 'GONE');
  });

  it('AT-SEO-02: daftar artikel, tautan kebijakan, dan sitemap hanya memuat yang terbit', async () => {
    const c = await publicCompany();
    const other = await siteOf(c, await makeStorefront(c, 'Toko lain'));
    await publish(c, await create(c, { kind: 'ARTICLE', slug: 'a-satu' }));
    await publish(c, await create(c, { kind: 'ARTICLE', slug: 'a-dua' }));
    await create(c, { kind: 'ARTICLE', slug: 'a-draf' });
    await publish(c, await create(c, { slug: 'privasi-toko', pageRole: 'PRIVACY' }));

    const list = await getArticleList(c.sf, {});
    assert.equal(list.total, 2);
    assert.deepEqual(
      list.articles.map((a) => a.slug),
      ['a-dua', 'a-satu'],
    );
    assert.deepEqual(
      (await getStorefrontShell(c.sf)).policies.map((p) => [p.role, p.slug]),
      [['PRIVACY', 'privasi-toko']],
    );
    const paths = async (sf, input, size) =>
      (await getSitemap(sf, input, size)).entries.map((e) => e.path);
    const all = ['/', '/blog', '/blog/a-dua', '/blog/a-satu', '/halaman/privasi-toko'];
    assert.deepEqual(await paths(c.sf, {}, 100), all);
    // Dipotong per halaman: tidak ada yang hilang atau ganda.
    const paged = [];
    for (const page of [1, 2, 3]) paged.push(...(await paths(c.sf, { page }, 2)));
    assert.deepEqual(paged, all);
    assert.deepEqual(await getSitemap(c.sf, {}, 2), { kind: 'INDEX', pages: 3 });
    // Menyimpan draf tidak mengubah lastmod.
    const before = (await getSitemap(c.sf, {}, 100)).entries;
    const live = (await listContent(call(c), { storefrontId: c.storefrontId })).items.find(
      (x) => x.slug === 'a-satu',
    );
    await edit(c, await getContent(call(c), { contentId: live.id }), { body: 'draf' });
    assert.deepEqual((await getSitemap(c.sf, {}, 100)).entries, before);
    assert.deepEqual(await paths(other, {}, 100), ['/']);
    assert.deepEqual((await getStorefrontShell(other)).policies, []);
  });

  it('AT-SEO-02: pengaturan blokir crawler AI terbaca publik per toko', async () => {
    const c = await publicCompany();
    assert.equal((await getStorefrontShell(c.sf)).blockAiCrawlers, false);
    await saveSeoSettings(call(c), {
      storefrontId: c.storefrontId,
      blockAiCrawlers: true,
      idempotencyKey: key(),
    });
    assert.equal((await getStorefrontShell(c.sf)).blockAiCrawlers, true);
  });

  it('analytics menawarkan alamat halaman privasi terbit, hanya untuk tokonya', async () => {
    const c = await publicCompany();
    const settings = () =>
      getAnalyticsSettings({
        ...call(c, ['analytics.read@COMPANY']),
        analytics: { environment: 'staging', secretKey: undefined },
      });
    const own = async () =>
      (await settings()).storefronts.find((s) => s.storefrontId === c.storefrontId);
    assert.equal((await own()).privacyPageUrl, null);
    const item = await publish(c, await create(c, { slug: 'privasi', pageRole: 'PRIVACY' }));
    const primaryDomain = `cms-${c.storefrontId.slice(0, 12)}.sf.test`;
    assert.equal((await own()).privacyPageUrl, `https://${primaryDomain}/halaman/privasi`);
    assert.equal((await own()).privacyPolicyUrl, null);
    await archive(c, item);
    assert.equal((await own()).privacyPageUrl, null);
  });

  it('perubahan ongkir memancarkan event yang membersihkan cache halaman', async () => {
    const c = await makeCompany(A1.tenantId);
    const method = await createShippingMethod(call(c), {
      storefrontId: c.storefrontId,
      code: 'REG',
      name: 'Reguler',
      methodType: 'FLAT_RATE',
      flatFee: '10000',
      idempotencyKey: key(),
    });
    await updateShippingMethod(call(c), {
      shippingMethodId: method.id,
      flatFee: '12000',
      expectedUpdatedAt: method.updatedAt,
      idempotencyKey: key(),
    });
    const { rows } = await admin.query(
      `SELECT event_type FROM outbox_events WHERE company_id = $1 AND aggregate_id = $2`,
      [c.companyId, method.id],
    );
    assert.deepEqual(
      rows.map((r) => r.event_type),
      ['shipping_method.changed', 'shipping_method.changed'],
    );
    assert.ok(HTML_CACHE_EVENTS.has('shipping_method.changed'));
  });
});
