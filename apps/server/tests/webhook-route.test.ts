/**
 * Route `POST /webhooks/resend` — kontrak R1a `10` §7.1 (bagian HTTP tanpa database):
 * tanpa kunci 404, metode, batas laju, batas body, tanda tangan salah 401, konfigurasi env.
 * Jalur database (503/dedup/status) diuji di packages/domain notifications.test.mjs.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { randomBytes } from 'node:crypto';

import { handleResendWebhookRoute } from '../src/webhooks.js';
import { loadResendWebhookKey } from '../src/trpc/app.js';
import type { ServerDeps } from '../src/trpc/context.js';

function deps(over: Partial<ServerDeps> & { allow?: boolean }): ServerDeps {
  const allow = over.allow ?? true;
  return {
    appPool: {} as ServerDeps['appPool'],
    authDeps: {
      rateLimiter: {
        check: () => ({ allowed: allow, retryAfterSeconds: allow ? 0 : 30 }),
        reset: () => {},
        usage: () => 0,
      },
    } as unknown as ServerDeps['authDeps'],
    secureCookies: false,
    trustedProxies: new Set() as unknown as ServerDeps['trustedProxies'],
    checkoutSecrets: { identityKey: randomBytes(32), orderTokenKey: randomBytes(32) },
    objectStore: {} as ServerDeps['objectStore'],
    ...over,
  } as ServerDeps;
}

async function serve(d: ServerDeps): Promise<{ server: Server; url: string }> {
  const server = createServer((req, res) => void handleResendWebhookRoute(req, res, d, 'cid'));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  return { server, url: `http://127.0.0.1:${String(port)}/webhooks/resend` };
}

describe('POST /webhooks/resend', () => {
  const servers: Server[] = [];
  let withKey: string;
  let noKey: string;
  let limited: string;

  before(async () => {
    const a = await serve(deps({ resendWebhookKey: randomBytes(24) }));
    const b = await serve(deps({}));
    const c = await serve(deps({ resendWebhookKey: randomBytes(24), allow: false }));
    servers.push(a.server, b.server, c.server);
    withKey = a.url;
    noKey = b.url;
    limited = c.url;
  });
  after(() => {
    for (const s of servers) s.close();
  });

  it('tanpa RESEND_WEBHOOK_SECRET → 404', async () => {
    assert.equal((await fetch(noKey, { method: 'POST', body: '{}' })).status, 404);
  });

  it('metode selain POST → 405', async () => {
    assert.equal((await fetch(withKey)).status, 405);
  });

  it('batas laju per IP → 429 dengan retry-after', async () => {
    const res = await fetch(limited, { method: 'POST', body: '{}' });
    assert.equal(res.status, 429);
    assert.equal(res.headers.get('retry-after'), '30');
  });

  it('tanda tangan salah → 401; body > 64 KiB → 413', async () => {
    const ts = String(Math.floor(Date.now() / 1000));
    const res = await fetch(withKey, {
      method: 'POST',
      headers: { 'svix-id': 'msg_1', 'svix-timestamp': ts, 'svix-signature': 'v1,AAAA' },
      body: '{"type":"email.delivered"}',
    });
    assert.equal(res.status, 401);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const big = await fetch(withKey, { method: 'POST', body: 'x'.repeat(70 * 1024) }).catch(
      () => null,
    );
    assert.ok(big === null || big.status === 413);
  });
});

describe('loadResendWebhookKey', () => {
  it('production tanpa secret → gagal start; dev → undefined; format whsec_', () => {
    assert.throws(() => loadResendWebhookKey({ NODE_ENV: 'production' }), /wajib/);
    assert.equal(loadResendWebhookKey({}), undefined);
    const key = randomBytes(24);
    assert.ok(
      loadResendWebhookKey({ RESEND_WEBHOOK_SECRET: `whsec_${key.toString('base64')}` })?.equals(
        key,
      ),
    );
    assert.throws(() => loadResendWebhookKey({ RESEND_WEBHOOK_SECRET: 'whsec_x' }), /tidak sah/);
  });
});
