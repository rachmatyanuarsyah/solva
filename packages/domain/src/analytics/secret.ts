/**
 * Secret integrasi terenkripsi — kontrak R1a `17` §2.1 [K]. Pola sama dengan ADR-0044.
 *
 * AAD mengikat ciphertext ke tenant, company, storefront, dan platformnya: baris yang disalin ke
 * storefront lain tidak dapat dibuka. Pesan galat tidak pernah memuat isi secret.
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

export const INTEGRATION_KEY_VERSION = 1;

/** `undefined` bila kosong; melempar bila salah bentuk, supaya server menolak start. */
export function parseIntegrationSecretKey(raw: string | undefined): Buffer | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  const key = Buffer.from(raw.trim(), 'base64');
  if (key.length !== 32) throw new Error('INTEGRATION_SECRET_KEY harus 32 byte dalam base64');
  return key;
}

export interface SecretOwner {
  readonly tenantId: string;
  readonly companyId: string;
  readonly storefrontId: string;
  readonly destination: string;
}

export interface SealedSecret {
  readonly ciphertext: Buffer;
  readonly nonce: Buffer;
  readonly authTag: Buffer;
  readonly keyVersion: number;
}

const aad = (o: SecretOwner, version: number): Buffer =>
  Buffer.from(
    [
      `solva:analytics:v${String(version)}`,
      o.tenantId,
      o.companyId,
      o.storefrontId,
      o.destination,
    ].join(':'),
    'utf8',
  );

export function sealIntegrationSecret(
  key: Buffer,
  owner: SecretOwner,
  secret: string,
): SealedSecret {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(aad(owner, INTEGRATION_KEY_VERSION));
  const ciphertext = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
  return {
    ciphertext,
    nonce,
    authTag: cipher.getAuthTag(),
    keyVersion: INTEGRATION_KEY_VERSION,
  };
}

/** `null` bila kunci, pemilik, atau versinya tidak cocok. */
export function openIntegrationSecret(
  key: Buffer,
  owner: SecretOwner,
  sealed: SealedSecret,
): string | null {
  if (sealed.keyVersion !== INTEGRATION_KEY_VERSION) return null;
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, sealed.nonce);
    decipher.setAAD(aad(owner, sealed.keyVersion));
    decipher.setAuthTag(sealed.authTag);
    return Buffer.concat([decipher.update(sealed.ciphertext), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}
