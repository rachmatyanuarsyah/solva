/** Unggah bukti (kontrak R1a 10 §7.3, 12 §3): route, header, dan pemetaan galat. */
import assert from 'node:assert/strict';
import { afterEach, it } from 'node:test';
import { ApiError } from '../src/lib/errors.js';
import {
  uploadOpeningLines,
  uploadPaymentProof,
  uploadProductImage,
  uploadRefundProof,
} from '../src/lib/uploads.js';

const original = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = original;
});

interface Sent {
  url: string;
  headers: Record<string, string>;
}

function reply(status: number, body: unknown, headers: Record<string, string> = {}): Sent {
  const sent: Sent = { url: '', headers: {} };
  globalThis.fetch = (url, init) => {
    sent.url = String(url);
    sent.headers = { ...(init?.headers as Record<string, string>) };
    return Promise.resolve(new Response(JSON.stringify(body), { status, headers }));
  };
  return sent;
}

const file = new Blob(['x'], { type: 'image/png' });

it('refund dan pembayaran memakai route dan header masing-masing', async () => {
  let sent = reply(200, { proofId: 'p1' });
  assert.deepEqual(await uploadRefundProof('r1', file, 'k1'), { proofId: 'p1' });
  assert.equal(sent.url, '/api/uploads/refund-proof');
  assert.deepEqual(sent.headers, {
    'content-type': 'image/png',
    'x-refund-id': 'r1',
    'idempotency-key': 'k1',
  });
  sent = reply(200, { proofId: 'p2', paymentStatus: 'UNDER_REVIEW' });
  assert.deepEqual(await uploadPaymentProof('o1', file, 'k2'), {
    proofId: 'p2',
    paymentStatus: 'UNDER_REVIEW',
  });
  assert.equal(sent.url, '/api/uploads/payment-proof');
  assert.equal(sent.headers['x-order-id'], 'o1');
});

it('galat server, batas laju, dan bentuk tidak dikenal', async () => {
  const code = async (p: Promise<unknown>): Promise<ApiError> => {
    const e = await p.then(
      () => null,
      (x: unknown) => x,
    );
    assert.ok(e instanceof ApiError);
    return e;
  };
  reply(409, {
    error: {
      code: 'INVALID_STATE_TRANSITION',
      message: 'Refund belum disetujui',
      correlationId: 'c1',
      details: { reason: 'REFUND_STATE' },
    },
  });
  const state = await code(uploadRefundProof('r1', file, 'k1'));
  assert.equal(state.details?.['reason'], 'REFUND_STATE');
  reply(429, { error: { code: 'RATE_LIMITED', message: 'x' } }, { 'retry-after': '30' });
  assert.equal((await code(uploadRefundProof('r1', file, 'k1'))).retryAfterSeconds, 30);
  reply(200, { lain: true });
  assert.equal((await code(uploadRefundProof('r1', file, 'k1'))).code, 'MALFORMED_RESPONSE');
  globalThis.fetch = () => Promise.reject(new TypeError('offline'));
  assert.equal((await code(uploadRefundProof('r1', file, 'k1'))).code, 'NETWORK_ERROR');
});

it('CSV saldo awal: header, hasil, dan batas 1 MB', async () => {
  const target = { openingBalanceId: 'ob1', lineType: 'STOCK', expectedUpdatedAt: 'v1' };
  const sent = reply(200, { updatedAt: 'v2', lineCount: 3 });
  assert.deepEqual(await uploadOpeningLines(target, file, 'k'), { updatedAt: 'v2', lineCount: 3 });
  assert.equal(sent.url, '/api/uploads/opening-balance');
  assert.equal(sent.headers['x-opening-balance-id'], 'ob1');
  assert.equal(sent.headers['x-line-type'], 'STOCK');
  assert.equal(sent.headers['x-expected-updated-at'], 'v1');
  reply(200, { proofId: 'p1' });
  await assert.rejects(uploadOpeningLines(target, file, 'k'), ApiError);
  reply(413, '');
  await assert.rejects(uploadOpeningLines(target, file, 'k'), /maksimal 1 MB/);
});

it('gambar produk: route media dengan tujuan PRODUCT; jawaban tanpa id ditolak', async () => {
  const sent = reply(200, { mediaAssetId: 'm1', status: 'PENDING' });
  assert.deepEqual(await uploadProductImage(file, 'k3'), { mediaAssetId: 'm1' });
  assert.equal(sent.url, '/api/uploads/media');
  assert.equal(sent.headers['x-media-purpose'], 'PRODUCT');
  reply(200, { status: 'PENDING' });
  await assert.rejects(uploadProductImage(file, 'k4'), ApiError);
});
