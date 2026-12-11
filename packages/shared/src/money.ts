/**
 * Aritmetika uang tanpa floating point (ADR-011).
 *
 * Semua nominal diperlakukan sebagai `NUMERIC(19,4)` dan dioperasikan sebagai
 * bilangan bulat berskala (`BigInt`), bukan `number`.
 */

/** Jumlah digit desimal penyimpanan uang. */
export const MONEY_SCALE = 4;

/** Nominal uang selalu string, mis. `"1250000.0000"`. */
export type MoneyAmount = string;

const AMOUNT_PATTERN = /^-?\d{1,15}(?:\.\d{1,4})?$/;

export function isMoneyAmount(value: string): boolean {
  return AMOUNT_PATTERN.test(value);
}

/** Ubah nominal ke bilangan bulat berskala 10^4. Melempar bila format tidak sah. */
export function toScaledInteger(value: MoneyAmount): bigint {
  if (!AMOUNT_PATTERN.test(value)) {
    throw new RangeError(`Nominal tidak sah: "${value}" (harus desimal hingga 4 angka)`);
  }

  const negative = value.startsWith('-');
  const unsigned = negative ? value.slice(1) : value;
  const [whole = '0', fraction = ''] = unsigned.split('.');
  const scaled = BigInt(`${whole}${fraction.padEnd(MONEY_SCALE, '0')}`);

  return negative ? -scaled : scaled;
}

/** Kebalikan dari `toScaledInteger`, selalu menghasilkan 4 angka desimal. */
export function fromScaledInteger(scaled: bigint): MoneyAmount {
  const negative = scaled < 0n;
  const absolute = negative ? -scaled : scaled;
  const digits = absolute.toString().padStart(MONEY_SCALE + 1, '0');
  const splitAt = digits.length - MONEY_SCALE;

  return `${negative ? '-' : ''}${digits.slice(0, splitAt)}.${digits.slice(splitAt)}`;
}

export function addMoney(left: MoneyAmount, right: MoneyAmount): MoneyAmount {
  return fromScaledInteger(toScaledInteger(left) + toScaledInteger(right));
}

/**
 * Format untuk tampilan. IDR tidak memakai angka desimal (ADR-011),
 * mata uang lain mengikuti jumlah digit yang diminta.
 */
export function formatMoney(amount: MoneyAmount, currency: 'IDR' | 'USD' = 'IDR'): string {
  const scaled = toScaledInteger(amount);
  const decimals = currency === 'IDR' ? 0 : 2;
  const negative = scaled < 0n;
  const absolute = negative ? -scaled : scaled;
  const full = fromScaledInteger(absolute);
  const [whole = '0', fraction = '0000'] = full.split('.');
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  const shownFraction = decimals > 0 ? `,${fraction.slice(0, decimals)}` : '';
  const prefix = currency === 'IDR' ? 'Rp ' : `${currency} `;

  return `${negative ? '-' : ''}${prefix}${grouped}${shownFraction}`;
}
