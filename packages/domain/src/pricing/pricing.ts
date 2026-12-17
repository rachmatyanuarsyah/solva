/**
 * Pricing — R1a-03 (FR-040, FR-041).
 *
 * Kontrak: docs/contracts/r1a/02-kontrak-trpc-katalog-pricing.md §2.2–§3;
 * invariant INV-P1/INV-P2 di 01-erd-katalog-pricing.md §4.
 *
 * Aturan item harga:
 *  - List DRAFT: item dengan (SKU, effectiveFrom) yang sama diganti di tempat;
 *    selain itu disisipkan. Tumpang tindih rentang → CONFLICT.
 *  - List ACTIVE (INV-P2): item tidak pernah diedit. Harga baru berlaku mulai
 *    `effectiveFrom` ≥ waktu server; item yang sedang berlaku pada saat itu
 *    ditutup (`effective_until = effectiveFrom`) lalu item baru disisipkan.
 *    Harga mundur (backdated) pada list ACTIVE ditolak karena akan mengubah
 *    harga yang mungkin sudah dipakai order.
 */
import type { PoolClient } from 'pg';
import { AppError, isMoneyAmount, uuidv7 } from '@solva/shared';
import { FieldErrors, iso, runMutation, runQuery, type DomainCall } from '../catalog/mutation.js';

export type RoundingRule = 'NONE' | 'CEIL_100' | 'CEIL_500' | 'CEIL_1000' | 'CHARM_900';
const ROUNDING_RULES: readonly RoundingRule[] = [
  'NONE',
  'CEIL_100',
  'CEIL_500',
  'CEIL_1000',
  'CHARM_900',
];

export interface PriceList {
  readonly id: string;
  readonly channelId: string | null;
  readonly name: string;
  readonly currency: string;
  readonly roundingRule: RoundingRule;
  readonly status: 'DRAFT' | 'ACTIVE' | 'ARCHIVED';
  readonly activatedAt: string | null;
}

export interface PriceListItem {
  readonly id: string;
  readonly skuId: string;
  readonly price: string;
  readonly effectiveFrom: string;
  readonly effectiveUntil: string | null;
}

export interface PriceListDetail extends PriceList {
  readonly items: readonly PriceListItem[];
}

export type PriceSource = 'CHANNEL' | 'DEFAULT' | 'SKU_BASE';

export type ResolvedPrice =
  | {
      readonly skuId: string;
      readonly sellable: true;
      readonly price: string;
      readonly source: PriceSource;
      readonly priceListId: string | null;
      readonly priceListItemId: string | null;
    }
  | {
      readonly skuId: string;
      readonly sellable: false;
      readonly reason: 'SKU_INACTIVE' | 'PRODUCT_INACTIVE' | 'NO_PRICE';
    };

const LIST_COLUMNS = `id, channel_id, name, currency, rounding_rule, status, activated_at`;

function toPriceList(row: Record<string, unknown>): PriceList {
  return {
    id: row['id'] as string,
    channelId: (row['channel_id'] as string | null) ?? null,
    name: row['name'] as string,
    currency: row['currency'] as string,
    roundingRule: row['rounding_rule'] as RoundingRule,
    status: row['status'] as PriceList['status'],
    activatedAt: iso((row['activated_at'] as Date | null) ?? null),
  };
}

function toItem(row: Record<string, unknown>): PriceListItem {
  return {
    id: row['id'] as string,
    skuId: row['sku_id'] as string,
    price: row['price'] as string,
    effectiveFrom: iso(row['effective_from'] as Date) as string,
    effectiveUntil: iso((row['effective_until'] as Date | null) ?? null),
  };
}

function notFound(correlationId: string): AppError {
  return new AppError('NOT_FOUND', 'Price list tidak ditemukan', correlationId);
}

async function lockList(
  tx: PoolClient,
  priceListId: string,
  correlationId: string,
): Promise<PriceList> {
  const { rows } = await tx.query(
    `SELECT ${LIST_COLUMNS} FROM price_lists WHERE id = $1 FOR UPDATE`,
    [priceListId],
  );
  if (rows[0] === undefined) throw notFound(correlationId);
  return toPriceList(rows[0]);
}

// ---------------------------------------------------------------------------
// Baca
// ---------------------------------------------------------------------------
export function listPriceLists(
  call: DomainCall,
  input: { status?: PriceList['status']; channelId?: string | null } = {},
): Promise<PriceList[]> {
  return runQuery(call, 'pricing.read', async (tx) => {
    const { rows } = await tx.query(
      `SELECT ${LIST_COLUMNS} FROM price_lists
        WHERE ($1::text IS NULL OR status = $1)
          AND ($2::uuid IS NULL OR channel_id = $2)
        ORDER BY created_at DESC`,
      [input.status ?? null, input.channelId ?? null],
    );
    return rows.map(toPriceList);
  });
}

export function getPriceList(
  call: DomainCall,
  input: { priceListId: string },
): Promise<PriceListDetail> {
  return runQuery(call, 'pricing.read', async (tx, scope) => {
    const { rows } = await tx.query(`SELECT ${LIST_COLUMNS} FROM price_lists WHERE id = $1`, [
      input.priceListId,
    ]);
    if (rows[0] === undefined) throw notFound(scope.correlationId);
    const items = await tx.query(
      `SELECT id, sku_id, price, effective_from, effective_until FROM price_list_items
        WHERE price_list_id = $1 ORDER BY sku_id, effective_from`,
      [input.priceListId],
    );
    return { ...toPriceList(rows[0]), items: items.rows.map(toItem) };
  });
}

// ---------------------------------------------------------------------------
// Tulis
// ---------------------------------------------------------------------------
export function createPriceList(
  call: DomainCall,
  input: {
    name: string;
    channelId?: string | null;
    roundingRule?: RoundingRule;
    idempotencyKey: string;
  },
): Promise<PriceList> {
  const errors = new FieldErrors();
  if (input.name.trim() === '') errors.add('name', 'Wajib diisi');
  if (input.roundingRule !== undefined && !ROUNDING_RULES.includes(input.roundingRule)) {
    errors.add('roundingRule', `Salah satu dari ${ROUNDING_RULES.join(', ')}`);
  }
  errors.throwIfAny(call.ctx.correlationId);

  return runMutation(
    call,
    {
      operation: 'pricing.priceList.create',
      permission: 'pricing.manage',
      idempotencyKey: input.idempotencyKey,
      payload: {
        name: input.name,
        channelId: input.channelId ?? null,
        roundingRule: input.roundingRule ?? 'CEIL_100',
      },
    },
    async (tx, scope) => {
      // Mata uang = base currency company (3.1.5.1); v1 hanya IDR.
      const { rows } = await tx.query(
        `INSERT INTO price_lists (id, tenant_id, company_id, channel_id, name, currency,
           rounding_rule, created_by)
         SELECT $1, $2, $3, $4, $5, c.base_currency, $6, $7 FROM companies c WHERE c.id = $3
         RETURNING ${LIST_COLUMNS}`,
        [
          uuidv7(),
          scope.tenantId,
          scope.companyId,
          input.channelId ?? null,
          input.name.trim(),
          input.roundingRule ?? 'CEIL_100',
          scope.userId,
        ],
      );
      return { result: toPriceList(rows[0]) };
    },
  );
}

export interface PriceItemInput {
  readonly skuId: string;
  readonly price: string;
  readonly effectiveFrom: string;
  readonly effectiveUntil?: string | null;
}

function validateItems(items: readonly PriceItemInput[], correlationId: string): void {
  const errors = new FieldErrors();
  if (items.length === 0) errors.add('items', 'Minimal satu item');
  if (items.length > 1000) errors.add('items', 'Maksimal 1000 item per panggilan');
  items.forEach((item, i) => {
    if (!isMoneyAmount(item.price) || item.price.startsWith('-')) {
      errors.add(`items.${i}.price`, 'Nominal desimal ≥ 0, maksimal 4 angka di belakang koma');
    }
    const from = Date.parse(item.effectiveFrom);
    if (Number.isNaN(from)) errors.add(`items.${i}.effectiveFrom`, 'Tanggal-waktu ISO 8601');
    if (item.effectiveUntil !== undefined && item.effectiveUntil !== null) {
      const until = Date.parse(item.effectiveUntil);
      if (Number.isNaN(until) || until <= from) {
        errors.add(`items.${i}.effectiveUntil`, 'Harus setelah effectiveFrom');
      }
    }
  });
  errors.throwIfAny(correlationId);
}

function priceListActivatedEvent(list: PriceList, archivedPriceListId: string | null) {
  return {
    eventName: 'price_list.activated',
    aggregateType: 'price_list',
    aggregateId: list.id,
    payload: { priceListId: list.id, channelId: list.channelId, archivedPriceListId },
  };
}

export function setPriceListItems(
  call: DomainCall,
  input: { priceListId: string; items: readonly PriceItemInput[]; idempotencyKey: string },
): Promise<{ upserted: number; closed: number }> {
  validateItems(input.items, call.ctx.correlationId);

  return runMutation(
    call,
    {
      operation: 'pricing.priceList.setItems',
      permission: 'pricing.manage',
      idempotencyKey: input.idempotencyKey,
      payload: { priceListId: input.priceListId, items: input.items },
    },
    async (tx, scope) => {
      const list = await lockList(tx, input.priceListId, scope.correlationId);
      if (list.status === 'ARCHIVED') {
        throw new AppError(
          'INVALID_STATE_TRANSITION',
          'Price list sudah diarsipkan',
          scope.correlationId,
        );
      }
      let upserted = 0;
      let closed = 0;
      const { rows: clock } = await tx.query<{ now: Date }>('SELECT now() AS now');
      const now = (clock[0] as { now: Date }).now;

      for (const [i, item] of input.items.entries()) {
        const from = new Date(item.effectiveFrom);
        const until = item.effectiveUntil ? new Date(item.effectiveUntil) : null;

        if (list.status === 'DRAFT') {
          const updated = await tx.query(
            `UPDATE price_list_items SET price = $3, effective_until = $5, updated_at = now()
              WHERE price_list_id = $1 AND sku_id = $2 AND effective_from = $4`,
            [list.id, item.skuId, item.price, from, until],
          );
          if (updated.rowCount === 0) {
            await insertItem(tx, scope, list.id, item.skuId, item.price, from, until);
          }
          upserted += 1;
          continue;
        }

        // ACTIVE — INV-P2.
        if (from.getTime() < now.getTime()) {
          const errors = new FieldErrors();
          errors.add(
            `items.${i}.effectiveFrom`,
            'Harga pada price list aktif tidak boleh berlaku mundur',
          );
          errors.throwIfAny(scope.correlationId);
        }
        const covering = await tx.query<{ id: string; effective_from: Date }>(
          `SELECT id, effective_from FROM price_list_items
            WHERE price_list_id = $1 AND sku_id = $2
              AND effective_from <= $3 AND (effective_until IS NULL OR effective_until > $3)
            FOR UPDATE`,
          [list.id, item.skuId, from],
        );
        const current = covering.rows[0];
        if (current !== undefined) {
          if (current.effective_from.getTime() === from.getTime()) {
            throw new AppError(
              'CONFLICT',
              'Sudah ada harga yang mulai berlaku pada waktu yang sama',
              scope.correlationId,
            );
          }
          await tx.query(
            `UPDATE price_list_items SET effective_until = $2, updated_at = now() WHERE id = $1`,
            [current.id, from],
          );
          closed += 1;
        }
        await insertItem(tx, scope, list.id, item.skuId, item.price, from, until);
        upserted += 1;
      }
      return {
        result: { upserted, closed },
        events: list.status === 'ACTIVE' ? [priceListActivatedEvent(list, null)] : [],
      };
    },
  );
}

async function insertItem(
  tx: PoolClient,
  scope: { tenantId: string; companyId: string; userId: string },
  priceListId: string,
  skuId: string,
  price: string,
  from: Date,
  until: Date | null,
): Promise<void> {
  await tx.query(
    `INSERT INTO price_list_items (id, tenant_id, company_id, price_list_id, sku_id, price,
       effective_from, effective_until, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      uuidv7(),
      scope.tenantId,
      scope.companyId,
      priceListId,
      skuId,
      price,
      from,
      until,
      scope.userId,
    ],
  );
}

/**
 * INV-P1: list ACTIVE lama di slot yang sama (default atau channel yang sama)
 * di-ARCHIVED LEBIH DULU, baru list ini diaktifkan — partial unique index
 * diperiksa seketika, jadi urutan terbalik akan gagal.
 */
export function activatePriceList(
  call: DomainCall,
  input: { priceListId: string; idempotencyKey: string },
): Promise<PriceList> {
  return runMutation(
    call,
    {
      operation: 'pricing.priceList.activate',
      permission: 'pricing.manage',
      idempotencyKey: input.idempotencyKey,
      payload: { priceListId: input.priceListId },
    },
    async (tx, scope) => {
      const list = await lockList(tx, input.priceListId, scope.correlationId);
      if (list.status !== 'DRAFT') {
        throw new AppError(
          'INVALID_STATE_TRANSITION',
          `Price list berstatus ${list.status}, bukan DRAFT`,
          scope.correlationId,
        );
      }
      const previous = await tx.query<{ id: string }>(
        `UPDATE price_lists SET status = 'ARCHIVED', updated_at = now()
          WHERE status = 'ACTIVE' AND id <> $1
            AND channel_id IS NOT DISTINCT FROM $2
          RETURNING id`,
        [list.id, list.channelId],
      );
      const { rows } = await tx.query(
        `UPDATE price_lists SET status = 'ACTIVE', activated_at = now(), updated_at = now()
          WHERE id = $1 RETURNING ${LIST_COLUMNS}`,
        [list.id],
      );
      const activated = toPriceList(rows[0]);
      return {
        result: activated,
        events: [priceListActivatedEvent(activated, previous.rows[0]?.id ?? null)],
      };
    },
  );
}

export function archivePriceList(
  call: DomainCall,
  input: { priceListId: string; idempotencyKey: string },
): Promise<PriceList> {
  return runMutation(
    call,
    {
      operation: 'pricing.priceList.archive',
      permission: 'pricing.manage',
      idempotencyKey: input.idempotencyKey,
      payload: { priceListId: input.priceListId },
    },
    async (tx, scope) => {
      const list = await lockList(tx, input.priceListId, scope.correlationId);
      if (list.status === 'ARCHIVED') {
        throw new AppError(
          'INVALID_STATE_TRANSITION',
          'Price list sudah diarsipkan',
          scope.correlationId,
        );
      }
      const { rows } = await tx.query(
        `UPDATE price_lists SET status = 'ARCHIVED', updated_at = now() WHERE id = $1
         RETURNING ${LIST_COLUMNS}`,
        [list.id],
      );
      return { result: toPriceList(rows[0]) };
    },
  );
}

// ---------------------------------------------------------------------------
// Resolusi harga (FR-041) — dipakai storefront (S2) dan checkout (S4)
// ---------------------------------------------------------------------------
/**
 * Resolusi deterministik terhadap `at` (kontrak §3). Dipanggil di dalam
 * transaksi pemanggil supaya checkout memakai snapshot yang konsisten.
 * RLS sudah membatasi ke company aktif; tidak ada filter company eksplisit
 * yang bisa dilupakan.
 *
 * Tambahan atas kontrak §3: produk yang tidak ACTIVE juga tidak dapat dijual
 * (`PRODUCT_INACTIVE`) — konsisten dengan K-7, lihat catatan PR R1a-03.
 */
export async function resolvePricesInTx(
  tx: PoolClient,
  input: { skuIds: readonly string[]; channelId?: string | null; at: Date },
): Promise<ResolvedPrice[]> {
  if (input.skuIds.length === 0) return [];
  const { rows } = await tx.query<{
    sku_id: string;
    sku_status: string | null;
    sku_deleted: boolean | null;
    product_status: string | null;
    base_price: string | null;
    ch_list_id: string | null;
    ch_item_id: string | null;
    ch_price: string | null;
    def_list_id: string | null;
    def_item_id: string | null;
    def_price: string | null;
  }>(
    `WITH req AS (SELECT unnest($1::uuid[]) AS sku_id),
     lists AS (
       SELECT
         (SELECT id FROM price_lists WHERE status = 'ACTIVE' AND $2::uuid IS NOT NULL
             AND channel_id = $2) AS ch_list,
         (SELECT id FROM price_lists WHERE status = 'ACTIVE' AND channel_id IS NULL) AS def_list
     )
     SELECT req.sku_id,
            s.status AS sku_status, (s.deleted_at IS NOT NULL) AS sku_deleted,
            CASE WHEN p.deleted_at IS NULL THEN p.status END AS product_status,
            s.base_price,
            lists.ch_list AS ch_list_id, ch.id AS ch_item_id, ch.price AS ch_price,
            lists.def_list AS def_list_id, df.id AS def_item_id, df.price AS def_price
       FROM req
       CROSS JOIN lists
       LEFT JOIN skus s ON s.id = req.sku_id
       LEFT JOIN products p ON p.tenant_id = s.tenant_id AND p.company_id = s.company_id
                           AND p.id = s.product_id
       LEFT JOIN LATERAL (
         SELECT id, price FROM price_list_items
          WHERE price_list_id = lists.ch_list AND sku_id = req.sku_id AND min_qty <= 1
            AND effective_from <= $3 AND (effective_until IS NULL OR effective_until > $3)
          ORDER BY min_qty DESC LIMIT 1) ch ON true
       LEFT JOIN LATERAL (
         SELECT id, price FROM price_list_items
          WHERE price_list_id = lists.def_list AND sku_id = req.sku_id AND min_qty <= 1
            AND effective_from <= $3 AND (effective_until IS NULL OR effective_until > $3)
          ORDER BY min_qty DESC LIMIT 1) df ON true`,
    [input.skuIds, input.channelId ?? null, input.at],
  );

  const bySku = new Map(rows.map((r) => [r.sku_id, r]));
  return input.skuIds.map((skuId): ResolvedPrice => {
    const r = bySku.get(skuId);
    if (
      r === undefined ||
      r.sku_status === null ||
      r.sku_deleted === true ||
      r.sku_status !== 'ACTIVE'
    ) {
      return { skuId, sellable: false, reason: 'SKU_INACTIVE' };
    }
    if (r.product_status !== 'ACTIVE') {
      return { skuId, sellable: false, reason: 'PRODUCT_INACTIVE' };
    }
    if (r.ch_item_id !== null && r.ch_price !== null) {
      return {
        skuId,
        sellable: true,
        price: r.ch_price,
        source: 'CHANNEL',
        priceListId: r.ch_list_id,
        priceListItemId: r.ch_item_id,
      };
    }
    if (r.def_item_id !== null && r.def_price !== null) {
      return {
        skuId,
        sellable: true,
        price: r.def_price,
        source: 'DEFAULT',
        priceListId: r.def_list_id,
        priceListItemId: r.def_item_id,
      };
    }
    if (r.base_price !== null) {
      return {
        skuId,
        sellable: true,
        price: r.base_price,
        source: 'SKU_BASE',
        priceListId: null,
        priceListItemId: null,
      };
    }
    return { skuId, sellable: false, reason: 'NO_PRICE' };
  });
}

/** `pricing.resolve` — untuk admin dan uji (kontrak §2.2). */
export function resolvePrices(
  call: DomainCall,
  input: { skuIds: readonly string[]; channelId?: string | null; at?: string },
): Promise<ResolvedPrice[]> {
  const errors = new FieldErrors();
  if (input.skuIds.length === 0 || input.skuIds.length > 500) {
    errors.add('skuIds', 'Antara 1 dan 500 SKU');
  }
  const at = input.at === undefined ? new Date() : new Date(input.at);
  if (Number.isNaN(at.getTime())) errors.add('at', 'Tanggal-waktu ISO 8601');
  errors.throwIfAny(call.ctx.correlationId);
  return runQuery(call, 'pricing.read', (tx) =>
    resolvePricesInTx(tx, { skuIds: input.skuIds, channelId: input.channelId ?? null, at }),
  );
}
