/**
 * Titik masuk server Solva.
 *
 * R0-03 hanya menyediakan kerangka: satu HTTP server tanpa dependency runtime
 * pihak ketiga, dengan endpoint kesehatan. Router tRPC dan keenam jenis
 * procedure (`docs/contracts/r0/03-kontrak-trpc.md`) dibangun di R0-09/R0-13.
 *
 * Tidak ada koneksi database yang dibuat saat modul diimpor; `createDb()`
 * dipanggil eksplisit oleh pemanggil yang membutuhkannya.
 */
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { SOLVA_RELEASE, SOLVA_VERSION } from '@solva/shared';

export interface ApiConfig {
  readonly host: string;
  readonly port: number;
}

const DEFAULT_PORT = 3000;
const DEFAULT_HOST = '127.0.0.1';

export function loadApiConfig(env: NodeJS.ProcessEnv = process.env): ApiConfig {
  const rawPort = env['SERVER_PORT'] ?? env['PORT'];
  const parsedPort = rawPort === undefined ? Number.NaN : Number.parseInt(rawPort, 10);

  return {
    host: env['SERVER_HOST'] ?? DEFAULT_HOST,
    port: Number.isInteger(parsedPort) && parsedPort > 0 ? parsedPort : DEFAULT_PORT,
  };
}

interface HealthPayload {
  readonly status: 'ok';
  readonly release: string;
  readonly version: string;
  readonly uptimeSeconds: number;
}

function sendJson(response: ServerResponse, statusCode: number, body: unknown): void {
  const payload = JSON.stringify(body);
  response.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(payload),
  });
  response.end(payload);
}

function handleRequest(request: IncomingMessage, response: ServerResponse): void {
  const method = request.method ?? 'GET';
  const path = (request.url ?? '/').split('?')[0] ?? '/';

  if (method === 'GET' && (path === '/health' || path === '/healthz')) {
    const payload: HealthPayload = {
      status: 'ok',
      release: SOLVA_RELEASE,
      version: SOLVA_VERSION,
      uptimeSeconds: Math.round(process.uptime()),
    };
    sendJson(response, 200, payload);
    return;
  }

  sendJson(response, 404, { error: 'NOT_FOUND', message: `Rute tidak ada: ${method} ${path}` });
}

export function createApiServer(config: ApiConfig = loadApiConfig()): Server {
  return createServer(handleRequest).listen(config.port, config.host);
}

const isEntrypoint =
  process.argv[1] !== undefined && import.meta.url === `file://${process.argv[1]}`;

if (isEntrypoint) {
  const config = loadApiConfig();
  const server = createApiServer(config);
  process.stdout.write(`solva api siap di http://${config.host}:${config.port}\n`);

  const shutdown = (signal: string): void => {
    process.stdout.write(`menerima ${signal}, menutup server\n`);
    server.close(() => {
      process.exit(0);
    });
  };

  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}
