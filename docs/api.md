# API
> Bagian dari [Blueprint Solva v.1](blueprint.md) · Versi v.1 · Sumber kebenaran untuk: batas API, jenis procedure, kode error, idempotency, procedure tRPC, route HTTP

## 10. API

### 10.1 Batas API

- **tRPC** untuk storefront, admin, dan platform console first-party; router tipis, logika di application service.
- **REST + OpenAPI** (`/api/v1/...`) untuk partner [R3]: API key/OAuth client credentials, scope, rate limit, idempotency, paginasi cursor, kebijakan deprecation.
- **HTTP route biasa** untuk webhook provider, OAuth callback, health/readiness, signed upload/download, dan endpoint `ask` TLS.
- Entity Drizzle tidak diekspos langsung sebagai DTO.

### 10.2 Jenis procedure

| Procedure | Konteks |
|---|---|
| `storefrontProcedure` | Publik; storefront dari `Host` (3.1.3.1) |
| `customerProcedure` | Session customer yang cocok dengan storefront |
| `tenantProcedure` | Membership tenant aktif |
| `companyProcedure` | Tenant + company terverifikasi |
| `permission(...)` | Tambahan permission dan scope |
| `platformProcedure` | Operator dengan role platform |

### 10.3 Kode error

`UNAUTHORIZED`, `FORBIDDEN`, `NOT_FOUND`, `CONFLICT`, `BAD_REQUEST`, `VALIDATION_FAILED`, `MODULE_DISABLED`, `ENTITLEMENT_LIMIT_REACHED`, `TENANT_SUSPENDED`, `INTEGRATION_NOT_CONFIGURED`, `PROVIDER_UNAVAILABLE`, `IDEMPOTENCY_CONFLICT`, `INSUFFICIENT_STOCK`, `PERIOD_CLOSED`, `ACCOUNT_MAPPING_MISSING`, `CONTROL_ACCOUNT_LOCKED`, `INVALID_STATE_TRANSITION`, `OVER_RECEIPT`, `REVERSAL_NOT_ALLOWED`, `CONCURRENCY_RETRY_EXHAUSTED`, `PRICE_CHANGED`, `POLICY_REVIEW_REQUIRED`, `POLICY_APPROVAL_REQUIRED`, `UNPAID_ORDER_LIMIT_REACHED`, `QTY_LIMIT_EXCEEDED`, `OPENING_BALANCE_NOT_ALLOWED`, `TAX_ACTIVATION_INCOMPLETE`, `PROOF_REQUIRED`.

Pesan error tidak membocorkan secret, payload provider mentah, atau keberadaan data tenant lain.

### 10.4 Idempotency

- Setiap mutation yang menyentuh uang, stok, jurnal, atau status dokumen wajib membawa `idempotencyKey` (UUID dari klien). Key sama + payload sama → hasil asal; key sama + payload berbeda → `IDEMPOTENCY_CONFLICT`. Pengecualian: `refund.setDestination` dan `purchasing.supplier.setBankAccount` memakai `expectedUpdatedAt` saja, supaya hash nomor rekening tidak tersimpan (kontrak R1a `12` §3, `13` §4).
- Checkout memakai key per sesi checkout.

### 10.5 Procedure utama per modul

| Procedure | Peran | FR |
|---|---|---|
| `platform.tenant.provision` (CLI R0, console R1b) | Platform Super Admin | FR-002 |
| `platform.tenant.setStatus` | Platform Super Admin | FR-003 |
| `platform.entitlement.set` | Platform Billing | FR-004 |
| `platform.supportGrant.request` / `.approve` | Platform Support / Owner | FR-019 |
| `platform.breakGlass.resetMfa` | Dua Platform Super Admin | FR-015 |
| `modules.setState`, `config.setParameter` | Owner, Tenant Administrator | FR-006, FR-007 |
| `export.request` / `.list` / `.downloadUrl` (permission `export.create`; kontrak R1a `16` §6) | Owner; role lain menurut matriks, terbatas pada jenis data yang boleh dibaca (DEC-R1A-83) | FR-008 |
| `audit.list` / `.actors` / `.exportCsv` (kontrak R1a `16` §3, §6) | Owner, Tenant Administrator, Auditor; Finance untuk company aktif (ADR-0041) | FR-009 |
| `auth.mfa.enroll` / `.useRecoveryCode` | Staf | FR-013, FR-014 |
| `storeDomain.storefronts` / `.list` / `.add` / `.verify` / `.setPrimary` / `.remove` | Tenant Administrator (`storefront.read`, `storefront.domain.manage`) | FR-022, kontrak R1a `19` |
| `catalog.search`, `catalog.bySlug` | Publik | FR-023, FR-024 |
| `cart.*`, `order.checkout` | Publik/customer | FR-026–FR-029 |
| `storefront.account.*` (kontrak R1a `18` §8) | Publik untuk daftar, masuk, dan lupa password; selebihnya customer | FR-025, FR-026, FR-030 |
| `customer.dataRequest.create` | Customer | FR-032 |
| `pricing.priceList.*`, `pricing.calculate` | Marketing, Finance | FR-040, FR-043 |
| `promotion.voucher.*` | Marketing | FR-048 |
| `tax.vat.activate` / `.deactivate`, `tax.export.create` | Finance (maker-checker) | FR-052, FR-055 |
| `order.cancelLines`, `order.createManual` (+ `order.updateDraft`, `order.discardDraft`, `order.place`; kontrak R1a `10` §7.3) | Customer Support | FR-059, FR-063 |
| `payment.uploadProof` | Customer, admin | FR-030, FR-066 |
| `payment.recordReceipt`, `payment.rejectProof` | Finance | FR-066–FR-068 |
| `payment.bankStatement.import` / `.confirmMatch` | Finance | FR-071 |
| `fulfillment.allocate` / `.pack` / `.handOver` | Warehouse Operator | FR-074 |
| `shipment.book` / `.cancel` / `.recipient` / `.markDelivered` / `.markFailed` / `.markReturned` (+ bacaan `.list`/`.get`; kontrak R1a `11` §8.3) | Warehouse Operator, Support | FR-076, FR-077 |
| `returns.request` / `.approve` / `.receive` / `.inspect` | Customer, Support | FR-083 |
| `refund.setDestination` / `.approve` / `.markPaid` / `.markFailed` / `.destination` / `.proof.viewUrl` (+ bacaan `.list`/`.get`; kontrak R1a `12` §3) | Finance | FR-082, FR-086 |
| `purchasing.supplier.*` | Purchasing, Finance (rekening: Finance) | FR-098 |
| `purchasing.po.*`, `purchasing.receipt.*` (kontrak R1a `13` §4) | Purchasing, Inventory Manager, Finance (setujui, tutup, balik penerimaan), Warehouse Operator (penerimaan) | FR-099 |
| `purchasing.bill.*`, `purchasing.payment.record` / `.reverse`, `purchasing.fulfillment.waiveBilling` (kontrak R1a `13` §6), `purchasing.bill.approveVariance` [R1b] | Finance; Purchasing hanya `purchasing.bill.*` tanpa varians | FR-080, FR-100, FR-101 |
| `purchasing.report.*` | Purchasing, Finance | FR-116 |
| `accounting.journal.createManual` / `.approve` / `.reverse` | Finance | FR-112 |
| `accounting.period.startClosing` / `.close` / `.reopen` | Finance, Owner | FR-115 |
| `accounting.openingBalance.*` dan `POST /uploads/opening-balance` (kontrak R1a `14` §8) | Finance (maker-checker) | FR-121–FR-123 |
| `accounting.export.create` | Finance | FR-119 |
| `notifications.template.*` | Tenant Administrator | FR-125 |
| `cms.content.*` | Content Editor | FR-129 |
| `storefront.consent.record` (kontrak R1a `17` §6) | Publik | FR-139 |
| `storefront.consent.withdrawForOrder` | Publik dengan akses order | FR-139 |
| `analytics.settings.*`, `analytics.delivery.*`, `analytics.consent.*`, `analytics.serverModule.set` | Staf; permission per procedure di kontrak R1a `17` §6 | FR-137, FR-139, FR-140 |

### 10.6 API contract (tRPC)

| Procedure | Input utama | Permission | Catatan |
|---|---|---|---|
| `inventory.transfer.create` / `.update` | sumber, tujuan, baris (sku, lot, planned_qty) | `inventory.transfer.manage` | Hanya `DRAFT` |
| `inventory.transfer.cancel` | `transferId`, `reason` | `inventory.transfer.manage` | Hanya `DRAFT` |
| `inventory.transfer.dispatch` | `transferId`, `idempotencyKey` | `inventory.transfer.dispatch` | 3.1.12.7.3 |
| `inventory.transfer.receive` | `transferId`, `lines[{lineId, quantity}]`, `idempotencyKey` | `inventory.transfer.receive` | 3.1.12.7.4 |
| `inventory.transfer.reportDiscrepancy` | `transferId`, `lines[{lineId, quantity, reason, note}]`, `idempotencyKey` | `inventory.transfer.discrepancy.report` | Membuat discrepancy `PENDING_APPROVAL` |
| `inventory.transfer.approveDiscrepancy` / `.rejectDiscrepancy` | `discrepancyId`, `idempotencyKey` | `inventory.transfer.discrepancy.approve` | Posting terjadi saat approve |
| `inventory.transfer.recall` | `transferId`, `lines[{lineId, quantity}]`, `reason`, `idempotencyKey` | `inventory.transfer.recall` | 3.1.12.7.5 |
| `inventory.transfer.reverseReceipt` | `inventoryPostingId`, `reason`, `idempotencyKey` | `inventory.transfer.receipt.reverse` | Syarat 3.1.12.7.5 |
| `inventory.getBalance` | `warehouseId`, `skuId` | `inventory.read` | Mengembalikan `onHand`, `reserved`, `available`; `inventoryValue` dan `averageCost` hanya jika user punya `inventory.cost.read` |
| `inventory.getAvailability` | `skuId`, channel | publik/terbatas | Hanya warehouse `PHYSICAL` dengan `is_sellable = true` |
| `inventoryCosting.getBalance` | `warehouseId`, `skuId` | `inventory.cost.read` | `quantity` diambil dari `inventory_balances` |
| `inventory.reconciliation.run` / `.listRuns` / `.getRun` / `.listExceptions` | `companyId` dari context | `inventory.reconciliation.run` / `.read` | Run berjalan sebagai job; kembalikan `runId` |
| `inventory.admin.rebuildProjections` | `warehouseId`, `skuId`, `reason`, `idempotencyKey` | `inventory.projection.rebuild` (default hanya Owner) dan `inventory.cost.read` | 3.1.12.10; pratinjau lewat `.previewRebuild` (kontrak R1a `15` §5) |

Procedure adjustment dan stock opname (`inventory.adjustment.create/approve`, `inventory.stockCount.create/submit/approve/post`) mengikuti aturan idempotency dan permission yang sama.

Seluruh kode error yang dipakai terdaftar di 10.3.

Seluruh mutation di atas wajib membawa `idempotencyKey` (UUID dari klien) kecuali `create`/`update`/`cancel` draft. Tenant dan company diambil dari context server (3.1.2.2), tidak dari input.


### 10.7 Route HTTP eksternal

| Route | Fungsi | Validasi |
|---|---|---|
| `GET /internal/tls/ask?domain=` | Izin penerbitan sertifikat Caddy | Hanya domain `VERIFIED`/`ACTIVE`; hanya dari jaringan internal; permintaan lewat proxy ditolak (kontrak R1a `19` §4) |
| `POST /uploads/refund-proof` | Bukti transfer refund (R1a S9, kontrak R1a `12` §3) | Session staf, permission `refund.markPaid`, Origin, isi dan ukuran file |
| `POST /uploads/opening-balance` | Impor CSV saldo awal per jenis baris (R1a S10a, kontrak R1a `14` §8) | Session staf, permission `accounting.openingBalance.import`, Origin, ≤ 1 MB, UTF-8 |
| `POST /webhooks/<provider>` [R3] | Webhook gateway, marketplace, kurir | Signature, replay protection, idempotent per ID event provider |
| `GET /oauth/<provider>/callback` [R3] | OAuth Accurate/Mekari/marketplace | `state` + PKCE |
| `GET /healthz`, `GET /readyz` | Health check | Tanpa data tenant |
| `POST /uploads/payment-proof` | Bukti transfer pembayaran, byte mentah (kontrak R1a `10` §4.1) | Token order atau session staf, tipe dan ukuran file |
| `POST /uploads/media` | Gambar produk dan konten, byte mentah (kontrak R1a `20` §2) | Session staf, permission sesuai tujuan, Origin, JPEG/PNG/WebP, ≤ 5 MiB, ≤ 24 megapiksel |

Setiap route menerapkan rate limit, mencatat correlation ID, dan menyimpan payload mentah yang di-redact untuk audit.

Tabel 10.7 adalah ringkasan. Kontrak lengkap route HTTP (parameter, skema, respons) ada di [`api/openapi.yaml`](../api/openapi.yaml). Kontrak tRPC (10.2–10.6) tidak memakai OpenAPI; file ini sumber kebenarannya. API publik REST `/api/v1` [R3] ditambahkan ke `openapi.yaml` saat R3 masuk Definition of Ready.
