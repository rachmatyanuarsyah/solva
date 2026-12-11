/**
 * Aritmetika uang tanpa floating point (ADR-011).
 *
 * Semua nominal diperlakukan sebagai `NUMERIC(19,4)` dan dioperasikan sebagai
 * bilangan bulat berskala (`BigInt`), bukan `number`.
 */

/** Jumlah digit desimal penyimpanan uang. */
export const MONEY_SCALE = 4;

/**
 * Batas atas bilangan bulat berskala untuk `NUMERIC(19,4)`:
 * 19 digit total, 4 di antaranya desimal, jadi 15 digit integer.
 * Nilai maksimum yang bisa disimpan: `999999999999999.9999`.
 */
export const MAX_SCALED_INTEGER = 10n ** 19n - 1n;

/** Batas bawah bilangan bulat berskala (negatif dari `MAX_SCALED_INTEGER`). */
export const MIN_SCALED_INTEGER = -MAX_SCALED_INTEGER;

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

/**
 * Kebalikan dari `toScaledInteger`, selalu menghasilkan 4 angka desimal.
 *
 * Melempar `RangeError` bila hasilnya di luar jangkauan `NUMERIC(19,4)`
 * (lihat `MAX_SCALED_INTEGER`). Penjagaan ini juga menutup overflow dari
 * `addMoney`, yang bisa melampaui batas meski kedua operand masih sah.
 */
export function fromScaledInteger(scaled: bigint): MoneyAmount {
  if (scaled > MAX_SCALED_INTEGER || scaled < MIN_SCALED_INTEGER) {
    throw new RangeError(
      `Nilai di luar jangkauan NUMERIC(19,4): ${scaled.toString()} ` +
        `(maksimum ${MAX_SCALED_INTEGER.toString()})`,
    );
  }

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
 *
 * Pembulatan dilakukan **setengah ke atas** (menjauhi nol) pada digit terakhir
 * yang ditampilkan, langsung pada `bigint` berskala — bukan dengan memotong
 * sisa desimal. Contoh: `formatMoney('0.5000')` → `"Rp 1"`,
 * `formatMoney('0.9999')` → `"Rp 1"`, `formatMoney('0.4999')` → `"Rp 0"`.
 */
export function formatMoney(amount: MoneyAmount, currency: 'IDR' | 'USD' = 'IDR'): string {
  const scaled = toScaledInteger(amount);
  const decimals = currency === 'IDR' ? 0 : 2;
  const negative = scaled < 0n;
  const absolute = negative ? -scaled : scaled;

  // Buang (MONEY_SCALE - decimals) digit terbawah dengan pembulatan half-up.
  const drop = MONEY_SCALE - decimals;
  const factor = 10n ** BigInt(drop);
  let rounded = absolute / factor;
  const remainder = absolute % factor;
  if (remainder * 2n >= factor) {
    rounded += 1n;
  }

  // Pembulatan bisa mendorong nilai ke 10^15 — 16 digit integer, di luar
  // jangkauan NUMERIC(19,4) dan tidak mungkin tersimpan. Menampilkannya akan
  // memberi kesan nominal itu ada. Dalam kasus ini pembulatan dibatalkan
  // (potong, bukan naikkan) supaya yang tampil tetap nilai yang bisa disimpan.
  const maxWhole = MAX_SCALED_INTEGER / factor;
  if (rounded > maxWhole) {
    rounded = maxWhole;
  }

  const digits = rounded.toString().padStart(decimals + 1, '0');
  const splitAt = digits.length - decimals;
  const whole = digits.slice(0, splitAt);
  const fraction = digits.slice(splitAt);
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  const shownFraction = decimals > 0 ? `,${fraction}` : '';
  const prefix = currency === 'IDR' ? 'Rp ' : `${currency} `;
  // Jangan tampilkan "-Rp 0" saat hasil pembulatan nol.
  const sign = negative && rounded !== 0n ? '-' : '';

  return `${sign}${prefix}${grouped}${shownFraction}`;
}
