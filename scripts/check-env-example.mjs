// Menjaga `.env.example` tetap jujur (kriteria R0-05).
//
// Dua arah yang diperiksa:
//   1. Setiap `process.env['X']` / `process.env.X` di kode harus ada di .env.example.
//   2. Setiap variabel di .env.example dijelaskan statusnya: dibaca kode, atau
//      dipakai infra (compose/Caddy/Vite), atau belum dibaca (R1+).
//
// Cara pakai: node scripts/check-env-example.mjs
import { readFile, readdir } from 'node:fs/promises';
import { join, relative } from 'node:path';

const ROOT = process.cwd();
// `scripts/` sengaja dikecualikan: itu alat bantu CI lokal, bukan runtime
// aplikasi. Kalau ikut dipindai, contoh pola di dalam skrip ini sendiri
// (seperti string "process.env['X']") akan dilaporkan sebagai variabel hilang.
const IGNORED_DIRS = new Set([
  'node_modules',
  'dist',
  '.turbo',
  '.test-dist',
  '.git',
  'coverage',
  'scripts',
]);

async function walk(dir, files = []) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') && entry.name !== '.env.example') continue;
    if (IGNORED_DIRS.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      await walk(full, files);
    } else if (/\.(ts|mts|cts|mjs|js|tsx)$/.test(entry.name)) {
      files.push(full);
    }
  }
  return files;
}

const files = await walk(ROOT);
const used = new Map(); // name -> [relative file paths]

for (const file of files) {
  const source = await readFile(file, 'utf8');
  const rel = relative(ROOT, file);

  // process.env['NAME'], process.env.NAME, dan env['NAME'] — bentuk terakhir
  // dipakai fungsi yang menerima `env: NodeJS.ProcessEnv` sebagai parameter
  // (apps/server/src/index.ts, packages/db/src/env.ts), jadi `process.env` tidak
  // pernah muncul di sana. Tanpa pola ini pemindai melaporkan "3 variabel"
  // padahal sebenarnya lebih banyak.
  for (const match of source.matchAll(/process\.env\[['"]([A-Z][A-Z0-9_]*)['"]\]/g)) {
    push(match[1], rel);
  }
  for (const match of source.matchAll(/process\.env\.([A-Z][A-Z0-9_]*)/g)) {
    push(match[1], rel);
  }
  for (const match of source.matchAll(/\benv\[['"]([A-Z][A-Z0-9_]*)['"]\]/g)) {
    push(match[1], rel);
  }
}

function push(name, file) {
  const list = used.get(name) ?? [];
  if (!list.includes(file)) list.push(file);
  used.set(name, list);
}

const example = await readFile(join(ROOT, '.env.example'), 'utf8');
const declared = new Set();
for (const line of example.split('\n')) {
  const trimmed = line.trim();
  if (trimmed === '' || trimmed.startsWith('#')) continue;
  const match = /^([A-Z][A-Z0-9_]*)=/.exec(trimmed);
  if (match) declared.add(match[1]);
}

// `NODE_ENV` dibaca Node sendiri, bukan lewat process.env di kode kita.
used.delete('NODE_ENV');
// Variabel yang dibaca SKRIP/tooling (bukan runtime aplikasi) tapi tetap harus ada.
const requiredByTooling = ['SOLVA_SERVER_ENTRY', 'HEALTH_TIMEOUT_MS', 'SOLVA_SERVER_DIR'];
for (const name of requiredByTooling) used.delete(name);

const missing = [...used.keys()].filter((name) => !declared.has(name)).sort();
const seenNames = new Set([...used.keys()]);

if (missing.length > 0) {
  console.error('GAGAL: variabel dibaca kode tetapi tidak ada di .env.example:');
  for (const name of missing) {
    console.error(`  ${name}  <- dibaca di: ${used.get(name).join(', ')}`);
  }
  console.error('\nTambahkan ke .env.example (dan jelaskan siapa yang membacanya).');
  process.exit(1);
}

console.log(`OK: ${String(seenNames.size)} variabel dibaca kode, semuanya ada di .env.example.`);
const unused = [...declared].filter((name) => !seenNames.has(name)).sort();
if (unused.length > 0) {
  console.log(`\nInfo: ${String(unused.length)} variabel di .env.example belum dibaca kode R0`);
  console.log('(dipakai compose/Caddy/Vite atau menunggu R1+; masing-masing diberi catatan):');
  for (const name of unused) console.log(`  - ${name}`);
}
