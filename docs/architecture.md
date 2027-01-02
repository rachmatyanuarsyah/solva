# Arsitektur
> Bagian dari [Blueprint Solva v.1](blueprint.md) · Versi v.1 · Sumber kebenaran untuk: asumsi, kapasitas, gaya arsitektur, modul, event, job, rendering storefront

## 6. Asumsi, Batasan & Estimasi Kapasitas

### 6.1 Asumsi

| ID | Asumsi | Dampak jika salah |
|---|---|---|
| A-01 | Tenant pertama adalah bisnis pemilik produk, berjalan di deployment SaaS shared | Bila bisnis sendiri butuh deployment terpisah, ADR-020/021 ditinjau |
| A-02 | Pembangun adalah tim agen AI; area kritis (migration, auth, isolasi, posting, CI/CD) diperiksa agen reviewer independen dan test [K], dengan titik manusia sebelum uang nyata (ADR-0043) | Bila tim manusia, urutan dan granularitas tugas dapat dilonggarkan |
| A-03 | Volume tahun pertama: ≤ 300 order/hari, ≤ 5.000 SKU, ≤ 5 warehouse per company, ≤ 20 tenant | Lebih besar → naikkan ukuran droplet/database lebih awal (13.7) |
| A-04 | Bahasa Indonesia saja dan mata uang IDR saja | Multi-bahasa memerlukan hreflang dan struktur URL baru; multi-currency R6 |
| A-05 | Mayoritas pembeli memakai perangkat seluler di Indonesia | Region deployment dan target CWV mobile mengikuti asumsi ini |
| A-06 | Pengiriman sepenuhnya oleh kurir pihak ketiga; tidak ada armada sendiri | Armada sendiri mengubah perlakuan ongkir (ADR-018) |
| A-07 | Company pertama berstatus non-PKP saat R1a. Modul pajak `tax.vat` baru tersedia mulai R1b, sehingga company PKP baru dapat bertransaksi nyata setelah modul itu aktif (keputusan pemilik produk) | Bila PKP sejak awal, R1b harus selesai sebelum go-live |
| A-08 | Transfer manual mendominasi pembayaran tahun pertama | Volume tinggi mempercepat kebutuhan gateway (R3) |
| A-09 | Storefront ≤ 50.000 pageview/hari per deployment, ditambah kunjungan crawler | Lebih besar → CDN untuk HTML dan replika |
| A-10 | Bisnis pemilik belum memakai Accurate/Mekari saat go-live | Bila sudah, R3 akuntansi dipercepat dan aturan 3.1.15.1 dipakai |

### 6.2 Batasan

- Stack ditetapkan (ADR-007, ADR-015); perubahan memerlukan ADR.
- Development memakai droplet DigitalOcean 1 vCPU / 1 GB / 25 GB yang sudah ada; production memakai topologi opsi A (ADR-020).
- Agen AI tidak mendapat akses production (12.7).

### 6.3 Estimasi kapasitas

| Besaran | Perhitungan | Hasil |
|---|---|---|
| Order puncak | 300 order/hari × 15% di jam tersibuk | ≈ 45 order/jam ≈ 0,0125 order/detik |
| Request storefront | 50.000 pageview/hari ÷ 86.400 × faktor puncak 5 | ≈ 3 request/detik; crawler sesaat hingga 10 request/detik |
| Request admin/API | 20 user aktif × 1 request/3 detik | ≈ 7 request/detik |
| Pertumbuhan data/tahun | 110.000 order, ±330.000 order line, ±500.000 movement, ±2 juta journal line | Beberapa GB termasuk index |
| Bukti transfer | 110.000 file × ±300 KB | ±33 GB/tahun di object storage |

Kesimpulan: satu droplet 2 GB untuk app + worker dan Managed PostgreSQL terkecil cukup untuk tahun pertama selama HTML storefront di-cache (7.8). Ambang naik kelas: CPU rata-rata > 60% atau memori > 80% selama 7 hari.

---

## 7. Arsitektur

### 7.1 Gaya arsitektur

Modular monolith (ADR-001) dengan background worker dan transactional outbox. Storefront publik adalah aplikasi SSR terpisah (ADR-015) yang memanggil application service yang sama lewat tRPC. Evolusi: modul dengan beban atau tim terpisah (mis. storefront rendering, integrasi marketplace) dapat diekstraksi menjadi service bila p95 atau biaya deploy melanggar NFR, karena batas modul dan event sudah eksplisit.

### 7.2 Diagram konteks

```mermaid
flowchart LR
  Customer["Customer / Guest"] --> SF["Storefront Solva"]
  Staff["Staf tenant"] --> ADM["Admin Solva"]
  Op["Operator platform"] --> CON["Platform console"]
  subgraph Solva["Platform Solva"]
    SF
    ADM
    CON
  end
  Solva --> Email["Provider email"]
  Solva --> Ads["GA4 / Meta / TikTok (server-side)"]
  Solva --> RO["RajaOngkir (R3)"]
  Solva --> PG["Payment gateway (R3)"]
  Solva --> ACC["Accurate / Mekari (R3)"]
  Solva --> MP["Marketplace (R3)"]
  Finance["Finance"] --> DJP["Sistem pajak DJP (impor manual)"]
  Solva -. "file ekspor faktur" .-> Finance
```

### 7.3 Diagram container

```mermaid
flowchart TB
  subgraph Edge["Edge"]
    CADDY["Caddy: reverse proxy + TLS on-demand"]
    CDN["CDN untuk aset statis dan gambar"]
  end
  subgraph App["Droplet aplikasi"]
    SFAPP["apps/storefront (React Router v7 framework mode, SSR)"]
    WEB["apps/web (Admin SPA + platform console, Vite)"]
    API["apps/server (tRPC + HTTP routes)"]
    WRK["apps/worker (BullMQ, outbox relay, jobs)"]
    REDIS["Redis"]
  end
  DB[("Managed PostgreSQL")]
  S3[("Object storage (Spaces)")]
  CADDY --> SFAPP
  CADDY --> WEB
  CADDY --> API
  SFAPP --> API
  WEB --> API
  API --> DB
  WRK --> DB
  API --> REDIS
  WRK --> REDIS
  API --> S3
  WRK --> S3
  CDN --> S3
```

### 7.4 Modul

| Modul | Tanggung jawab | Data yang dimiliki | Boleh memanggil |
|---|---|---|---|
| Platform | Tenant, paket, entitlement, provisioning, domain registry, modul, parameter | `tenants`, `plans`, `storefront_domains`, `module_settings`, `config_parameters` | Identity, Accounting (provisioning), Inventory (provisioning) |
| Identity | User, membership, role, session, MFA | `users`, `*_memberships`, `roles` | Platform |
| Catalog | Produk, SKU, UOM, media | `products`, `skus` | — |
| Pricing & Promotion | Price list, kalkulator, voucher | `price_lists`, `vouchers` | Catalog, Costing (baca cost basis) |
| Tax | Mesin pajak, profil, tax point, ekspor faktur | `company_tax_profiles`, `tax_point_entries` | — |
| Storefront & Customer | Resolver domain, cart, akun customer, batas checkout | `storefronts`, `customer_accounts`, `carts` | Catalog, Pricing, Inventory, Order |
| Order | Order, state machine, expiry, late payment | `orders`, `order_lines` | Pricing, Tax, Inventory, Payment, Analytics (hanya menyimpan atribusi saat checkout, kontrak R1a `17` §1), Fulfillment (Order mengorkestrasi use case yang mengubah status order dan fulfillment; Fulfillment tidak memanggil Order — kontrak R1a `11` §1.1) |
| Payment | Payment, receipt, bukti, impor mutasi, refund | `payments`, `refunds`, `bank_statement_*` | Order, Tax, Accounting |
| Fulfillment | Fulfillment, shipment, titipan ongkir | `fulfillments`, `shipments`, `shipping_pass_through_entries`, `shipment_charges` | Inventory, Costing, Accounting |
| Returns | Return request, credit note | `return_requests`, `sales_credit_notes` | Inventory, Payment, Accounting |
| Inventory | Movement, balance, reservasi, transfer, rebuild proyeksi | Bagian 9.6 | Costing, Accounting |
| Purchasing | Supplier, PO, GR, bill, pembayaran supplier | `suppliers`, `purchase_orders`, `supplier_bills` | Catalog, Inventory, Costing, Accounting, Order (kunci order dan titipan ongkir; Order meneruskan ke Fulfillment — kontrak R1a `13` §1) |
| Costing | Cost pool, cost ledger, snapshot | `inventory_cost_*`, `cost_snapshots` | — |
| Accounting | COA, mapping, jurnal, periode | `accounts`, `journal_*` | — |
| Saldo awal | Dokumen saldo awal, impor, posting, dan pembalikannya | `opening_balances`, `opening_balance_lines` | Catalog, Inventory, Purchasing, Order, Payment, Accounting (kontrak R1a `14` §1) |
| Rekonsiliasi | Run rekonsiliasi inventory dan control account | `inventory_reconciliation_*` | Inventory, Costing, Order, Payment, Fulfillment, Purchasing, Accounting (kontrak R1a `15` §1) |
| Audit & ekspor | Membaca audit log tenant, pekerjaan ekspor data company | `export_jobs`, `export_objects` | Service baca semua modul bisnis (kontrak R1a `16` §1) |
| Notifications | Template, pengiriman, log | `notification_*` | — |
| CMS & SEO | Konten, redirect, sitemap | `content_items`, `redirects` | Catalog |
| Analytics | Atribusi, consent, pengiriman server-side | `analytics_settings`, `analytics_destinations`, `consent_*`, `order_attributions`, `analytics_deliveries` | Order, Payment (kontrak R1a `17` §1) |

Modul dilarang query tabel modul lain secara langsung; gunakan application service modul pemilik atau event. Satu transaksi database boleh mencakup beberapa modul melalui unit-of-work (mis. posting inventory + jurnal). Panggilan provider eksternal di dalam transaksi database dilarang.

### 7.5 Sumber kebenaran dan alur antar-channel

| Data | Sumber kebenaran | Channel lain |
|---|---|---|
| Stok | `inventory_movements` (proyeksi `inventory_balances`) | Marketplace [R3] menerima stok tersedia lewat sync; order marketplace mereservasi di platform |
| Harga | Price list aktif per channel | Marketplace menerima harga yang disetujui [R3] |
| Pesanan | `orders` platform | Order marketplace diimpor sebagai order channel `MARKETPLACE` [R3] |
| Nilai persediaan & HPP | `inventory_cost_ledger` | Accurate/Mekari menerima jurnal [R3] |

Kegagalan sinkronisasi tidak pernah mengubah data sumber; ia masuk antrean retry dan dead-letter dengan alert.

```mermaid
sequenceDiagram
  participant C as Customer
  participant SF as Storefront
  participant API as Server
  participant DB as PostgreSQL
  participant W as Worker
  participant F as Finance
  C->>SF: Checkout
  SF->>API: order.checkout (idempotencyKey)
  API->>DB: TX: order PLACED + reservasi + outbox
  API-->>C: Instruksi bayar
  W->>C: Email instruksi bayar
  C->>API: Unggah bukti
  API->>DB: payment UNDER_REVIEW + outbox
  W->>F: Notifikasi bukti baru
  F->>API: payment.recordReceipt
  API->>DB: TX: receipt + tax point + jurnal P-01 + order CONFIRMED + outbox
  W->>W: purchase server-side (GA4/Meta/TikTok)
  F->>API: fulfillment.handOver
  API->>DB: TX: ISSUE_OUT + cost snapshot + invoice + jurnal P-02/P-03
```

### 7.6 Multi-tenancy dan isolasi

- Setiap tabel bisnis memiliki `tenant_id`; tabel transaksi dan ledger juga `company_id`.
- FK ke tabel company-scoped memakai pasangan komposit `(tenant_id, company_id, …)`, **apa pun scope tabel asalnya** (termasuk tabel platform seperti `storefront_domains`).
- Unique key company-level `(tenant_id, company_id, business_key)`; tenant-level `(tenant_id, business_key)`.
- RLS PostgreSQL aktif pada tabel bisnis sebagai defense-in-depth; context di-set per transaksi dengan `SET LOCAL`.
- Repository dilarang query tanpa filter tenant; test otomatis memeriksa seluruh repository dan procedure.
- Isolasi beban [R1b]: rate limit API per tenant; `platform.worker_concurrency_per_tenant`; `statement_timeout` 30 detik untuk OLTP; laporan berat sebagai job dengan timeout 120 detik.

### 7.7 Event dan background job

#### 7.7.1 Envelope

```json
{
  "event_id": "uuid",
  "event_type": "payment.paid",
  "event_version": 1,
  "tenant_id": "uuid",
  "company_id": "uuid | null",
  "occurred_at": "ISO-8601",
  "recorded_at": "ISO-8601",
  "correlation_id": "uuid",
  "causation_id": "uuid | null",
  "source_type": "string",
  "source_id": "uuid",
  "payload": {}
}
```

Satu-satunya format event internal. Payload tidak memuat secret atau data pribadi melebihi kebutuhan consumer.

#### 7.7.2 Pengiriman

Outbox ditulis dalam transaksi yang sama dengan perubahan domain. Delivery at-least-once; consumer idempotent dan mencatat `event_id` di `inbox_processed_events`. Retry exponential backoff + jitter; dead-letter dengan alert; replay manual memerlukan permission dan diaudit. Kegagalan consumer tidak membatalkan transaksi sumber.

#### 7.7.3 Katalog event

| Domain | Event |
|---|---|
| Platform | `tenant.provisioned`, `tenant.status_changed`, `company.provisioned`, `module.state_changed`, `config.parameter_changed`, `storefront_domain.status_changed`, `storefront.expired_ratio_spiked` (R1a S5b, 3.1.3.4) |
| Katalog/Pricing | `product.created`, `product.updated`, `product.slug_changed`, `price_list.activated`, `price.change_requested` [R2], `price.change_approved` [R2], `price_list.published` [R3] |
| Customer | `customer.access_requested`, `customer.password_changed` (R1a S2b) |
| Order | `order.placed`, `order.confirmed`, `order.lines_cancelled`, `order.cancelled`, `order.expired`, `order.late_payment_restored`, `order.fulfilled`, `order.completed` |
| Pembayaran | `payment.proof_uploaded`, `payment.receipt_recorded`, `payment.proof_rejected`, `payment.paid`, `payment.expired`, `payment.review_sla_breached`, `bank_statement.imported` [R1b] |
| Pajak | `tax.vat_activated`, `tax.vat_deactivated`, `tax.point_recorded` |
| Fulfillment | `fulfillment.handed_over`, `shipment.booked`, `shipment.status_changed`, `shipment.delivered_assumed`, `shipping_pass_through.closed` |
| Retur | `return.requested`, `return.inspected`, `refund.requested` (R1a S5b), `refund.approved`, `refund.paid` |
| Inventory | 7.7.5, ditambah `inventory.receipt.posted`, `inventory.issue.posted`, `inventory.adjustment.posted`, `inventory.stock_count.posted`, `inventory.reserved`, `inventory.reservation_released` |
| Costing | `inventory.cost.updated` |
| Purchasing | `purchase_order.approved`, `goods_receipt.posted`, `goods_receipt.reversed`, `supplier_bill.posted`, `supplier_bill.voided`, `supplier_payment.recorded`, `supplier_payment.reversed` |
| Akuntansi | `opening_balance.posted`, `journal.posted`, `journal.reversed`, `period.closing_started`, `period.closed`, `period.reopened`, `accounting.sync_succeeded` [R3], `accounting.sync_failed` [R3] |
| Lainnya | `content.published`, `content.archived`, `storefront.seo_updated`, `media.ready`, `shipping_method.changed` (R1a S2d), `export.completed`, `notification.sent`, `notification.failed` |

#### 7.7.4 Job terjadwal

| Job | Jadwal | Bagian |
|---|---|---|
| Expiry order belum bayar | Setiap menit | 3.1.8.3 |
| Alert SLA review pembayaran | Setiap 15 menit | 3.1.9.3 |
| Pengingat batas waktu bayar | Setiap 15 menit | 3.1.17 |
| `DELIVERED` berbasis asumsi | Setiap jam | 3.1.10.3 |
| Penyelesaian order | Setiap jam | 3.1.8.1 |
| Penutupan titipan ongkir | Setiap jam | 3.1.10.5 |
| Rekonsiliasi inventory dan control account | `inventory.reconciliation.schedule` | 3.1.12.10 |
| Hapus berkas ekspor kedaluwarsa | Setiap jam | 3.1.1.9 |
| Pengosongan identitas pelacakan 180 hari | Harian | Kontrak R1a `17` §5.5 |
| Hapus permintaan tautan akun customer (7 hari) | Harian | Kontrak R1a `18` §2 |
| Alert transfer menua [R1b] | Harian | 3.1.12.9 |
| Verifikasi ulang custom domain | Harian | 3.1.3.1 |
| Alert rasio order kedaluwarsa | Setiap jam | 3.1.3.4 |
| Rekonsiliasi sinkronisasi akuntansi [R3] | Harian | 3.1.15.10 |
| Penandaan kuota order [R1b] | Harian | 3.1.1.6 |

#### 7.7.5 Event

Semua event ditulis ke outbox dalam transaksi posting yang sama dan memakai envelope 7.7.1.

| Event | Kapan | Payload minimum |
|---|---|---|
| `inventory.transfer.dispatched` | Dispatch diposting | `transferId`, `postingId`, `sourceWarehouseId`, `lines[{lineId, skuId, lotId, qty, value}]` |
| `inventory.transfer.received` | Receipt diposting | `transferId`, `postingId`, `destinationWarehouseId`, `lines[...]`, `isPartial` |
| `inventory.transfer.discrepancy_posted` | Discrepancy disetujui | `transferId`, `postingId`, `lines[{..., reason}]` |
| `inventory.transfer.recalled` | Recall diposting | `transferId`, `postingId`, `lines[...]` |
| `inventory.transfer.completed` | Status menjadi `COMPLETED` | `transferId` |
| `inventory.cost.updated` | Average cost pool fisik berubah | `warehouseId`, `skuId`, `averageCostBefore`, `averageCostAfter` (tidak diterbitkan untuk pool `IN_TRANSIT`) |
| `inventory.reconciliation.completed` / `.failed` | Run selesai | `runId`, `status`, `exceptionCount` |
| `inventory.projection.rebuilt` | Rebuild selesai | `warehouseId`, `skuId`, `before`, `after` |

Consumer wajib idempotent berdasarkan `event_id`.


### 7.8 Rendering storefront dan cache (ADR-015)

- `apps/storefront` memakai **React Router v7 framework mode** (berbasis Vite) untuk SSR, routing, data loading, manajemen `<head>`/JSON-LD, dan hydration. Admin tetap SPA Vite di `apps/web`. Versi dan API framework dicek ke dokumentasi resmi saat implementasi.
- SSG tidak dipakai karena konten tenant berubah kapan saja.
- **Cache HTML:** di dalam `apps/storefront`, per `Host` + path + query kanonis, TTL 60 detik dengan stale-while-revalidate 10 menit, disimpan di Redis. Invalidasi oleh event `product.updated`, `product.slug_changed`, `price_list.activated`, `content.published`, `content.archived`, `storefront.seo_updated`, `media.ready`, `shipping_method.changed`, dan `storefront_domain.status_changed`.
- **Data volatil** (harga final per customer, stok tersedia, isi cart) diambil di klien dari endpoint tanpa cache setelah halaman dimuat. HTML awal tetap memuat nama, harga list, dan status ketersediaan untuk SEO (Bagian 15).
- **TLS custom domain:** Caddy dengan on-demand TLS. Sebelum menerbitkan sertifikat, Caddy memanggil endpoint internal `ask` yang hanya mengizinkan domain berstatus `VERIFIED` atau `ACTIVE`.
- Aset statis ber-hash dan gambar dilayani lewat CDN di depan object storage (13.6).
