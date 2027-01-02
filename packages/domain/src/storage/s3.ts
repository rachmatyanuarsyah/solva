/**
 * Adapter object storage S3-compatible (DigitalOcean Spaces, MinIO) — kontrak R1a `10` §3.
 *
 * Bucket privat. Tidak ada signed PUT: server `put` sendiri setelah validasi. Signed GET
 * memaksa `Content-Type` dan `Content-Disposition` yang tersimpan (bukan dari object).
 */
import {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import type { Readable } from 'node:stream';
import { MemoryObjectStore } from './object-store.js';
import type {
  ObjectStore,
  PresignGetOptions,
  PublicMediaStore,
  PutStreamOptions,
} from './object-store.js';

export class S3ObjectStore implements ObjectStore {
  readonly shared = true;

  constructor(
    private readonly client: S3Client,
    private readonly bucket: string,
    private readonly deleteTimeoutMs = 30_000,
  ) {}

  async put(key: string, bytes: Buffer, contentType: string): Promise<void> {
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: bytes,
        ContentType: contentType,
        ContentLength: bytes.length,
        ACL: 'private',
      }),
    );
  }

  async putStream(key: string, body: Readable, options: PutStreamOptions): Promise<void> {
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: body,
        ContentType: options.contentType,
        ContentLength: options.sizeBytes,
        ContentMD5: options.md5,
        ACL: 'private',
      }),
      { abortSignal: options.signal },
    );
  }

  presignGet(key: string, ttlSeconds: number, options: PresignGetOptions): Promise<string> {
    return getSignedUrl(
      this.client,
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: key,
        ResponseContentType: options.contentType,
        ResponseContentDisposition: options.contentDisposition,
        ResponseCacheControl: 'private, no-store',
      }),
      { expiresIn: Math.min(ttlSeconds, 300) },
    );
  }

  async get(key: string, maxBytes: number): Promise<Buffer> {
    const signal = AbortSignal.timeout(this.deleteTimeoutMs);
    const out = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }), {
      abortSignal: signal,
    });
    const body = out.Body as Readable | undefined;
    if (body === undefined) throw new Error('Object kosong');
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of body) {
      signal.throwIfAborted();
      size += (chunk as Buffer).length;
      if (size > maxBytes) {
        body.destroy();
        throw new Error('Object terlalu besar');
      }
      chunks.push(chunk as Buffer);
    }
    return Buffer.concat(chunks);
  }

  async delete(key: string): Promise<void> {
    // Storage yang menerima koneksi lalu diam tidak boleh menahan pemanggilnya.
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }), {
      abortSignal: AbortSignal.timeout(this.deleteTimeoutMs),
    });
  }
}

const KEYS = [
  'OBJECT_STORAGE_ENDPOINT',
  'OBJECT_STORAGE_REGION',
  'OBJECT_STORAGE_BUCKET_PRIVATE',
  'OBJECT_STORAGE_ACCESS_KEY_ID',
  'OBJECT_STORAGE_SECRET_ACCESS_KEY',
] as const;

/**
 * Production wajib object storage (gagal start tanpa env). Di luar production tanpa env:
 * adapter memori + peringatan (bukti hilang saat restart).
 */
export function loadObjectStore(
  env: NodeJS.ProcessEnv,
  warn: (message: string) => void = (m) => process.stderr.write(`${m}\n`),
): ObjectStore {
  const missing = KEYS.filter((k) => (env[k] ?? '').trim() === '');
  if (missing.length > 0) {
    if (env['NODE_ENV'] === 'production') {
      throw new Error(`Object storage wajib di production: ${missing.join(', ')} kosong`);
    }
    if (missing.length < KEYS.length) {
      throw new Error(`Konfigurasi object storage tidak lengkap: ${missing.join(', ')} kosong`);
    }
    warn('OBJECT_STORAGE_* kosong: bukti transfer disimpan di memori proses (bukan production)');
    return new MemoryObjectStore();
  }
  return createS3ObjectStore(env);
}

/**
 * Untuk worker (`16` §5.2): tanpa konfigurasi lengkap mengembalikan `null`, tidak pernah
 * menghentikan proses. Ekspor berakhir `STORAGE_NOT_CONFIGURED`; pekerjaan lain tetap jalan.
 */
export function loadSharedObjectStore(
  env: NodeJS.ProcessEnv,
  onMissing: (names: readonly string[]) => void,
): ObjectStore | null {
  const missing = KEYS.filter((k) => (env[k] ?? '').trim() === '');
  if (missing.length === 0) return createS3ObjectStore(env);
  onMissing(missing);
  return null;
}

/** Bucket media publik (kontrak R1a `20` §2.2): siapa pun boleh membaca, isinya tidak pernah diubah. */
class S3PublicMediaStore implements PublicMediaStore {
  constructor(
    private readonly client: S3Client,
    private readonly bucket: string,
  ) {}

  async put(key: string, bytes: Buffer, contentType: string): Promise<void> {
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: bytes,
        ContentType: contentType,
        ContentLength: bytes.length,
        ACL: 'public-read',
        CacheControl: 'public, max-age=31536000, immutable',
      }),
      { abortSignal: AbortSignal.timeout(60_000) },
    );
  }

  async delete(key: string): Promise<void> {
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }), {
      abortSignal: AbortSignal.timeout(60_000),
    });
  }
}

/** Untuk worker: tanpa konfigurasi lengkap mengembalikan `null`, tidak menghentikan proses. */
export function loadPublicMediaStore(
  env: NodeJS.ProcessEnv,
  onMissing: (names: readonly string[]) => void,
): PublicMediaStore | null {
  const names = [...KEYS, 'OBJECT_STORAGE_BUCKET_PUBLIC'];
  const missing = names.filter((k) => (env[k] ?? '').trim() === '');
  if (missing.length > 0) {
    onMissing(missing);
    return null;
  }
  if (env['OBJECT_STORAGE_BUCKET_PUBLIC'] === env['OBJECT_STORAGE_BUCKET_PRIVATE']) {
    throw new Error('OBJECT_STORAGE_BUCKET_PUBLIC tidak boleh sama dengan bucket privat');
  }
  return new S3PublicMediaStore(createS3Client(env), env['OBJECT_STORAGE_BUCKET_PUBLIC'] as string);
}

function createS3ObjectStore(env: NodeJS.ProcessEnv): S3ObjectStore {
  return new S3ObjectStore(createS3Client(env), env['OBJECT_STORAGE_BUCKET_PRIVATE'] as string);
}

function createS3Client(env: NodeJS.ProcessEnv): S3Client {
  return new S3Client({
    endpoint: env['OBJECT_STORAGE_ENDPOINT'] as string,
    region: env['OBJECT_STORAGE_REGION'] as string,
    // Checksum tambahan SDK mengubah unggahan aliran menjadi `aws-chunked` dengan trailer, yang tidak
    // didukung semua storage S3-compatible. Isi dijaga SigV4 (buffer) atau Content-MD5 (aliran).
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
    forcePathStyle: env['OBJECT_STORAGE_FORCE_PATH_STYLE'] === 'true',
    credentials: {
      accessKeyId: env['OBJECT_STORAGE_ACCESS_KEY_ID'] as string,
      secretAccessKey: env['OBJECT_STORAGE_SECRET_ACCESS_KEY'] as string,
    },
  });
}
