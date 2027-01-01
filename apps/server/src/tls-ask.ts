/**
 * `GET /internal/tls/ask?domain=` — izin penerbitan sertifikat untuk Caddy (kontrak R1a `19` §4,
 * ADR-0050). Hanya untuk jaringan internal: permintaan yang lewat reverse proxy
 * (`X-Forwarded-For`) ditolak, selain blok `/api/internal/*` di Caddy [K].
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { isTlsIssuanceAllowed } from '@solva/domain';
import type { ServerDeps } from './trpc/context.js';

export const TLS_ASK_PATH = '/internal/tls/ask';

export async function handleTlsAsk(
  request: IncomingMessage,
  response: ServerResponse,
  deps: Pick<ServerDeps, 'appPool'>,
): Promise<void> {
  const answer = (status: number): void => {
    response.writeHead(status, { 'cache-control': 'no-store', 'content-length': 0 });
    response.end();
  };
  if (request.method !== 'GET' || request.headers['x-forwarded-for'] !== undefined) {
    answer(404);
    return;
  }
  const domain = new URL(request.url ?? '/', 'http://internal').searchParams.get('domain') ?? '';
  if (domain === '' || domain.length > 253) {
    answer(404);
    return;
  }
  try {
    answer((await isTlsIssuanceAllowed(deps.appPool, domain)) ? 200 : 404);
  } catch (error) {
    process.stderr.write(
      `tls.ask gagal: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    // Selain 200 = Caddy tidak menerbitkan.
    answer(503);
  }
}
