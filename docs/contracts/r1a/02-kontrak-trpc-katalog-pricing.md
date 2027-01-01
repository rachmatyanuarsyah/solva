# Kontrak tRPC, Event, Permission — Slice 1: Katalog & UOM + Pricing

> Bagian dari [R1a Technical Contract Pack](README.md) · Kontrak R1a-01 · Status: DRAFT
> Mengikuti kontrak R0: jenis procedure, 7 langkah konteks, `AppErrorShape`, idempotency ([`../r0/03-kontrak-trpc.md`](../r0/03-kontrak-trpc.md)), envelope event ([`../r0/04-kontrak-event.md`](../r0/04-kontrak-event.md)).

## 1. Permission

Tidak ada permission baru. Slice 1 memakai permission yang **sudah ada** di katalog R0 (`packages/domain/src/rbac/catalog.generated.ts`):

| Permission | Dipakai untuk |
|---|---|
| `catalog.read` | Membaca produk, SKU, UOM, kategori, brand |
| `catalog.manage` | Membuat/mengubah/mengarsipkan produk, SKU, UOM, kategori, brand, barcode, konversi |
| `catalog.media.manage` | Unggah dan urutkan media produk |
| `pricing.read` | Membaca price list dan item |
| `pricing.manage` | Membuat/mengubah price list DRAFT, mengatur item, mengaktifkan, mengarsipkan |

`pricing.approve` tidak dipakai di R1a (approval perubahan harga = R2, FR-046). Kolom cost **tidak** dikembalikan procedure slice ini.

## 2. Procedure (semua `companyProcedure` + `permission(...)`)

Tenant dan company diambil dari konteks server (3.1.2.2); input tidak memuat `tenantId`/`companyId`. Mutation membawa `idempotencyKey` (ADR-0030), kecuali disebut lain.

### 2.1 Katalog

| Procedure | Permission | Input utama | Output | Catatan |
|---|---|---|---|---|
| `catalog.uom.list` | `catalog.read` | `{ status? }` | `Uom[]` | |
| `catalog.uom.create` | `catalog.manage` | `{ code, name, idempotencyKey }` | `Uom` | `code` `^[A-Z0-9_]{1,16}$` |
| `catalog.category.list` / `.create` / `.update` / `.delete` | read / manage | `{ name, slug?, parentId?, sortOrder? }` | `Category` | Slug dibuat dari nama bila kosong; `parentId` yang membuat siklus ditolak `VALIDATION_FAILED` (INV-C5); delete = `deleted_at`, ditolak `CONFLICT` bila masih kategori utama produk aktif |
| `catalog.brand.list` / `.create` / `.update` / `.delete` | read / manage | `{ name, slug? }` | `Brand` | |
| `catalog.product.list` | `catalog.read` | `{ status?, categoryId?, search?, cursor?, limit? }` | `{ items, nextCursor }` | Paginasi cursor |
| `catalog.product.get` | `catalog.read` | `{ productId }` | `ProductDetail` (varian, SKU, media, kategori) | |
| `catalog.product.create` | `catalog.manage` | `{ name, slug?, description?, primaryCategoryId?, brandId?, attributes?, seoTitle?, seoDescription?, idempotencyKey }` | `Product` (`DRAFT`) | Event `product.created` |
| `catalog.product.update` | `catalog.manage` | `{ productId, expectedUpdatedAt, …field }` | `Product` | `CONFLICT` bila `expectedUpdatedAt` beda. Ubah slug produk `ACTIVE` ditolak sampai S2 (INV-C3); sejak S2a diizinkan dan menerbitkan `product.slug_changed` (`08` §2.2). Event `product.updated` |
| `catalog.product.activate` | `catalog.manage` | `{ productId, idempotencyKey }` | `Product` | Syarat INV-C4; `INVALID_STATE_TRANSITION` bila bukan `DRAFT` |
| `catalog.product.archive` | `catalog.manage` | `{ productId, idempotencyKey }` | `Product` | `ACTIVE → ARCHIVED`; perlakuan URL di S2 (15.1) |
| `catalog.variant.upsert` | `catalog.manage` | `{ productId, variantId?, name, optionValues, sortOrder? }` | `Variant` | |
| `catalog.sku.create` | `catalog.manage` | `{ productId, variantId?, skuCode, name, baseUomId, trackInventory?, basePrice?, taxCategory?, weightGrams?, lengthMm?, widthMm?, heightMm?, barcodes?, idempotencyKey }` | `Sku` | `CONFLICT` bila `skuCode`/barcode bentrok |
| `catalog.sku.update` | `catalog.manage` | `{ skuId, expectedUpdatedAt, …field }` | `Sku` | `skuCode` tidak dapat diubah. `trackInventory`/`baseUomId` tunduk INV-C1/C2; `trackInventory` selama SKU ada di order yang belum selesai → `CONFLICT` `SKU_IN_OPEN_ORDER` (DEC-R1A-45) |
| `catalog.sku.uomConversions` | `catalog.read` | `{ skuId }` | `{ uomId, conversionToBase }[]` | Default form PO (`13` §3.2); `NOT_FOUND` bila SKU tidak ada |
| `catalog.sku.setUomConversion` | `catalog.manage` | `{ skuId, uomId, conversionToBase }` | `SkuUomConversion` | `VALIDATION_FAILED` bila ≤ 0 atau = base UOM |
| `catalog.media.attach` / `.reorder` / `.remove` | `catalog.media.manage` | `{ productId, skuId?, mediaAssetId, altText }` | `ProductMedia` | `mediaAssetId` dari `POST /uploads/media` (kontrak `20` §2); `altText` default `{nama produk} {varian}` (15.3) |

Semua nilai uang dan quantity pada input/output adalah **string desimal** (ADR-011), bukan `number`.

### 2.2 Pricing

| Procedure | Permission | Input utama | Output | Catatan |
|---|---|---|---|---|
| `pricing.priceList.list` / `.get` | `pricing.read` | `{ status?, channelId? }` / `{ priceListId }` | `PriceList[]` / `PriceListDetail` | |
| `pricing.priceList.create` | `pricing.manage` | `{ name, channelId?, roundingRule?, idempotencyKey }` | `PriceList` (`DRAFT`) | `currency` selalu base currency company |
| `pricing.priceList.setItems` | `pricing.manage` | `{ priceListId, items: [{ skuId, price, effectiveFrom, effectiveUntil? }], idempotencyKey }` | `{ upserted, closed, resumed }` | List `DRAFT`: item dengan `(skuId, effectiveFrom)` sama diganti di tempat, selain itu disisipkan. List `ACTIVE` (INV-P2): `effectiveFrom` wajib ≥ waktu server (harga mundur ditolak `VALIDATION_FAILED`); item yang berlaku pada saat itu ditutup, item baru disisipkan; mulai di waktu yang sama dengan item yang ada → `CONFLICT`. Harga berbatas waktu (`effectiveUntil` diisi) pada list `ACTIVE` (DEC-R1A-01): setelah item lama ditutup dan item baru disisipkan, sistem menyisipkan **item lanjutan** dengan harga item lama mulai `effectiveUntil` sampai batas asli item lama (tanpa batas bila item lama tanpa batas); item lanjutan tidak dibuat bila item lama berakhir pada atau sebelum `effectiveUntil`, atau bila tidak ada item yang berlaku pada `effectiveFrom`. `resumed` = jumlah item lanjutan (selalu 0 di list `DRAFT`). Akibat aturan "mulai di waktu yang sama → `CONFLICT`" dan larangan tumpang tindih, yang berlaku untuk item lanjutan seperti item lain: (1) dua harga berbatas waktu yang bersambung langsung (mis. [10:00, 12:00) lalu [12:00, 14:00)) hanya diterima bila yang **lebih akhir dibuat lebih dulu** — sebaliknya `CONFLICT` karena item lanjutan sudah mulai pada 12:00; (2) setelah harga berbatas waktu dijadwalkan, harga reguler baru tanpa batas hanya dapat mulai pada atau setelah akhir harga berbatas waktu itu. Pelonggaran (mengganti item yang belum mulai berlaku) memerlukan keputusan pemilik karena menyentuh INV-P2. List `ARCHIVED` → `INVALID_STATE_TRANSITION`. Tumpang tindih → `CONFLICT` |
| `pricing.priceList.activate` | `pricing.manage` | `{ priceListId, idempotencyKey }` | `PriceList` | INV-P1: list ACTIVE lama di slot yang sama → `ARCHIVED` dalam transaksi yang sama. Event `price_list.activated` |
| `pricing.priceList.archive` | `pricing.manage` | `{ priceListId, idempotencyKey }` | `PriceList` | `DRAFT`/`ACTIVE` → `ARCHIVED` |
| `pricing.resolve` | `pricing.read` | `{ skuIds[], channelId?, at? }` | `[{ skuId, price, source: 'CHANNEL'\|'DEFAULT'\|'SKU_BASE', priceListId?, priceListItemId? } \| { skuId, sellable: false, reason }]` | Untuk admin dan uji. Storefront/checkout memanggil application service yang sama, bukan procedure ini |

## 3. Algoritme resolusi harga (FR-041)

Fungsi murni di application service Pricing, dipanggil oleh checkout (S4) dan storefront (S2):

```text
resolvePrice(skuId, channelId, at, qty = 1):
  sku := SKU company aktif; bila tidak ada / INACTIVE / deleted → NOT_SELLABLE('SKU_INACTIVE')
  bila produk SKU bukan ACTIVE (DRAFT/ARCHIVED/deleted) → NOT_SELLABLE('PRODUCT_INACTIVE')
  untuk list di [price list ACTIVE channelId (bila ada), price list ACTIVE default]:
     item := item list untuk skuId dengan effective_from ≤ at < coalesce(effective_until, ∞)
             dan min_qty terbesar ≤ qty          -- R1a: min_qty selalu 1
     bila item ada → return { price: item.price, source, priceListId, priceListItemId }
  bila sku.base_price tidak NULL → return { price: sku.base_price, source: 'SKU_BASE' }
  return NOT_SELLABLE('NO_PRICE')
```

- `at` default waktu server; checkout **wajib** memakai satu `at` untuk seluruh order supaya semua line konsisten.
- Price list dicari dari **company milik SKU**, bukan dari konteks; hasil sama di konteks company maupun tenant.
- Semua waktu dari klien (`at`, `effectiveFrom`, `effectiveUntil`, `expectedUpdatedAt`) WAJIB ISO 8601 dengan zona waktu (`Z` atau `±hh:mm`); tanpa zona → `VALIDATION_FAILED`.
- Harga dikembalikan apa adanya sesuai mode `tax.prices_include_tax` (3.1.7.3); pembulatan `rounding_rule` hanya dipakai kalkulator (R1b), bukan saat resolusi.
- Customer-specific dan customer group (R2) disisipkan di depan daftar list kelak tanpa mengubah kontrak keluaran.
- Snapshot ke order line (FR-042) adalah tanggung jawab slice S4: ia menyimpan `price`, `source`, `priceListId`, `priceListItemId`.

## 4. Event

Envelope 7.7.1, ditulis ke outbox dalam transaksi yang sama dengan perubahan (ADR-001, kontrak R0 `04`).

| Event | Kapan | Payload minimum | Consumer (kelak) |
|---|---|---|---|
| `product.created` | `catalog.product.create` | `productId`, `slug`, `status` | — |
| `product.updated` | Field produk/SKU/media/harga dasar berubah | `productId`, `changedFields[]` | Invalidasi cache HTML (S2) |
| `product.slug_changed` | Slug berubah (setelah S2) | `productId`, `oldSlug`, `newSlug` | Redirect otomatis + cache (S2) |
| `price_list.activated` | `pricing.priceList.activate`, atau item list ACTIVE berubah | `priceListId`, `channelId`, `archivedPriceListId?` | Invalidasi cache HTML (S2) |

## 5. Error

Urutan pemeriksaan mengikuti kontrak R0 `03` §2.1: konteks dan permission lebih dulu, baru validasi input. Pemanggil tanpa hak menerima `FORBIDDEN`, tidak pernah aturan field.

Hanya kode yang sudah terdaftar (10.3 + ADR-0033): `NOT_FOUND`, `CONFLICT` (unique/versi/rentang bentrok), `VALIDATION_FAILED`, `INVALID_STATE_TRANSITION`, `FORBIDDEN`, `IDEMPOTENCY_CONFLICT`. Pelanggaran constraint database dipetakan: `23505` → `CONFLICT`, `23P01` → `CONFLICT`, `23514` → `VALIDATION_FAILED`, `23503` pada INSERT/UPDATE (referensi tidak ada atau milik company lain) → `NOT_FOUND` tanpa mengungkap keberadaan data company lain, `23503` pada DELETE (baris masih dirujuk) → `CONFLICT`.

## 6. Acceptance test aplikasi (R1a-03)

| ID | Yang dibuktikan |
|---|---|
| AT-PRC-04 | Resolusi: harga channel menang atas default; default menang atas `base_price`; tanpa ketiganya → tidak dapat dijual |
| AT-PRC-05 | Resolusi memakai `at`: item yang belum/tidak lagi efektif diabaikan; batas `effective_until` eksklusif |
| AT-PRC-06 | Aktivasi list baru di slot yang sama mengarsipkan list lama dalam satu transaksi; tidak pernah ada dua ACTIVE |
| AT-PRC-07 | Ubah harga pada list ACTIVE menutup item lama dan menyisipkan item baru; riwayat tetap utuh |
| AT-CAT-07 | SKU `INACTIVE`/terhapus tidak dapat dijual walau ada harga |
| AT-CAT-08 | Aktivasi produk tanpa SKU `ACTIVE` ditolak `INVALID_STATE_TRANSITION` |
| AT-CAT-09 | Semua procedure: user company A tidak dapat membaca/mengubah katalog company B (`FORBIDDEN`/`NOT_FOUND`), termasuk dengan id yang diketahui |
| AT-CAT-10 | Mutation dengan `idempotencyKey` sama tidak menggandakan produk/SKU/item; payload beda → `IDEMPOTENCY_CONFLICT` |
| AT-CAT-11 | Mutation menulis tepat satu event outbox per perubahan, dalam transaksi yang sama |

## 7. Keputusan terbuka slice 1

| ID | Pertanyaan | Default sementara | Dampak |
|---|---|---|---|
| DEC-R1A-01 | Harga berbatas waktu (promo) pada price list ACTIVE: setelah batasnya, apakah harga reguler sebelumnya otomatis berlaku lagi? | **Diputuskan 2026-12-18 (opsi A, #80):** ya — sistem menyisipkan item lanjutan dengan harga lama (§2.2 `setItems`); changelog A.10 | — |
| DEC-R1A-02 | Mengarsipkan price list ACTIVE mengubah harga di storefront tetapi tidak ada event dalam katalog §4 | Belum ada event; cache HTML (S2) tidak ter-invalidasi saat arsip | Usulan: tambah event `price_list.archived` sebelum slice S2 |
