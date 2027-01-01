/**
 * `GET /internal/tls/ask` (kontrak R1a `19` §4, AT-DOM-03 bagian server): jawaban 200/404 dan
 * penolakan permintaan yang lewat reverse proxy. Database memakai pengganti.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { handleTlsAsk } from '../src/tls-ask.js';

test('AT-DOM-03 [K]: endpoint ask — hanya GET internal tanpa X-Forwarded-For', async (t) => {
  const asked: unknown[] = [];
  const appPool = {
    query: (_sql: string, params: unknown[]) => {
      asked.push(params[0]);
      if (params[0] === 'rusak.contoh.test') return Promise.reject(new Error('db mati'));
      return Promise.resolve({ rows: [{ allowed: params[0] === 'toko.contoh.test' }] });
    },
  };
  const server = createServer((req, res) => {
    void handleTlsAsk(req, res, { appPool: appPool as never });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const { port } = server.address() as AddressInfo;

  const ask = (path: string, headers: Record<string, string> = {}, method = 'GET') =>
    new Promise<number>((resolve, reject) => {
      httpRequest({ host: '127.0.0.1', port, path, method, headers }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      })
        .on('error', reject)
        .end();
    });

  const ok = '/internal/tls/ask?domain=toko.contoh.test';
  assert.equal(await ask(ok), 200);
  assert.equal(await ask('/internal/tls/ask?domain=lain.contoh.test'), 404);
  assert.equal(await ask('/internal/tls/ask?domain=rusak.contoh.test'), 503);
  asked.length = 0;
  assert.equal(await ask(ok, { 'x-forwarded-for': '203.0.113.5' }), 404);
  assert.equal(await ask(ok, { 'x-forwarded-for': '' }), 404);
  assert.equal(await ask(ok, {}, 'POST'), 404);
  assert.equal(await ask('/internal/tls/ask'), 404);
  assert.equal(await ask(`/internal/tls/ask?domain=${'a'.repeat(254)}`), 404);
  assert.deepEqual(asked, [], 'permintaan yang ditolak tidak menyentuh database');
});
