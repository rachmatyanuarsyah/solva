/**
 * Adapter S3 untuk ekspor — kontrak R1a `16` §5.2: aliran dikirim apa adanya dengan ukuran dan MD5,
 * tanpa `aws-chunked` atau trailer checksum yang tidak didukung semua storage S3-compatible.
 */
/* global Buffer, AbortSignal, URL */
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { after, before, test } from 'node:test';
import { S3ObjectStore, loadSharedObjectStore } from '../../dist/storage/s3.js';

const seen = [];
let server;
let store;
let answer = 200;

before(async () => {
  server = createServer((req, res) => {
    if (answer === 'diam') return;
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      seen.push({
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: Buffer.concat(chunks),
      });
      res.statusCode = answer;
      res.end();
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  store = loadSharedObjectStore(
    {
      OBJECT_STORAGE_ENDPOINT: `http://127.0.0.1:${server.address().port}`,
      OBJECT_STORAGE_REGION: 'sgp1',
      OBJECT_STORAGE_BUCKET_PRIVATE: 'uji',
      OBJECT_STORAGE_ACCESS_KEY_ID: 'kunci-sintetis',
      OBJECT_STORAGE_SECRET_ACCESS_KEY: 'rahasia-sintetis',
      OBJECT_STORAGE_FORCE_PATH_STYLE: 'true',
    },
    () => assert.fail('konfigurasi lengkap'),
  );
});
after(() => {
  server.closeAllConnections();
  server.close();
});

const upload = (bytes, signal = AbortSignal.timeout(5000)) =>
  store.putStream(
    'exports/a.zip',
    Readable.from([bytes.subarray(0, 70_000), bytes.subarray(70_000)]),
    {
      contentType: 'application/zip',
      sizeBytes: bytes.length,
      md5: createHash('md5').update(bytes).digest('base64'),
      signal,
    },
  );

test('putStream: isi utuh, ukuran dan MD5, tanpa aws-chunked', async () => {
  const bytes = randomBytes(200_000);
  await upload(bytes);
  const r = seen.at(-1);
  assert.equal(r.method, 'PUT');
  assert.match(r.url, /^\/uji\/exports\/a\.zip/);
  assert.ok(r.body.equals(bytes));
  const h = r.headers;
  assert.equal(h['content-length'], String(bytes.length));
  assert.equal(h['content-md5'], createHash('md5').update(bytes).digest('base64'));
  assert.equal(h['x-amz-acl'], 'private');
  for (const name of [
    'transfer-encoding',
    'content-encoding',
    'x-amz-trailer',
    'x-amz-decoded-content-length',
  ])
    assert.equal(h[name], undefined, name);
});

test('putStream: penolakan storage dan batas waktu menjadi galat', async () => {
  answer = 400;
  await assert.rejects(upload(randomBytes(1000)));
  answer = 'diam';
  await assert.rejects(upload(randomBytes(1000), AbortSignal.timeout(100)), { name: 'AbortError' });
  answer = 200;
});

test('delete: storage yang diam tidak menahan pemanggil', async () => {
  answer = 'diam';
  const quick = new S3ObjectStore(store.client, 'uji', 100);
  await assert.rejects(quick.delete('exports/a.zip'), { name: 'AbortError' });
  answer = 200;
  await store.delete('exports/a.zip');
  assert.equal(seen.at(-1).method, 'DELETE');
});

test('presignGet: paling lama 300 detik, tanpa syarat checksum', async () => {
  const url = new URL(
    await store.presignGet('exports/a.zip', 9999, {
      contentType: 'application/zip',
      contentDisposition: 'attachment; filename="x.zip"',
    }),
  );
  assert.equal(url.searchParams.get('X-Amz-Expires'), '300');
  assert.equal(url.searchParams.get('x-amz-checksum-mode'), null);
});

test('loadSharedObjectStore: konfigurasi kurang → null dan nama env yang kosong', () => {
  let missing;
  assert.equal(
    loadSharedObjectStore({ NODE_ENV: 'production', OBJECT_STORAGE_ENDPOINT: 'http://x' }, (m) => {
      missing = m;
    }),
    null,
  );
  assert.equal(missing.length, 4);
});
