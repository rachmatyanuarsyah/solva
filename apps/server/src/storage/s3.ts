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
import { MemoryObjectStore, type ObjectStore, type PresignGetOptions } from '@solva/domain';

export class S3ObjectStore implements ObjectStore {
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
        ACL: 'private',
      }),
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

  async delete(key: string): Promise<void> {
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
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
  const client = new S3Client({
    endpoint: env['OBJECT_STORAGE_ENDPOINT'] as string,
    region: env['OBJECT_STORAGE_REGION'] as string,
    forcePathStyle: env['OBJECT_STORAGE_FORCE_PATH_STYLE'] === 'true',
    credentials: {
      accessKeyId: env['OBJECT_STORAGE_ACCESS_KEY_ID'] as string,
      secretAccessKey: env['OBJECT_STORAGE_SECRET_ACCESS_KEY'] as string,
    },
  });
  return new S3ObjectStore(client, env['OBJECT_STORAGE_BUCKET_PRIVATE'] as string);
}
