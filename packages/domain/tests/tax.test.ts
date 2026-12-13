/**
 * Test mesin pajak nol — R0-16.
 *
 * Dua jalur yang WAJIB dibedakan (DoR §7, M8):
 *   A. TIDAK ADA modul ACTIVE → pajak nol SAH, bentuk identik.
 *   B. ADA modul ACTIVE tetapi kalkulasi gagal → ERROR, bukan pajak nol.
 *
 * Jalur B adalah yang membedakan bug dari penggelapan pajak. Test di bawah
 * memeriksa bahwa tidak ada `catch` yang mengubahnya menjadi `'0.0000'`.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  TaxCalculationError,
  createTaxCalculator,
  createVatRuleEngine,
  roundHalfUpToCurrencyScale,
  zeroTaxCalculation,
} from '../src/tax/calculator.js';
import type {
  ActiveTaxModule,
  TaxCalculationInput,
  TaxModuleResolver,
} from '../src/tax/calculator.js';

const baseInput: TaxCalculationInput = {
  companyId: '11111111-1111-1111-1111-111111111111',
  taxPointDate: '2026-12-14',
  pricesIncludeTax: false,
  lines: [
    { lineId: 'l1', grossAmount: '100000.0000', quantity: '1.000000', taxCategory: 'STANDARD' },
    { lineId: 'l2', grossAmount: '25000.5000', quantity: '2.000000', taxCategory: 'STANDARD' },
  ],
};

function resolverReturning(modules: readonly ActiveTaxModule[]): TaxModuleResolver {
  return { resolveActiveModules: async () => modules };
}

const VAT_MODULE: ActiveTaxModule = {
  moduleKey: 'tax.vat',
  vatRate: '0.11000000',
  baseRatio: '1.00000000',
};

describe('R0-16 jalur A — tidak ada modul ACTIVE', () => {
  it('menghasilkan taxAmount 0.0000 dan appliedModules kosong', async () => {
    const calculator = createTaxCalculator({ modules: resolverReturning([]) });
    const result = await calculator.calculate(baseInput);

    assert.equal(result.isZeroTax, true);
    assert.equal(result.totalTax, '0.0000');
    for (const line of result.lines) {
      assert.equal(line.taxAmount, '0.0000');
      assert.deepEqual(line.appliedModules, []);
    }
  });

  it('bentuk TaxCalculation IDENTIK dengan jalur ber-modul (kunci sama, tipe sama)', async () => {
    const zero = await createTaxCalculator({ modules: resolverReturning([]) }).calculate(baseInput);
    const taxed = await createTaxCalculator({
      modules: resolverReturning([VAT_MODULE]),
      engine: createVatRuleEngine(),
    }).calculate(baseInput);

    assert.deepEqual(Object.keys(zero).sort(), Object.keys(taxed).sort());
    assert.deepEqual(
      Object.keys(zero.lines[0] ?? {}).sort(),
      Object.keys(taxed.lines[0] ?? {}).sort(),
    );
    // Semua nominal string, bukan number (ADR-011).
    for (const value of [zero.totalNet, zero.totalTax, zero.totalGross]) {
      assert.equal(typeof value, 'string');
    }
    assert.equal(typeof zero.lines[0]?.taxAmount, 'string');
  });

  it('DPP = bruto dan total konsisten', async () => {
    const result = await createTaxCalculator({ modules: resolverReturning([]) }).calculate(
      baseInput,
    );
    assert.equal(result.totalNet, '125000.5000');
    assert.equal(result.totalGross, '125000.5000');
  });

  it('tidak memanggil engine sama sekali saat tidak ada modul', async () => {
    let called = false;
    const calculator = createTaxCalculator({
      modules: resolverReturning([]),
      engine: {
        computeLine: () => {
          called = true;
          throw new Error('engine tidak boleh dipanggil');
        },
      },
    });
    await calculator.calculate(baseInput);
    assert.equal(called, false);
  });
});

describe('R0-16 jalur B — modul ACTIVE tetapi kalkulasi gagal', () => {
  it('melempar TaxCalculationError, BUKAN mengembalikan pajak nol', async () => {
    const calculator = createTaxCalculator({
      modules: resolverReturning([VAT_MODULE]),
      engine: {
        computeLine: () => {
          throw new Error('tarif tidak terbaca');
        },
      },
    });

    await assert.rejects(
      () => calculator.calculate(baseInput),
      (error: unknown) => {
        // Yang penting: hasilnya ERROR, bukan objek TaxCalculation dengan
        // totalTax '0.0000'. Error dari engine diteruskan apa adanya.
        assert.ok(error instanceof Error);
        assert.equal((error as { totalTax?: string }).totalTax, undefined);
        return true;
      },
    );
  });

  it('modul ACTIVE tanpa engine terpasang → ERROR, bukan pajak nol', async () => {
    const calculator = createTaxCalculator({ modules: resolverReturning([VAT_MODULE]) });
    await assert.rejects(
      () => calculator.calculate(baseInput),
      (error: unknown) => error instanceof TaxCalculationError,
    );
  });

  it('resolver yang gagal (DB error) → ERROR, bukan pajak nol', async () => {
    const calculator = createTaxCalculator({
      modules: {
        resolveActiveModules: async () => {
          throw new Error('koneksi database putus');
        },
      },
      engine: createVatRuleEngine(),
    });
    await assert.rejects(() => calculator.calculate(baseInput));
  });

  it('input rusak → ERROR walau tidak ada modul (tidak ada dokumen palsu)', async () => {
    const calculator = createTaxCalculator({ modules: resolverReturning([]) });
    await assert.rejects(
      () =>
        calculator.calculate({
          ...baseInput,
          lines: [{ lineId: 'x', grossAmount: '12,5', quantity: '1', taxCategory: 'STANDARD' }],
        }),
      (error: unknown) => error instanceof TaxCalculationError,
    );
  });
});

describe('R0-16 pembulatan & nominal', () => {
  it('ROUND_HALF_UP pada skala currency IDR (0 desimal)', () => {
    // 0.5 → 1 (bukan 0 seperti banker rounding)
    assert.equal(roundHalfUpToCurrencyScale(5_000n, 0), 10_000n);
    // 0.4999 → 0
    assert.equal(roundHalfUpToCurrencyScale(4_999n, 0), 0n);
    // negatif menjauhi nol
    assert.equal(roundHalfUpToCurrencyScale(-5_000n, 0), -10_000n);
  });

  it('PPN 11% dari 100000 = 11000.0000', async () => {
    const result = await createTaxCalculator({
      modules: resolverReturning([VAT_MODULE]),
      engine: createVatRuleEngine(),
    }).calculate({
      ...baseInput,
      lines: [{ lineId: 'l1', grossAmount: '100000.0000', quantity: '1', taxCategory: 'STANDARD' }],
    });
    assert.equal(result.lines[0]?.taxAmount, '11000.0000');
    assert.deepEqual(result.lines[0]?.appliedModules, ['tax.vat']);
    assert.equal(result.isZeroTax, false);
  });

  it('baris EXEMPT tetap nol walau modul ACTIVE', async () => {
    const result = await createTaxCalculator({
      modules: resolverReturning([VAT_MODULE]),
      engine: createVatRuleEngine(),
    }).calculate({
      ...baseInput,
      lines: [{ lineId: 'l1', grossAmount: '50000.0000', quantity: '1', taxCategory: 'EXEMPT' }],
    });
    assert.equal(result.lines[0]?.taxAmount, '0.0000');
    assert.deepEqual(result.lines[0]?.appliedModules, []);
  });

  it('zeroTaxCalculation adalah fungsi murni (tidak menyentuh DB)', () => {
    const result = zeroTaxCalculation(baseInput);
    assert.equal(result.totalTax, '0.0000');
    assert.equal(result.lines.length, 2);
  });
});
