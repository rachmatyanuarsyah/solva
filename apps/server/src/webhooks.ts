/**
 * Route `POST /webhooks/resend` — kontrak R1a `10` §7.1, DEF-R1A-78.
 *
 * Urutan: kunci ada (tanpa kunci → 404) → metode → batas laju per IP (600/menit, `10` §11)
 * → body mentah ≤ 64 KiB → verifikasi Svix + pembaruan status di domain. Respons tanpa
 * isi event; log tanpa payload.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { WEBHOOK_MAX_BYTES, handleResendWebhook } from '@solva/domain';
import { AppError } from '@solva/shared';
import { clientAddress } from './trpc/client-ip.js';
import type { ServerDeps } from './trpc/context.js';
import { closeAfterResponse, readLimitedBody } from './uploads.js';

export const RESEND_WEBHOOK_PATH = '/webhooks/resend';

function reply(res: ServerResponse, status: number, headers: Record<string, string> = {}): void {
  const payload = JSON.stringify({ ok: status < 300 });
  res.writeHead(status, {
    ...headers,
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

function header(req: IncomingMessage, name: string): string | undefined {
  const v = req.headers[name];
  return typeof v === 'string' ? v : undefined;
}

export async function handleResendWebhookRoute(
  req: IncomingMessage,
  res: ServerResponse,
  deps: ServerDeps,
  correlationId: string,
): Promise<void> {
  const key = deps.resendWebhookKey;
  if (key === undefined) {
    reply(res, 404);
    return;
  }
  if (req.method !== 'POST') {
    reply(res, 405, { allow: 'POST' });
    return;
  }
  const limit = deps.authDeps.rateLimiter.check(
    'webhook.resend.ip',
    clientAddress(req, deps.trustedProxies),
  );
  if (!limit.allowed) {
    res.shouldKeepAlive = false;
    reply(res, 429, { 'retry-after': String(limit.retryAfterSeconds), connection: 'close' });
    return;
  }
  try {
    const body = await readLimitedBody(req, WEBHOOK_MAX_BYTES, correlationId);
    const result = await handleResendWebhook(deps.appPool, key, {
      svixId: header(req, 'svix-id'),
      svixTimestamp: header(req, 'svix-timestamp'),
      svixSignature: header(req, 'svix-signature'),
      body,
    });
    if (result.outcome !== 'UPDATED' && result.outcome !== 'DUPLICATE') {
      process.stdout.write(
        `${JSON.stringify({ msg: 'webhook.resend', correlationId, outcome: result.outcome, status: result.status })}\n`,
      );
    }
    reply(res, result.status);
  } catch (error) {
    if (error instanceof AppError) {
      // Body melebihi batas: socket ditutup setelah respons terkirim.
      closeAfterResponse(req, res);
      reply(res, 413);
      return;
    }
    process.stderr.write(
      `${JSON.stringify({ level: 'error', msg: 'webhook.resend', correlationId, error: error instanceof Error ? error.message : String(error) })}\n`,
    );
    reply(res, 500);
  }
}
