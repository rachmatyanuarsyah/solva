/**
 * Penghapus cache HTML storefront di Redis (kontrak R1a `08` §5).
 *
 * Kunci berformat `html:{storefrontId}:…` (`htmlCachePrefix`). Penghapusan memakai
 * SCAN + UNLINK bertahap, bukan KEYS, supaya Redis tidak terblokir. Pola dibentuk dari
 * UUID storefront yang berasal dari database, bukan dari input event, dan karakter
 * glob Redis ditolak sebelum dipakai.
 */
import { htmlCachePrefix, type HtmlCacheInvalidator } from '@solva/domain';

/** Subset klien Redis yang dipakai (ioredis memenuhinya; uji memakai tiruan). */
export interface RedisScanClient {
  scan(
    cursor: string,
    matchToken: 'MATCH',
    pattern: string,
    countToken: 'COUNT',
    count: number,
  ): Promise<[cursor: string, keys: string[]]>;
  unlink(...keys: string[]): Promise<number>;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function redisHtmlInvalidator(
  redis: RedisScanClient,
  scanCount = 500,
): HtmlCacheInvalidator {
  return {
    async invalidateStorefronts(storefrontIds) {
      for (const id of storefrontIds) {
        if (!UUID_RE.test(id)) throw new Error(`storefrontId tidak sah: ${id}`);
        const pattern = `${htmlCachePrefix(id)}*`;
        let cursor = '0';
        do {
          const [next, keys] = await redis.scan(cursor, 'MATCH', pattern, 'COUNT', scanCount);
          if (keys.length > 0) await redis.unlink(...keys);
          cursor = next;
        } while (cursor !== '0');
      }
    },
  };
}
