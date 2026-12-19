#!/usr/bin/env node
/**
 * Generator COA template — R1a S6a (kontrak docs/contracts/r1a/06-erd-akuntansi.md §6).
 *
 * SUMBER KEBENARAN: `docs/accounting/coa-template.md` (Lampiran B.2).
 * Keluaran (TIDAK BOLEH disunting dengan tangan):
 *  - `packages/domain/src/accounting/coa-template.generated.ts`
 *  - blok bertanda `-- BEGIN GENERATED coa-template` … `-- END GENERATED coa-template`
 *    di `packages/db/migrations/0012_accounting_core.sql`
 *
 * `--check` dipakai CI: keluaran yang tidak sinkron dengan Lampiran B = gagal.
 * Baris tabel yang bentuknya tidak dikenali = error, bukan dilewati.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import process from 'node:process';
import console from 'node:console';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const DOC = resolve(ROOT, 'docs/accounting/coa-template.md');
const TS_OUT = resolve(ROOT, 'packages/domain/src/accounting/coa-template.generated.ts');
const SQL_OUT = resolve(ROOT, 'packages/db/migrations/0012_accounting_core.sql');
const BEGIN = '-- BEGIN GENERATED coa-template';
const END = '-- END GENERATED coa-template';

const GROUP_TYPE = {
  1: 'ASSET',
  2: 'LIABILITY',
  3: 'EQUITY',
  4: 'REVENUE',
  5: 'COGS',
  6: 'EXPENSE',
  8: 'OTHER',
};
const BALANCE = { D: 'DEBIT', K: 'CREDIT', 'D/K': 'BOTH', '—': null };
const RELEASES = new Set(['R1a', 'R1b', 'R2', 'R3', 'R4']);

function fail(msg) {
  console.error(`gen-coa-template: ${msg}`);
  process.exit(1);
}

function parse() {
  const text = readFileSync(DOC, 'utf8');
  const start = text.indexOf('### B.2 Daftar akun');
  if (start < 0) fail('bagian "### B.2 Daftar akun" tidak ditemukan');
  const rest = text.slice(start).split('\n').slice(1);
  const rows = [];
  let inTable = false;
  for (const line of rest) {
    if (line.startsWith('|')) {
      inTable = true;
      const cells = line
        .split('|')
        .slice(1, -1)
        .map((c) => c.trim());
      if (cells[0] === 'Kode' || /^-+$/.test(cells[0])) continue;
      if (cells.length !== 7) fail(`baris dengan ${cells.length} kolom: ${line}`);
      rows.push(cells);
    } else if (inTable) {
      break;
    }
  }
  if (rows.length === 0) fail('tabel B.2 kosong');

  const seen = new Set();
  const accounts = rows.map(
    ([code, rawName, typeLabel, bal, purposeCell, controlCell, release]) => {
      if (!/^[1-68]-[0-9]{4}$/.test(code)) fail(`kode tidak sah: ${code}`);
      if (seen.has(code)) fail(`kode ganda: ${code}`);
      seen.add(code);
      const group = Number(code[0]);
      const isHeader = rawName.endsWith(' (H)');
      const name = isHeader ? rawName.slice(0, -4) : rawName;
      if (name.length < 1 || name.length > 120) fail(`nama ${code} di luar 1–120 karakter`);
      if (!(bal in BALANCE)) fail(`saldo normal tidak dikenal di ${code}: ${bal}`);
      const isContra = /\(kontra\)/.test(typeLabel);
      let purpose = null;
      if (purposeCell !== '—') {
        const m = /^`([A-Z_]+)`/.exec(purposeCell);
        if (!m) fail(`mapping purpose tidak dikenali di ${code}: ${purposeCell}`);
        purpose = m[1];
      }
      if (!['Ya', '—'].includes(controlCell)) fail(`kolom Control tidak dikenali di ${code}`);
      if (!RELEASES.has(release)) fail(`rilis tidak dikenal di ${code}: ${release}`);
      if (isHeader && purpose) fail(`header ${code} tidak boleh punya purpose`);
      if (isHeader && code.slice(2) !== '0000') fail(`header ${code} harus berakhiran 0000`);
      return {
        code,
        name,
        accountType: GROUP_TYPE[group],
        normalBalance: BALANCE[bal],
        isContra,
        isHeader,
        parentCode: isHeader ? null : `${group}-0000`,
        purpose,
        purposeRelease: purpose ? release : null,
        isControlInfo: controlCell === 'Ya',
      };
    },
  );
  for (const a of accounts) {
    if (a.parentCode && !accounts.some((h) => h.code === a.parentCode && h.isHeader)) {
      fail(`akun ${a.code} tanpa header ${a.parentCode}`);
    }
  }
  return accounts;
}

const sqlStr = (v) => (v === null ? 'NULL' : `'${String(v).replace(/'/g, "''")}'`);

function renderSql(accounts) {
  const rows = accounts.map(
    (a) =>
      `    (${sqlStr(a.code)}, ${sqlStr(a.name)}, ${sqlStr(a.accountType)}, ${sqlStr(a.normalBalance)}, ` +
      `${a.isContra}, ${a.isHeader}, ${sqlStr(a.parentCode)}, ${sqlStr(a.purpose)}, ${sqlStr(a.purposeRelease)})`,
  );
  return [
    BEGIN,
    '-- Dihasilkan `node scripts/gen-coa-template.mjs` dari docs/accounting/coa-template.md (B.2).',
    '-- Jangan disunting dengan tangan.',
    'CREATE OR REPLACE FUNCTION accounting_coa_template()',
    'RETURNS TABLE (code text, name text, account_type text, normal_balance text, is_contra boolean,',
    '               is_header boolean, parent_code text, purpose text, purpose_release text)',
    'LANGUAGE sql IMMUTABLE AS $coa$',
    '  SELECT * FROM (VALUES',
    rows.join(',\n'),
    '  ) AS t(code, name, account_type, normal_balance, is_contra, is_header, parent_code, purpose, purpose_release)',
    '$coa$;',
    END,
  ].join('\n');
}

function renderTs(accounts) {
  const body = accounts
    .map(
      (a) =>
        `  { code: ${JSON.stringify(a.code)}, name: ${JSON.stringify(a.name)}, accountType: ${JSON.stringify(a.accountType)}, ` +
        `normalBalance: ${JSON.stringify(a.normalBalance)}, isContra: ${a.isContra}, isHeader: ${a.isHeader}, ` +
        `parentCode: ${JSON.stringify(a.parentCode)}, purpose: ${JSON.stringify(a.purpose)}, purposeRelease: ${JSON.stringify(a.purposeRelease)} },`,
    )
    .join('\n');
  return `// Dihasilkan \`node scripts/gen-coa-template.mjs\` dari docs/accounting/coa-template.md (Lampiran B.2).
// JANGAN disunting dengan tangan; CI menjalankan \`--check\`.

export type AccountType = 'ASSET' | 'LIABILITY' | 'EQUITY' | 'REVENUE' | 'COGS' | 'EXPENSE' | 'OTHER';
export type NormalBalance = 'DEBIT' | 'CREDIT' | 'BOTH';

export interface CoaTemplateAccount {
  readonly code: string;
  readonly name: string;
  readonly accountType: AccountType;
  readonly normalBalance: NormalBalance | null;
  readonly isContra: boolean;
  readonly isHeader: boolean;
  readonly parentCode: string | null;
  readonly purpose: string | null;
  readonly purposeRelease: string | null;
}

export const COA_TEMPLATE: readonly CoaTemplateAccount[] = [
${body}
];
`;
}

function spliceSql(current, block) {
  const b = current.indexOf(BEGIN);
  const e = current.indexOf(END);
  if (b < 0 || e < 0 || e < b) fail(`penanda blok generated tidak ditemukan di ${SQL_OUT}`);
  return current.slice(0, b) + block + current.slice(e + END.length);
}

const accounts = parse();
// Diformat Prettier agar lolos `format:check:code` tanpa langkah manual.
const prettier = await import('prettier');
const ts = await prettier.format(renderTs(accounts), {
  ...(await prettier.resolveConfig(TS_OUT)),
  filepath: TS_OUT,
});
const sqlCurrent = readFileSync(SQL_OUT, 'utf8');
const sql = spliceSql(sqlCurrent, renderSql(accounts));

if (process.argv.includes('--check')) {
  let tsCurrent = '';
  try {
    tsCurrent = readFileSync(TS_OUT, 'utf8');
  } catch {
    // belum ada
  }
  const stale = [];
  if (tsCurrent !== ts) stale.push(TS_OUT);
  if (sqlCurrent !== sql) stale.push(SQL_OUT);
  if (stale.length) {
    fail(
      `tidak sinkron dengan Lampiran B: ${stale.join(', ')}. Jalankan node scripts/gen-coa-template.mjs`,
    );
  }
  console.log(`gen-coa-template: sinkron (${accounts.length} akun)`);
} else {
  writeFileSync(TS_OUT, ts);
  writeFileSync(SQL_OUT, sql);
  console.log(`gen-coa-template: ${accounts.length} akun ditulis`);
}
