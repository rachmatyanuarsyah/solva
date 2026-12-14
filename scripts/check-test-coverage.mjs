#!/usr/bin/env node
/**
 * check-test-coverage.mjs — tidak ada file test yang boleh dilewati diam-diam.
 *
 * Latar (N17-B): `packages/db` punya `tests/tenant-context.test.mjs` tetapi
 * TIDAK punya script `test`. `turbo run test` melewati paket tanpa script itu,
 * jadi CI hijau tanpa pernah menjalankan satu pun uji isolasi tenant. Hijau
 * yang tidak membuktikan apa pun lebih berbahaya daripada merah.
 *
 * Aturan yang ditegakkan:
 *   1. Setiap paket yang punya file `*.test.*` / `*.spec.*` WAJIB punya script
 *      `test` atau `test:*` di package.json-nya.
 *   2. Setiap file test harus tercakup oleh salah satu script itu, supaya file
 *      baru tidak lolos hanya karena paketnya sudah punya satu script test.
 *
 * Exit 0 = semua file test punya jalan untuk dijalankan.
 * Exit 1 = ada file test yang tidak akan pernah dijalankan CI.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import process from 'node:process';

const ROOT = process.cwd();
const WORKSPACE_DIRS = ['apps', 'packages'];
const TEST_FILE = /\.(test|spec)\.[cm]?[jt]sx?$/;
const SKIP_DIRS = new Set(['node_modules', 'dist', '.turbo', 'coverage', '.git']);

/** Kumpulkan file test di dalam satu direktori paket. */
function collectTestFiles(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    if (SKIP_DIRS.has(entry)) continue;
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) collectTestFiles(full, out);
    else if (TEST_FILE.test(entry)) out.push(full);
  }
  return out;
}

/** Apakah script ini benar-benar menjalankan test runner? */
function scriptRunsTests(command) {
  if (!command) return false;
  return /--test|vitest|jest|mocha|ava|tap/.test(command);
}

const problems = [];
const summary = [];

for (const group of WORKSPACE_DIRS) {
  let entries;
  try {
    entries = readdirSync(join(ROOT, group));
  } catch {
    continue; // grup tidak ada
  }

  for (const name of entries) {
    const pkgDir = join(ROOT, group, name);
    let pkg;
    try {
      pkg = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'));
    } catch {
      continue; // bukan paket
    }

    const testFiles = collectTestFiles(pkgDir);
    if (testFiles.length === 0) continue;

    const scripts = pkg.scripts ?? {};
    const runners = Object.entries(scripts).filter(
      ([key, cmd]) => (key === 'test' || key.startsWith('test:')) && scriptRunsTests(cmd),
    );

    const rel = relative(ROOT, pkgDir);
    if (runners.length === 0) {
      problems.push(
        `${rel}: punya ${testFiles.length} file test tetapi TIDAK ada script ` +
          `"test"/"test:*" yang menjalankannya — turbo akan melewati paket ini.`,
      );
      continue;
    }

    // Setiap file test harus tercakup minimal satu runner.
    const uncovered = testFiles.filter((file) => {
      const relFile = relative(pkgDir, file);
      return !runners.some(([, cmd]) => {
        // `tests/**` atau `tests/*.test.*` / `tests/*.spec.*` mencakup semua file test.
        if (/tests\/\*\*|tests\/[^\s]*\*\.(test|spec)/.test(cmd)) return true;
        // `node --test .test-dist/tests/` hanya menjalankan hasil kompilasi
        // tsconfig.test.json (sumber .ts/.tsx/.js/.jsx). File .mjs TIDAK dikompilasi
        // ke .test-dist, jadi TIDAK tercakup. Cabang `$` yang lama menganggap `tests/`
        // polos — termasuk `.test-dist/tests/` — mencakup semuanya, sehingga file .mjs
        // yang tidak pernah dikompilasi lolos diam-diam.
        if (/\.test-dist\/tests\//.test(cmd) && /\.(ts|tsx|js|jsx)$/.test(relFile)) return true;
        // Kalau script menyebut path file secara eksplisit, cocokkan langsung.
        return cmd.includes(relFile);
      });
    });

    if (uncovered.length > 0) {
      problems.push(
        `${rel}: file test tidak tercakup script mana pun: ` +
          uncovered.map((f) => relative(ROOT, f)).join(', '),
      );
      continue;
    }

    summary.push(
      `${rel}: ${testFiles.length} file test, runner = ${runners.map(([k]) => k).join(', ')}`,
    );
  }
}

for (const line of summary) console.log(`  ok  ${line}`);

if (problems.length > 0) {
  console.error('\nGAGAL: ada file test yang tidak akan pernah dijalankan CI.');
  for (const p of problems) console.error(`  - ${p}`);
  console.error(
    '\nPerbaiki dengan menambahkan script "test" (atau "test:integration") ' +
      'yang benar-benar menjalankan file tersebut. Jangan menghapus file test-nya.',
  );
  process.exit(1);
}

console.log(`\nOK: semua file test punya runner (${summary.length} paket diperiksa).`);
