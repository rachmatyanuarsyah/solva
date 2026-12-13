// Menjaga nama folder aplikasi server tetap satu sumber (keputusan blueprint §7.3).
//
// Blueprint menamai container server `apps/server`; scaffold R0-03 sempat
// memakai `apps/api`. Keputusan final (R0-05b) adalah `apps/server`, jadi yang
// dijaga di sini: nama folder hanya ditulis di SATU tempat
// (packages/config/workspace-roots.mjs) dan semua tempat lain setuju dengannya.
//
// CATATAN CAKUPAN: skrip ini TIDAK memeriksa README. `make check` hijau bukan
// bukti rename lengkap — README diperiksa manual. Nama paket npm (`@solva/server`)
// SUDAH diperiksa (lihat bagian 5).
//
// Skrip ini sengaja tidak bergantung pada Makefile atau docker-compose.yml
// yang mungkin belum ada di branch ini — ia memeriksa apa yang ada, dan
// melewati yang tidak ada dengan catatan. `make check` memanggil skrip yang
// sama, jadi tidak ada dua definisi "konsisten".
import { readFile, access } from 'node:fs/promises';
import { join } from 'node:path';

const ROOT = process.cwd();
const problems = [];
const notes = [];

async function exists(path) {
  try {
    await access(join(ROOT, path));
    return true;
  } catch {
    return false;
  }
}

// 1. Sumber tunggal harus bisa diimpor dan berisi nama folder yang benar-benar ada.
let server;
let web;
try {
  const mod = await import(join(ROOT, 'packages/config/workspace-roots.mjs'));
  server = mod.server;
  web = mod.web;
} catch (error) {
  console.error(
    `GAGAL: tidak bisa mengimpor packages/config/workspace-roots.mjs: ${
      error instanceof Error ? error.message : String(error)
    }`,
  );
  process.exit(1);
}

if (typeof server !== 'string' || server === '') {
  problems.push('workspace-roots.mjs: `server` harus string tidak kosong');
}
if (typeof web !== 'string' || web === '') {
  problems.push('workspace-roots.mjs: `web` harus string tidak kosong');
}

if (typeof server === 'string' && server !== '') {
  if (!(await exists(`apps/${server}`))) {
    problems.push(`apps/${server} tidak ada, padahal workspace-roots.mjs menyebut '${server}'`);
  }
  if (!(await exists(`apps/${server}/package.json`))) {
    problems.push(`apps/${server}/package.json tidak ada`);
  }
}

// 2. docker-compose.yml (bila ada) harus memakai default yang sama.
if (await exists('docker-compose.yml')) {
  const compose = await readFile(join(ROOT, 'docker-compose.yml'), 'utf8');
  const match = /SOLVA_SERVER_DIR:-([a-z0-9_-]+)/.exec(compose);
  if (match === null) {
    problems.push(
      'docker-compose.yml tidak punya default SOLVA_SERVER_DIR; ' +
        'nama folder server akan ditulis ulang di sana',
    );
  } else if (match[1] !== server) {
    problems.push(
      `docker-compose.yml default SOLVA_SERVER_DIR='${String(match[1])}' ` +
        `!= workspace-roots.mjs '${server}'`,
    );
  }
} else {
  notes.push('docker-compose.yml belum ada di branch ini — dilewati');
}

// 3. Dockerfile (bila ada) harus menerima nama folder lewat build arg, bukan
//    menuliskannya sendiri.
if (await exists('deploy/Dockerfile.server')) {
  const dockerfile = await readFile(join(ROOT, 'deploy/Dockerfile.server'), 'utf8');
  if (!/ARG\s+SERVER_DIR/.test(dockerfile)) {
    problems.push('deploy/Dockerfile.server tidak menerima ARG SERVER_DIR');
  }
  // Path absolut apps/<server>/ yang di-hardcode akan patah saat rename.
  // Pola dibangun dari `server` saat ini, bukan dari nama lama: setelah rename
  // R0-05b, `apps/api/` tidak lagi nama yang berbahaya.
  if (new RegExp(`apps/${server}/`).test(dockerfile)) {
    problems.push(
      `deploy/Dockerfile.server menulis path apps/${server}/ secara harfiah; ` +
        'pakai ${SERVER_DIR} supaya rename murah',
    );
  }
} else {
  notes.push('deploy/Dockerfile.server belum ada di branch ini — dilewati');
}

// 4. Workflow CI tidak boleh menulis path apps/<server>/ secara harfiah.
if (await exists('.github/workflows/ci.yml')) {
  const ci = await readFile(join(ROOT, '.github/workflows/ci.yml'), 'utf8');
  if (new RegExp(`apps/${server}/`).test(ci)) {
    problems.push(
      `.github/workflows/ci.yml menulis path apps/${server}/ secara harfiah; ` +
        'baca dari workspace-roots.mjs supaya rename murah',
    );
  }
}

// 5. Nama paket npm harus mengikuti nama folder. Ini yang dulu TIDAK diperiksa
//    (gap R0-05b): `make check` bisa hijau padahal package.json masih
//    `@solva/api`. README tetap diperiksa manual.
if (typeof server === 'string' && server !== '') {
  const pkgPath = `apps/${server}/package.json`;
  if (await exists(pkgPath)) {
    const pkg = JSON.parse(await readFile(join(ROOT, pkgPath), 'utf8'));
    const expected = `@solva/${server}`;
    if (pkg.name !== expected) {
      problems.push(`${pkgPath} name='${String(pkg.name)}' != '${expected}'`);
    }
  }
}

for (const note of notes) console.log(`info: ${note}`);

if (problems.length > 0) {
  console.error('GAGAL: nama folder server tidak konsisten:');
  for (const problem of problems) console.error(`  - ${problem}`);
  process.exit(1);
}

console.log(
  `OK: server=apps/${String(server)}, web=apps/${String(web)} — satu sumber, semua setuju.`,
);
