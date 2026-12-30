/**
 * Cart server — modul Customer, kontrak R1a `09` §2.2, §3.1.
 *
 * Pemilik tabel `carts` dan `cart_lines`. Cart tidak menyimpan harga (K-S4-4). Token cart
 * mentah hanya ada di cookie `httpOnly` milik `apps/storefront`; database menyimpan
 * SHA-256-nya. Semua fungsi dijalankan di transaksi berkonteks storefront (RLS).
 */
import { createHash, randomBytes } from 'node:crypto';
import type { PoolClient } from 'pg';
import { uuidv7 } from '@solva/shared';

export const CART_MAX_LINES = 50;
export const CART_MAX_QTY = 999;
export const CART_TTL_DAYS = 30;
/** Cart CONVERTED disimpan sekian hari sebelum dihapus job pembersihan (09 §2.2). */
export const CART_CONVERTED_RETENTION_DAYS = 30;

const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

export interface CartLine {
  readonly skuId: string;
  readonly qty: number;
}

export interface CartRecord {
  readonly id: string;
  readonly expiresAt: Date;
  readonly lines: readonly CartLine[];
}

/** Token acak 32 byte, base64url (43 karakter). */
export function newCartToken(): string {
  return randomBytes(32).toString('base64url');
}

/** Bentuk token sah (tidak memeriksa keberadaan). */
export function isCartTokenShape(token: unknown): token is string {
  return typeof token === 'string' && TOKEN_RE.test(token);
}

export function hashCartToken(token: string): Buffer {
  return createHash('sha256').update(token, 'utf8').digest();
}

/**
 * Cart ACTIVE belum kedaluwarsa milik storefront untuk token ini; `null` bila tidak ada.
 * `lock` mengunci baris cart (perubahan baris berurutan per cart).
 */
export async function findActiveCart(
  tx: PoolClient,
  input: { storefrontId: string; token: string; lock?: boolean },
): Promise<CartRecord | null> {
  if (!isCartTokenShape(input.token)) return null;
  const { rows } = await tx.query<{ id: string; expires_at: Date }>(
    `SELECT id, expires_at FROM carts
      WHERE token_hash = $1 AND storefront_id = $2 AND status = 'ACTIVE' AND expires_at > now()
      ${input.lock === true ? 'FOR UPDATE' : ''}`,
    [hashCartToken(input.token), input.storefrontId],
  );
  const cart = rows[0];
  if (cart === undefined) return null;
  return { id: cart.id, expiresAt: cart.expires_at, lines: await cartLines(tx, cart.id) };
}

async function cartLines(tx: PoolClient, cartId: string): Promise<CartLine[]> {
  const { rows } = await tx.query<{ sku_id: string; qty: string }>(
    `SELECT sku_id, qty FROM cart_lines WHERE cart_id = $1 ORDER BY created_at, id`,
    [cartId],
  );
  return rows.map((l) => ({ skuId: l.sku_id, qty: Number(l.qty) }));
}

/** Cart baru untuk storefront konteks; mengembalikan token mentah (hanya sekali). */
export async function createCart(
  tx: PoolClient,
  input: { storefrontId: string },
): Promise<{ id: string; token: string }> {
  const id = uuidv7();
  const token = newCartToken();
  await tx.query(
    `INSERT INTO carts (id, tenant_id, company_id, storefront_id, token_hash, expires_at)
     VALUES ($1, nullif(current_setting('app.tenant_id', true), '')::uuid,
             nullif(current_setting('app.company_id', true), '')::uuid, $2, $3,
             now() + make_interval(days => $4))`,
    [id, input.storefrontId, hashCartToken(token), CART_TTL_DAYS],
  );
  return { id, token };
}

export type SetLineOutcome = 'OK' | 'MAX_LINES';

/**
 * Ubah qty satu SKU di cart (qty 0 menghapus baris), lalu perpanjang masa berlaku cart
 * (`updated_at + 30 hari`, 3.1.3.5). Batas 50 baris ditegakkan trigger 0016; upsert SKU
 * yang sudah ada tidak dihitung.
 */
export async function setCartLineQty(
  tx: PoolClient,
  input: { cartId: string; skuId: string; qty: number },
): Promise<SetLineOutcome> {
  if (input.qty === 0) {
    await tx.query(`DELETE FROM cart_lines WHERE cart_id = $1 AND sku_id = $2`, [
      input.cartId,
      input.skuId,
    ]);
  } else {
    await tx.query('SAVEPOINT cart_line');
    try {
      await tx.query(
        `INSERT INTO cart_lines (id, tenant_id, company_id, cart_id, sku_id, qty)
         VALUES ($1, nullif(current_setting('app.tenant_id', true), '')::uuid,
                 nullif(current_setting('app.company_id', true), '')::uuid, $2, $3, $4)
         ON CONFLICT (tenant_id, company_id, cart_id, sku_id)
         DO UPDATE SET qty = EXCLUDED.qty, updated_at = now()`,
        [uuidv7(), input.cartId, input.skuId, input.qty],
      );
      await tx.query('RELEASE SAVEPOINT cart_line');
    } catch (error) {
      await tx.query('ROLLBACK TO SAVEPOINT cart_line');
      if ((error as { constraint?: string }).constraint === 'cart_lines_max_lines') {
        return 'MAX_LINES';
      }
      throw error;
    }
  }
  await tx.query(
    `UPDATE carts SET updated_at = now(), expires_at = now() + make_interval(days => $2)
      WHERE id = $1`,
    [input.cartId, CART_TTL_DAYS],
  );
  return 'OK';
}

// ---------------------------------------------------------------------------
// Cart akun (kontrak R1a `18` §5). Dibuka lewat sesi, tidak pernah lewat token.
// ---------------------------------------------------------------------------

/** Cart akun ACTIVE yang belum kedaluwarsa; `null` bila tidak ada. */
export async function findAccountCart(
  tx: PoolClient,
  input: { storefrontId: string; accountId: string },
): Promise<CartRecord | null> {
  const { rows } = await tx.query<{ id: string; expires_at: Date }>(
    `SELECT id, expires_at FROM carts
      WHERE customer_account_id = $1 AND storefront_id = $2 AND status = 'ACTIVE'
        AND expires_at > now()`,
    [input.accountId, input.storefrontId],
  );
  const cart = rows[0];
  if (cart === undefined) return null;
  return { id: cart.id, expiresAt: cart.expires_at, lines: await cartLines(tx, cart.id) };
}

async function insertAndLockAccountCart(
  tx: PoolClient,
  input: { storefrontId: string; accountId: string },
): Promise<{ id: string; expires_at: Date; expired: boolean } | undefined> {
  await tx.query(
    `INSERT INTO carts (id, tenant_id, company_id, storefront_id, customer_account_id, expires_at)
     VALUES ($1, nullif(current_setting('app.tenant_id', true), '')::uuid,
             nullif(current_setting('app.company_id', true), '')::uuid, $2, $3,
             now() + make_interval(days => $4))
     ON CONFLICT DO NOTHING`,
    [uuidv7(), input.storefrontId, input.accountId, CART_TTL_DAYS],
  );
  const { rows } = await tx.query<{ id: string; expires_at: Date; expired: boolean }>(
    `SELECT id, expires_at, expires_at <= now() AS expired FROM carts
      WHERE customer_account_id = $1 AND storefront_id = $2 AND status = 'ACTIVE'
      FOR UPDATE`,
    [input.accountId, input.storefrontId],
  );
  return rows[0];
}

/**
 * Cart akun untuk ditulis, terkunci. Yang kedaluwarsa dikosongkan dan dipakai lagi (§5):
 * hanya boleh ada satu cart ACTIVE per akun per storefront.
 */
export async function lockAccountCart(
  tx: PoolClient,
  input: { storefrontId: string; accountId: string },
): Promise<CartRecord> {
  // Dua kali: pembersihan dapat menghapus cart kedaluwarsa di antara sisip dan kunci.
  const cart =
    (await insertAndLockAccountCart(tx, input)) ?? (await insertAndLockAccountCart(tx, input));
  if (cart === undefined) throw new Error('cart akun tidak dapat dikunci');
  if (!cart.expired) {
    return { id: cart.id, expiresAt: cart.expires_at, lines: await cartLines(tx, cart.id) };
  }
  await tx.query(`DELETE FROM cart_lines WHERE cart_id = $1`, [cart.id]);
  const renewed = await tx.query<{ expires_at: Date }>(
    `UPDATE carts SET updated_at = now(), expires_at = now() + make_interval(days => $2)
      WHERE id = $1 RETURNING expires_at`,
    [cart.id, CART_TTL_DAYS],
  );
  return {
    id: cart.id,
    expiresAt: (renewed.rows[0] as { expires_at: Date }).expires_at,
    lines: [],
  };
}

/**
 * Pindahkan cart tamu ke cart akun saat sesi dibuat (§5): SKU yang ada di keduanya memakai
 * jumlah terbesar; baris tamu yang melewati 50 dibuang (jumlahnya dikembalikan); cart tamu
 * dihapus. Pemanggil sudah mengunci akun; urutan kunci: akun, cart akun, cart tamu.
 */
export async function mergeGuestCart(
  tx: PoolClient,
  input: { storefrontId: string; accountId: string; token: unknown },
): Promise<number> {
  if (!isCartTokenShape(input.token)) return 0;
  const guestRef = { storefrontId: input.storefrontId, token: input.token };
  const peek = await findActiveCart(tx, guestRef);
  if (peek === null) return 0;
  const account = await lockAccountCart(tx, input);
  const guest = await findActiveCart(tx, { ...guestRef, lock: true });
  if (guest === null) return 0;
  const owned = new Map(account.lines.map((l) => [l.skuId, l.qty]));
  let dropped = 0;
  for (const line of guest.lines) {
    const current = owned.get(line.skuId);
    if (current !== undefined && current >= line.qty) continue;
    const outcome = await setCartLineQty(tx, {
      cartId: account.id,
      skuId: line.skuId,
      qty: line.qty,
    });
    if (outcome === 'MAX_LINES') dropped += 1;
  }
  await tx.query(`DELETE FROM carts WHERE id = $1`, [guest.id]);
  return dropped;
}

/**
 * Pembersihan (09 §2.2, DEF-R1A-63): hapus cart ACTIVE kedaluwarsa dan cart CONVERTED lebih
 * dari 30 hari di company konteks, maksimal `limit` per panggilan. Baris ikut terhapus
 * (cascade). Cart yang sedang dikunci dilewati: cart akun kedaluwarsa yang diperbarui
 * transaksi lain tidak boleh ikut terhapus. Dipanggil oportunistik saat cart baru dibuat:
 * worker tidak dapat mengenumerasi tenant tanpa fungsi SECURITY DEFINER baru.
 */
export async function pruneCarts(tx: PoolClient, limit = 20): Promise<number> {
  const { rowCount } = await tx.query(
    `DELETE FROM carts WHERE id IN (
       SELECT id FROM carts
        WHERE company_id = nullif(current_setting('app.company_id', true), '')::uuid
          AND ((status = 'ACTIVE' AND expires_at <= now())
           OR (status = 'CONVERTED' AND converted_at <= now() - make_interval(days => $1)))
        LIMIT $2
          FOR UPDATE SKIP LOCKED)`,
    [CART_CONVERTED_RETENTION_DAYS, limit],
  );
  return rowCount ?? 0;
}

/** Tandai cart menjadi order (checkout, 09 §4.2 butir 13). Cart CONVERTED terkunci (0016). */
export async function convertCart(tx: PoolClient, cartId: string): Promise<void> {
  await tx.query(
    `UPDATE carts SET status = 'CONVERTED', converted_at = now(), updated_at = now()
      WHERE id = $1 AND status = 'ACTIVE'`,
    [cartId],
  );
}
