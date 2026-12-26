/**
 * Penetapan harga baris order — dipakai checkout guest (`09` §4) dan order manual (`10`
 * §7.3). Repricing server (3.1.3.5): deskripsi SKU + harga channel + pajak (ongkir di luar
 * dasar pajak, 3.1.7.3, ADR-018). Fungsi murni terhadap database (hanya baca).
 */
import type { PoolClient } from 'pg';
import { AppError, fromScaledInteger, toScaledInteger, uuidv7 } from '@solva/shared';
import { openingSkus } from '../catalog/inventory-lock.js';
import { describeCartSkus } from '../catalog/public.js';
import { resolvePricesInTx } from '../pricing/pricing.js';
import { resolveActiveTaxModulesInTx } from '../registry/modules.js';
import {
  createTaxCalculator,
  createVatRuleEngine,
  TaxCalculationError,
} from '../tax/calculator.js';

export interface PricedLine {
  readonly id: string;
  readonly lineNo: number;
  readonly skuId: string;
  readonly productId: string;
  readonly skuCode: string;
  readonly productName: string;
  readonly skuName: string;
  readonly trackInventory: boolean;
  readonly qty: number;
  readonly unitPrice: string;
  readonly priceSource: 'CHANNEL' | 'DEFAULT' | 'SKU_BASE' | 'TYPED';
  readonly priceListId: string | null;
  readonly priceListItemId: string | null;
  readonly gross: bigint;
  readonly taxCategory: 'STANDARD' | 'EXEMPT';
}

type Price = Pick<PricedLine, 'priceListId' | 'priceListItemId'> & {
  readonly price: string;
  readonly source: PricedLine['priceSource'];
};

export interface OrderTotals {
  readonly subtotal: string;
  readonly shipping: string;
  readonly tax: string;
  readonly total: string;
  readonly pricesIncludeTax: boolean;
}

export interface LineTax {
  readonly taxAmount: string;
  readonly netAmount: string;
}

export type PricingOutcome =
  | { readonly kind: 'UNSELLABLE'; readonly skuIds: readonly string[] }
  | {
      readonly kind: 'PRICED';
      readonly lines: readonly PricedLine[];
      readonly taxByLine: ReadonlyMap<string, LineTax>;
      readonly totals: OrderTotals;
      readonly subtotal: bigint;
      readonly shipping: bigint;
      readonly total: bigint;
      readonly taxPointDate: string;
      readonly isZeroTax: boolean;
      readonly taxModules: readonly string[];
    };

/** Tanggal kalender Asia/Jakarta (UTC+7) — tanggal titik pajak (ADR-016/017). */
export function jakartaDate(at: Date): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Jakarta',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(at);
}

/**
 * Harga baris di `channelId` pada `at`. SKU yang tidak dapat dijual → `UNSELLABLE` (pemanggil
 * memetakan ke galat field-nya sendiri). Galat kalkulator pajak dicatat dan menjadi
 * `INTERNAL_ERROR` tanpa rincian.
 *
 * `typedPrices` (order saldo awal, `14` §4.1): harga diketik per SKU; price list tidak dibaca dan
 * SKU cukup aktif.
 */
export async function priceOrderItems(
  tx: PoolClient,
  input: {
    readonly companyId: string;
    readonly channelId: string;
    readonly at: Date;
    readonly pricesIncludeTax: boolean;
    readonly items: readonly { readonly skuId: string; readonly qty: number }[];
    readonly typedPrices?: ReadonlyMap<string, string>;
    readonly shippingFee: string;
    readonly correlationId: string;
    readonly logLabel: string;
  },
): Promise<PricingOutcome> {
  const skuIds = input.items.map((l) => l.skuId);
  const skus = await describeCartSkus(tx, { channelId: input.channelId, at: input.at, skuIds });
  const skuById = new Map(skus.map((s) => [s.id, s]));
  const typed = input.typedPrices;
  const active = new Set(
    typed === undefined
      ? []
      : (await openingSkus(tx, { ids: skuIds })).filter((s) => s.active).map((s) => s.id),
  );
  const priceById = new Map<string, Price>();
  if (typed === undefined) {
    for (const p of await resolvePricesInTx(tx, {
      skuIds,
      channelId: input.channelId,
      at: input.at,
    }))
      if (p.sellable && skuById.get(p.skuId)?.sellable === true) priceById.set(p.skuId, p);
  } else {
    for (const [skuId, price] of typed)
      if (active.has(skuId))
        priceById.set(skuId, { price, source: 'TYPED', priceListId: null, priceListItemId: null });
  }
  const unsellable = input.items
    .filter((l) => !skuById.has(l.skuId) || !priceById.has(l.skuId))
    .map((l) => l.skuId);
  if (unsellable.length > 0) return { kind: 'UNSELLABLE', skuIds: unsellable };

  const lines: PricedLine[] = input.items.map((l, i) => {
    const s = skuById.get(l.skuId) as (typeof skus)[number];
    const p = priceById.get(l.skuId) as Price;
    return {
      id: uuidv7(),
      lineNo: i + 1,
      skuId: s.id,
      productId: s.productId,
      skuCode: s.code,
      productName: s.productName,
      skuName: s.name,
      trackInventory: s.trackInventory,
      qty: l.qty,
      unitPrice: p.price,
      priceSource: p.source,
      priceListId: p.priceListId,
      priceListItemId: p.priceListItemId,
      gross: toScaledInteger(p.price) * BigInt(l.qty),
      taxCategory: s.taxCategory,
    };
  });
  const taxPointDate = jakartaDate(input.at);
  let tax;
  try {
    tax = await createTaxCalculator({
      modules: { resolveActiveModules: (i) => resolveActiveTaxModulesInTx(tx, i) },
      engine: createVatRuleEngine(),
    }).calculate({
      companyId: input.companyId,
      taxPointDate,
      pricesIncludeTax: input.pricesIncludeTax,
      // Ongkir di luar dasar pajak (3.1.7.3, ADR-018): hanya baris barang.
      lines: lines.map((l) => ({
        lineId: l.id,
        grossAmount: fromScaledInteger(l.gross),
        quantity: String(l.qty),
        taxCategory: l.taxCategory,
      })),
    });
  } catch (error) {
    if (error instanceof TaxCalculationError) {
      process.stderr.write(`[${input.correlationId}] ${input.logLabel}: ${error.message}\n`);
      throw new AppError('INTERNAL_ERROR', 'Terjadi kesalahan', input.correlationId);
    }
    throw error;
  }
  const subtotal = lines.reduce((acc, l) => acc + l.gross, 0n);
  const shipping = toScaledInteger(input.shippingFee);
  const taxTotal = toScaledInteger(tax.totalTax);
  const total = subtotal + shipping + (input.pricesIncludeTax ? 0n : taxTotal);
  return {
    kind: 'PRICED',
    lines,
    taxByLine: new Map(
      tax.lines.map((t) => [t.lineId, { taxAmount: t.taxAmount, netAmount: t.netAmount }]),
    ),
    totals: {
      subtotal: fromScaledInteger(subtotal),
      shipping: fromScaledInteger(shipping),
      tax: fromScaledInteger(taxTotal),
      total: fromScaledInteger(total),
      pricesIncludeTax: input.pricesIncludeTax,
    },
    subtotal,
    shipping,
    total,
    taxPointDate,
    isZeroTax: tax.isZeroTax,
    taxModules: [...new Set(tax.lines.flatMap((t) => t.appliedModules))].sort(),
  };
}

/**
 * Sisipkan baris order dari hasil `priceOrderItems` (gudang/cost hanya untuk baris ber-stok).
 * `warehouseByLine`: gudang pertama tiap baris ber-stok (alokasi `11` §3, `11` §2.4).
 */
export async function insertOrderLines(
  tx: PoolClient,
  input: {
    readonly tenantId: string;
    readonly companyId: string;
    readonly orderId: string;
    readonly lines: readonly PricedLine[];
    readonly taxByLine: ReadonlyMap<string, LineTax>;
    readonly warehouseByLine: ReadonlyMap<string, string>;
    readonly costs: ReadonlyMap<string, string | null>;
  },
): Promise<void> {
  for (const l of input.lines) {
    const t = input.taxByLine.get(l.id);
    const warehouseId = l.trackInventory ? (input.warehouseByLine.get(l.id) ?? null) : null;
    if (l.trackInventory && warehouseId === null) {
      throw new Error(`insertOrderLines: baris ber-stok ${l.id} tanpa gudang`);
    }
    await tx.query(
      `INSERT INTO order_lines (id, tenant_id, company_id, order_id, line_no, sku_id, product_id,
          sku_code, product_name, sku_name, track_inventory, qty, unit_price, price_source,
          price_list_id, price_list_item_id, line_gross_amount, discount_amount, tax_amount,
          line_net_amount, estimated_unit_cost, warehouse_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, 0, $18,
          $19, $20, $21)`,
      [
        l.id,
        input.tenantId,
        input.companyId,
        input.orderId,
        l.lineNo,
        l.skuId,
        l.productId,
        l.skuCode,
        l.productName,
        l.skuName,
        l.trackInventory,
        l.qty,
        l.unitPrice,
        l.priceSource,
        l.priceListId,
        l.priceListItemId,
        fromScaledInteger(l.gross),
        t?.taxAmount ?? '0.0000',
        t?.netAmount ?? fromScaledInteger(l.gross),
        warehouseId === null ? null : (input.costs.get(`${warehouseId}|${l.skuId}`) ?? null),
        warehouseId,
      ],
    );
  }
}
