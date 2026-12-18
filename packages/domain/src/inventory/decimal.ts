/**
 * Aritmetika desimal tetap untuk quantity, nilai, dan average cost inventory
 * (ADR-011, 3.1.14.4). Tidak pernah `number`.
 *
 * Skala sesuai kolom database:
 *   - quantity        NUMERIC(20,6)  → skala 6, tidak dibulatkan (input lebih presisi ditolak)
 *   - nilai           NUMERIC(19,4)  → skala 4, ROUND_HALF_UP
 *   - average/unit    NUMERIC(24,8)  → skala 8, ROUND_HALF_UP
 *
 * ROUND_HALF_UP di sini = menjauhi nol pada setengah, sama dengan `round()`
 * PostgreSQL untuk `numeric`.
 */

export const QTY_SCALE = 6;
export const VALUE_SCALE = 4;
export const COST_SCALE = 8;

const DECIMAL_RE = /^(-)?(\d+)(?:\.(\d+))?$/;

/** Parse string desimal ke bilangan bulat berskala; `null` bila format salah atau terlalu presisi. */
export function parseScaled(value: string, scale: number): bigint | null {
  const m = DECIMAL_RE.exec(value);
  if (m === null) return null;
  const fraction = m[3] ?? '';
  if (fraction.length > scale) {
    // Nol di belakang yang berlebih masih sah (mis. "1.5000000" pada skala 6).
    if (!/^0*$/.test(fraction.slice(scale))) return null;
  }
  const digits = `${m[2] ?? '0'}${fraction.slice(0, scale).padEnd(scale, '0')}`;
  const n = BigInt(digits);
  return m[1] === '-' ? -n : n;
}

/** Kebalikan `parseScaled`; selalu `scale` angka di belakang koma. */
export function formatScaled(n: bigint, scale: number): string {
  const negative = n < 0n;
  const abs = negative ? -n : n;
  const digits = abs.toString().padStart(scale + 1, '0');
  const cut = digits.length - scale;
  const body = scale === 0 ? digits : `${digits.slice(0, cut)}.${digits.slice(cut)}`;
  return negative && abs !== 0n ? `-${body}` : body;
}

/** Bagi lalu bulatkan ROUND_HALF_UP (menjauhi nol). `den` wajib ≠ 0. */
export function divRoundHalfUp(num: bigint, den: bigint): bigint {
  if (den === 0n) throw new RangeError('pembagian dengan nol');
  const negative = num < 0n !== den < 0n && num !== 0n;
  const a = num < 0n ? -num : num;
  const b = den < 0n ? -den : den;
  const q = a / b;
  const r = a % b;
  const rounded = r * 2n >= b ? q + 1n : q;
  return negative ? -rounded : rounded;
}

const POW10 = (k: number): bigint => 10n ** BigInt(k);

/** `qty (6) × unitCost (8)` → nilai skala 4, ROUND_HALF_UP. */
export function valueOf(qty6: bigint, cost8: bigint): bigint {
  return divRoundHalfUp(qty6 * cost8, POW10(QTY_SCALE + COST_SCALE - VALUE_SCALE));
}

/** `value (4) / qty (6)` → average cost skala 8, ROUND_HALF_UP. */
export function averageOf(value4: bigint, qty6: bigint): bigint {
  return divRoundHalfUp(value4 * POW10(COST_SCALE - VALUE_SCALE + QTY_SCALE), qty6);
}

/** Normalisasi tampilan untuk hash: tanpa nol berlebih di belakang koma. */
export function normalizeDecimal(value: string, scale: number): string | null {
  const n = parseScaled(value, scale);
  if (n === null) return null;
  return formatScaled(n, scale).replace(/\.?0+$/, '') || '0';
}
