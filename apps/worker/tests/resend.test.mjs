/**
 * Adapter Resend + konfigurasi email worker — kontrak R1a `10` §7.1 (AT-PAY-14 bagian adapter).
 * Tanpa jaringan: `fetch` diganti stub; kunci sintetis.
 */
/* global Buffer, Response */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classifyResendError, displayName, resendEmailSender } from '../dist/resend.js';
import { loadEmailSender } from '../dist/email-config.js';
import { DEFAULT_SCHEDULED_JOBS, notificationJobs } from '../dist/worker.js';

const MESSAGE = {
  idempotencyKey: '01a2a2b5-6a93-73b7-8943-fb21fb1ef8dc',
  fromName: 'Toko "Kopi" <Gayo>\r\nBcc: x',
  to: 'budi@contoh.test',
  subject: 'Pesanan',
  text: 'teks',
  html: '<p>teks</p>',
  tags: [{ name: 'delivery_id', value: '01a2a2b5-6a93-73b7-8943-fb21fb1ef8dc' }],
};

function stub(status, body) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    if (body instanceof Error) throw body;
    return new Response(JSON.stringify(body), { status });
  };
  return { calls, fetchImpl };
}

test('kirim: header Idempotency-Key, From aman, tag, hasil SENT', async () => {
  const s = stub(200, { id: 're_123' });
  const sender = resendEmailSender({
    apiKey: 're_test_sintetis',
    fromAddress: 'pesanan@toko.test',
    fetch: s.fetchImpl,
  });
  assert.deepEqual(await sender.send(MESSAGE), { kind: 'SENT', messageId: 're_123' });
  const { url, init } = s.calls[0];
  assert.equal(url, 'https://api.resend.com/emails');
  assert.equal(init.headers['idempotency-key'], MESSAGE.idempotencyKey);
  assert.equal(init.headers.authorization, 'Bearer re_test_sintetis');
  const body = JSON.parse(init.body);
  assert.equal(body.from, '"Toko Kopi Gayo Bcc: x" <pesanan@toko.test>');
  assert.deepEqual(body.to, ['budi@contoh.test']);
  assert.deepEqual(body.tags, MESSAGE.tags);
});

test('pemetaan galat Resend (10 §7.1 langkah 5)', async () => {
  assert.deepEqual(classifyResendError(409, 'concurrent_idempotent_requests'), {
    kind: 'RETRY',
    code: 'concurrent_idempotent_requests',
  });
  assert.equal(classifyResendError(409, 'invalid_idempotent_request').kind, 'FAILED');
  assert.equal(classifyResendError(422, 'validation_error').kind, 'FAILED');
  assert.equal(classifyResendError(400, 'invalid_idempotency_key').kind, 'FAILED');
  assert.equal(classifyResendError(429, 'rate_limit_exceeded').kind, 'RETRY');
  assert.equal(classifyResendError(500, 'application_error').kind, 'RETRY');
  assert.equal(classifyResendError(403, 'invalid_api_key').kind, 'RETRY');
  const logs = [];
  const s = stub(403, { name: 'invalid_api_key', message: 'x' });
  const sender = resendEmailSender({
    apiKey: 'k',
    fromAddress: 'a@b.test',
    fetch: s.fetchImpl,
    log: (e) => logs.push(e),
  });
  assert.equal((await sender.send(MESSAGE)).kind, 'RETRY');
  assert.equal(logs[0].level, 'error');
  assert.ok(!JSON.stringify(logs).includes('budi@'), 'log tanpa alamat');
  const net = stub(0, new TypeError('fetch failed'));
  assert.deepEqual(
    await resendEmailSender({ apiKey: 'k', fromAddress: 'a@b.test', fetch: net.fetchImpl }).send(
      MESSAGE,
    ),
    { kind: 'RETRY', code: 'NETWORK' },
  );
  assert.equal(displayName('  '), 'Solva');
  assert.equal(displayName('Kopi, Teh: Gayo'), 'Kopi, Teh: Gayo');
});

test('konfigurasi: production wajib kunci, setengah = gagal, dev tanpa kunci = log', () => {
  const log = () => {};
  assert.throws(() => loadEmailSender({ NODE_ENV: 'production' }, log), /wajib/);
  assert.throws(() => loadEmailSender({ RESEND_API_KEY: 'k' }, log), /keduanya/);
  assert.throws(
    () => loadEmailSender({ RESEND_API_KEY: 'k', EMAIL_FROM: 'Toko <a@b.test>' }, log),
    /alamat/,
  );
  assert.ok(loadEmailSender({}, log));
  assert.ok(
    loadEmailSender({ NODE_ENV: 'production', RESEND_API_KEY: 'k', EMAIL_FROM: 'a@b.test' }, log),
  );
});

test('job notifikasi terdaftar: kirim 30 detik, pengingat 15 menit', () => {
  const jobs = notificationJobs({
    sender: { send: async () => ({ kind: 'SENT', messageId: 'x' }) },
    secrets: { identityKey: Buffer.alloc(32), orderTokenKey: Buffer.alloc(32, 1) },
  });
  assert.deepEqual(
    jobs.map((j) => [j.name, j.everyMs]),
    [
      ['notification.send', 30_000],
      ['notification.payment_reminder', 900_000],
    ],
  );
});

test('job terjadwal default: jadwal sesuai architecture 7.7.4', () => {
  assert.deepEqual(Object.fromEntries(DEFAULT_SCHEDULED_JOBS.map((j) => [j.name, j.everyMs])), {
    'payment.expiry': 60_000,
    'shipment.auto_deliver': 3_600_000,
    'order.complete': 3_600_000,
    'shipping.closePassThrough': 3_600_000,
    'storefront.expired_ratio': 3_600_000,
    'analytics.identity_erasure': 86_400_000,
    'customer.access.prune': 86_400_000,
    'payment.review_sla': 900_000,
  });
});
