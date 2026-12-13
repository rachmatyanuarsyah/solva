/**
 * Mesin Pajak Nol — R0-16 (FR-051), kontrak `06-checklist-dor.md` §4.3.
 *
 * Kontrak yang mengikat (dan diuji di `tests/tax.test.ts`):
 *
 *  1. Tanpa modul pajak `ACTIVE`: `taxAmount = '0.0000'`, `appliedModules = []`,
 *     dan **bentuk `TaxCalculation` identik** — tidak ada cabang
 *     `if (taxEnabled)` di pemanggil.
 *  2. Semua nominal `string`, bukan `number` (ADR-011). Pembulatan
 *     `ROUND_HALF_UP` pada skala currency (IDR 0).
 *  3. `isZeroTax` membedakan "pajak nol karena tidak ada modul" dari
 *     "pajak nol karena tarif 0".
 *  4. `TaxCalculator` **tidak** menulis ke database — fungsi murni; pemanggil
 *     yang menyimpan snapshot.
 *
 * Dan yang membedakan bug dari penggelapan pajak (DoR §7, M8):
 *
 *  5. Kegagalan kalkulasi **TIDAK BOLEH** jatuh ke "pajak nol". Pajak nol hanya
 *     sah bila TIDAK ADA modul `ACTIVE`. Bila modul `ACTIVE` tetapi kalkulasi
 *     error, hasilnya **ERROR**.
 */
import { MONEY_SCALE, fromScaledInteger, isMoneyAmount, toScaledInteger } from '@solva/shared';

export type TaxCategory = 'STANDARD' | 'EXEMPT';

export interface TaxLineInput {
  readonly lineId: string;
  /** NUMERIC(19,4) sebagai string. */
  readonly grossAmount: string;
  /** NUMERIC(20,6) sebagai string. */
  readonly quantity: string;
  readonly taxCategory: TaxCategory;
}

export interface TaxLineResult {
  readonly lineId: string;
  /** DPP. */
  readonly netAmount: string;
  /** PPN; `'0.0000'` bila tidak ada modul aktif. */
  readonly taxAmount: string;
  readonly grossAmount: string;
  /** Kosong bila tidak ada modul yang menghasilkan pajak pada baris ini. */
  readonly appliedModules: readonly string[];
}

export interface TaxCalculation {
  readonly lines: readonly TaxLineResult[];
  readonly totalNet: string;
  readonly totalTax: string;
  readonly totalGross: string;
  /** `true` bila TIDAK ADA modul pajak `ACTIVE` — dipakai untuk audit & UI. */
  readonly isZeroTax: boolean;
}

export interface TaxCalculationInput {
  readonly companyId: string;
  /** ISO date. */
  readonly taxPointDate: string;
  readonly pricesIncludeTax: boolean;
  readonly lines: readonly TaxLineInput[];
}

/** Modul pajak yang sedang `ACTIVE` untuk sebuah company. */
export interface ActiveTaxModule {
  readonly moduleKey: string;
  /** NUMERIC(12,8) sebagai string, mis. `'0.1100'`. */
  readonly vatRate: string;
  /** NUMERIC(12,8) sebagai string, mis. `'1.0000'`. */
  readonly baseRatio: string;
}

/**
 * Port pembacaan status modul. Implementasi R0 membacanya dari
 * `module_settings` + `module_definitions`; di sini ia port supaya
 * `TaxCalculator` tetap fungsi murni tanpa koneksi database.
 */
export interface TaxModuleResolver {
  resolveActiveModules(input: {
    readonly companyId: string;
    readonly taxPointDate: string;
  }): Promise<readonly ActiveTaxModule[]>;
}

export interface TaxLineComputation {
  readonly netAmount: string;
  readonly taxAmount: string;
  readonly appliedModules: readonly string[];
}

/**
 * Mesin aturan pajak. Bentuk perhitungan PPN yang sebenarnya adalah lingkup R1b
 * (3.1.7.3); R0 hanya membutuhkan kontraknya dan jalur kegagalannya.
 */
export interface TaxRuleEngine {
  computeLine(input: {
    readonly line: TaxLineInput;
    readonly modules: readonly ActiveTaxModule[];
    readonly pricesIncludeTax: boolean;
  }): TaxLineComputation;
}

export interface TaxCalculator {
  calculate(input: TaxCalculationInput): Promise<TaxCalculation>;
}

/**
 * Kegagalan kalkulasi pajak. Sengaja BUKAN nilai kembalian: pemanggil tidak
 * boleh punya jalur yang mengubahnya menjadi pajak nol.
 */
export class TaxCalculationError extends Error {
  readonly code = 'TAX_CALCULATION_FAILED' as const;

  constructor(message: string) {
    super(message);
    this.name = 'TaxCalculationError';
  }
}

/** Pajak nol yang sah — hanya dipakai bila tidak ada modul `ACTIVE`. */
export const ZERO_TAX_AMOUNT = '0.0000';

const QUANTITY_PATTERN = /^-?\d{1,14}(?:\.\d{1,6})?$/;

function assertAmount(value: string, field: string): bigint {
  if (!isMoneyAmount(value)) {
    throw new TaxCalculationError(`${field} bukan nominal NUMERIC(19,4) yang sah: "${value}"`);
  }
  return toScaledInteger(value);
}

function assertQuantity(value: string, field: string): void {
  if (!QUANTITY_PATTERN.test(value)) {
    throw new TaxCalculationError(`${field} bukan quantity NUMERIC(20,6) yang sah: "${value}"`);
  }
}

/** Pembulatan ROUND_HALF_UP (menjauhi nol) pada skala currency. */
export function roundHalfUpToCurrencyScale(scaled: bigint, decimals: number): bigint {
  const drop = MONEY_SCALE - decimals;
  if (drop <= 0) {
    return scaled;
  }
  const factor = 10n ** BigInt(drop);
  const negative = scaled < 0n;
  const absolute = negative ? -scaled : scaled;
  let quotient = absolute / factor;
  const remainder = absolute % factor;
  if (remainder * 2n >= factor) {
    quotient += 1n;
  }
  const rounded = quotient * factor;
  return negative ? -rounded : rounded;
}

function sumMoney(amounts: readonly string[]): string {
  let total = 0n;
  for (const amount of amounts) {
    total += toScaledInteger(amount);
  }
  return fromScaledInteger(total);
}

/**
 * Jalur pajak nol. `netAmount = grossAmount` (DPP = bruto) dan `taxAmount =
 * '0.0000'`; bentuk objeknya sama persis dengan jalur ber-modul.
 */
export function zeroTaxCalculation(input: TaxCalculationInput): TaxCalculation {
  const lines: TaxLineResult[] = input.lines.map((line) => ({
    lineId: line.lineId,
    netAmount: line.grossAmount,
    taxAmount: ZERO_TAX_AMOUNT,
    grossAmount: line.grossAmount,
    appliedModules: [],
  }));

  const totalGross = sumMoney(lines.map((line) => line.grossAmount));

  return {
    lines,
    totalNet: totalGross,
    totalTax: ZERO_TAX_AMOUNT,
    totalGross,
    isZeroTax: true,
  };
}

function computeWithEngine(
  input: TaxCalculationInput,
  modules: readonly ActiveTaxModule[],
  engine: TaxRuleEngine,
): TaxCalculation {
  const lines: TaxLineResult[] = input.lines.map((line) => {
    const computed = engine.computeLine({
      line,
      modules,
      pricesIncludeTax: input.pricesIncludeTax,
    });
    return {
      lineId: line.lineId,
      netAmount: computed.netAmount,
      taxAmount: computed.taxAmount,
      grossAmount: line.grossAmount,
      appliedModules: computed.appliedModules,
    };
  });

  return {
    lines,
    totalNet: sumMoney(lines.map((line) => line.netAmount)),
    totalTax: sumMoney(lines.map((line) => line.taxAmount)),
    totalGross: sumMoney(lines.map((line) => line.grossAmount)),
    isZeroTax: false,
  };
}

/**
 * Bangun `TaxCalculator`.
 *
 * `engine` opsional: R0 tidak punya modul pajak `ACTIVE`, jadi mesin aturan
 * belum wajib. Bila modul `ACTIVE` ada tetapi `engine` tidak terpasang,
 * kalkulasi **melempar** — bukan mengembalikan pajak nol.
 */
export function createTaxCalculator(deps: {
  readonly modules: TaxModuleResolver;
  readonly engine?: TaxRuleEngine;
}): TaxCalculator {
  return {
    async calculate(input: TaxCalculationInput): Promise<TaxCalculation> {
      // Validasi bentuk input berlaku untuk KEDUA jalur: input rusak tidak
      // boleh menghasilkan dokumen yang tampak sah.
      for (const line of input.lines) {
        assertAmount(line.grossAmount, `lines[${line.lineId}].grossAmount`);
        assertQuantity(line.quantity, `lines[${line.lineId}].quantity`);
      }

      const activeModules = await deps.modules.resolveActiveModules({
        companyId: input.companyId,
        taxPointDate: input.taxPointDate,
      });

      if (activeModules.length === 0) {
        return zeroTaxCalculation(input);
      }

      // Mulai di sini SETIAP kegagalan adalah ERROR. Tidak ada `catch` yang
      // mengembalikan pajak nol — itu perbedaan antara bug dan penggelapan pajak.
      const engine = deps.engine;
      if (engine === undefined) {
        throw new TaxCalculationError(
          'Modul pajak ACTIVE tetapi tidak ada TaxRuleEngine terpasang; kalkulasi tidak boleh menghasilkan pajak nol',
        );
      }

      return computeWithEngine(input, activeModules, engine);
    },
  };
}

/** Rate NUMERIC(12,8) sebagai string → bilangan bulat berskala 10^8. */
export function parseRate(value: string, field: string): bigint {
  if (!/^-?\d{1,4}(?:\.\d{1,8})?$/.test(value)) {
    throw new TaxCalculationError(`${field} bukan rate NUMERIC(12,8) yang sah: "${value}"`);
  }
  const negative = value.startsWith('-');
  const unsigned = negative ? value.slice(1) : value;
  const [whole = '0', fraction = ''] = unsigned.split('.');
  const scaled = BigInt(`${whole}${fraction.padEnd(8, '0')}`);
  return negative ? -scaled : scaled;
}

/** Pembagian dengan pembulatan ROUND_HALF_UP, sadar tanda. */
export function divRoundHalfUp(numerator: bigint, denominator: bigint): bigint {
  if (denominator === 0n) {
    throw new TaxCalculationError('Pembagian dengan nol pada kalkulasi pajak');
  }
  const negative = numerator < 0n !== denominator < 0n;
  const absNumerator = numerator < 0n ? -numerator : numerator;
  const absDenominator = denominator < 0n ? -denominator : denominator;
  let quotient = absNumerator / absDenominator;
  const remainder = absNumerator % absDenominator;
  if (remainder * 2n >= absDenominator) {
    quotient += 1n;
  }
  return negative ? -quotient : quotient;
}

/**
 * Mesin PPN satu-modul — bentuk minimum yang dirujuk 3.1.7.3 dan parameter
 * `tax.vat_rate` / `tax.vat_base_ratio` (`docs/requirements/parameters.md`).
 *
 * Ini BUKAN kontrak final R1b: Akuntan (N03) mencatat DEF-23 (efectiveVatRate
 * sebagai input, versi `appliedModules`) dan DEF-36/37/39 yang harus ditutup
 * sebelum R1b. R0 tidak pernah mengaktifkannya.
 */
export function createVatRuleEngine(): TaxRuleEngine {
  return {
    computeLine({ line, modules, pricesIncludeTax }): TaxLineComputation {
      const gross = assertAmount(line.grossAmount, 'grossAmount');

      if (line.taxCategory === 'EXEMPT') {
        return {
          netAmount: fromScaledInteger(gross),
          taxAmount: ZERO_TAX_AMOUNT,
          appliedModules: [],
        };
      }

      const [first, ...rest] = modules;
      if (first === undefined || rest.length > 0) {
        throw new TaxCalculationError(
          `Mesin PPN R0 hanya mendukung tepat satu modul pajak ACTIVE, menerima ${modules.length}`,
        );
      }

      const rate = parseRate(first.vatRate, 'vatRate');
      const baseRatio = parseRate(first.baseRatio, 'baseRatio');
      const effective = divRoundHalfUp(rate * baseRatio, 10n ** 8n);

      let net: bigint;
      let tax: bigint;

      if (pricesIncludeTax) {
        // gross = net * (1 + effective) → net = gross / (1 + effective)
        const one = 10n ** 8n;
        net = divRoundHalfUp(gross * one, one + effective);
        net = roundHalfUpToCurrencyScale(net, 0);
        // tax dihitung dari selisih supaya net + tax = gross persis.
        tax = gross - net;
      } else {
        net = gross;
        tax = roundHalfUpToCurrencyScale(divRoundHalfUp(net * effective, 10n ** 8n), 0);
      }

      return {
        netAmount: fromScaledInteger(net),
        taxAmount: fromScaledInteger(tax),
        appliedModules: [first.moduleKey],
      };
    },
  };
}
