/**
 * Klien API storefront dari server SSR (kontrak R1a `08` §3.2).
 *
 * Memanggil `storefront.*` di API internal lewat HTTP, meneruskan host request asli di
 * header `Host` (bukan `X-Forwarded-Host`, K-S2-7): API menentukan storefront dari Host
 * itu lewat resolver v2. `fetch` tidak mengizinkan mengubah Host, jadi memakai `node:http`.
 */
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';

export type ApiResult<T> =
  | { readonly ok: true; readonly data: T }
  | {
      readonly ok: false;
      readonly status: number;
      readonly code: string;
      /** `details` AppError (mis. `fieldErrors`, rincian `PRICE_CHANGED`); tidak pernah stack. */
      readonly details?: Readonly<Record<string, unknown>>;
    };

export interface CallOptions {
  /**
   * Nilai `X-Forwarded-For` ke API: header masuk + alamat socket yang dilihat storefront
   * (ADR-0046). API hanya membacanya karena storefront termasuk `TRUSTED_PROXY_CIDRS`.
   */
  readonly forwardedFor?: string;
  /** `Bearer <token sesi customer>` (kontrak R1a `18` §8); tidak pernah masuk input. */
  readonly authorization?: string;
  /** User agent browser, untuk hash audit akun (`16` §2.1). */
  readonly userAgent?: string;
}

export interface ProofUploadInput {
  /** Token order tamu, atau `orderNumber` + `authorization` untuk akun (`18` §8). */
  readonly orderToken?: string;
  readonly orderNumber?: string;
  readonly idempotencyKey: string;
  readonly bytes: Buffer;
  readonly contentType: string;
}

export interface StorefrontApi {
  /**
   * Unggah bukti transfer ke route API `POST /uploads/payment-proof` (kontrak R1a `10` §4.1):
   * byte mentah, token dari cookie di header, `X-Forwarded-For` (ADR-0046/0047).
   */
  uploadProof?(
    host: string,
    input: ProofUploadInput,
    options?: CallOptions,
  ): Promise<ApiResult<{ proofId: string; paymentStatus: string }>>;
  call<T>(
    host: string,
    procedure: string,
    input?: unknown,
    options?: CallOptions,
  ): Promise<ApiResult<T>>;
}

export function storefrontApi(baseUrl: string, timeoutMs = 5000): StorefrontApi {
  const base = new URL(baseUrl);
  const send = base.protocol === 'https:' ? httpsRequest : httpRequest;
  return {
    uploadProof(host, input, options = {}) {
      const path = `${base.pathname.replace(/\/$/, '')}/uploads/payment-proof`;
      return new Promise((resolve, reject) => {
        let settled = false;
        const finish = (fn: () => void): void => {
          if (settled) return;
          settled = true;
          clearTimeout(deadline);
          fn();
        };
        const req = send(
          {
            protocol: base.protocol,
            hostname: base.hostname,
            port: base.port,
            path,
            method: 'POST',
            headers: {
              host,
              'content-type': input.contentType || 'application/octet-stream',
              'content-length': input.bytes.length,
              ...(input.orderToken === undefined ? {} : { 'x-order-token': input.orderToken }),
              ...(input.orderNumber === undefined ? {} : { 'x-order-number': input.orderNumber }),
              ...(options.authorization === undefined
                ? {}
                : { authorization: options.authorization }),
              'idempotency-key': input.idempotencyKey,
              ...(options.forwardedFor === undefined
                ? {}
                : { 'x-forwarded-for': options.forwardedFor }),
            },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (c: Buffer) => chunks.push(c));
            res.on('error', (e) => finish(() => reject(e)));
            res.on('end', () => {
              const status = res.statusCode ?? 500;
              let parsed: {
                proofId?: string;
                paymentStatus?: string;
                error?: { code?: string; details?: Record<string, unknown> };
              };
              try {
                parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as typeof parsed;
              } catch {
                finish(() => resolve({ ok: false, status: 502, code: 'BAD_GATEWAY' }));
                return;
              }
              finish(() =>
                resolve(
                  status === 200 && typeof parsed.proofId === 'string'
                    ? {
                        ok: true,
                        data: {
                          proofId: parsed.proofId,
                          paymentStatus: parsed.paymentStatus ?? '',
                        },
                      }
                    : {
                        ok: false,
                        status,
                        code: parsed.error?.code ?? 'INTERNAL_ERROR',
                        ...(parsed.error?.details === undefined
                          ? {}
                          : { details: parsed.error.details }),
                      },
                ),
              );
            });
          },
        );
        const deadline = setTimeout(() => {
          req.destroy(new Error('API unggah timeout'));
          finish(() => reject(new Error('API unggah timeout')));
        }, 30_000);
        req.on('error', (e) => finish(() => reject(e)));
        req.end(input.bytes);
      });
    },
    call<T>(
      host: string,
      procedure: string,
      input: unknown = {},
      options: CallOptions = {},
    ): Promise<ApiResult<T>> {
      const body = JSON.stringify({ json: input });
      const path = `${base.pathname.replace(/\/$/, '')}/trpc/storefront.${procedure}`;
      return new Promise((resolve, reject) => {
        let settled = false;
        const finish = (fn: () => void): void => {
          if (settled) return;
          settled = true;
          clearTimeout(deadline);
          fn();
        };
        const req = send(
          {
            protocol: base.protocol,
            hostname: base.hostname,
            port: base.port,
            path,
            method: 'POST',
            headers: {
              host,
              'content-type': 'application/json',
              'content-length': Buffer.byteLength(body),
              ...(options.forwardedFor === undefined
                ? {}
                : { 'x-forwarded-for': options.forwardedFor }),
              ...(options.authorization === undefined
                ? {}
                : { authorization: options.authorization }),
              ...(options.userAgent === undefined ? {} : { 'user-agent': options.userAgent }),
            },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (c: Buffer) => chunks.push(c));
            res.on('error', (e) => finish(() => reject(e)));
            res.on('aborted', () =>
              finish(() => reject(new Error('API storefront: respons terputus'))),
            );
            res.on('close', () => {
              if (!res.complete)
                finish(() => reject(new Error('API storefront: respons terputus')));
            });
            res.on('end', () => {
              const status = res.statusCode ?? 500;
              let parsed: unknown;
              try {
                parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
              } catch {
                finish(() => resolve({ ok: false, status: 502, code: 'BAD_GATEWAY' }));
                return;
              }
              const p = parsed as {
                result?: { data?: { json?: T } };
                error?: {
                  json?: { code?: string; data?: { details?: Record<string, unknown> } };
                };
              };
              finish(() =>
                resolve(
                  status === 200 && p.result?.data !== undefined
                    ? { ok: true, data: p.result.data.json as T }
                    : {
                        ok: false,
                        status,
                        code: p.error?.json?.code ?? 'INTERNAL_ERROR',
                        ...(p.error?.json?.data?.details === undefined
                          ? {}
                          : { details: p.error.json.data.details }),
                      },
                ),
              );
            });
          },
        );
        // Batas waktu total (bukan hanya socket diam): koneksi atau badan respons yang
        // macet tidak boleh menggantung render.
        const deadline = setTimeout(() => {
          req.destroy(new Error('API storefront timeout'));
          finish(() => reject(new Error('API storefront timeout')));
        }, timeoutMs);
        req.on('error', (e) => finish(() => reject(e)));
        req.end(body);
      });
    },
  };
}
