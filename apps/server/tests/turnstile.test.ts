/**
 * Turnstile siteverify (kontrak R1a `10` §10). Tanpa jaringan: `fetch` palsu.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  TURNSTILE_SITEVERIFY_URL,
  TurnstileVerifier,
  loadCaptchaVerifier,
} from '../src/captcha/turnstile.js';
import type { FetchLike } from '../src/captcha/turnstile.js';

function fakeFetch(
  reply: { ok?: boolean; status?: number; body?: unknown } | Error,
  seen: { url: string; body: string; contentType: string }[] = [],
): FetchLike {
  return async (url, init) => {
    seen.push({ url, body: init.body, contentType: init.headers['content-type'] ?? '' });
    if (reply instanceof Error) throw reply;
    return {
      ok: reply.ok ?? true,
      status: reply.status ?? 200,
      json: async () => reply.body,
    };
  };
}

const KEY = '0192f0a0-0000-7000-8000-0000000000aa';

describe('TurnstileVerifier', () => {
  it('mengirim secret, response, remoteip, idempotency_key sebagai form', async () => {
    const seen: { url: string; body: string; contentType: string }[] = [];
    const v = new TurnstileVerifier(
      'site',
      'rahasia',
      fakeFetch({ body: { success: true, hostname: 'toko.test', action: 'checkout' } }, seen),
    );
    const verdict = await v.verify('tok', '203.0.113.7', KEY);
    assert.deepEqual(verdict, { ok: true, hostname: 'toko.test', action: 'checkout' });
    assert.equal(v.testMode, false);
    assert.equal(seen[0]?.url, TURNSTILE_SITEVERIFY_URL);
    assert.equal(seen[0]?.contentType, 'application/x-www-form-urlencoded');
    const form = new URLSearchParams(seen[0]?.body);
    assert.equal(form.get('secret'), 'rahasia');
    assert.equal(form.get('response'), 'tok');
    assert.equal(form.get('remoteip'), '203.0.113.7');
    assert.equal(form.get('idempotency_key'), KEY);
  });

  it('token ditolak → ok=false; galat penyedia → melempar', async () => {
    const bad = new TurnstileVerifier(
      's',
      'k',
      fakeFetch({ body: { success: false, 'error-codes': ['timeout-or-duplicate'] } }),
    );
    assert.deepEqual(await bad.verify('tok', '1.1.1.1', KEY), {
      ok: false,
      hostname: null,
      action: null,
    });
    for (const reply of [
      new Error('ECONNRESET'),
      { ok: false, status: 502, body: {} },
      { body: { success: false, 'error-codes': ['internal-error'] } },
      { body: { success: false, 'error-codes': ['invalid-input-secret'] } },
      { body: { success: false, 'error-codes': ['bad-request'] } },
      { body: null },
      { body: 'bukan json objek' },
    ]) {
      const v = new TurnstileVerifier('s', 'k', fakeFetch(reply));
      await assert.rejects(v.verify('tok', '1.1.1.1', KEY));
    }
  });

  it('token kosong atau > 2048 karakter tidak dikirim ke penyedia', async () => {
    const seen: { url: string; body: string; contentType: string }[] = [];
    const v = new TurnstileVerifier('s', 'k', fakeFetch({ body: { success: true } }, seen));
    assert.equal((await v.verify('', '1.1.1.1', KEY)).ok, false);
    assert.equal((await v.verify('x'.repeat(2049), '1.1.1.1', KEY)).ok, false);
    assert.equal(seen.length, 0);
  });

  it('timeout memutus panggilan', async () => {
    const hang: FetchLike = (_url, init) =>
      new Promise((_resolve, reject) => {
        // AbortSignal.timeout memakai timer unref: tahan event loop selama uji.
        const hold = setTimeout(() => undefined, 1000);
        init.signal.addEventListener('abort', () => {
          clearTimeout(hold);
          reject(init.signal.reason);
        });
      });
    const v = new TurnstileVerifier('s', 'k', hang, 20);
    await assert.rejects(v.verify('tok', '1.1.1.1', KEY));
  });
});

describe('loadCaptchaVerifier', () => {
  it('keduanya kosong → tanpa verifier; satu saja → gagal start', () => {
    assert.equal(loadCaptchaVerifier({}), undefined);
    assert.throws(() => loadCaptchaVerifier({ TURNSTILE_SITE_KEY: 'a' }));
    assert.throws(() => loadCaptchaVerifier({ TURNSTILE_SECRET_KEY: 'b' }));
    const v = loadCaptchaVerifier({ TURNSTILE_SITE_KEY: 'a', TURNSTILE_SECRET_KEY: 'b' });
    assert.equal(v?.siteKey, 'a');
  });

  it('secret uji Cloudflare: testMode di luar production, gagal start di production', () => {
    const test = {
      TURNSTILE_SITE_KEY: '1x00000000000000000000AA',
      TURNSTILE_SECRET_KEY: '1x0000000000000000000000000000000AA',
    };
    assert.equal(loadCaptchaVerifier(test)?.testMode, true);
    assert.throws(() => loadCaptchaVerifier({ ...test, NODE_ENV: 'production' }));
  });
});
