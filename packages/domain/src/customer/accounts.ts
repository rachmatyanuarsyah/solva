/**
 * Customer guest — modul Customer, kontrak R1a `09` §2.1, §4.2 butir 10.
 *
 * Checkout membuat record bila email belum ada dan TIDAK pernah memperbarui record yang
 * ada: siapa pun yang mengetahui sebuah email tidak dapat menimpa nama/telepon pemiliknya.
 * Identitas yang diisi pada checkout disimpan di snapshot order.
 */
import type { PoolClient } from 'pg';
import { uuidv7 } from '@solva/shared';

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/** Id customer untuk email (dibuat sebagai GUEST bila belum ada). Konteks company (RLS). */
export async function getOrCreateGuestCustomer(
  tx: PoolClient,
  input: { email: string; fullName: string; phone: string },
): Promise<string> {
  const normalized = normalizeEmail(input.email);
  const { rows } = await tx.query<{ id: string }>(
    `INSERT INTO customer_accounts (id, tenant_id, company_id, email_normalized, email, full_name,
        phone, kind)
     VALUES ($1, nullif(current_setting('app.tenant_id', true), '')::uuid,
             nullif(current_setting('app.company_id', true), '')::uuid, $2, $3, $4, $5, 'GUEST')
     ON CONFLICT (tenant_id, company_id, email_normalized) DO NOTHING
     RETURNING id`,
    [uuidv7(), normalized, input.email.trim(), input.fullName.trim(), input.phone],
  );
  if (rows[0] !== undefined) return rows[0].id;
  const { rows: existing } = await tx.query<{ id: string }>(
    `SELECT id FROM customer_accounts
      WHERE company_id = nullif(current_setting('app.company_id', true), '')::uuid
        AND email_normalized = $1`,
    [normalized],
  );
  return (existing[0] as { id: string }).id;
}

/**
 * Alamat email customer untuk notifikasi (kontrak R1a `10` §7.1). Konteks company (RLS).
 * Dipanggil modul Notifikasi saat kirim; alamat tidak disimpan di tabel notifikasi.
 */
export async function getCustomerEmail(tx: PoolClient, customerId: string): Promise<string | null> {
  const { rows } = await tx.query<{ email: string }>(
    `SELECT email FROM customer_accounts WHERE id = $1`,
    [customerId],
  );
  return rows[0]?.email ?? null;
}
