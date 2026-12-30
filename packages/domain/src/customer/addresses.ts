/**
 * Alamat tersimpan akun — modul Customer, kontrak R1a `18` §2, §6.1 (AT-ACC-08).
 *
 * Paling banyak 10 per akun (trigger 0035) dan selalu tepat satu default selama ada alamat.
 * Penulisan mengunci baris akun supaya default tidak bertabrakan. Order menyimpan salinan
 * alamatnya sendiri, jadi perubahan di sini tidak menyentuh order lama.
 */
import type { PoolClient } from 'pg';
import { AppError, isUuid, uuidv7 } from '@solva/shared';
import type { CustomerSession } from '../auth/customer-session.js';
import { FieldErrors } from '../catalog/mutation.js';
import { parseAddress } from '../order/checkout.js';
import type { CheckoutAddress } from '../order/checkout.js';
import { withStorefrontContext, withStorefrontWriteContext } from '../storefront/sites.js';
import type { StorefrontCall } from '../storefront/storefront.js';

export const ADDRESS_MAX = 10;
const LABEL_MAX = 40;

export interface SavedAddress extends CheckoutAddress {
  readonly id: string;
  readonly label: string;
  readonly isDefault: boolean;
}

export interface SaveAddressInput {
  /** Kosong = alamat baru. */
  readonly id?: unknown;
  readonly label?: unknown;
  readonly isDefault?: unknown;
  readonly address?: unknown;
}

interface Row {
  id: string;
  label: string;
  recipient_name: string;
  phone: string;
  line1: string;
  line2: string | null;
  district: string;
  city: string;
  province: string;
  postal_code: string;
  note: string | null;
  is_default: boolean;
}

const toAddress = (r: Row): SavedAddress => ({
  id: r.id,
  label: r.label,
  isDefault: r.is_default,
  recipientName: r.recipient_name,
  phone: r.phone,
  line1: r.line1,
  line2: r.line2,
  district: r.district,
  city: r.city,
  province: r.province,
  postalCode: r.postal_code,
  note: r.note,
});

async function list(tx: PoolClient, accountId: string): Promise<SavedAddress[]> {
  const { rows } = await tx.query<Row>(
    `SELECT id, label, recipient_name, phone, line1, line2, district, city, province,
            postal_code, note, is_default
       FROM customer_addresses WHERE customer_account_id = $1
      ORDER BY is_default DESC, created_at, id`,
    [accountId],
  );
  return rows.map(toAddress);
}

async function lockAccount(tx: PoolClient, accountId: string): Promise<void> {
  await tx.query(`SELECT 1 FROM customer_accounts WHERE id = $1 FOR NO KEY UPDATE`, [accountId]);
}

function notFound(call: StorefrontCall): AppError {
  return new AppError('NOT_FOUND', 'Alamat tidak ditemukan', call.correlationId);
}

function addressId(call: StorefrontCall, raw: unknown): string {
  if (typeof raw !== 'string' || !isUuid(raw)) throw notFound(call);
  return raw.toLowerCase();
}

/**
 * "Simpan alamat ini" saat checkout (`18` §6.1), di transaksi order. Pemanggil sudah mengunci
 * akun. `false` bila sudah 10 alamat: pesanan tetap dibuat.
 */
export async function addAddressIfRoom(
  tx: PoolClient,
  input: { accountId: string; label: string; address: CheckoutAddress },
): Promise<boolean> {
  const { rows } = await tx.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM customer_addresses WHERE customer_account_id = $1`,
    [input.accountId],
  );
  const count = rows[0]?.n ?? 0;
  if (count >= ADDRESS_MAX) return false;
  const a = input.address;
  await tx.query(
    `INSERT INTO customer_addresses (id, tenant_id, company_id, customer_account_id,
        is_default, label, recipient_name, phone, line1, line2, district, city, province,
        postal_code, note, last_used_at)
     VALUES ($1, nullif(current_setting('app.tenant_id', true), '')::uuid,
             nullif(current_setting('app.company_id', true), '')::uuid,
             $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, now())`,
    [
      uuidv7(),
      input.accountId,
      count === 0,
      input.label,
      a.recipientName,
      a.phone,
      a.line1,
      a.line2,
      a.district,
      a.city,
      a.province,
      a.postalCode,
      a.note,
    ],
  );
  return true;
}

/** Alamat tersimpan yang dipakai di checkout; dipakai memilih default baru (§6.1). */
export async function touchAddress(tx: PoolClient, accountId: string, raw: unknown): Promise<void> {
  if (typeof raw !== 'string' || !isUuid(raw)) return;
  await tx.query(
    `UPDATE customer_addresses SET last_used_at = now()
      WHERE id = $1 AND customer_account_id = $2`,
    [raw, accountId],
  );
}

export function listCustomerAddresses(
  call: StorefrontCall,
  session: CustomerSession,
): Promise<SavedAddress[]> {
  return withStorefrontContext(call.pool, call.site, call.correlationId, (tx) =>
    list(tx, session.customerAccountId),
  );
}

export function saveCustomerAddress(
  call: StorefrontCall,
  session: CustomerSession,
  input: SaveAddressInput,
): Promise<SavedAddress[]> {
  const id =
    input.id === undefined || input.id === null || input.id === ''
      ? null
      : addressId(call, input.id);
  const errors = new FieldErrors();
  const label = typeof input.label === 'string' ? input.label.trim() : '';
  if (label.length < 1 || label.length > LABEL_MAX || label.includes('\0')) {
    errors.add('label', `Teks 1–${String(LABEL_MAX)} karakter`);
  }
  const raw = typeof input.address === 'object' && input.address !== null ? input.address : {};
  const a = parseAddress(errors, raw as Record<string, unknown>);
  errors.throwIfAny(call.correlationId);
  const account = session.customerAccountId;
  const values = [
    label,
    a.recipientName,
    a.phone,
    a.line1,
    a.line2,
    a.district,
    a.city,
    a.province,
    a.postalCode,
    a.note,
  ];

  return withStorefrontWriteContext(call.pool, call.site, call.correlationId, async (tx) => {
    await lockAccount(tx, account);
    const existing = await list(tx, account);
    if (id !== null && !existing.some((x) => x.id === id)) throw notFound(call);
    if (id === null && existing.length >= ADDRESS_MAX) {
      throw new AppError('VALIDATION_FAILED', 'Input tidak lolos validasi', call.correlationId, {
        fieldErrors: { label: [`Paling banyak ${String(ADDRESS_MAX)} alamat; hapus satu dulu`] },
      });
    }
    const makeDefault = existing.length === 0 || input.isDefault === true;
    if (makeDefault) {
      await tx.query(
        `UPDATE customer_addresses SET is_default = false
          WHERE customer_account_id = $1 AND is_default`,
        [account],
      );
    }
    const keep = existing.some((x) => x.id === id && x.isDefault);
    if (id === null) {
      await tx.query(
        `INSERT INTO customer_addresses (id, tenant_id, company_id, customer_account_id,
            is_default, label, recipient_name, phone, line1, line2, district, city, province,
            postal_code, note)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
        [uuidv7(), call.site.tenantId, call.site.companyId, account, makeDefault, ...values],
      );
    } else {
      await tx.query(
        `UPDATE customer_addresses SET is_default = $3, label = $4, recipient_name = $5,
            phone = $6, line1 = $7, line2 = $8, district = $9, city = $10, province = $11,
            postal_code = $12, note = $13, updated_at = now()
          WHERE id = $1 AND customer_account_id = $2`,
        [id, account, makeDefault || keep, ...values],
      );
    }
    return list(tx, account);
  });
}

export function deleteCustomerAddress(
  call: StorefrontCall,
  session: CustomerSession,
  input: { id?: unknown },
): Promise<SavedAddress[]> {
  const id = addressId(call, input.id);
  const account = session.customerAccountId;
  return withStorefrontWriteContext(call.pool, call.site, call.correlationId, async (tx) => {
    await lockAccount(tx, account);
    const { rows } = await tx.query<{ is_default: boolean }>(
      `DELETE FROM customer_addresses WHERE id = $1 AND customer_account_id = $2
       RETURNING is_default`,
      [id, account],
    );
    if (rows[0] === undefined) throw notFound(call);
    if (rows[0].is_default) {
      // Default baru: yang terakhir dipakai atau diubah (§6.1).
      await tx.query(
        `UPDATE customer_addresses SET is_default = true
          WHERE id = (SELECT id FROM customer_addresses WHERE customer_account_id = $1
                       ORDER BY greatest(last_used_at, updated_at) DESC, id DESC LIMIT 1)`,
        [account],
      );
    }
    return list(tx, account);
  });
}
