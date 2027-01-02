/**
 * Port object storage — kontrak R1a `10` §3 (DEC-R1A-27).
 *
 * Bukti transfer tidak pernah memakai signed PUT: byte diterima route API, divalidasi,
 * di-hash, lalu di-`put` server ke kunci final. Adapter S3 (Spaces/MinIO) ada di `s3.ts`
 * (`@solva/domain/storage-s3`); adapter memori untuk tes dan untuk lingkungan non-production tanpa env.
 * Panggilan storage tidak pernah dilakukan di dalam transaksi DB (AGENTS §4).
 */
import { createHash } from 'node:crypto';
import type { Readable } from 'node:stream';

export interface PresignGetOptions {
  readonly contentType: string;
  readonly contentDisposition: string;
}

export interface PutStreamOptions {
  readonly contentType: string;
  readonly sizeBytes: number;
  /** MD5 isi, base64: storage menolak berkas yang rusak atau terpotong. */
  readonly md5: string;
  readonly signal: AbortSignal;
}

export interface ObjectStore {
  /** `false` = memori proses: proses lain (worker) tidak dapat membacanya. */
  readonly shared: boolean;
  put(key: string, bytes: Buffer, contentType: string): Promise<void>;
  /** Unggah aliran; tidak diulang di sini karena aliran hanya terbaca sekali. */
  putStream(key: string, body: Readable, options: PutStreamOptions): Promise<void>;
  /** URL GET bertanda tangan; `ttlSeconds` ≤ 300 (security.md 12.4). */
  presignGet(key: string, ttlSeconds: number, options: PresignGetOptions): Promise<string>;
  delete(key: string): Promise<void>;
  /** Baca seluruh isi; gagal bila lebih besar dari `maxBytes`. */
  get(key: string, maxBytes: number): Promise<Buffer>;
}

/**
 * Bucket media publik (kontrak R1a `20` §2.2): rendition gambar, dapat dibaca siapa pun lewat CDN
 * dan di-cache selamanya. Terpisah dari `ObjectStore` supaya berkas privat tidak pernah ditulis ke
 * sini. Hanya worker yang memegangnya.
 */
export interface PublicMediaStore {
  put(key: string, bytes: Buffer, contentType: string): Promise<void>;
  /** Hanya untuk pencabutan oleh operator (kontrak R1a `20` §2.4). */
  delete(key: string): Promise<void>;
}

export class MemoryPublicMediaStore implements PublicMediaStore {
  readonly objects = new Map<string, { bytes: Buffer; contentType: string }>();

  delete(key: string): Promise<void> {
    this.objects.delete(key);
    return Promise.resolve();
  }

  put(key: string, bytes: Buffer, contentType: string): Promise<void> {
    this.objects.set(key, { bytes: Buffer.from(bytes), contentType });
    return Promise.resolve();
  }
}

/** Penyimpanan di memori proses. Hanya untuk tes dan development tanpa object storage. */
export class MemoryObjectStore implements ObjectStore {
  readonly objects = new Map<string, { bytes: Buffer; contentType: string }>();

  /** `shared`: tes yang menjalankan api dan worker di satu proses. */
  constructor(readonly shared = false) {}

  put(key: string, bytes: Buffer, contentType: string): Promise<void> {
    this.objects.set(key, { bytes: Buffer.from(bytes), contentType });
    return Promise.resolve();
  }

  async putStream(key: string, body: Readable, options: PutStreamOptions): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of body) {
      options.signal.throwIfAborted();
      chunks.push(chunk as Buffer);
    }
    const bytes = Buffer.concat(chunks);
    if (
      bytes.length !== options.sizeBytes ||
      createHash('md5').update(bytes).digest('base64') !== options.md5
    )
      throw new Error('Isi unggahan tidak cocok dengan ukuran atau MD5-nya');
    await this.put(key, bytes, options.contentType);
  }

  presignGet(key: string, ttlSeconds: number, options: PresignGetOptions): Promise<string> {
    const params = new URLSearchParams({
      ttl: String(ttlSeconds),
      type: options.contentType,
      disposition: options.contentDisposition,
    });
    return Promise.resolve(`memory://${key}?${params.toString()}`);
  }

  get(key: string, maxBytes: number): Promise<Buffer> {
    const found = this.objects.get(key);
    if (found === undefined) return Promise.reject(new Error('Object tidak ditemukan'));
    if (found.bytes.length > maxBytes) return Promise.reject(new Error('Object terlalu besar'));
    return Promise.resolve(Buffer.from(found.bytes));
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
