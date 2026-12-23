/**
 * Checkout guest — modul Order (pemilik alur), kontrak R1a `09` §4 (FR-026, FR-027, FR-029,
 * FR-042; DEC-R1A-19..23).
 *
 * Satu transaksi berkonteks storefront (Host → `storefronts`, ADR-012): idempotency, gerbang
 * kebijakan, cart, batas guest, repricing, customer, reservasi, estimasi cost, order + line +
 * riwayat + payment, cart CONVERTED, event `order.placed`. Captcha diverifikasi sebelum
 * transaksi (AGENTS §4). Modul lain hanya disentuh lewat fungsi publiknya (ADR-001).
 *
 * Batas laju `storefront.checkout.ip` (ADR-0046) ditegakkan router sebelum fungsi ini.
 */
import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { ErrorCode } from '@solva/shared';
import {
  AppError,
  fromScaledInteger,
  isMoneyAmount,
  isUuid,
  requestHash,
  toScaledInteger,
  uuidv7,
} from '@solva/shared';
import { assertPolicyApproved } from '../accounting/policy.js';
import { listTransferAccounts } from '../accounting/admin.js';
import type { TransferAccount } from '../accounting/admin.js';
import { describeCartSkus } from '../catalog/public.js';
import { getOrCreateGuestCustomer, normalizeEmail } from '../customer/accounts.js';
import { convertCart, findActiveCart, isCartTokenShape } from '../customer/carts.js';
import { getCheckoutShippingMethod } from '../fulfillment/shipping-methods.js';
import type { CheckoutShippingMethod } from '../fulfillment/shipping-methods.js';
import { claimIdempotencyKey, recordIdempotentResult } from '../idempotency/records.js';
import { getEstimatedUnitCosts } from '../inventory/estimates.js';
import { getDefaultSellableWarehouseId, reserve } from '../inventory/reservations.js';
import { appendEvent } from '../outbox/outbox.js';
import { ceilRupiah, createPendingManualTransfer } from '../payment/payments.js';
import { resolvePricesInTx } from '../pricing/pricing.js';
import { allocateDocumentNumbers, ensureDocumentSequence } from '../provisioning/sequence.js';
import { resolveActiveTaxModulesInTx } from '../registry/modules.js';
import { readCheckoutParameters } from '../registry/parameters.js';
import type { CheckoutParameters } from '../registry/parameters.js';
import {
  createTaxCalculator,
  createVatRuleEngine,
  TaxCalculationError,
} from '../tax/calculator.js';
import type { CaptchaVerdict, CaptchaVerifier } from '../storefront/captcha.js';
import { ADAPTIVE_BUCKET_SHARE, effectiveCaptchaMode } from '../storefront/captcha.js';
import { normalizeHost } from '../storefront/sites.js';
import { withStorefrontContext, withStorefrontWriteContext } from '../storefront/sites.js';
import type { StorefrontCall } from '../storefront/storefront.js';
import { hashOrderToken, identityHash, orderAccessToken } from './secrets.js';
import type { CheckoutSecrets, IdentityDimension } from './secrets.js';

const SYSTEM_ACTOR_ID = '00000000-0000-7000-8000-000000000000';
const OPERATION = 'order.checkout';
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const POSTAL_RE = /^\d{5}$/;

export interface CheckoutCall extends StorefrontCall {
  readonly secrets: CheckoutSecrets;
  /** Alamat klien (ADR-0045/0046), untuk batas per IP dan verifikasi captcha. */
  readonly clientIp: string;
  readonly captcha?: CaptchaVerifier;
  /** Host request storefront (header `Host`); dicocokkan dengan hostname hasil captcha. */
  readonly requestHost?: string;
  /** Bagian bucket `storefront.checkout.ip` yang sudah terpakai (0–1), untuk `ADAPTIVE`. */
  readonly checkoutBucketUsage?: number;
}

export interface CheckoutAddress {
  readonly recipientName: string;
  readonly phone: string;
  readonly line1: string;
  readonly line2: string | null;
  readonly district: string;
  readonly city: string;
  readonly province: string;
  readonly postalCode: string;
  readonly note: string | null;
}

export interface CheckoutInput {
  cartToken: unknown;
  idempotencyKey: unknown;
  customer: unknown;
  shippingMethodId: unknown;
  address?: unknown;
  expected: unknown;
  deviceId: unknown;
  captchaToken?: unknown;
}

export interface CheckoutTotals {
  readonly subtotal: string;
  readonly shipping: string;
  readonly tax: string;
  readonly total: string;
  readonly pricesIncludeTax: boolean;
}

export interface PaymentInstructions {
  readonly method: 'MANUAL_TRANSFER';
  /** Jumlah yang ditransfer (mode kode unik `NONE` = total order). */
  readonly amount: string;
  /** Berita transfer. */
  readonly reference: string;
  readonly deadlineAt: string;
  readonly accounts: readonly TransferAccount[];
}

export interface CheckoutResult {
  readonly orderId: string;
  readonly orderNumber: string;
  readonly orderToken: string;
  readonly totals: CheckoutTotals;
  readonly paymentDeadlineAt: string;
  readonly instructions: PaymentInstructions;
}

/** Bentuk tersimpan di `idempotency_records` (tanpa token order, 09 §2.0). */
type StoredResult = Omit<CheckoutResult, 'orderToken'>;

interface ParsedInput {
  readonly cartToken: string;
  readonly idempotencyKey: string;
  readonly customer: { email: string; fullName: string; phone: string };
  readonly shippingMethodId: string;
  readonly address: CheckoutAddress | null;
  readonly expected: {
    lines: Map<string, bigint>;
    shippingAmount: bigint;
    total: bigint;
  };
  readonly deviceId: string;
  readonly captchaToken: string | null;
}

// ---------------------------------------------------------------------------
// Validasi input
// ---------------------------------------------------------------------------

class Errors {
  readonly fields: Record<string, string[]> = {};
  add(field: string, message: string): void {
    (this.fields[field] ??= []).push(message);
  }
  throwIfAny(cid: string): void {
    if (Object.keys(this.fields).length > 0) {
      throw new AppError('VALIDATION_FAILED', 'Input tidak lolos validasi', cid, {
        fieldErrors: this.fields,
      });
    }
  }
}

function text(
  errors: Errors,
  field: string,
  value: unknown,
  max: number,
  optional = false,
): string | null {
  if (optional && (value === undefined || value === null || value === '')) return null;
  if (typeof value !== 'string' || value.trim().length < 1 || value.trim().length > max) {
    errors.add(field, `Teks 1–${String(max)} karakter`);
    return null;
  }
  if (value.includes('\0')) {
    errors.add(field, 'Karakter tidak sah');
    return null;
  }
  return value.trim();
}

/** Telepon Indonesia → E.164 `+62…`; menerima `+62…`, `62…`, atau `0…`. */
export function normalizePhone(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const digits = raw.replace(/[\s.-]/g, '');
  let national: string | null = null;
  if (/^\+62\d{8,13}$/.test(digits)) national = digits.slice(3);
  else if (/^62\d{8,13}$/.test(digits)) national = digits.slice(2);
  else if (/^0\d{8,13}$/.test(digits)) national = digits.slice(1);
  return national === null ? null : `+62${national}`;
}

function money(errors: Errors, field: string, value: unknown): bigint {
  if (typeof value !== 'string' || !isMoneyAmount(value) || value.startsWith('-')) {
    errors.add(field, 'String desimal ≥ 0, mis. "125000"');
    return -1n;
  }
  return toScaledInteger(value);
}

function parseInput(call: CheckoutCall, input: CheckoutInput): ParsedInput {
  const errors = new Errors();
  if (!isCartTokenShape(input.cartToken)) errors.add('cartToken', 'Keranjang tidak ditemukan');
  if (typeof input.idempotencyKey !== 'string' || !isUuid(input.idempotencyKey)) {
    errors.add('idempotencyKey', 'UUID');
  }
  const c = (
    typeof input.customer === 'object' && input.customer !== null ? input.customer : {}
  ) as Record<string, unknown>;
  let email = '';
  if (
    typeof c['email'] !== 'string' ||
    c['email'].trim().length < 3 ||
    c['email'].trim().length > 254 ||
    !EMAIL_RE.test(normalizeEmail(c['email']))
  ) {
    errors.add('customer.email', 'Email tidak sah');
  } else {
    email = c['email'].trim();
  }
  const fullName = text(errors, 'customer.fullName', c['fullName'], 120) ?? '';
  const phone = normalizePhone(c['phone']);
  if (phone === null) errors.add('customer.phone', 'Nomor telepon Indonesia, mis. 0812…');
  if (typeof input.shippingMethodId !== 'string' || !isUuid(input.shippingMethodId)) {
    errors.add('shippingMethodId', 'UUID');
  }
  let address: CheckoutAddress | null = null;
  if (input.address !== undefined && input.address !== null) {
    if (typeof input.address !== 'object') {
      errors.add('address', 'Objek');
    } else {
      const a = input.address as Record<string, unknown>;
      const recipientPhone = normalizePhone(a['phone']);
      if (recipientPhone === null) errors.add('address.phone', 'Nomor telepon Indonesia');
      const postal = a['postalCode'];
      if (typeof postal !== 'string' || !POSTAL_RE.test(postal)) {
        errors.add('address.postalCode', '5 digit');
      }
      address = {
        recipientName: text(errors, 'address.recipientName', a['recipientName'], 120) ?? '',
        phone: recipientPhone ?? '',
        line1: text(errors, 'address.line1', a['line1'], 200) ?? '',
        line2: text(errors, 'address.line2', a['line2'], 200, true),
        district: text(errors, 'address.district', a['district'], 100) ?? '',
        city: text(errors, 'address.city', a['city'], 100) ?? '',
        province: text(errors, 'address.province', a['province'], 100) ?? '',
        postalCode: typeof postal === 'string' ? postal : '',
        note: text(errors, 'address.note', a['note'], 500, true),
      };
    }
  }
  const e = (
    typeof input.expected === 'object' && input.expected !== null ? input.expected : {}
  ) as Record<string, unknown>;
  const lines = new Map<string, bigint>();
  const rawLines = e['lines'];
  if (!Array.isArray(rawLines) || rawLines.length === 0 || rawLines.length > 50) {
    errors.add('expected.lines', '1–50 baris');
  } else {
    rawLines.forEach((l: unknown, i) => {
      const line = (typeof l === 'object' && l !== null ? l : {}) as Record<string, unknown>;
      const skuId = line['skuId'];
      if (typeof skuId !== 'string' || !isUuid(skuId)) {
        errors.add(`expected.lines.${String(i)}.skuId`, 'UUID');
        return;
      }
      const price = money(errors, `expected.lines.${String(i)}.unitPrice`, line['unitPrice']);
      if (lines.has(skuId.toLowerCase())) errors.add(`expected.lines.${String(i)}.skuId`, 'Ganda');
      lines.set(skuId.toLowerCase(), price);
    });
  }
  const shippingAmount = money(errors, 'expected.shippingAmount', e['shippingAmount']);
  const total = money(errors, 'expected.total', e['total']);
  if (typeof input.deviceId !== 'string' || !isUuid(input.deviceId)) {
    errors.add('deviceId', 'UUID');
  }
  let captchaToken: string | null = null;
  if (input.captchaToken !== undefined && input.captchaToken !== null) {
    if (typeof input.captchaToken !== 'string' || input.captchaToken.length > 4096) {
      errors.add('captchaToken', 'Teks maks. 4096');
    } else {
      captchaToken = input.captchaToken;
    }
  }
  errors.throwIfAny(call.correlationId);
  return {
    cartToken: input.cartToken as string,
    idempotencyKey: (input.idempotencyKey as string).toLowerCase(),
    customer: { email, fullName, phone: phone as string },
    shippingMethodId: (input.shippingMethodId as string).toLowerCase(),
    address,
    expected: { lines, shippingAmount, total },
    deviceId: (input.deviceId as string).toLowerCase(),
    captchaToken,
  };
}

// ---------------------------------------------------------------------------
// Idempotency: hash permintaan (K-S4-7)
// ---------------------------------------------------------------------------

/** Hash kanonis: tanpa `captchaToken` (sekali pakai), baris `expected` diurut per SKU. */
function checkoutRequestHash(storefrontId: string, parsed: ParsedInput): string {
  const { captchaToken: _captcha, ...rest } = parsed;
  return requestHash({
    storefrontId,
    payload: {
      ...rest,
      expected: {
        lines: [...rest.expected.lines.entries()]
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([k, v]) => [k, v.toString()]),
        shippingAmount: rest.expected.shippingAmount.toString(),
        total: rest.expected.total.toString(),
      },
    },
  });
}

/**
 * Replay tanpa captcha: token captcha sekali pakai, jadi klien yang mengulang setelah timeout
 * dengan token yang sama tetap mendapat hasil asal (api.md 10.4). Hanya hasil COMPLETED dengan
 * hash sama; selain itu jalur normal (klaim di transaksi) yang memutuskan.
 */
async function findCompletedReplay(
  call: CheckoutCall,
  parsed: ParsedInput,
  hash: string,
): Promise<CheckoutResult | null> {
  return withStorefrontContext(call.pool, call.site, call.correlationId, async (tx) => {
    const { rows } = await tx.query<{ response_body: StoredResult }>(
      `SELECT response_body FROM idempotency_records
        WHERE tenant_id = $1 AND operation = $2 AND idempotency_key = $3 AND request_hash = $4
          AND status = 'COMPLETED' AND expires_at > now()`,
      [call.site.tenantId, OPERATION, parsed.idempotencyKey, hash],
    );
    const stored = rows[0]?.response_body;
    return stored === undefined ? null : replayResult(tx, call, stored);
  });
}

/** Hasil asal + token diturunkan ulang + rekening transfer terkini (bukan salinan lama). */
async function replayResult(
  tx: PoolClient,
  call: CheckoutCall,
  stored: StoredResult,
): Promise<CheckoutResult> {
  return {
    ...stored,
    instructions: { ...stored.instructions, accounts: await listTransferAccounts(tx) },
    orderToken: orderAccessToken(call.secrets, {
      tenantId: call.site.tenantId,
      orderId: stored.orderId,
    }),
  };
}

// ---------------------------------------------------------------------------
// Captcha (sebelum transaksi)
// ---------------------------------------------------------------------------

/**
 * `ADAPTIVE` (`09` §6): wajib bila alamat klien sudah memakai ≥ 50% bucket checkout SEBELUM
 * permintaan ini, atau perangkat/IP tinggal satu order dari batas order belum lunas.
 *
 * Dimensi email TIDAK dipakai: captcha yang muncul hanya untuk email tertentu membuka probe
 * keberadaan order milik orang lain (DEF-R1A-65, DEF-R1A-76). Pemicu ini lunak: `deviceId`
 * berasal dari klien, hitungan dibaca di luar transaksi tulis, dan bucket in-memory per
 * proses. Batas keras order belum lunas tetap ditegakkan di dalam transaksi (§4.2 butir 7).
 */
async function adaptiveRequired(
  tx: PoolClient,
  call: CheckoutCall,
  parsed: ParsedInput,
  params: CheckoutParameters,
): Promise<boolean> {
  if ((call.checkoutBucketUsage ?? 0) >= ADAPTIVE_BUCKET_SHARE) return true;
  const { tenantId, storefrontId } = call.site;
  const hash = (dimension: IdentityDimension, value: string) =>
    identityHash(call.secrets, { tenantId, storefrontId, dimension, value });
  const dims = [
    {
      column: 'checkout_device_hash',
      value: hash('DEVICE', parsed.deviceId),
      limit: params.maxUnpaidOrders,
    },
    {
      column: 'checkout_ip_hash',
      value: hash('IP', call.clientIp),
      limit: params.maxUnpaidOrdersPerIp,
    },
  ];
  for (const d of dims) {
    if (d.limit === 0) continue; // 0 = tanpa batas
    const { rows } = await tx.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM orders
        WHERE storefront_id = $1 AND status = 'PLACED' AND ${d.column} = $2`,
      [storefrontId, d.value],
    );
    if ((rows[0]?.n ?? 0) >= d.limit - 1) return true;
  }
  return false;
}

/**
 * Kunci idempotency siteverify = UUID dari SHA-256(kunci checkout ‖ token). Kunci checkout
 * dipakai ulang lintas percobaan (mis. setelah `PRICE_CHANGED`) dengan token baru; kunci
 * siteverify yang sama untuk token berbeda bisa membuat penyedia mengembalikan hasil lama
 * (kegagalan terkunci, atau token baru tidak pernah diperiksa). Ulang dengan token sama →
 * kunci sama (aman).
 */
export function captchaIdempotencyKey(checkoutKey: string, token: string): string {
  const h = createHash('sha256').update(`${checkoutKey}\n${token}`, 'utf8').digest('hex');
  // Format UUID v4-varian (bit versi/varian disetel) dari 128 bit pertama hash.
  const v = `4${h.slice(13, 16)}`;
  const variant = ((parseInt(h.slice(16, 17), 16) & 0x3) | 0x8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${v}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** Action widget storefront (`turnstile.tsx`). */
export const CAPTCHA_ACTION = 'checkout';

async function verifyCaptcha(call: CheckoutCall, parsed: ParsedInput): Promise<void> {
  const verifier = call.captcha;
  if (verifier === undefined) return; // mode efektif OFF
  // Satu transaksi baca untuk parameter + pemicu ADAPTIVE.
  const required = await withStorefrontContext(
    call.pool,
    call.site,
    call.correlationId,
    async (tx) => {
      const params = await readCheckoutParameters(tx, call.site.storefrontId);
      const mode = effectiveCaptchaMode(params.captcha, verifier);
      if (mode === 'OFF') return false;
      if (mode === 'ALWAYS') return true;
      return adaptiveRequired(tx, call, parsed, params);
    },
  );
  if (!required) return;
  const fail = (): never => {
    throw new AppError('VALIDATION_FAILED', 'Verifikasi captcha gagal', call.correlationId, {
      fieldErrors: { captchaToken: ['Verifikasi captcha gagal; ulangi'] },
    });
  };
  if (parsed.captchaToken === null) fail();
  const token = parsed.captchaToken as string;
  let verdict: CaptchaVerdict;
  try {
    verdict = await verifier.verify(
      token,
      call.clientIp,
      captchaIdempotencyKey(parsed.idempotencyKey, token),
    );
  } catch (error) {
    // Pesan galat tidak memuat secret; nama saja tidak membedakan secret salah vs gangguan.
    process.stderr.write(
      `[${call.correlationId}] captcha: ${error instanceof Error ? error.message : 'Error'}\n`,
    );
    throw new AppError(
      'PROVIDER_UNAVAILABLE',
      'Verifikasi sedang tidak tersedia; coba lagi',
      call.correlationId,
    );
  }
  if (!verdict.ok) fail();
  // Kunci uji Cloudflare tidak mengembalikan hostname/action asli: dilewati hanya dalam mode
  // uji (kunci uji ditolak saat start di production).
  if (verifier.testMode === true) return;
  // Token dari widget di host lain (mis. situs penyerang dengan site key yang sama) atau dari
  // widget dengan action lain ditolak.
  const expected = normalizeHost(call.requestHost);
  if (expected === null || normalizeHost(verdict.hostname) !== expected) fail();
  if (verdict.action !== CAPTCHA_ACTION) fail();
}

// ---------------------------------------------------------------------------
// Bagian transaksi
// ---------------------------------------------------------------------------

function jakartaDate(at: Date): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Jakarta',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(at);
}

async function enforceUnpaidLimits(
  tx: PoolClient,
  call: CheckoutCall,
  params: CheckoutParameters,
  hashes: Record<IdentityDimension, Buffer>,
): Promise<void> {
  const sf = call.site.storefrontId;
  const dims: { dim: IdentityDimension; column: string; limit: number }[] = [
    { dim: 'EMAIL', column: 'checkout_email_hash', limit: params.maxUnpaidOrders },
    { dim: 'DEVICE', column: 'checkout_device_hash', limit: params.maxUnpaidOrders },
    { dim: 'IP', column: 'checkout_ip_hash', limit: params.maxUnpaidOrdersPerIp },
  ];
  // Urutan kunci tetap (email → perangkat → IP) supaya dua checkout tidak saling deadlock.
  for (const d of dims) {
    if (d.limit === 0) continue; // 0 = tanpa batas: tanpa kunci (hanya IP)
    await tx.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [
      `${sf}:${d.dim}:${hashes[d.dim].toString('hex')}`,
    ]);
  }
  for (const d of dims) {
    if (d.limit === 0) continue; // 0 = tanpa batas (hanya IP)
    // Invarian: order PLACED ⇒ payment belum PAID (S5 memindahkan order ke CONFIRMED saat
    // PAID), jadi modul order tidak membaca `payments` (ADR-001).
    const { rows } = await tx.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM orders
        WHERE storefront_id = $1 AND status = 'PLACED' AND ${d.column} = $2`,
      [sf, hashes[d.dim]],
    );
    if ((rows[0]?.n ?? 0) >= d.limit) {
      // Dimensi tidak disebut ke caller publik: keberadaan order untuk sebuah email tidak
      // boleh terungkap (09 §4.2 butir 7).
      process.stderr.write(`[${call.correlationId}] order.checkout: batas ${d.dim}\n`);
      throw new AppError(
        'UNPAID_ORDER_LIMIT_REACHED',
        'Masih ada pesanan yang belum dibayar. Selesaikan pembayaran terlebih dahulu.',
        call.correlationId,
      );
    }
  }
}

interface PricedLine {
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
  readonly priceSource: 'CHANNEL' | 'DEFAULT' | 'SKU_BASE';
  readonly priceListId: string | null;
  readonly priceListItemId: string | null;
  readonly gross: bigint;
  readonly taxCategory: 'STANDARD' | 'EXEMPT';
}

async function placeInTx(
  tx: PoolClient,
  call: CheckoutCall,
  parsed: ParsedInput,
): Promise<CheckoutResult> {
  const cid = call.correlationId;
  const { tenantId, companyId, storefrontId, channelId } = call.site;
  const now = call.at ?? new Date();
  const fail = (code: ErrorCode, message: string, details?: Record<string, unknown>) =>
    new AppError(code, message, cid, details);

  // 1. Idempotency (api.md 10.4, K-S4-7).
  const claim = {
    tenantId,
    companyId,
    operation: OPERATION,
    idempotencyKey: parsed.idempotencyKey,
    requestHash: checkoutRequestHash(storefrontId, parsed),
  };
  const outcome = await claimIdempotencyKey(tx, claim, cid);
  if (outcome.kind === 'REPLAY') {
    return replayResult(tx, call, outcome.record.responseBody as StoredResult);
  }
  // Tunggu lock singkat: banyak pembeli dapat berbagi satu IP (CGNAT) dan satu kunci advisory.
  await tx.query(`SET LOCAL lock_timeout = '3s'`);

  // 2. Checkout guest aktif.
  const params = await readCheckoutParameters(tx, storefrontId);
  if (!params.guestEnabled) throw fail('FORBIDDEN', 'Checkout tamu tidak tersedia di toko ini');

  // 3. Gerbang kebijakan posting (3.1.15.11, DEC-R1A-07).
  let policyVersionId: string;
  try {
    policyVersionId = (await assertPolicyApproved(tx, { tenantId, companyId, correlationId: cid }))
      .id;
  } catch (error) {
    if (error instanceof AppError && error.code === 'POLICY_APPROVAL_REQUIRED') {
      process.stderr.write(`[${cid}] order.checkout: ${JSON.stringify(error.details ?? {})}\n`);
      throw fail('POLICY_APPROVAL_REQUIRED', 'Toko belum siap menerima pesanan', {
        reason: 'STORE_NOT_READY',
      });
    }
    throw error;
  }

  // 4. Cart.
  const cart = await findActiveCart(tx, { storefrontId, token: parsed.cartToken, lock: true });
  if (cart === null || cart.lines.length === 0) {
    throw fail('VALIDATION_FAILED', 'Keranjang kosong atau tidak ditemukan', {
      fieldErrors: { cartToken: ['Keranjang kosong atau tidak ditemukan'] },
    });
  }

  // 5. Qty per SKU.
  if (params.maxQtyPerSku > 0) {
    const over = cart.lines.find((l) => l.qty > params.maxQtyPerSku);
    if (over !== undefined) {
      throw fail('QTY_LIMIT_EXCEEDED', 'Jumlah per produk melebihi batas', {
        skuId: over.skuId,
        maxQty: params.maxQtyPerSku,
      });
    }
  }

  // 8. Repricing (3.1.3.5).
  const skus = await describeCartSkus(tx, {
    channelId,
    at: now,
    skuIds: cart.lines.map((l) => l.skuId),
  });
  const skuById = new Map(skus.map((s) => [s.id, s]));
  const prices = await resolvePricesInTx(tx, {
    skuIds: cart.lines.map((l) => l.skuId),
    channelId,
    at: now,
  });
  const priceById = new Map(prices.map((p) => [p.skuId, p]));
  const unsellable = cart.lines
    .filter((l) => {
      const s = skuById.get(l.skuId);
      const p = priceById.get(l.skuId);
      return s === undefined || !s.sellable || p === undefined || !p.sellable;
    })
    .map((l) => l.skuId);
  if (unsellable.length > 0) {
    throw fail('VALIDATION_FAILED', 'Ada produk yang tidak lagi dapat dibeli', {
      fieldErrors: { cartToken: ['Hapus produk yang tidak tersedia dari keranjang'] },
      unsellableSkuIds: unsellable,
    });
  }
  const method = await getCheckoutShippingMethod(tx, {
    storefrontId,
    shippingMethodId: parsed.shippingMethodId,
  });
  if (method === null) {
    throw fail('VALIDATION_FAILED', 'Metode pengiriman tidak tersedia', {
      fieldErrors: { shippingMethodId: ['Metode pengiriman tidak tersedia'] },
    });
  }
  if (method.requiresAddress && parsed.address === null) {
    throw fail('VALIDATION_FAILED', 'Alamat pengiriman wajib diisi', {
      fieldErrors: { address: ['Wajib untuk metode kirim ini'] },
    });
  }
  const lines: PricedLine[] = cart.lines.map((l, i) => {
    const s = skuById.get(l.skuId) as (typeof skus)[number];
    const p = priceById.get(l.skuId) as Extract<(typeof prices)[number], { sellable: true }>;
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
  const taxPointDate = jakartaDate(now);
  let tax;
  try {
    tax = await createTaxCalculator({
      modules: { resolveActiveModules: (i) => resolveActiveTaxModulesInTx(tx, i) },
      engine: createVatRuleEngine(),
    }).calculate({
      companyId,
      taxPointDate,
      pricesIncludeTax: params.pricesIncludeTax,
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
      process.stderr.write(`[${cid}] order.checkout: ${error.message}\n`);
      throw fail('INTERNAL_ERROR', 'Terjadi kesalahan');
    }
    throw error;
  }
  const taxByLine = new Map(tax.lines.map((t) => [t.lineId, t]));
  const subtotal = lines.reduce((acc, l) => acc + l.gross, 0n);
  const shipping = toScaledInteger(method.fee);
  const taxTotal = toScaledInteger(tax.totalTax);
  const total = subtotal + shipping + (params.pricesIncludeTax ? 0n : taxTotal);
  const totals: CheckoutTotals = {
    subtotal: fromScaledInteger(subtotal),
    shipping: fromScaledInteger(shipping),
    tax: fromScaledInteger(taxTotal),
    total: fromScaledInteger(total),
    pricesIncludeTax: params.pricesIncludeTax,
  };
  const linesMatch =
    parsed.expected.lines.size === lines.length &&
    lines.every((l) => parsed.expected.lines.get(l.skuId) === toScaledInteger(l.unitPrice));
  if (
    !linesMatch ||
    parsed.expected.shippingAmount !== shipping ||
    parsed.expected.total !== total
  ) {
    throw fail('PRICE_CHANGED', 'Harga berubah. Periksa kembali pesanan Anda.', {
      lines: lines.map((l) => ({ skuId: l.skuId, unitPrice: l.unitPrice, qty: l.qty })),
      ...totals,
    });
  }
  if (total <= 0n) {
    throw fail('VALIDATION_FAILED', 'Total pesanan harus lebih dari nol', {
      fieldErrors: { cartToken: ['Total pesanan harus lebih dari nol'] },
    });
  }

  // 7. Batas order belum lunas (advisory lock + hitung). Dijalankan SETELAH repricing:
  // permintaan dengan `expected` salah berhenti di PRICE_CHANGED tanpa menyentuh batas, jadi
  // probe email murah tidak membedakan email yang punya order belum lunas (DEF-R1A-65).
  const hash = (dimension: IdentityDimension, value: string) =>
    identityHash(call.secrets, { tenantId, storefrontId, dimension, value });
  const hashes: Record<IdentityDimension, Buffer> = {
    EMAIL: hash('EMAIL', normalizeEmail(parsed.customer.email)),
    DEVICE: hash('DEVICE', parsed.deviceId),
    IP: hash('IP', call.clientIp),
  };
  await enforceUnpaidLimits(tx, call, params, hashes);

  // 9. Rekening transfer (09 §4.3).
  const accounts = await listTransferAccounts(tx);
  if (accounts.length === 0) {
    throw fail('INTEGRATION_NOT_CONFIGURED', 'Toko belum siap menerima pembayaran transfer');
  }

  // 10. Customer guest (tidak menimpa record yang ada, 09 §2.1).
  const customerId = await getOrCreateGuestCustomer(tx, parsed.customer);

  // 11. Alokasi gudang + reservasi (hanya line ber-stok).
  const placedAt = now;
  const deadline = new Date(placedAt.getTime() + params.paymentDeadlineHours * 3_600_000);
  const tracked = lines.filter((l) => l.trackInventory);
  let warehouseId: string | null = null;
  if (tracked.length > 0) {
    warehouseId = await getDefaultSellableWarehouseId(tx);
    if (warehouseId === null) {
      throw fail('INTEGRATION_NOT_CONFIGURED', 'Toko belum siap menerima pesanan');
    }
    try {
      await reserve(
        tx,
        { tenantId, companyId, userId: null, correlationId: cid },
        {
          sourceType: 'ORDER_LINE',
          expiresAt: deadline.toISOString(),
          lines: tracked.map((l) => ({
            sourceId: l.id,
            skuId: l.skuId,
            warehouseId: warehouseId as string,
            qty: String(l.qty),
          })),
        },
      );
    } catch (error) {
      if (error instanceof AppError && error.code === 'INSUFFICIENT_STOCK') {
        const skuId = (error.details as { skuId?: string } | undefined)?.skuId;
        throw fail('INSUFFICIENT_STOCK', 'Stok tidak mencukupi', { skuId });
      }
      if (error instanceof AppError) {
        // Pesan reservasi dapat memuat id gudang/SKU internal (09 §4.5): catat, jangan teruskan.
        process.stderr.write(`[${cid}] order.checkout reserve: ${error.code}\n`);
        throw fail('VALIDATION_FAILED', 'Produk sedang tidak dapat dipesan; muat ulang keranjang', {
          fieldErrors: { cartToken: ['Produk sedang tidak dapat dipesan'] },
        });
      }
      throw error;
    }
  }

  // 12. Estimasi cost.
  const costs = await getEstimatedUnitCosts(
    tx,
    tracked.map((l) => ({ warehouseId: warehouseId as string, skuId: l.skuId })),
  );

  // 13. Nomor order + insert.
  const year = taxPointDate.slice(0, 4);
  const prefix = `SO-${year}-`;
  await ensureDocumentSequence(tx, {
    tenantId,
    companyId,
    docType: 'SO',
    periodKey: year,
    prefix,
    createdBy: SYSTEM_ACTOR_ID,
  });
  const [numbered] = await allocateDocumentNumbers(tx, {
    tenantId,
    companyId,
    docType: 'SO',
    periodKey: year,
    prefix,
  });
  const orderNumber = (numbered as { formatted: string }).formatted;
  const orderId = uuidv7();
  const orderToken = orderAccessToken(call.secrets, { tenantId, orderId });
  const snapshot = {
    customer: parsed.customer,
    address: parsed.address,
    shippingMethod: snapshotMethod(method),
    paymentMethod: 'MANUAL_TRANSFER',
    uniqueCodeMode: 'NONE',
    paymentDeadlineAt: deadline.toISOString(),
    policy: { postingPolicyVersionId: policyVersionId },
    pricing: {
      channelId,
      pricedAt: now.toISOString(),
      priceListIds: [...new Set(lines.map((l) => l.priceListId).filter((x) => x !== null))].sort(),
    },
    tax: {
      pricesIncludeTax: params.pricesIncludeTax,
      isZeroTax: tax.isZeroTax,
      taxPointDate,
      modules: [...new Set(tax.lines.flatMap((t) => t.appliedModules))].sort(),
    },
    storefrontId,
  };
  await tx.query(
    `INSERT INTO orders (id, tenant_id, company_id, storefront_id, channel_id, order_number,
        customer_account_id, shipping_method_id, status, placed_at, payment_deadline_at, currency,
        subtotal_amount, discount_amount, tax_amount, prices_include_tax, shipping_amount,
        unique_code_amount, total_amount, checkout_email_hash, checkout_device_hash,
        checkout_ip_hash, access_token_hash, snapshot, created_actor_type, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'PLACED', $9, $10, 'IDR', $11, 0, $12, $13, $14, 0,
        $15, $16, $17, $18, $19, $20, 'CUSTOMER', NULL)`,
    [
      orderId,
      tenantId,
      companyId,
      storefrontId,
      channelId,
      orderNumber,
      customerId,
      method.id,
      placedAt,
      deadline,
      totals.subtotal,
      totals.tax,
      params.pricesIncludeTax,
      totals.shipping,
      totals.total,
      hashes.EMAIL,
      hashes.DEVICE,
      hashes.IP,
      hashOrderToken(orderToken),
      JSON.stringify(snapshot),
    ],
  );
  for (const l of lines) {
    const t = taxByLine.get(l.id);
    await tx.query(
      `INSERT INTO order_lines (id, tenant_id, company_id, order_id, line_no, sku_id, product_id,
          sku_code, product_name, sku_name, track_inventory, qty, unit_price, price_source,
          price_list_id, price_list_item_id, line_gross_amount, discount_amount, tax_amount,
          line_net_amount, estimated_unit_cost, warehouse_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, 0, $18,
          $19, $20, $21)`,
      [
        l.id,
        tenantId,
        companyId,
        orderId,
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
        l.trackInventory ? (costs.get(`${warehouseId as string}|${l.skuId}`) ?? null) : null,
        l.trackInventory ? warehouseId : null,
      ],
    );
  }
  await tx.query(
    `INSERT INTO order_status_history (id, tenant_id, company_id, order_id, from_status,
        to_status, actor_type, actor_id, occurred_at)
     VALUES ($1, $2, $3, $4, NULL, 'PLACED', 'CUSTOMER', NULL, $5)`,
    [uuidv7(), tenantId, companyId, orderId, placedAt],
  );
  await createPendingManualTransfer(tx, {
    orderId,
    amountDue: ceilRupiah(totals.total),
    deadlineAt: deadline,
  });
  await convertCart(tx, cart.id);

  // 14. Event + hasil idempotency (tanpa token).
  await appendEvent(tx, {
    eventId: uuidv7(),
    eventName: 'order.placed',
    occurredAt: placedAt,
    tenantId,
    companyId,
    aggregateType: 'order',
    aggregateId: orderId,
    correlationId: cid,
    idempotencyKey: parsed.idempotencyKey,
    actor: { type: 'SYSTEM', id: null },
    payload: {
      orderId,
      orderNumber,
      storefrontId,
      totalAmount: totals.total,
      paymentDeadlineAt: deadline.toISOString(),
    },
  });
  const stored: StoredResult = {
    orderId,
    orderNumber,
    totals,
    paymentDeadlineAt: deadline.toISOString(),
    instructions: {
      method: 'MANUAL_TRANSFER',
      amount: ceilRupiah(totals.total),
      reference: orderNumber,
      deadlineAt: deadline.toISOString(),
      accounts,
    },
  };
  await recordIdempotentResult(tx, claim, 200, stored);
  return { ...stored, orderToken };
}

function snapshotMethod(m: CheckoutShippingMethod): Record<string, unknown> {
  return {
    id: m.id,
    code: m.code,
    name: m.name,
    methodType: m.methodType,
    fee: m.fee,
    pickupNote: m.pickupNote,
  };
}

/** `storefront.order.checkout` — kontrak R1a `09` §4. */
export async function placeGuestOrder(
  call: CheckoutCall,
  input: CheckoutInput,
): Promise<CheckoutResult> {
  const parsed = parseInput(call, input);
  const replay = await findCompletedReplay(
    call,
    parsed,
    checkoutRequestHash(call.site.storefrontId, parsed),
  );
  if (replay !== null) return replay;
  await verifyCaptcha(call, parsed);
  try {
    return await withStorefrontWriteContext(call.pool, call.site, call.correlationId, (tx) =>
      placeInTx(tx, call, parsed),
    );
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    if (code === '55P03' || code === '57014' || code === '40P01') {
      throw new AppError('CONFLICT', 'Toko sedang ramai; coba lagi', call.correlationId);
    }
    throw error;
  }
}
