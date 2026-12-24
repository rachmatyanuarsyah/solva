/**
 * Pembagian nilai order line per peristiwa qty (handover, batal qty) — kontrak R1a `11` §2.6.
 */
import { divRoundHalfUp, formatScaled, VALUE_SCALE } from '../inventory/decimal.js';

/**
 * Nilai satu peristiwa = `porsi(before + qty) − porsi(before)` dengan
 * `porsi(n) = ROUND(line_net × n / qty_line, 4)`. `before` = qty handover + qty batal line
 * sebelum peristiwa ini. Jumlah semua peristiwa line = `line_net_amount` tepat.
 * `lineNet` skala 4; qty skala 6.
 */
export function lineEventValue(input: {
  readonly lineNet: bigint;
  readonly lineQty: bigint;
  readonly before: bigint;
  readonly qty: bigint;
}): string {
  const portion = (n: bigint): bigint => linePortion(input.lineNet, input.lineQty, n);
  return formatScaled(portion(input.before + input.qty) - portion(input.before), VALUE_SCALE);
}

/** `porsi(n) = ROUND(line_net × n / qty_line, 4)` untuk qty kumulatif `n`. */
export function linePortion(lineNet: bigint, lineQty: bigint, n: bigint): bigint {
  return divRoundHalfUp(lineNet * n, lineQty);
}
