/**
 * Port object storage — kontrak R1a `10` §3 (DEC-R1A-27).
 *
 * Bukti transfer tidak pernah memakai signed PUT: byte diterima route API, divalidasi,
 * di-hash, lalu di-`put` server ke kunci final. Adapter S3 (Spaces/MinIO) ada di
 * `apps/server`; adapter memori untuk tes dan untuk lingkungan non-production tanpa env.
 * Panggilan storage tidak pernah dilakukan di dalam transaksi DB (AGENTS §4).
 */
import { createHash } from 'node:crypto';

export interface PresignGetOptions {
  readonly contentType: string;
  readonly contentDisposition: string;
}

export interface ObjectStore {
  put(key: string, bytes: Buffer, contentType: string): Promise<void>;
  /** URL GET bertanda tangan; `ttlSeconds` ≤ 300 (security.md 12.4). */
  presignGet(key: string, ttlSeconds: number, options: PresignGetOptions): Promise<string>;
  delete(key: string): Promise<void>;
}

/** Penyimpanan di memori proses. Hanya untuk tes dan development tanpa object storage. */
export class MemoryObjectStore implements ObjectStore {
  readonly objects = new Map<string, { bytes: Buffer; contentType: string }>();

  put(key: string, bytes: Buffer, contentType: string): Promise<void> {
    this.objects.set(key, { bytes: Buffer.from(bytes), contentType });
    return Promise.resolve();
  }

  presignGet(key: string, ttlSeconds: number, options: PresignGetOptions): Promise<string> {
    const params = new URLSearchParams({
      ttl: String(ttlSeconds),
      type: options.contentType,
      disposition: options.contentDisposition,
    });
    return Promise.resolve(`memory://${key}?${params.toString()}`);
  }

  delete(key: string): Promise<void> {
    this.objects.delete(key);
    return Promise.resolve();
  }
}

export const PROOF_MAX_BYTES = 5 * 1024 * 1024;
export const PROOF_VIEW_TTL_SECONDS = 300;

export type ProofContentType = 'image/jpeg' | 'image/png' | 'application/pdf';

/** Tipe dari magic bytes (bukan dari header klien). */
export function detectProofContentType(bytes: Buffer): ProofContentType | null {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    bytes.length >= 8 &&
    bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  ) {
    return 'image/png';
  }
  if (bytes.length >= 5 && bytes.subarray(0, 5).toString('latin1') === '%PDF-') {
    return 'application/pdf';
  }
  return null;
}

export function sha256Hex(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** Kunci bukti transfer refund (kontrak R1a `12` §2.3). */
export function refundProofObjectKey(parts: {
  tenantId: string;
  companyId: string;
  refundId: string;
  proofId: string;
}): string {
  return `refund-proofs/${parts.tenantId}/${parts.companyId}/${parts.refundId}/${parts.proofId}`;
}

export function proofObjectKey(parts: {
  tenantId: string;
  companyId: string;
  paymentId: string;
  proofId: string;
}): string {
  return `proofs/${parts.tenantId}/${parts.companyId}/${parts.paymentId}/${parts.proofId}`;
}
