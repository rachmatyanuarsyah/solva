/**
 * Kunci rahasia checkout — kontrak R1a `09` §2.0.
 *
 * - `identityKey`: HMAC-SHA256 untuk hash identitas batas guest (email, perangkat, IP).
 * - `orderTokenKey`: HMAC-SHA256 untuk token order guest (token tidak disimpan; database
 *   menyimpan SHA-256-nya, sehingga replay idempotency dapat menurunkan token yang sama).
 *
 * Kunci dibaca dari env (`CHECKOUT_IDENTITY_HASH_KEY`, `ORDER_ACCESS_TOKEN_KEY`), 32 byte
 * base64, beda per lingkungan. Rotasi `identityKey` mengosongkan batas order belum lunas yang
 * sedang berjalan; rotasi `orderTokenKey` mematikan tautan order guest yang ada.
 */
import { createHash, createHmac, randomBytes } from 'node:crypto';

export interface CheckoutSecrets {
  readonly identityKey: Buffer;
  readonly orderTokenKey: Buffer;
}

export type IdentityDimension = 'EMAIL' | 'DEVICE' | 'IP';

function parseKey(name: string, raw: string | undefined): Buffer | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  const key = Buffer.from(raw.trim(), 'base64');
  if (key.length !== 32) throw new Error(`${name} harus 32 byte dalam base64`);
  return key;
}

/**
 * Baca kunci dari env. Production: wajib ada (gagal start). Di luar production kunci acak per
 * proses dipakai bila kosong (token order guest tidak bertahan setelah restart) dan
 * `onMissing` dipanggil untuk peringatan.
 */
export function readCheckoutSecrets(
  env: NodeJS.ProcessEnv,
  onMissing: (name: string) => void = () => {},
): CheckoutSecrets {
  const production = env['NODE_ENV'] === 'production';
  const load = (name: string, raw: string | undefined): Buffer => {
    const key = parseKey(name, raw);
    if (key !== undefined) return key;
    if (production) throw new Error(`${name} wajib disetel di production (kontrak R1a 09 §2.0)`);
    onMissing(name);
    return randomBytes(32);
  };
  const identityKey = load('CHECKOUT_IDENTITY_HASH_KEY', env['CHECKOUT_IDENTITY_HASH_KEY']);
  const orderTokenKey = load('ORDER_ACCESS_TOKEN_KEY', env['ORDER_ACCESS_TOKEN_KEY']);
  if (identityKey.equals(orderTokenKey)) {
    throw new Error('CHECKOUT_IDENTITY_HASH_KEY dan ORDER_ACCESS_TOKEN_KEY wajib berbeda');
  }
  return { identityKey, orderTokenKey };
}

/** HMAC identitas: `{tenant}:{storefront}:{dimensi}:{nilai}` (09 §2.0). 32 byte. */
export function identityHash(
  secrets: CheckoutSecrets,
  input: { tenantId: string; storefrontId: string; dimension: IdentityDimension; value: string },
): Buffer {
  return createHmac('sha256', secrets.identityKey)
    .update(`${input.tenantId}:${input.storefrontId}:${input.dimension}:${input.value}`, 'utf8')
    .digest();
}

/**
 * HMAC identitas permintaan untuk audit (`16` §2.1), dipisah dari hash checkout dengan awalan
 * `audit`. Heksadesimal, 64 karakter.
 */
export function auditClientHash(
  secrets: CheckoutSecrets,
  dimension: 'IP' | 'USER_AGENT',
  value: string,
): string {
  return createHmac('sha256', secrets.identityKey)
    .update(`audit:${dimension}:${value}`, 'utf8')
    .digest('hex');
}

/** Token order guest: base64url(HMAC(orderTokenKey, `{tenant}:{order}`)), 43 karakter. */
export function orderAccessToken(
  secrets: CheckoutSecrets,
  input: { tenantId: string; orderId: string },
): string {
  return createHmac('sha256', secrets.orderTokenKey)
    .update(`${input.tenantId}:${input.orderId.toLowerCase()}`, 'utf8')
    .digest('base64url');
}

export function hashOrderToken(token: string): Buffer {
  return createHash('sha256').update(token, 'utf8').digest();
}

export const ORDER_TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
