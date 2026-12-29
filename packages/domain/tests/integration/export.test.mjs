/**
 * R1a S10c PR 2 — ekspor data company (kontrak docs/contracts/r1a/16-kontrak-audit-ekspor.md §4–§6;
 * FR-008, DEC-R1A-108..122).
 *
 *   AT-EXP-01 [K]  Isi ZIP cocok dengan database walau ada posting selama ekspor.
 *   AT-EXP-02 [K]  Hak pemohon saat meminta, menjalankan, dan mengunduh.
 *   AT-EXP-03 [K]  Setiap tabel dan kolom schema diputuskan; setiap kolom diisi penanda, lalu
 *                  diperiksa jenis data mana yang mengeluarkannya, juga per role bawaan.
 *   AT-EXP-04 [K]  Penjaga database: transisi, RLS, FK, grant, satu pekerjaan aktif, idempotency.
 *   AT-EXP-05 [K]  Klaim, percobaan ulang, percobaan yang kalah, dan pembersihan objek.
 *   AT-EXP-06      Kedaluwarsa, penghapusan yang diulang, batas unduhan.
 *   AT-EXP-07      Tanpa bucket.
 *   AT-EXP-08      Pelindung formula dan pengutipan CSV (memori diukur terpisah, dicatat di PR).
 *
 * Data sintetis. Prasyarat: migration 0001…0031, role app_rw.
 */
/* global process, Buffer, AbortController, setTimeout, clearTimeout */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join as path } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { Pool } from 'pg';
import {
  EXPORT_DATASETS,
  EXPORT_DATASET_KEYS,
  EXPORT_TABLES,
  EXPORT_TEMP_PREFIX,
  MemoryObjectStore,
  STRICT_POLICY_GATE,
  approveAdjustment,
  approveManualJournal,
  configurePolicyGate,
  createAdjustment,
  createManualJournal,
  ensureCompanyAccounting,
  ensureCompanyWarehouses,
  exportDownloadUrl,
  exportOptions,
  listExports,
  loadActorGrants,
  provisionTenant,
  removeStaleExportFiles,
  requestExport,
  runExportCleanup,
  runNextExport,
  seedRegistry,
  submitAdjustment,
  submitManualJournal,
} from '../../dist/index.js';
import { writeExport } from '../../dist/export/write.js';

const ADMIN_URL = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:5432/solva';
const APP_URL = process.env.APP_DATABASE_URL ?? 'postgres://app_rw:app_rw@127.0.0.1:5432/solva';
const PLAN = `EXP-${randomUUID().slice(0, 8)}`;

let admin;
let pool;
/** Satu koneksi, seperti loop worker di produksi. */
let workerPool;
let dir;
const key = () => randomUUID();
const q = (sql, params) => admin.query(sql, params);

async function rejectsCode(promise, code, reason) {
  await assert.rejects(promise, (err) => {
    assert.equal(err.code, code, err.message);
    if (reason !== undefined) assert.equal(err.details?.reason, reason);
    return true;
  });
}

async function makeUser(name) {
  const id = key();
  await q(
    `INSERT INTO users (id, email_normalized, display_name, status) VALUES ($1, $2, $3, 'ACTIVE')`,
    [id, `exp-${id.slice(0, 8)}@contoh.test`, name],
  );
  return id;
}

async function join(t, userId, companyIds) {
  await q(
    `INSERT INTO tenant_memberships (id, tenant_id, user_id, status, created_by)
     VALUES ($1, $2, $3, 'ACTIVE', $3) ON CONFLICT (tenant_id, user_id) DO NOTHING`,
    [key(), t.tenantId, userId],
  );
  for (const c of companyIds) {
    await q(
      `INSERT INTO company_memberships (id, tenant_id, company_id, user_id, status, created_by)
       VALUES ($1, $2, $3, $4, 'ACTIVE', $4)`,
      [key(), t.tenantId, c, userId],
    );
  }
}

const assign = (t, userId, role, companyId = null) =>
  q(
    `INSERT INTO role_assignments (id, tenant_id, company_id, user_id, role_id, scope_type, created_by)
     SELECT $1, $2, $3, $4, id, $5, $4 FROM roles WHERE tenant_id = $2 AND key = $6`,
    [key(), t.tenantId, companyId, userId, companyId === null ? 'TENANT' : 'COMPANY', role],
  );

/** Panggilan dengan izin nyata dari role, seperti `resolveContext`. */
async function as(t, userId, store = new MemoryObjectStore(true), companyId = t.a) {
  const c = await pool.connect();
  let grants;
  try {
    await c.query('BEGIN');
    await c.query(`SELECT set_config('app.tenant_id', $1, true)`, [t.tenantId]);
    ({ grants } = await loadActorGrants(c, t.tenantId, userId, { companyId }));
  } finally {
    await c.query('ROLLBACK');
    c.release();
  }
  return {
    pool,
    store,
    ctx: {
      correlationId: key(),
      audience: 'STAFF',
      userId,
      tenantId: t.tenantId,
      companyId,
      storefrontId: null,
      customerAccountId: null,
      permissions: new Set(grants.map((g) => `${g.permissionKey}@${g.scope}`)),
      platformRoles: new Set(),
      mfaSatisfied: true,
    },
  };
}

async function tenant() {
  const owner = await makeUser('Olivia Owner');
  const slug = `exp-${key().slice(0, 8)}`;
  const p = await provisionTenant(admin, {
    idempotencyKey: key(),
    slug,
    tenantName: 'Tenant Ekspor',
    planCode: PLAN,
    company: { legalName: 'PT Ekspor', displayName: 'Toko A' },
    owner: { userId: owner },
    storefront: { name: 'Toko', subdomain: slug },
    correlationId: key(),
  });
  const b = key();
  await q(
    `INSERT INTO companies (id, tenant_id, legal_name, display_name, status, created_by)
     VALUES ($1, $2, 'PT B', 'Toko B', 'ACTIVE', $3)`,
    [b, p.tenantId, owner],
  );
  const c = await admin.connect();
  try {
    await c.query('BEGIN');
    const scope = { tenantId: p.tenantId, companyId: b, createdBy: owner };
    await ensureCompanyWarehouses(c, scope);
    await ensureCompanyAccounting(c, scope);
    await c.query('COMMIT');
  } finally {
    c.release();
  }
  return { tenantId: p.tenantId, a: p.companyId, b, owner };
}

/** Kebijakan posting disahkan, supaya stok dan jurnal dapat diposting. */
async function openBooks(t) {
  await q(
    `INSERT INTO company_policy_approvals (id, tenant_id, company_id, policy_version_id, approval_kind,
        approved_by, signer_title, build_ref, checklist_ref, created_by)
     SELECT $1, $2, $3, id, 'INTERNAL', $4, 'Direktur', 'uji', 'uji', $4
       FROM posting_policy_versions WHERE version_no = 1`,
    [key(), t.tenantId, t.a, t.owner],
  );
}

async function sku(t, name = 'Bubuk') {
  const [uom, product, id] = [key(), key(), key()];
  await q(
    `INSERT INTO uoms (id, tenant_id, company_id, code, name, created_by)
     VALUES ($1, $2, $3, $4, 'Pcs', $5)`,
    [uom, t.tenantId, t.a, `P${uom.slice(0, 6).toUpperCase()}`, t.owner],
  );
  await q(
    `INSERT INTO products (id, tenant_id, company_id, name, slug, status, created_by)
     VALUES ($1, $2, $3, $4, $5, 'ACTIVE', $6)`,
    [product, t.tenantId, t.a, name, `p-${product}`, t.owner],
  );
  await q(
    `INSERT INTO skus (id, tenant_id, company_id, product_id, sku_code, name, base_uom_id, status,
                       track_inventory, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'ACTIVE', true, $8)`,
    [id, t.tenantId, t.a, product, `SKU-${id.slice(0, 8)}`, name, uom, t.owner],
  );
  return id;
}

/** Stok masuk lewat adjustment: menulis movement, ledger biaya, dan jurnal. */
async function stockIn(t, skuId, qty, cost) {
  const o = await as(t, t.owner);
  const { rows } = await q(`SELECT id FROM warehouses WHERE company_id = $1 AND is_default`, [t.a]);
  let a = await createAdjustment(o, {
    warehouseId: rows[0].id,
    reason: 'FOUND',
    lines: [{ skuId, quantityDelta: qty, fallbackUnitCost: cost }],
    idempotencyKey: key(),
  });
  for (const fn of [submitAdjustment, approveAdjustment])
    a = await fn(o, {
      adjustmentId: a.id,
      expectedUpdatedAt: a.updatedAt,
      idempotencyKey: key(),
    });
}

/** Ubah baris melewati trigger (superuser), untuk memajukan waktu. */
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
const dueNow = (id) =>
  force(`UPDATE export_jobs SET claimed_until = now() - interval '1 second' WHERE id = $1`, [id]);
const jobRow = async (id) => (await q(`SELECT * FROM export_jobs WHERE id = $1`, [id])).rows[0];
const objectsOf = async (id) =>
  (
    await q(
      `SELECT attempt, object_key, deleted_at IS NOT NULL AS deleted FROM export_objects
        WHERE export_job_id = $1 ORDER BY attempt`,
      [id],
    )
  ).rows;
const request = async (call, datasets) =>
  (await requestExport(call, { datasets, idempotencyKey: key() })).id;
const run = (store, extra = {}) => runNextExport(workerPool, { store, tempDir: dir, ...extra });

/** Isi ZIP lewat direktori pusatnya. */
function unzip(bytes) {
  const end = bytes.lastIndexOf(Buffer.from('504b0506', 'hex'));
  let at = bytes.readUInt32LE(end + 16);
  const files = new Map();
  for (let n = bytes.readUInt16LE(end + 10); n > 0; n -= 1) {
    const [method, size, nameLen, extraLen, commentLen, local] = [
      bytes.readUInt16LE(at + 10),
      bytes.readUInt32LE(at + 20),
      bytes.readUInt16LE(at + 28),
      bytes.readUInt16LE(at + 30),
      bytes.readUInt16LE(at + 32),
      bytes.readUInt32LE(at + 42),
    ];
    const start = local + 30 + bytes.readUInt16LE(local + 26) + bytes.readUInt16LE(local + 28);
    const data = bytes.subarray(start, start + size);
    files.set(
      bytes.toString('utf8', at + 46, at + 46 + nameLen),
      method === 0 ? data : inflateRawSync(data),
    );
    at += 46 + nameLen + extraLen + commentLen;
  }
  return files;
}

function parseCsv(bytes) {
  const s = bytes.toString('utf8');
  assert.equal(s[0], '\uFEFF', 'BOM');
  const rows = [[]];
  let cell = '';
  let quoted = false;
  for (let i = 1; i < s.length; i += 1) {
    const ch = s[i];
    if (quoted) {
      if (ch !== '"') cell += ch;
      else if (s[i + 1] === '"') {
        cell += '"';
        i += 1;
      } else quoted = false;
    } else if (ch === '"') quoted = true;
    else if (ch === ',' || ch === '\r') {
      rows.at(-1).push(cell);
      cell = '';
      if (ch === '\r') {
        i += 1;
        if (i + 1 < s.length) rows.push([]);
      }
    } else cell += ch;
  }
  const [head, ...body] = rows;
  return body.map((r) => Object.fromEntries(head.map((h, i) => [h, r[i]])));
}

before(async () => {
  admin = new Pool({ connectionString: ADMIN_URL, max: 4 });
  pool = new Pool({ connectionString: APP_URL, max: 4 });
  workerPool = new Pool({ connectionString: APP_URL, max: 1 });
  dir = await mkdtemp(path(tmpdir(), 'exp-uji-'));
  configurePolicyGate(STRICT_POLICY_GATE);
  await seedRegistry(admin);
  // Gerbang tenant kedua (DEF-R1A-30): data uji, bukan review akuntan sungguhan.
  await q(
    `UPDATE posting_policy_versions
        SET review_status = 'ACCOUNTANT_REVIEWED', accountant_name = 'Akuntan Sintetis (uji)',
            accountant_reviewed_at = coalesce(accountant_reviewed_at, now()),
            accountant_report_ref = 'test-fixture'
      WHERE version_no = 1`,
  );
  await q(`INSERT INTO plans (id, code, name) VALUES ($1, $2, 'Ekspor')`, [key(), PLAN]);
  // Sisa antrean dari run yang terputus akan dikerjakan lebih dulu; tutup.
  await force(
    `UPDATE export_jobs SET status = 'FAILED', attempts = greatest(attempts, 1),
        claimed_until = coalesce(claimed_until, now()), finished_at = now(), error_code = 'INTERNAL'
      WHERE status IN ('QUEUED', 'RUNNING')`,
    [],
  );
});

after(async () => {
  await rm(dir, { recursive: true, force: true });
  await pool?.end();
  await workerPool?.end();
  await admin?.end();
});

describe('S10c ekspor: isi', () => {
  it('AT-EXP-03: setiap tabel dan kolom schema diputuskan tepat sekali', async () => {
    const { rows } = await q(
      `SELECT c.relname AS "table", a.attname AS "column", t.typname AS type
         FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid
         JOIN pg_type t ON t.oid = a.atttypid
        WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p')
          AND NOT c.relispartition AND a.attnum > 0 AND NOT a.attisdropped`,
    );
    const problems = [];
    const schema = new Map();
    for (const r of rows) {
      const cols = schema.get(r.table) ?? new Map();
      cols.set(r.column, r.type);
      schema.set(r.table, cols);
    }
    for (const t of schema.keys())
      if (EXPORT_TABLES[t] === undefined) problems.push(`tabel ${t} belum diputuskan`);
    for (const [t, spec] of Object.entries(EXPORT_TABLES)) {
      const cols = schema.get(t);
      if (cols === undefined) problems.push(`tabel ${t} tidak ada`);
      if (cols === undefined || typeof spec === 'string') continue;
      if (!cols.has('tenant_id') || !cols.has('company_id')) problems.push(`${t} tanpa company`);
      const out = new Set();
      for (const f of spec.files) {
        for (const c of f.columns.split(' ')) {
          out.add(c);
          if (cols.get(c) === 'jsonb') problems.push(`${t}.${c}: jsonb wajib per kunci`);
        }
        for (const [c] of Object.values(f.json ?? {})) out.add(c);
        for (const c of Object.values(f.last4 ?? {})) out.add(c);
      }
      for (const c of out) if (!cols.has(c)) problems.push(`${t}.${c} tidak ada di schema`);
      for (const c of Object.keys(spec.skip ?? {})) {
        if (!cols.has(c)) problems.push(`${t}.${c} (skip) tidak ada di schema`);
        if (out.has(c)) problems.push(`${t}.${c} ikut sekaligus dilewati`);
      }
      for (const c of cols.keys())
        if (!['tenant_id', 'company_id'].includes(c) && !out.has(c) && !(c in (spec.skip ?? {})))
          problems.push(`${t}.${c} belum diputuskan`);
    }
    assert.deepEqual(problems, []);
  });

  it('AT-EXP-03: setiap kunci jsonb yang ada di database diputuskan', async () => {
    const problems = [];
    for (const [t, spec] of Object.entries(EXPORT_TABLES)) {
      if (typeof spec === 'string') continue;
      const taken = {};
      for (const f of spec.files)
        for (const [c, ...keys] of Object.values(f.json ?? {}))
          (taken[c] ??= new Set()).add(keys.join('.'));
      for (const [c, paths] of Object.entries(taken)) {
        const known = new Set([...paths, ...Object.keys(spec.skipKeys?.[c] ?? {})]);
        const parents = new Set(
          [...known].filter((k) => k.includes('.')).map((k) => k.split('.')[0]),
        );
        const { rows } = await q(
          `SELECT DISTINCT e.key AS k1,
                  CASE WHEN e.key = ANY($1) THEN x.k2 END AS k2
             FROM ${t}, jsonb_each(${c}) e
             LEFT JOIN LATERAL (SELECT jsonb_object_keys(e.value) AS k2
                                 WHERE jsonb_typeof(e.value) = 'object') x ON true`,
          [[...parents]],
        );
        for (const { k1, k2 } of rows) {
          if (parents.has(k1) && k2 === null) continue;
          const name = k2 === null ? k1 : `${k1}.${k2}`;
          if (!known.has(name)) problems.push(`${t}.${c}: ${name}`);
        }
      }
    }
    assert.deepEqual(problems, []);
  });

  it('AT-EXP-03: penanda di setiap kolom hanya keluar di jenis data yang boleh', async () => {
    // Salinan setiap tabel tanpa CHECK, FK, atau trigger; setiap sel berisi penanda kolomnya.
    const t = await tenant();
    const c = await admin.connect();
    /** penanda → `tabel.kolom` atau `tabel.kolom.kunci`. */
    const marks = new Map();
    const out = {};
    let n = 0;
    const mark = (name, numeric = false) => {
      n += 1;
      const m = numeric ? String(7_000_000 + n) : `Z${String(n).padStart(6, '0')}Z`;
      marks.set(m, name);
      return m;
    };
    try {
      await c.query('BEGIN');
      await c.query('CREATE SCHEMA exp_marks');
      const { rows: cols } = await c.query(
        `SELECT c.relname AS t, a.attname AS col, ty.typname AS type,
                information_schema._pg_numeric_precision(a.atttypid, a.atttypmod) AS prec,
                information_schema._pg_numeric_scale(a.atttypid, a.atttypmod) AS scale
           FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid JOIN pg_type ty ON ty.oid = a.atttypid
          WHERE c.relnamespace = 'public'::regnamespace AND c.relname = ANY($1)
            AND a.attnum > 0 AND NOT a.attisdropped AND a.attgenerated = '' ORDER BY c.relname, a.attnum`,
        [Object.keys(EXPORT_TABLES).filter((x) => typeof EXPORT_TABLES[x] !== 'string')],
      );
      const byTable = new Map();
      for (const r of cols) byTable.set(r.t, [...(byTable.get(r.t) ?? []), r]);
      for (const [table, list] of byTable) {
        await c.query(`CREATE TABLE exp_marks.${table} (LIKE public.${table})`);
        const spec = EXPORT_TABLES[table];
        // Baris kedua untuk berkas yang disaring `check_code`.
        const variants = table === 'inventory_reconciliation_exceptions' ? ['R-01', 'R-11'] : [''];
        for (const v of variants) {
          const values = list.map((r) => {
            const name = `${table}${v === 'R-11' ? '[R-11]' : ''}.${r.col}`;
            if (r.col === 'tenant_id') return t.tenantId;
            if (r.col === 'company_id') return t.a;
            if (r.col === 'check_code') return v;
            switch (r.type) {
              case 'text':
                // Panjang: hanya 4 karakter terakhir yang boleh keluar.
                return mark(name);
              case 'bpchar':
                return 'IDR';
              case 'numeric':
              case 'int4':
              case 'int8':
                return r.prec !== null && r.prec - (r.scale ?? 0) < 7 ? '1' : mark(name, true);
              case 'int2':
              case 'xid8':
                return '1';
              case 'tsvector':
                return mark(name).toLowerCase();
              case 'bool':
                return true;
              case 'uuid':
                return key();
              case '_uuid':
                return `{${key()}}`;
              case 'timestamptz':
              case 'date':
                return '2026-12-29T01:02:03Z';
              case 'bytea':
                return Buffer.from(mark(name));
              case 'jsonb': {
                const paths = new Set(Object.keys(spec.skipKeys?.[r.col] ?? {}));
                for (const f of spec.files)
                  for (const [col, ...keys] of Object.values(f.json ?? {}))
                    if (col === r.col) paths.add(keys.join('.'));
                const o = { tidakDikenal: mark(`${name}.tidakDikenal`) };
                for (const p of paths) {
                  const [a, b] = p.split('.');
                  if (b === undefined) o[a] = mark(`${name}.${a}`);
                  else (o[a] ??= {})[b] = mark(`${name}.${p}`);
                }
                return JSON.stringify(o);
              }
              default:
                throw new Error(`tipe ${r.type} di ${name}`);
            }
          });
          await c.query(
            `INSERT INTO exp_marks.${table} (${list.map((r) => `"${r.col}"`).join(', ')})
             VALUES (${list.map((_, i) => `$${i + 1}`).join(', ')})`,
            values,
          );
        }
      }
      await c.query('SET LOCAL search_path = exp_marks, public');
      for (const d of EXPORT_DATASET_KEYS) {
        const file = path(dir, `${d}.zip`);
        await writeExport(c, {
          company: { tenantId: t.tenantId, companyId: t.a },
          requestedBy: t.owner,
          datasets: [d],
          path: file,
          maxBytes: 1e9,
          step: async () => {},
        });
        const text = [...unzip(await readFile(file)).values()].map((b) => b.toString()).join('\n');
        // Huruf ikut jadi batas: `7000212` dapat muncul kebetulan di dalam UUID atau hash.
        out[d] = new Set(
          [...text.matchAll(/Z\d{6}Z|(?<![0-9A-Za-z.])7\d{6}(?![0-9A-Za-z])/g)]
            .map(([m]) => marks.get(m))
            .filter((x) => x !== undefined),
        );
        // Nomor rekening: 4 karakter terakhir keluar, sisanya tidak.
        if (d === 'accounting') assert.match(text, /account_number_last4/);
      }
      // Masukan customer juga dilindungi; nomor rekening dipotong per digit, bukan per karakter.
      await c.query(
        `UPDATE exp_marks.orders SET snapshot = jsonb_set(snapshot, '{customer,fullName}', '"=1+1"')`,
      );
      await c.query(
        `UPDATE exp_marks.cash_bank_accounts SET account_number = '123-456-7890 (BCA)'`,
      );
      const file = path(dir, 'jaga.zip');
      await writeExport(c, {
        company: { tenantId: t.tenantId, companyId: t.a },
        requestedBy: t.owner,
        datasets: ['customer', 'accounting'],
        path: file,
        maxBytes: 1e9,
        step: async () => {},
      });
      const guarded = unzip(await readFile(file));
      const first = (name) => parseCsv(guarded.get(name))[0];
      assert.equal(first('customer/order_recipients.csv').customer_name, "'=1+1");
      assert.equal(first('accounting/cash_bank_accounts.csv').account_number_last4, '7890');
    } finally {
      await c.query('ROLLBACK');
      c.release();
    }

    const names = [...marks.values()];
    const where = (name) => EXPORT_DATASET_KEYS.filter((d) => out[d].has(name));
    const expectOnly = (re, datasets) => {
      const hit = names.filter((x) => re.test(x));
      assert.ok(hit.length > 0, String(re));
      for (const x of hit) assert.deepEqual(where(x), datasets, x);
    };
    // Harga pokok, angka buku besar, dan data pribadi hanya di jenisnya sendiri.
    expectOnly(/\.(estimated_unit_cost|fallback_unit_cost)$/, ['inventoryCost']);
    expectOnly(/^cost_snapshots\.(unit_cost|issue_value|qty)$/, ['inventoryCost']);
    expectOnly(/^inventory_cost_(ledger\.(value_delta|unit_cost)|balances\.average_cost)$/, [
      'inventoryCost',
    ]);
    expectOnly(/^inventory_reconciliation_exceptions\[R-11\]\.(expected|actual)$/, ['accounting']);
    expectOnly(/^inventory_reconciliation_exceptions\.(expected|actual)$/, ['inventoryCost']);
    expectOnly(/^payment_receipts\.sender_name$/, ['customer']);
    expectOnly(/^orders\.snapshot\.(customer\.\w+|address\.(?!note)\w+)$/, ['customer']);
    expectOnly(/^customer_accounts\.(email|full_name|phone)$/, ['customer']);
    expectOnly(/^suppliers\.(contact_name|phone|email|address)$/, ['purchasing']);
    // Teks bebas: hanya tiga kolom §4 yang ikut, ditambah kolom berisi kode.
    expectOnly(/^(journal_entries|journal_lines)\.description$/, ['accounting']);
    expectOnly(/^goods_receipts\.delivery_note$/, ['purchasing']);
    expectOnly(/^supplier_payments\.reference$/, ['purchasing']);
    const codes =
      /^(refunds\.reason|inventory_adjustments\.reason|inventory_posting_gl_links\.skip_reason|goods_receipts\.delivery_note)$/;
    const never = names.filter(
      (x) =>
        (/(reason|note)$/.test(x) && !codes.test(x)) ||
        /hash|token|idempotency|account_holder|object_key$|sha256|txid|tidakDikenal$/.test(x),
    );
    const leaked = never.filter((x) => where(x).length > 0 && x !== 'product_media.object_key');
    assert.ok(never.length > 30, String(never.length));
    assert.deepEqual(leaked, []);
    expectOnly(/^cash_bank_accounts\.account_number$/, []);
    expectOnly(/^opening_balance_lines\.(unit_cost|amount|external_ref)$/, ['accounting']);
    // Semua yang keluar tepat satu jenis data, dan setiap jenis mengeluarkan sesuatu.
    for (const x of names) assert.ok(where(x).length <= 1, `${x}: ${where(x)}`);
    for (const d of EXPORT_DATASET_KEYS) assert.ok(out[d].size > 0, d);

    // Per role bawaan pemegang export.create: penanda hanya dari izin yang ia pegang.
    const { rows: roles } = await q(
      `SELECT r.key, array_agg(rp.permission_key) AS perms
         FROM roles r JOIN role_permissions rp ON rp.role_id = r.id AND rp.tenant_id = r.tenant_id
        WHERE r.tenant_id = $1 AND rp.scope IN ('TENANT', 'COMPANY') GROUP BY r.key`,
      [t.tenantId],
    );
    const exporters = roles.filter((r) => r.perms.includes('export.create'));
    assert.ok(exporters.length >= 3);
    for (const r of exporters) {
      const u = await makeUser(r.key);
      await join(t, u, [t.a]);
      await assign(t, u, r.key, t.a);
      const got = (await exportOptions(await as(t, u))).items.filter((o) => o.allowed);
      assert.deepEqual(
        got.map((o) => o.key),
        EXPORT_DATASET_KEYS.filter((d) =>
          EXPORT_DATASETS[d].permissions.every((p) => r.perms.includes(p)),
        ),
        r.key,
      );
      const seen = new Set(got.flatMap((o) => [...out[o.key]]));
      const hidden = [
        [
          'inventory.cost.read',
          /unit_cost$|average_cost/,
          /^(goods_receipt|opening_balance)_lines/,
        ],
        ['customer.read', /sender_name|orders\.snapshot|customer_accounts/, /$^/],
        ['accounting.read', /\[R-11\]|journal_lines/, /$^/],
      ];
      for (const [permission, re, except] of hidden)
        if (!r.perms.includes(permission))
          assert.deepEqual(
            [...seen].filter((x) => re.test(x) && !except.test(x)),
            [],
            r.key,
          );
    }
  });

  it('AT-EXP-01, AT-EXP-08: isi cocok dengan snapshot walau ada posting selama ekspor', async () => {
    const t = await tenant();
    await openBooks(t);
    const s = await sku(t, '=HYPERLINK("x"), "kutip"\nbaris');
    await stockIn(t, s, '5', '1234.5');
    const o = await as(t, t.owner);
    const { rows: acc } = await q(
      `SELECT id FROM accounts WHERE company_id = $1 AND code IN ('6-1100', '6-1200') ORDER BY code`,
      [t.a],
    );
    let j = await createManualJournal(o, {
      description: '-uji',
      lines: [
        { accountId: acc[0].id, debit: '1000', credit: '0' },
        { accountId: acc[1].id, debit: '0', credit: '1000' },
      ],
      idempotencyKey: key(),
    });
    for (const fn of [submitManualJournal, approveManualJournal])
      j = await fn(o, {
        journalEntryId: j.id,
        expectedUpdatedAt: j.updatedAt,
        idempotencyKey: key(),
      });
    // Company lain di tenant yang sama tidak boleh ikut.
    await q(
      `INSERT INTO brands (id, tenant_id, company_id, name, slug, created_by)
       VALUES ($1, $2, $3, 'Merek B', 'merek-b', $4)`,
      [key(), t.tenantId, t.b, t.owner],
    );
    const totals = async () =>
      (
        await q(
          `SELECT (SELECT sum(debit)::text FROM journal_lines WHERE company_id = $1) AS debit,
                  (SELECT count(*)::int FROM journal_lines WHERE company_id = $1) AS lines,
                  (SELECT sum(quantity_delta)::text FROM inventory_movements WHERE company_id = $1) AS qty,
                  (SELECT sum(value_delta)::text FROM inventory_cost_ledger WHERE company_id = $1) AS value`,
          [t.a],
        )
      ).rows[0];
    const expected = await totals();
    const store = new MemoryObjectStore(true);
    const id = await request({ ...o, store }, [...EXPORT_DATASET_KEYS]);
    // Posting masuk sesudah snapshot ditetapkan dan sebelum satu pun tabel dibaca.
    assert.equal(await run(store, { afterSnapshot: () => stockIn(t, s, '7', '1') }), true);
    const job = await jobRow(id);
    assert.equal(job.status, 'READY', job.error_code);
    assert.notDeepEqual(await totals(), expected);

    const zip = store.objects.get(job.object_key).bytes;
    assert.equal(Number(job.size_bytes), zip.length);
    const files = unzip(zip);
    const manifest = JSON.parse(files.get('manifest.json').toString());
    assert.deepEqual(
      [manifest.formatVersion, manifest.company.id, manifest.requestedBy, manifest.datasets],
      [1, t.a, t.owner, [...EXPORT_DATASET_KEYS]],
    );
    assert.equal(manifest.files.length, files.size - 1);
    let rows = 0;
    for (const f of manifest.files) {
      const bytes = files.get(f.name);
      assert.equal(createHash('sha256').update(bytes).digest('hex'), f.sha256, f.name);
      const parsed = parseCsv(bytes);
      assert.equal(parsed.length, f.rows, f.name);
      if (parsed.length > 0) assert.deepEqual(Object.keys(parsed[0]), f.columns, f.name);
      rows += parsed.length;
    }
    assert.equal(Number(job.row_count), rows);
    const read = (name) => parseCsv(files.get(name));
    const sum = (list, col) =>
      list.reduce((a, r) => a + BigInt(r[col].replace('.', '')), 0n).toString();
    const plain = (v) => BigInt(v.replace('.', '')).toString();
    const lines = read('accounting/journal_lines.csv');
    assert.equal(lines.length, expected.lines);
    assert.equal(sum(lines, 'debit'), plain(expected.debit));
    assert.equal(
      sum(read('inventory/inventory_movements.csv'), 'quantity_delta'),
      plain(expected.qty),
    );
    assert.equal(
      sum(read('inventoryCost/inventory_cost_ledger.csv'), 'value_delta'),
      plain(expected.value),
    );
    assert.deepEqual(read('catalog/brands.csv'), [], 'company lain');

    // Pelindung formula hanya untuk teks; angka negatif dan UUID tetap apa adanya.
    assert.equal(read('catalog/skus.csv')[0].name, `'=HYPERLINK("x"), "kutip"\nbaris`);
    assert.ok(read('accounting/journal_entries.csv').some((r) => r.description === "'-uji"));
    assert.match(
      read('catalog/skus.csv')[0].created_at,
      /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/,
    );
    const event = await q(
      `SELECT payload FROM outbox_events WHERE aggregate_id = $1 AND event_type = 'export.completed'`,
      [id],
    );
    assert.equal(event.rowCount, 1);
    assert.deepEqual(
      await readdir(dir).then((l) => l.filter((x) => x.startsWith(EXPORT_TEMP_PREFIX))),
      [],
    );
  });

  it('AT-EXP-01: posting yang masuk di tengah pembacaan tidak ikut', async () => {
    const t = await tenant();
    await openBooks(t);
    const s = await sku(t);
    await stockIn(t, s, '5', '100');
    const file = path(dir, 'tengah.zip');
    const c = await pool.connect();
    try {
      await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      await c.query(
        `SELECT set_config('app.tenant_id', $1, true), set_config('app.company_id', $2, true)`,
        [t.tenantId, t.a],
      );
      let steps = 0;
      await writeExport(c, {
        company: { tenantId: t.tenantId, companyId: t.a },
        requestedBy: t.owner,
        datasets: ['inventory', 'inventoryCost', 'accounting'],
        path: file,
        maxBytes: 1e9,
        step: async () => {
          steps += 1;
          if (steps === 4) await stockIn(t, s, '9', '100');
        },
      });
      await c.query('COMMIT');
    } finally {
      c.release();
    }
    const files = unzip(await readFile(file));
    const [m, l, g] = [
      'inventory/inventory_movements.csv',
      'inventoryCost/inventory_cost_ledger.csv',
      'accounting/inventory_posting_gl_links.csv',
    ].map((n) => parseCsv(files.get(n)));
    assert.deepEqual([m.length, l.length, g.length], [1, 1, 1]);
    assert.equal(
      (await q(`SELECT count(*)::int AS n FROM inventory_movements WHERE company_id = $1`, [t.a]))
        .rows[0].n,
      2,
    );
  });
});

describe('S10c ekspor: hak, antrean, dan unduhan', () => {
  let t;
  let fina;
  let gudang;
  before(async () => {
    t = await tenant();
    fina = await makeUser('Fina Finance');
    await join(t, fina, [t.a]);
    await assign(t, fina, 'FINANCE', t.a);
    gudang = await makeUser('Gita Gudang');
    await join(t, gudang, [t.a]);
    await assign(t, gudang, 'INVENTORY_MANAGER', t.a);
  });

  it('AT-EXP-02: jenis tanpa izin ditolak; tanpa export.create semuanya ditolak', async () => {
    const f = await as(t, gudang);
    await rejectsCode(request(f, ['catalog', 'accounting']), 'FORBIDDEN');
    await rejectsCode(request(f, []), 'VALIDATION_FAILED');
    await rejectsCode(request(f, ['catalog', 'users']), 'VALIDATION_FAILED');
    const cs = await makeUser('Citra CS');
    await join(t, cs, [t.a]);
    await assign(t, cs, 'CUSTOMER_SERVICE', t.a);
    const c = await as(t, cs);
    for (const p of [
      () => request(c, ['order']),
      () => exportOptions(c),
      () => listExports(c, {}),
      () => exportDownloadUrl(c, { exportJobId: key() }),
    ])
      await rejectsCode(p(), 'FORBIDDEN');
    // Izin dari konteks lama yang sudah dicabut di database tidak berlaku.
    const ex = await makeUser('Eka Eks');
    await join(t, ex, [t.a]);
    await assign(t, ex, 'FINANCE', t.a);
    const stale = await as(t, ex);
    await q(`UPDATE role_assignments SET revoked_at = now() WHERE user_id = $1`, [ex]);
    await rejectsCode(request(stale, ['order']), 'FORBIDDEN');
  });

  it('AT-EXP-02: hak dicabut sebelum dijalankan → PERMISSION_REVOKED tanpa berkas', async () => {
    const cuts = {
      akun: [
        `UPDATE users SET status = 'DISABLED' WHERE id = $1`,
        `UPDATE users SET status = 'ACTIVE' WHERE id = $1`,
      ],
      tenant: [
        `UPDATE tenant_memberships SET status = 'SUSPENDED' WHERE user_id = $1`,
        `UPDATE tenant_memberships SET status = 'ACTIVE' WHERE user_id = $1`,
      ],
      company: [
        `UPDATE company_memberships SET status = 'SUSPENDED' WHERE user_id = $1`,
        `UPDATE company_memberships SET status = 'ACTIVE' WHERE user_id = $1`,
      ],
      role: [
        `UPDATE role_assignments SET revoked_at = now() WHERE user_id = $1`,
        `UPDATE role_assignments SET revoked_at = NULL WHERE user_id = $1`,
      ],
    };
    for (const [name, [cut, restore]] of Object.entries(cuts)) {
      const store = new MemoryObjectStore(true);
      const id = await request(await as(t, fina, store), ['order']);
      await q(cut, [fina]);
      const errors = [];
      await run(store, { onError: (_, e) => errors.push(e) });
      await q(restore, [fina]);
      const job = await jobRow(id);
      assert.deepEqual([job.status, job.error_code], ['FAILED', 'PERMISSION_REVOKED'], name);
      assert.equal(store.objects.size, 0, name);
      assert.deepEqual(await objectsOf(id), [], name);
      assert.equal(errors.length, 1);
    }
  });

  it('AT-EXP-02: Owner ber-assignment TENANT berhasil; orang dan company lain tidak', async () => {
    const store = new MemoryObjectStore(true);
    const o = await as(t, t.owner, store);
    const id = await request(o, ['inventoryCost', 'customer']);
    await rejectsCode(exportDownloadUrl(o, { exportJobId: id }), 'CONFLICT', 'EXPORT_NOT_READY');
    await run(store);
    const { url, expiresInSeconds } = await exportDownloadUrl(o, { exportJobId: id });
    assert.equal(expiresInSeconds, 300);
    assert.match(url, /ttl=300/);
    assert.match(
      decodeURIComponent(url),
      /attachment; ?\+?filename="ekspor-solva-\d{4}-\d\d-\d\d\.zip"/,
    );

    const f = await as(t, fina, store);
    await rejectsCode(exportDownloadUrl(f, { exportJobId: id }), 'FORBIDDEN');
    const seen = (await listExports(f, {})).items.find((x) => x.id === id);
    assert.deepEqual(
      [seen.mine, seen.status, seen.requestedByName],
      [false, 'READY', 'Olivia Owner'],
    );
    assert.equal((await listExports(o, {})).items.find((x) => x.id === id).mine, true);

    await join(t, t.owner, [t.b]);
    const other = await as(t, t.owner, store, t.b);
    await rejectsCode(exportDownloadUrl(other, { exportJobId: id }), 'NOT_FOUND');
    assert.deepEqual((await listExports(other, {})).items, []);

    // Izin satu jenis data dicabut sesudah berkas jadi → unduhan ditolak.
    const mine = await request(f, ['order', 'accounting']);
    await run(store);
    await exportDownloadUrl(f, { exportJobId: mine });
    const gone = await q(
      `DELETE FROM role_permissions WHERE tenant_id = $1 AND permission_key = 'accounting.export.create'
          AND role_id = (SELECT id FROM roles WHERE tenant_id = $1 AND key = 'FINANCE') RETURNING *`,
      [t.tenantId],
    );
    assert.equal(gone.rowCount, 1);
    await rejectsCode(exportDownloadUrl(f, { exportJobId: mine }), 'FORBIDDEN');
    const r = gone.rows[0];
    await q(
      `INSERT INTO role_permissions (id, tenant_id, role_id, permission_key, scope, created_by)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [r.id, r.tenant_id, r.role_id, r.permission_key, r.scope, r.created_by],
    );
    await exportDownloadUrl(f, { exportJobId: mine });
    const audit = await q(
      `SELECT action, after_snapshot AS after FROM audit_logs WHERE resource_id = $1 ORDER BY created_at`,
      [mine],
    );
    assert.deepEqual(
      audit.rows.map((x) => x.action),
      ['export.requested', 'export.downloaded', 'export.downloaded'],
    );
    assert.deepEqual(audit.rows[0].after, { datasets: ['order', 'accounting'] });
  });

  it('AT-EXP-04: satu pekerjaan aktif per company; kunci yang sama mengembalikan yang sama', async () => {
    const o = await as(t, t.owner);
    const k = key();
    const first = await requestExport(o, { datasets: ['order', 'catalog'], idempotencyKey: k });
    const again = await requestExport(o, { datasets: ['catalog', 'order'], idempotencyKey: k });
    assert.equal(again.id, first.id);
    await rejectsCode(
      requestExport(o, { datasets: ['order'], idempotencyKey: k }),
      'IDEMPOTENCY_CONFLICT',
    );
    await rejectsCode(request(await as(t, fina), ['order']), 'CONFLICT', 'EXPORT_IN_PROGRESS');
    await run(o.store);
    const both = await Promise.allSettled([request(o, ['order']), request(o, ['catalog'])]);
    assert.deepEqual(both.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
    await run(o.store);
  });

  it('AT-EXP-04: penjaga database, RLS, FK, dan grant', async () => {
    const store = new MemoryObjectStore(true);
    const id = await request(await as(t, t.owner, store), ['order']);
    const c = await pool.connect();
    const inTx = async (sql, params, scope = [t.tenantId, t.a]) => {
      await c.query('BEGIN');
      try {
        await c.query(
          `SELECT set_config('app.tenant_id', $1, true), set_config('app.company_id', $2, true)`,
          scope,
        );
        return await c.query(sql, params);
      } finally {
        await c.query('ROLLBACK');
      }
    };
    const refused = (sql, params, code) =>
      assert.rejects(inTx(sql, params), (e) => {
        assert.equal(e.code, code, `${sql}: ${e.message}`);
        return true;
      });
    try {
      for (const set of [
        `status = 'READY'`,
        `status = 'RUNNING', attempts = 2, claimed_until = now()`,
        `status = 'EXPIRED'`,
        `deleted_at = now()`,
      ])
        await refused(`UPDATE export_jobs SET ${set} WHERE id = $1`, [id], '23514');
      for (const col of [
        'requested_by = gen_random_uuid()',
        `datasets = '{users}'`,
        `created_at = now()`,
      ])
        await refused(`UPDATE export_jobs SET ${col} WHERE id = $1`, [id], '42501');
      for (const table of ['export_jobs', 'export_objects'])
        await refused(`DELETE FROM ${table}`, [], '42501');
      const insert = `INSERT INTO export_objects (id, tenant_id, company_id, export_job_id, attempt, object_key)
                      VALUES ($1, $2, $3, $4, 1, $5)`;
      const objectKey = (company, job) => `exports/${t.tenantId}/${company}/${job}/1.zip`;
      await refused(insert, [key(), t.tenantId, t.b, id, objectKey(t.b, id)], '42501');
      await refused(insert, [key(), t.tenantId, t.a, id, 'proofs/x'], '23514');
      const lost = key();
      await refused(insert, [key(), t.tenantId, t.a, lost, objectKey(t.a, lost)], '23503');
      const count = async (scope) =>
        (await inTx(`SELECT id FROM export_jobs WHERE id = $1`, [id], scope)).rowCount;
      assert.deepEqual(
        [
          await count([t.tenantId, t.a]),
          await count([t.tenantId, t.b]),
          await count([key(), '']),
          await count(['', '']),
        ],
        [1, 0, 0, 0],
      );
    } finally {
      c.release();
    }
    await run(store);
    const done = await jobRow(id);
    for (const set of [
      `status = 'RUNNING'`,
      `status = 'EXPIRED'`,
      `size_bytes = 1`,
      `expires_at = now()`,
    ])
      await assert.rejects(q(`UPDATE export_jobs SET ${set} WHERE id = $1`, [id]), {
        code: '23514',
      });
    await assert.rejects(
      q(`UPDATE export_objects SET attempt = 2 WHERE export_job_id = $1`, [id]),
      {
        code: '23514',
      },
    );
    assert.equal(done.expires_at - done.finished_at, 24 * 3600_000);
  });

  it('AT-EXP-05: gagal tiga kali → INTERNAL; TIMEOUT dan TOO_LARGE tidak diulang', async () => {
    const store = new MemoryObjectStore(true);
    const o = await as(t, t.owner, store);
    const broken = new MemoryObjectStore(true);
    broken.put = () => Promise.reject(new Error('bucket mati'));
    const id = await request(o, ['order']);
    for (let n = 1; n <= 3; n += 1) {
      assert.equal(await run(broken), true);
      const job = await jobRow(id);
      assert.equal(job.attempts, n);
      if (n < 3) {
        assert.equal(job.status, 'RUNNING');
        const wait = job.claimed_until - Date.now();
        assert.ok(wait > 30_000 && wait <= 61_000, String(wait));
        assert.equal(await run(broken), false, 'belum waktunya');
        await dueNow(id);
      } else assert.deepEqual([job.status, job.error_code], ['FAILED', 'INTERNAL']);
    }
    assert.deepEqual(
      (await objectsOf(id)).map((x) => x.deleted),
      [true, true, true],
    );
    for (const [limits, code] of [
      [{ readMs: 0 }, 'TIMEOUT'],
      [{ maxBytes: 100 }, 'TOO_LARGE'],
    ]) {
      const j = await request(o, ['order', 'catalog']);
      await run(store, { limits });
      const job = await jobRow(j);
      assert.deepEqual([job.status, job.error_code, job.attempts], ['FAILED', code, 1]);
      assert.deepEqual(await objectsOf(j), []);
    }
    assert.deepEqual(
      (await readdir(dir)).filter((x) => x.startsWith(EXPORT_TEMP_PREFIX)),
      [],
      'berkas sementara dihapus juga saat gagal',
    );
    // Koneksi pool tetap sehat sesudah pembacaan dihentikan di tengah.
    assert.equal((await pool.query('SELECT 1 AS n')).rows[0].n, 1);
  });

  it('AT-EXP-05: percobaan lama yang selesai belakangan tidak mengubah hasil', async () => {
    const store = new MemoryObjectStore(true);
    const id = await request(await as(t, t.owner, store), ['order']);
    let winner;
    await run(store, {
      afterUpload: async () => {
        // Klaimnya lewat; percobaan kedua mengambil alih dan selesai lebih dulu.
        await dueNow(id);
        await runNextExport(pool, { store, tempDir: dir });
        winner = await jobRow(id);
      },
    });
    assert.deepEqual([winner.status, winner.attempts], ['READY', 2]);
    assert.deepEqual(await jobRow(id), winner);
    assert.deepEqual(
      (await objectsOf(id)).map((x) => [x.attempt, x.deleted]),
      [
        [1, true],
        [2, false],
      ],
    );
    assert.deepEqual([...store.objects.keys()], [winner.object_key]);
  });

  it('AT-EXP-05: percobaan yang klaimnya sudah diambil alih tidak menulis apa pun', async () => {
    const store = new MemoryObjectStore(true);
    const attempts = (id, n) =>
      force(
        `UPDATE export_jobs SET attempts = $2, claimed_until = now() + interval '30 minutes' WHERE id = $1`,
        [id, n],
      );
    // Diambil alih selama mengunggah: percobaan 2 masih RUNNING.
    const id = await request(await as(t, t.owner, store), ['order']);
    await run(store, { afterUpload: () => attempts(id, 2) });
    let job = await jobRow(id);
    assert.deepEqual([job.status, job.attempts], ['RUNNING', 2]);
    assert.deepEqual(
      (await objectsOf(id)).map((x) => [x.attempt, x.deleted]),
      [[1, true]],
    );
    // Diambil alih selama membaca: objeknya bahkan tidak pernah dicatat atau diunggah.
    const second = await (async () => {
      await force(`UPDATE export_jobs SET attempts = 1 WHERE id = $1`, [id]);
      await dueNow(id);
      return run(store, { afterSnapshot: () => attempts(id, 3) });
    })();
    assert.equal(second, true);
    job = await jobRow(id);
    assert.deepEqual([job.status, job.attempts], ['RUNNING', 3]);
    assert.equal((await objectsOf(id)).length, 1);
    assert.equal(store.objects.size, 0);
    await dueNow(id);
    await run(store);
    assert.equal((await jobRow(id)).error_code, 'INTERNAL');
  });

  it('AT-EXP-05: koneksi putus sesudah COMMIT hasil → berkasnya tidak dihapus', async () => {
    const store = new MemoryObjectStore(true);
    const id = await request(await as(t, t.owner, store), ['order']);
    // Pool yang melempar galat sesudah COMMIT transaksi yang menulis READY berhasil.
    const flaky = {
      query: (...a) => pool.query(...a),
      connect: async () => {
        const c = await pool.connect();
        let ready = false;
        return {
          query: async (...a) => {
            const sql = a[0]?.text ?? a[0];
            const r = await c.query(...a);
            if (/SET status = 'READY'/.test(sql)) ready = true;
            if (ready && sql === 'COMMIT') throw new Error('koneksi putus');
            return r;
          },
          release: () => c.release(),
        };
      },
    };
    const errors = [];
    await runNextExport(flaky, { store, tempDir: dir, onError: (_, e) => errors.push(e.message) });
    assert.deepEqual(errors, ['koneksi putus']);
    const job = await jobRow(id);
    assert.equal(job.status, 'READY');
    assert.ok(store.objects.has(job.object_key));
  });

  it('AT-EXP-05: galat disk hanya menggagalkan percobaannya; unggahan yang dibatalkan menutup berkas', async () => {
    const store = new MemoryObjectStore(true);
    const id = await request(await as(t, t.owner, store), ['order']);
    const errors = [];
    const bad = new MemoryObjectStore(true);
    const untilAborted = (signal) =>
      new Promise((_, reject) =>
        signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
      );
    bad.putStream = (_key, stream, { signal }) => {
      stream.destroy(new Error('disk rusak'));
      return untilAborted(signal);
    };
    await run(bad, { onError: (_, e) => errors.push(e.message) });
    assert.deepEqual(errors, ['disk rusak']);
    assert.equal((await jobRow(id)).status, 'RUNNING');
    let body;
    bad.putStream = (_key, stream, { signal }) => {
      body = stream;
      return untilAborted(signal);
    };
    await dueNow(id);
    await run(bad, { limits: { uploadMs: 100 } });
    assert.equal(body.destroyed, true);
    await dueNow(id);
    await run(store);
    assert.equal((await jobRow(id)).status, 'READY');
  });

  it('AT-EXP-05: satu kueri yang tertahan pun berhenti di batas waktu', async () => {
    const store = new MemoryObjectStore(true);
    const id = await request(await as(t, t.owner, store), ['catalog']);
    const c = await admin.connect();
    await c.query('BEGIN');
    await c.query('LOCK TABLE brands IN ACCESS EXCLUSIVE MODE');
    const release = setTimeout(() => void c.query('ROLLBACK'), 8000);
    const started = Date.now();
    await run(store, { limits: { readMs: 1500 } });
    const took = Date.now() - started;
    clearTimeout(release);
    await c.query('ROLLBACK');
    c.release();
    assert.equal((await jobRow(id)).error_code, 'TIMEOUT');
    assert.ok(took < 6000, String(took));
  });

  it('AT-EXP-05: proses mati sesudah mengunggah → objeknya dibersihkan, pekerjaannya ditutup', async () => {
    const store = new MemoryObjectStore(true);
    const id = await request(await as(t, t.owner, store), ['order']);
    // Mati di setiap percobaan: klaim dan objek tertinggal, tanpa langkah penutup.
    for (let n = 1; n <= 3; n += 1) {
      const objectKey = `exports/${t.tenantId}/${t.a}/${id}/${n}.zip`;
      await q(
        `UPDATE export_jobs SET status = 'RUNNING', attempts = $2,
            claimed_until = now() + interval '30 minutes' WHERE id = $1`,
        [id, n],
      );
      await q(
        `INSERT INTO export_objects (id, tenant_id, company_id, export_job_id, attempt, object_key)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [key(), t.tenantId, t.a, id, n, objectKey],
      );
      await store.put(objectKey, Buffer.from('x'), 'application/zip');
      assert.equal(await run(store), false, 'klaim masih berlaku');
      await runExportCleanup(workerPool, { store });
      assert.equal(store.objects.has(objectKey), true, 'mungkin masih diunggah');
      await dueNow(id);
    }
    assert.equal(await run(store), true);
    const job = await jobRow(id);
    assert.deepEqual([job.status, job.error_code], ['FAILED', 'INTERNAL']);
    await runExportCleanup(workerPool, { store });
    assert.equal(store.objects.size, 3, 'belum lewat masa klaim');
    await force(
      `UPDATE export_objects SET created_at = now() - interval '31 minutes' WHERE export_job_id = $1`,
      [id],
    );
    await runExportCleanup(workerPool, { store });
    assert.equal(store.objects.size, 0);
    assert.ok((await objectsOf(id)).every((x) => x.deleted));
  });

  it('AT-EXP-05: penghentian proses menghentikan ekspor dan menyisakan percobaan berikutnya', async () => {
    const store = new MemoryObjectStore(true);
    const id = await request(await as(t, t.owner, store), ['order']);
    const stop = new AbortController();
    await run(store, { signal: stop.signal, afterSnapshot: async () => stop.abort() });
    const job = await jobRow(id);
    assert.deepEqual([job.status, job.attempts], ['RUNNING', 1]);
    assert.equal(store.objects.size, 0);
    await dueNow(id);
    await run(store);
    assert.equal((await jobRow(id)).status, 'READY');
  });

  it('AT-EXP-06: lewat 24 jam → EXPIRED, objek terhapus, unduhan ditolak; gagal hapus diulang', async () => {
    const store = new MemoryObjectStore(true);
    const o = await as(t, t.owner, store);
    const id = await request(o, ['order']);
    await run(store);
    await runExportCleanup(workerPool, { store });
    assert.equal(store.objects.size, 1, 'READY yang masih berlaku tidak dihapus');
    await force(
      `UPDATE export_jobs SET finished_at = finished_at - interval '25 hours',
          expires_at = expires_at - interval '25 hours' WHERE id = $1`,
      [id],
    );
    // Belum dibersihkan pun sudah tampil dan ditolak sebagai kedaluwarsa.
    assert.equal((await listExports(o, {})).items.find((x) => x.id === id).status, 'EXPIRED');
    await rejectsCode(exportDownloadUrl(o, { exportJobId: id }), 'CONFLICT', 'EXPORT_EXPIRED');
    const real = store.delete.bind(store);
    store.delete = () => Promise.reject(new Error('bucket mati'));
    const errors = [];
    await runExportCleanup(workerPool, { store, onError: (_, e) => errors.push(e.message) });
    assert.ok(errors.includes('bucket mati'));
    let job = await jobRow(id);
    assert.deepEqual([job.status, job.deleted_at], ['EXPIRED', null]);
    store.delete = real;
    await runExportCleanup(workerPool, { store });
    job = await jobRow(id);
    assert.ok(job.deleted_at instanceof Date);
    assert.equal(store.objects.size, 0);
  });

  it('AT-EXP-06: paling banyak 10 unduhan per pekerjaan per jam, juga bersamaan', async () => {
    const store = new MemoryObjectStore(true);
    const o = await as(t, t.owner, store);
    const id = await request(o, ['order']);
    await run(store);
    const got = await Promise.allSettled(
      Array.from({ length: 13 }, () => exportDownloadUrl(o, { exportJobId: id })),
    );
    assert.equal(got.filter((r) => r.status === 'fulfilled').length, 10);
    const refused = got.find((r) => r.status === 'rejected').reason;
    assert.equal(refused.code, 'RATE_LIMITED');
    const wait = refused.details.retryAfterSeconds;
    assert.ok(wait > 3500 && wait <= 3600, String(wait));
  });

  it('AT-EXP-07: tanpa bucket', async () => {
    await rejectsCode(
      request(await as(t, t.owner, new MemoryObjectStore()), ['order']),
      'INTEGRATION_NOT_CONFIGURED',
    );
    const id = await request(await as(t, t.owner), ['order']);
    let read = false;
    await run(null, { afterSnapshot: async () => (read = true) });
    const job = await jobRow(id);
    assert.deepEqual([job.status, job.error_code], ['FAILED', 'STORAGE_NOT_CONFIGURED']);
    assert.equal(read, false);
    await runExportCleanup(workerPool, { store: null });
  });

  it('AT-EXP-07: yang paling lama menunggu di seluruh tenant lebih dulu', async () => {
    const store = new MemoryObjectStore(true);
    const other = await tenant();
    const first = await request(await as(other, other.owner, store), ['catalog']);
    const second = await request(await as(t, t.owner, store), ['catalog']);
    await run(store);
    assert.deepEqual(
      [(await jobRow(first)).status, (await jobRow(second)).status],
      ['READY', 'QUEUED'],
    );
    await run(store);
    assert.equal((await jobRow(second)).status, 'READY');
    assert.equal(await run(store), false);
  });

  it('AT-EXP-05: sisa berkas sementara dari proses yang mati dihapus saat worker mulai', async () => {
    const stale = await mkdtemp(path(dir, EXPORT_TEMP_PREFIX));
    await writeFile(path(stale, 'export.zip'), 'x');
    const own = await mkdtemp(path(dir, `${EXPORT_TEMP_PREFIX}${process.pid}-`));
    // Milik proses lain yang masih hidup (pid induk) tidak disentuh.
    const live = await mkdtemp(path(dir, `${EXPORT_TEMP_PREFIX}${process.ppid}-`));
    assert.equal(await removeStaleExportFiles(dir), 2);
    const left = await readdir(dir);
    assert.deepEqual(
      [stale, own, live].map((x) => left.includes(x.slice(dir.length + 1))),
      [false, false, true],
    );
    await rm(live, { recursive: true });
  });
});
