/**
 * Penyimpanan cache HTML (kontrak R1a `08` §5). Redis dipakai lewat antarmuka kecil ini
 * supaya uji memakai tiruan dan galat Redis tidak pernah menjatuhkan halaman (fail-open).
 */
export interface HtmlCacheStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSeconds: number): Promise<void>;
  /** SET NX dengan TTL; true bila kunci berhasil dibuat (lock revalidasi). */
  setIfAbsent(key: string, value: string, ttlSeconds: number): Promise<boolean>;
}

/** Subset ioredis yang dipakai. */
export interface RedisLike {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ex: 'EX', seconds: number): Promise<unknown>;
  set(key: string, value: string, ex: 'EX', seconds: number, nx: 'NX'): Promise<unknown>;
}

export function redisStore(redis: RedisLike): HtmlCacheStore {
  return {
    get: (key) => redis.get(key),
    async set(key, value, ttlSeconds) {
      await redis.set(key, value, 'EX', ttlSeconds);
    },
    async setIfAbsent(key, value, ttlSeconds) {
      return (await redis.set(key, value, 'EX', ttlSeconds, 'NX')) === 'OK';
    },
  };
}

export interface CachedPage {
  /** Status HTTP (200, 301, 410). */
  readonly s: number;
  /** Header yang dipertahankan (content-type, location). */
  readonly h: Record<string, string>;
  readonly b: string;
  /** Waktu simpan (epoch ms). */
  readonly t: number;
}
