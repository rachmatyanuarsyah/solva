/**
 * Titik masuk server Solva.
 *
 * R0-03 hanya menyediakan kerangka: satu HTTP server tanpa dependency runtime
 * pihak ketiga, dengan endpoint kesehatan. Router tRPC dan enam jenis
 * procedure (`docs/contracts/r0/03-kontrak-trpc.md`) dibangun di R0-09/R0-13.
 *
 * Tidak ada koneksi database yang dibuat saat modul diimpor; `createDb()`
 * dipanggil eksplisit oleh pemanggil yang membutuhkannya.
 */
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { pathToFileURL } from 'node:url';
import { SOLVA_RELEASE, SOLVA_VERSION } from '@solva/shared';
import { TLS_ASK_PATH, handleTlsAsk } from './tls-ask.js';
import { createTrpcHandler, loadServerDeps } from './trpc/app.js';
import type { ServerDeps } from './trpc/context.js';
import { correlationIdFrom } from './trpc/trpc.js';
import {
  MEDIA_UPLOAD_PATH,
  OPENING_BALANCE_UPLOAD_PATH,
  PROOF_UPLOAD_PATH,
  REFUND_PROOF_UPLOAD_PATH,
  handleMediaUpload,
  handleOpeningBalanceUpload,
  handleProofUpload,
  handleRefundProofUpload,
} from './uploads.js';
import { RESEND_WEBHOOK_PATH, handleResendWebhookRoute } from './webhooks.js';

export interface ApiConfig {
  readonly host: string;
  readonly port: number;
}

const DEFAULT_PORT = 3000;
const DEFAULT_HOST = '127.0.0.1';

export function loadApiConfig(env: NodeJS.ProcessEnv = process.env): ApiConfig {
  const rawPort = env['SERVER_PORT'] ?? env['PORT'];
  // `Number`, bukan `parseInt`: parseInt('3.5') menghasilkan 3 dan parseInt('3000abc')
  // menghasilkan 3000 — port yang tidak pernah ditulis siapa pun. Nilai seperti
  // itu harus jatuh ke default, bukan diam-diam dipakai.
  const parsedPort = rawPort === undefined || rawPort.trim() === '' ? Number.NaN : Number(rawPort);

  return {
    host: env['SERVER_HOST'] ?? DEFAULT_HOST,
    // 0 sah dan berarti "OS pilih port bebas" — dipakai tes dan CI supaya
    // tidak pernah bentrok dengan proses lain di mesin yang sama.
    port:
      Number.isInteger(parsedPort) && parsedPort >= 0 && parsedPort <= 65535
        ? parsedPort
        : DEFAULT_PORT,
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

/** Unggahan byte mentah, bukan tRPC: kontrak R1a 10 §4.1, 12 §3, 14 §8. */
const UPLOADS = new Map([
  [PROOF_UPLOAD_PATH, handleProofUpload],
  [REFUND_PROOF_UPLOAD_PATH, handleRefundProofUpload],
  [OPENING_BALANCE_UPLOAD_PATH, handleOpeningBalanceUpload],
  [MEDIA_UPLOAD_PATH, handleMediaUpload],
]);

function createRequestHandler(
  deps: ServerDeps | null,
): (request: IncomingMessage, response: ServerResponse) => void {
  const trpc = deps === null ? null : createTrpcHandler(deps);
  return (request, response) => {
    const path = (request.url ?? '/').split('?')[0] ?? '/';
    const handle = UPLOADS.get(path);
    if (deps !== null && handle !== undefined) {
      void handle(request, response, deps, correlationIdFrom(request.headers['x-correlation-id']));
      return;
    }
    if (deps !== null && path === TLS_ASK_PATH) {
      void handleTlsAsk(request, response, deps);
      return;
    }
    if (deps !== null && path === RESEND_WEBHOOK_PATH) {
      // Kontrak R1a 10 §7.1: status email Resend (body mentah untuk verifikasi Svix).
      void handleResendWebhookRoute(
        request,
        response,
        deps,
        correlationIdFrom(request.headers['x-correlation-id']),
      );
      return;
    }
    handleRequest(request, response, trpc);
  };
}

function handleRequest(
  request: IncomingMessage,
  response: ServerResponse,
  trpc: ((req: IncomingMessage, res: ServerResponse) => void) | null,
): void {
  const method = request.method ?? 'GET';
  const path = (request.url ?? '/').split('?')[0] ?? '/';

  if (trpc !== null && path.startsWith('/trpc/')) {
    // Gerbang metode/JSON/no-store ada di dalam handler tRPC (app.ts).
    trpc(request, response);
    return;
  }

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

/**
 * `deps` opsional: tanpa dependensi (mis. uji `/health`) server hanya melayani
 * `/health`; dengan dependensi, `/trpc/*` dilayani router tRPC.
 */
export function createApiServer(
  config: ApiConfig = loadApiConfig(),
  deps: ServerDeps | null = null,
): Server {
  // Batas waktu tegas (ADR-0047): unggahan lambat/macet tidak menahan socket lama.
  const server = createServer(
    { requestTimeout: 60_000, headersTimeout: 15_000 },
    createRequestHandler(deps),
  );

  // Tanpa handler ini, `EADDRINUSE` (dan kegagalan listen lain) muncul sebagai
  // stack mentah yang tidak bisa dibaca operator.
  server.on('error', (error: NodeJS.ErrnoException) => {
    const detail =
      error.code === 'EADDRINUSE'
        ? `port ${config.port} sudah dipakai proses lain`
        : (error.message ?? String(error));
    process.stderr.write(`solva api gagal start: ${detail}\n`);
    process.exitCode = 1;
  });

  return server.listen(config.port, config.host);
}

/** Dipanggil hanya setelah socket benar-benar listening. */
export function announceListening(server: Server, config: ApiConfig): void {
  server.once('listening', () => {
    // Port dibaca dari socket, bukan dari `config`: dengan SERVER_PORT=0
    // (OS memilih port bebas) `config.port` tetap 0 dan log akan menunjuk
    // alamat yang tidak ada.
    const address = server.address();
    const port = typeof address === 'object' && address !== null ? address.port : config.port;
    process.stdout.write(`solva api siap di http://${config.host}:${String(port)}\n`);
  });
}

/**
 * `pathToFileURL` dipakai, bukan `file://${process.argv[1]}`: bentuk string
 * gagal senyap pada path berspasi, non-ASCII, atau Windows (server tidak
 * pernah start, tanpa error).
 */
const isEntrypoint =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntrypoint) {
  const config = loadApiConfig();
  const server = createApiServer(config, loadServerDeps());
  announceListening(server, config);

  const shutdown = (signal: string): void => {
    process.stdout.write(`menerima ${signal}, menutup server\n`);
    server.close(() => {
      process.exit(0);
    });
  };

  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}
