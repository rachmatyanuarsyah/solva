#!/usr/bin/env node
/**
 * Generator katalog permission — R0-10.
 *
 * SUMBER KEBENARAN: `docs/contracts/r0/05-matriks-permission.md`.
 * Berkas TypeScript yang dihasilkan (`packages/domain/src/rbac/catalog.generated.ts`)
 * TIDAK BOLEH disunting dengan tangan. Untuk mengubah katalog: ubah matriks,
 * lalu jalankan `node scripts/gen-permission-catalog.mjs`.
 *
 * Kenapa generator, bukan katalog tulis-tangan:
 *  - Matriks 10 role × ~120 permission adalah data, bukan prosa. Menyalinnya
 *    dengan tangan menjamin salinan akan menyimpang dari kontrak pada perubahan
 *    pertama, dan penyimpangan itu tidak terlihat sampai ada eskalasi hak akses.
 *  - `--check` dipakai CI: katalog yang tidak sinkron dengan matriks = gagal.
 *
 * Yang dibaca:
 *  §2.1..§2.10  katalog permission (key, rilis, kategori, is_platform_only)
 *  §3.2         matriks 10 role tenant × permission (T/C/B/W/O/—)
 *  §4           matriks 3 role platform × permission (✓/—)
 *
 * Yang TIDAK dilakukan: menebak. Baris yang bentuknya tidak dikenali = error,
 * bukan dilewati diam-diam.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const MATRIX_PATH = resolve(ROOT, 'docs/contracts/r0/05-matriks-permission.md');
const OUT_PATH = resolve(ROOT, 'packages/domain/src/rbac/catalog.generated.ts');

/** Urutan role tenant, sesuai §3.1 (bukan urutan kolom tabel — itu label). */
const TENANT_ROLES = [
  { key: 'OWNER', name: 'Owner', maxScope: 'TENANT', mfaRequired: true },
  { key: 'TENANT_ADMIN', name: 'Tenant Administrator', maxScope: 'TENANT', mfaRequired: true },
  { key: 'FINANCE', name: 'Finance', maxScope: 'COMPANY', mfaRequired: true },
  { key: 'INVENTORY_MANAGER', name: 'Inventory Manager', maxScope: 'COMPANY', mfaRequired: false },
  {
    key: 'WAREHOUSE_OPERATOR',
    name: 'Warehouse Operator',
    maxScope: 'WAREHOUSE',
    mfaRequired: false,
  },
  { key: 'PURCHASING', name: 'Purchasing', maxScope: 'COMPANY', mfaRequired: false },
  // DEF-16 (DITERIMA SPM): template Production Manager ADA di R0, tetapi
  // permission `manufacturing.*` ditahan sampai R5. Penahannya adalah modul
  // `manufacturing` yang DISABLED (registry/modules.ts), bukan penghapusan
  // permission dari template. Jangan hapus role ini dari R0.
  {
    key: 'PRODUCTION_MANAGER',
    name: 'Production Manager',
    maxScope: 'COMPANY',
    mfaRequired: false,
  },
  { key: 'MARKETING', name: 'Marketing / Content Editor', maxScope: 'COMPANY', mfaRequired: false },
  { key: 'CUSTOMER_SUPPORT', name: 'Customer Support', maxScope: 'COMPANY', mfaRequired: false },
  { key: 'READ_ONLY_AUDITOR', name: 'Read-only Auditor', maxScope: 'TENANT', mfaRequired: false },
];

/** Label kolom §3.2 → key role. Dicocokkan persis; label asing = error. */
const COLUMN_TO_ROLE = {
  Owner: 'OWNER',
  'Tenant Admin': 'TENANT_ADMIN',
  Finance: 'FINANCE',
  'Inv. Manager': 'INVENTORY_MANAGER',
  'Wh. Operator': 'WAREHOUSE_OPERATOR',
  Purchasing: 'PURCHASING',
  'Prod. Mgr': 'PRODUCTION_MANAGER',
  Marketing: 'MARKETING',
  Support: 'CUSTOMER_SUPPORT',
  Auditor: 'READ_ONLY_AUDITOR',
};

const PLATFORM_ROLES = [
  { key: 'PLATFORM_SUPER_ADMIN', name: 'Platform Super Admin' },
  { key: 'PLATFORM_SUPPORT', name: 'Platform Support' },
  { key: 'PLATFORM_BILLING', name: 'Platform Billing' },
];

const PLATFORM_COLUMN_TO_ROLE = {
  'Platform Super Admin': 'PLATFORM_SUPER_ADMIN',
  'Platform Support': 'PLATFORM_SUPPORT',
  'Platform Billing': 'PLATFORM_BILLING',
};

const SCOPE_LETTER = { T: 'TENANT', C: 'COMPANY', B: 'BRANCH', W: 'WAREHOUSE', O: 'OWN_RECORD' };

function fail(message) {
  process.stderr.write(`gen-permission-catalog: ${message}\n`);
  process.exit(1);
}

function cells(line) {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((cell) => cell.trim());
}

function isSeparator(line) {
  return /^\|[\s:|-]+\|$/.test(line.trim());
}

/** `\`payment.recordReceipt\`` → `payment.recordReceipt`; selain itu null. */
function codeCell(cell) {
  const match = /^`([^`]+)`$/.exec(cell);
  return match === null ? null : match[1];
}

const source = readFileSync(MATRIX_PATH, 'utf8');
const lines = source.split('\n');

// ---------------------------------------------------------------------------
// 1. Katalog §2 — key, rilis, kategori, is_platform_only
// ---------------------------------------------------------------------------
const catalog = new Map(); // key → { key, category, availableFrom, isPlatformOnly, description }
let currentSection = null;
let currentCategory = null;

for (let i = 0; i < lines.length; i += 1) {
  const line = lines[i];

  const section = /^### (2\.\d+) (.+)$/.exec(line);
  if (section !== null) {
    currentSection = section[1];
    currentCategory = section[2].trim();
    continue;
  }
  if (/^## /.test(line)) {
    currentSection = null;
    currentCategory = null;
    continue;
  }
  if (currentSection === null || currentCategory === null) continue;
  if (!line.trim().startsWith('|') || isSeparator(line)) continue;

  const row = cells(line);
  const key = codeCell(row[0] ?? '');
  if (key === null) continue; // header tabel
  if (!/^[a-z][a-zA-Z0-9]*(\.[a-zA-Z0-9]+)+$/.test(key)) {
    fail(`§${currentSection}: key tidak berbentuk dotted-lowerCamel: ${key}`);
  }
  if (catalog.has(key)) fail(`§${currentSection}: key ganda: ${key}`);

  const release = (row[1] ?? '').trim();
  if (!/^R\d[a-z]?$/.test(release)) {
    fail(`§${currentSection}: rilis tidak dikenali untuk ${key}: "${release}"`);
  }
  const description = (row[2] ?? '').trim();
  catalog.set(key, {
    key,
    category: currentCategory,
    availableFrom: release,
    isPlatformOnly: currentSection === '2.1',
    description: description === '' ? key : description,
  });
}

if (catalog.size === 0) fail('katalog §2 kosong — format matriks berubah?');

// ---------------------------------------------------------------------------
// 2. Matriks §3.2 — 10 role tenant
// ---------------------------------------------------------------------------
const tenantGrants = new Map(); // roleKey → [{ permissionKey, scope }]
let matrixHeader = null;
let inMatrix = false;

for (let i = 0; i < lines.length; i += 1) {
  const line = lines[i];
  if (/^### 3\.2 /.test(line)) {
    inMatrix = true;
    continue;
  }
  if (inMatrix && /^### /.test(line)) break;
  if (!inMatrix) continue;
  if (!line.trim().startsWith('|') || isSeparator(line)) continue;

  const row = cells(line);
  if (matrixHeader === null) {
    if (row[0] !== 'Permission') continue;
    matrixHeader = row.slice(1).map((label) => {
      const roleKey = COLUMN_TO_ROLE[label];
      if (roleKey === undefined) fail(`§3.2: label kolom tidak dikenali: "${label}"`);
      return roleKey;
    });
    if (matrixHeader.length !== TENANT_ROLES.length) {
      fail(`§3.2: jumlah kolom role ${matrixHeader.length}, diharapkan ${TENANT_ROLES.length}`);
    }
    continue;
  }

  const key = codeCell(row[0] ?? '');
  if (key === null) continue; // baris grup ("**Tenant & org**")
  if (!catalog.has(key)) fail(`§3.2: permission tidak ada di katalog §2: ${key}`);

  const values = row.slice(1);
  if (values.length !== matrixHeader.length) {
    fail(`§3.2: ${key} punya ${values.length} sel, diharapkan ${matrixHeader.length}`);
  }

  matrixHeader.forEach((roleKey, index) => {
    const raw = (values[index] ?? '').trim();
    if (raw === '—' || raw === '-') return;
    const scope = SCOPE_LETTER[raw];
    if (scope === undefined) fail(`§3.2: ${key}/${roleKey}: sel tidak dikenali "${raw}"`);
    if (!tenantGrants.has(roleKey)) tenantGrants.set(roleKey, []);
    tenantGrants.get(roleKey).push({ permissionKey: key, scope });
  });
}

if (matrixHeader === null) fail('§3.2 tidak ditemukan — format matriks berubah?');

// ---------------------------------------------------------------------------
// 3. Matriks §4 — 3 role platform
// ---------------------------------------------------------------------------
const platformGrants = new Map();
let platformHeader = null;
let inPlatform = false;

for (let i = 0; i < lines.length; i += 1) {
  const line = lines[i];
  if (/^## 4\. /.test(line)) {
    inPlatform = true;
    continue;
  }
  if (inPlatform && /^## /.test(line)) break;
  if (!inPlatform) continue;
  if (!line.trim().startsWith('|') || isSeparator(line)) continue;

  const row = cells(line);
  if (platformHeader === null) {
    if (row[0] !== 'Permission') continue;
    platformHeader = row.slice(1).map((label) => {
      const roleKey = PLATFORM_COLUMN_TO_ROLE[label];
      if (roleKey === undefined) fail(`§4: label kolom tidak dikenali: "${label}"`);
      return roleKey;
    });
    continue;
  }

  const key = codeCell(row[0] ?? '');
  if (key === null) continue;
  if (!catalog.has(key)) fail(`§4: permission tidak ada di katalog §2: ${key}`);
  if (!catalog.get(key).isPlatformOnly) {
    fail(`§4: ${key} dipakai role platform tetapi tidak ditandai is_platform_only di §2.1`);
  }

  const values = row.slice(1);
  platformHeader.forEach((roleKey, index) => {
    const raw = (values[index] ?? '').trim();
    if (raw === '—' || raw === '-') return;
    if (!raw.startsWith('✓')) fail(`§4: ${key}/${roleKey}: sel tidak dikenali "${raw}"`);
    if (!platformGrants.has(roleKey)) platformGrants.set(roleKey, []);
    platformGrants.get(roleKey).push(key);
  });
}

if (platformHeader === null) fail('§4 tidak ditemukan — format matriks berubah?');

// ---------------------------------------------------------------------------
// 4. Validasi silang — aturan yang mengikat, bukan komentar
// ---------------------------------------------------------------------------
for (const [roleKey, grants] of tenantGrants) {
  for (const grant of grants) {
    const entry = catalog.get(grant.permissionKey);
    if (entry.isPlatformOnly) {
      fail(`§3.2: ${roleKey} memegang permission platform-only ${grant.permissionKey}`);
    }
  }
}

// Setiap role template wajib punya setidaknya satu permission: role kosong
// adalah template mati yang tidak bisa dibedakan dari salah ketik.
for (const role of TENANT_ROLES) {
  if (!tenantGrants.has(role.key)) fail(`§3.2: role ${role.key} tidak punya satu pun permission`);
}

// DEF-17 (DITERIMA SPM): `audit.read` untuk Finance ber-scope COMPANY, bukan
// TENANT. Ditegakkan di sini supaya matriks tidak bisa diam-diam kembali ke
// TENANT tanpa membuat generator gagal.
{
  const finance = tenantGrants.get('FINANCE') ?? [];
  const auditRead = finance.find((grant) => grant.permissionKey === 'audit.read');
  if (auditRead === undefined) {
    fail('DEF-17: Finance harus memegang audit.read');
  }
  if (auditRead.scope !== 'COMPANY') {
    fail(`DEF-17: audit.read untuk Finance harus COMPANY, ditemukan ${auditRead.scope}`);
  }
}

// DEF-16 (DITERIMA SPM): Production Manager ada di R0; permission
// `manufacturing.*` harus berasal dari R5 (ditahan oleh modul DISABLED).
{
  const production = tenantGrants.get('PRODUCTION_MANAGER') ?? [];
  for (const grant of production) {
    if (!grant.permissionKey.startsWith('manufacturing.')) continue;
    const entry = catalog.get(grant.permissionKey);
    if (entry === undefined || entry.availableFrom !== 'R5') {
      fail(`DEF-16: ${grant.permissionKey} harus tersedia dari R5`);
    }
  }
}

// ---------------------------------------------------------------------------
// 5. Tulis berkas
// ---------------------------------------------------------------------------
const sortedCatalog = [...catalog.values()].sort((a, b) => a.key.localeCompare(b.key));

const catalogLines = sortedCatalog.map(
  (entry) =>
    `  { key: ${JSON.stringify(entry.key)}, category: ${JSON.stringify(entry.category)}, ` +
    `availableFrom: ${JSON.stringify(entry.availableFrom)}, ` +
    `isPlatformOnly: ${String(entry.isPlatformOnly)}, ` +
    `description: ${JSON.stringify(entry.description)} },`,
);

const roleLines = TENANT_ROLES.map((role) => {
  const grants = (tenantGrants.get(role.key) ?? [])
    .slice()
    .sort((a, b) => a.permissionKey.localeCompare(b.permissionKey));
  const grantLines = grants.map(
    (grant) =>
      `      { permissionKey: ${JSON.stringify(grant.permissionKey)}, scope: ${JSON.stringify(grant.scope)} },`,
  );
  return [
    `  {`,
    `    key: ${JSON.stringify(role.key)},`,
    `    name: ${JSON.stringify(role.name)},`,
    `    maxScope: ${JSON.stringify(role.maxScope)},`,
    `    mfaRequired: ${String(role.mfaRequired)},`,
    `    permissions: [`,
    ...grantLines,
    `    ],`,
    `  },`,
  ].join('\n');
});

const platformRoleLines = PLATFORM_ROLES.map((role) => {
  const keys = (platformGrants.get(role.key) ?? []).slice().sort();
  return [
    `  {`,
    `    key: ${JSON.stringify(role.key)},`,
    `    name: ${JSON.stringify(role.name)},`,
    `    permissions: [${keys.map((key) => JSON.stringify(key)).join(', ')}],`,
    `  },`,
  ].join('\n');
});

const output = `/**
 * KATALOG PERMISSION — BERKAS DIHASILKAN. JANGAN DISUNTING DENGAN TANGAN.
 *
 * Sumber: docs/contracts/r0/05-matriks-permission.md
 * Regenerasi: node scripts/gen-permission-catalog.mjs
 * Verifikasi: node scripts/gen-permission-catalog.mjs --check
 *
 * ${sortedCatalog.length} permission · ${TENANT_ROLES.length} role tenant · ${PLATFORM_ROLES.length} role platform.
 */
import type { PermissionScope } from './scope.js';

export interface PermissionDefinition {
  readonly key: string;
  readonly category: string;
  readonly availableFrom: string;
  readonly isPlatformOnly: boolean;
  readonly description: string;
}

export interface RolePermissionGrant {
  readonly permissionKey: string;
  readonly scope: PermissionScope;
}

export interface TenantRoleTemplate {
  readonly key: string;
  readonly name: string;
  readonly maxScope: PermissionScope;
  readonly mfaRequired: boolean;
  readonly permissions: readonly RolePermissionGrant[];
}

export interface PlatformRoleTemplate {
  readonly key: string;
  readonly name: string;
  readonly permissions: readonly string[];
}

export const PERMISSION_CATALOG: readonly PermissionDefinition[] = [
${catalogLines.join('\n')}
];

export const TENANT_ROLE_TEMPLATES: readonly TenantRoleTemplate[] = [
${roleLines.join('\n')}
];

export const PLATFORM_ROLE_TEMPLATES: readonly PlatformRoleTemplate[] = [
${platformRoleLines.join('\n')}
];
`;

// Output dinormalkan lewat Prettier SEBELUM dibandingkan/ditulis, supaya
// `--check` idempoten: `format:check:code` di CI menjalankan `prettier --check`
// pada berkas ini, dan tanpa normalisasi generator akan menghasilkan teks yang
// berbeda dari versi yang sudah diformat.
const prettier = await import('prettier');
const normalized = await prettier.format(output, {
  parser: 'typescript',
  singleQuote: true,
  printWidth: 100,
});

if (process.argv.includes('--check')) {
  let existing = '';
  try {
    existing = readFileSync(OUT_PATH, 'utf8');
  } catch {
    fail(`${OUT_PATH} belum ada. Jalankan generator tanpa --check.`);
  }
  if (existing !== normalized) {
    fail('katalog.generated.ts TIDAK sinkron dengan matriks. Jalankan generator.');
  }
  process.stdout.write(
    `katalog sinkron: ${sortedCatalog.length} permission, ${TENANT_ROLES.length} role tenant, ${PLATFORM_ROLES.length} role platform\n`,
  );
  process.exit(0);
}

writeFileSync(OUT_PATH, normalized, 'utf8');
process.stdout.write(
  `ditulis ${OUT_PATH}: ${sortedCatalog.length} permission, ${TENANT_ROLES.length} role tenant, ${PLATFORM_ROLES.length} role platform\n`,
);
