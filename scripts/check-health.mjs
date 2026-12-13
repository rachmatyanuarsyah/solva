// Bukti bahwa server hasil build benar-benar melayani GET /health -> 200.
//
// Kenapa bukan `pnpm --filter @solva/server start &` seperti biasa:
//   - workflow ini DILARANG memakai background process / `&` (kriteria R0-04);
//   - server yang mati diam-diam akan membuat `curl` gagal dengan pesan yang
//     tidak berguna. Di sini stderr server ikut ditampilkan.
//
// Server dijalankan sebagai child process oleh skrip ini, ditunggu sampai
// baris "siap" muncul di stdout, diuji, lalu dimatikan. Tanpa `&` di shell,
// tanpa port yang di-hardcode (pakai SERVER_PORT=0 -> port acak dari OS).
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

const entry = process.env['SOLVA_SERVER_ENTRY'];
if (!entry) {
  console.error('SOLVA_SERVER_ENTRY belum di-set');
  process.exit(1);
}

const timeoutMs = Number.parseInt(process.env['HEALTH_TIMEOUT_MS'] ?? '30000', 10);

const child = spawn(process.execPath, [entry], {
  env: {
    ...process.env,
    NODE_ENV: 'test',
    // 0 = OS memilih port bebas. Tidak ada port yang bisa bentrok di runner.
    SERVER_PORT: '0',
    SERVER_HOST: '127.0.0.1',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});

let stdout = '';
let stderr = '';
child.stdout.on('data', (chunk) => {
  stdout += String(chunk);
  process.stdout.write(String(chunk));
});
child.stderr.on('data', (chunk) => {
  stderr += String(chunk);
  process.stderr.write(String(chunk));
});

function fail(message) {
  console.error(`\nGAGAL: ${message}`);
  if (stderr.trim() !== '') {
    console.error('--- stderr server ---');
    console.error(stderr.trim());
  }
  child.kill('SIGKILL');
  process.exit(1);
}

// Tunggu sampai server menulis baris siap; baris itu memuat URL sungguhan
// termasuk port yang dipilih OS.
let url = null;
const deadline = Date.now() + timeoutMs;
while (Date.now() < deadline) {
  const match = /siap di (http:\/\/[^\s]+)/.exec(stdout);
  if (match?.[1] !== undefined) {
    url = match[1];
    break;
  }
  if (child.exitCode !== null) {
    fail(`server keluar lebih awal dengan kode ${String(child.exitCode)}`);
  }
  await delay(100);
}

if (url === null) {
  fail(`server tidak menyatakan siap dalam ${String(timeoutMs)} ms`);
}

const healthUrl = new URL('/health', url).toString();
let response;
try {
  response = await fetch(healthUrl, { signal: AbortSignal.timeout(10_000) });
} catch (error) {
  fail(`GET ${healthUrl} gagal: ${error instanceof Error ? error.message : String(error)}`);
}

if (response.status !== 200) {
  fail(`GET ${healthUrl} mengembalikan ${String(response.status)}, harus 200`);
}

const body = await response.json();
if (body === null || typeof body !== 'object' || body.status !== 'ok') {
  fail(`body /health tidak memuat status:"ok" (dapat: ${JSON.stringify(body)})`);
}

console.log(`\nOK: GET ${healthUrl} -> 200 ${JSON.stringify(body)}`);

child.kill('SIGTERM');
// Beri kesempatan shutdown rapi; kalau tidak, paksa.
await delay(500);
if (child.exitCode === null) {
  child.kill('SIGKILL');
}
process.exit(0);
