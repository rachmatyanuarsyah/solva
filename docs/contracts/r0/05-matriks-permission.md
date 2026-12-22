# Matriks Permission × Scope

> Bagian dari [Blueprint Solva v.1](../../blueprint.md) · Kontrak R0-01 · Pemilik: Principal Architect
> Turunan dari: 3.1.2.3 (role & scope), 3.1.2.4 (aksi sensitif), 10.5 (procedure per peran), 12.2 (audit).
> Status: **FINAL** (2026-12-13, N01). Implementasi: R0-10. DEF-14 dikunci di ADR-0032; P-09…P-11 masuk §6 per ADR-0040 §5. Register status: `10-status-kontrak.md`.

## 1. Model

Tiga lapis, semuanya wajib:

```
role  →  permission (katalog di §2)  →  scope (TENANT | COMPANY | BRANCH | WAREHOUSE | OWN_RECORD)
```

- **Permission** adalah izin melakukan sesuatu (`payment.recordReceipt`), bukan izin melihat menu.
- **Scope** adalah batas jangkauan permission itu. Satu permission bisa dimiliki pada scope berbeda oleh role berbeda.
- **Kepemilikan record** diperiksa terpisah dari role. `OWN_RECORD` berarti "hanya record yang `created_by`/`customer_id`-nya milik aktor" — bukan "semua record di scope itu".

Pemeriksaan efektif:

```
allow = ∃ assignment aktif
        WHERE assignment.role_id → role_permissions.permission_key = P
          AND role_permissions.scope ⊇ requested_scope
          AND assignment.scope mencakup resource
          AND role_permissions.scope ⊇ level resource   -- scope efektif = yang lebih sempit
          AND (requested_scope ≠ OWN_RECORD OR resource.owner = actor)
```

**Scope efektif = yang lebih sempit** dari `role_permissions.scope` dan `assignment.scope` (keputusan pemilik produk #102, 2026-12-18). Grant yang scope-nya lebih sempit dari assignment tidak menunjuk target tertentu, sehingga **tidak memberi akses** (gagal tertutup): grant `BRANCH`/`WAREHOUSE`/`OWN_RECORD` lewat assignment `COMPANY`/`TENANT` tidak memberi akses cabang/gudang, dan grant `WAREHOUSE` lewat assignment `BRANCH` tidak memberi akses gudang mana pun di cabang itu. Akses cabang hanya lewat assignment `BRANCH` dengan grant ≥ `BRANCH`; akses gudang lewat assignment `WAREHOUSE`, atau assignment `BRANCH` dengan grant ≥ `BRANCH`. Saat fitur assign role dibuat, assignment dengan `scope_type` lebih luas dari batas scope role (mis. Warehouse Operator di-assign `COMPANY`) **ditolak** `VALIDATION_FAILED`, supaya kombinasi ambigu tidak terbentuk.

`⊇` berarti urutan kekuatan: `TENANT ⊇ COMPANY ⊇ BRANCH ⊇ WAREHOUSE`, dan `OWN_RECORD` adalah pembatas ortogonal yang bisa dipasang di atas `COMPANY`/`BRANCH`/`WAREHOUSE`.

## 2. Katalog permission

Kolom **R** = rilis pertama yang memakai. Permission bertanda `R0` wajib ada di R0-10; sisanya didefinisikan sekarang supaya role template tidak perlu diubah setiap rilis.

**Aturan bentuk katalog (mengikat, hasil rekonsiliasi B2):**

1. **Satu baris = satu key lengkap.** Tidak ada notasi singkat (`a.b` / `.c`). Notasi singkat membuat pemeriksaan silang programatik gagal — itulah yang membuat `tax.vat.deactivate`, `fulfillment.pack`, dan delapan key lain tampak "hilang dari §2" padahal ada. Setiap key ditulis penuh.
2. **Tidak ada wildcard.** `platform.*` tidak bisa ditegakkan lint maupun registry; ia dihapus dan diganti baris eksplisit.
3. **Katalog ini adalah data, bukan dokumen.** Setiap key di bawah menjadi satu baris di tabel `permissions` (lihat `01-erd-fisik-r0.md` §4.1), dan `role_permissions.permission_key` ber-FK ke sana. Key yang tidak terdaftar ditolak database.
4. **`is_platform_only`.** Semua key §2.1 ditandai `is_platform_only = true`; trigger `role_permissions_platform_guard` menolak key itu masuk ke role tenant. FR-020 ditegakkan data, bukan disiplin.
5. **Setiap key baru wajib lewat registry + ADR** (DEF-15).

### 2.1 Platform (tidak pernah dipakai di konteks tenant)

| Permission | R | Keterangan |
|---|---|---|
| `platform.tenant.read` | R0 | Lihat daftar/detail tenant |
| `platform.tenant.provision` | R0 | Provisioning tenant + company |
| `platform.tenant.setStatus` | R1b | Ubah lifecycle tenant |
| `platform.entitlement.set` | R1b | Ubah entitlement |
| `platform.supportGrant.request` | R1b | Minta akses support |
| `platform.supportGrant.approve` | R1b | Setujui (Owner, bukan platform) |
| `platform.breakGlass.resetMfa` | R1b | Reset MFA darurat |
| `platform.event.replay` | R0 | Replay outbox |
| `platform.billing.read` | R1b | Lihat penagihan |

### 2.2 Tenant & organisasi

| Permission | R | Keterangan |
|---|---|---|
| `tenant.read` | R0 | Lihat profil tenant |
| `tenant.manage` | R1b | Ubah profil tenant |
| `company.read` | R0 | Lihat company |
| `company.manage` | R1b | Ubah profil company |
| `branch.read` | R1a | Lihat cabang |
| `branch.manage` | R1a | Ubah cabang |
| `membership.read` | R0 | Lihat anggota |
| `membership.manage` | R0 | Undang/ubah/cabut anggota |
| `role.read` | R0 | Lihat role |
| `role.manage` | R0 | Buat/ubah role kustom |
| `role.assign` | R0 | Beri/cabut role |
| `module.read` | R0 | Lihat state modul |
| `module.manage` | R0 | Aktifkan/nonaktifkan modul |
| `config.read` | R0 | Lihat parameter |
| `config.manage` | R0 | Ubah parameter |
| `audit.read` | R0 | Baca audit log |
| `export.create` | R1a | Export data company |

### 2.3 Katalog & pricing

| Permission | R |
|---|---|
| `catalog.read` | R1a |
| `catalog.manage` | R1a |
| `catalog.media.manage` | R1a |
| `pricing.read` | R1a |
| `pricing.manage` | R1a |
| `pricing.approve` | R2 |
| `promotion.read` | R1b |
| `promotion.manage` | R1b |

### 2.4 Storefront, CMS, customer

| Permission | R |
|---|---|
| `storefront.read` | R1a |
| `storefront.manage` | R1a |
| `storefront.domain.manage` | R1a |
| `cms.read` | R1a |
| `cms.manage` | R1a |
| `cms.publish` | R1a |
| `customer.read` | R1a |
| `customer.manage` | R1a |
| `customer.dataRequest.manage` | R1b |

### 2.5 Order, pembayaran, fulfillment

| Permission | R |
|---|---|
| `order.read` | R1a |
| `order.manage` | R1a |
| `order.cancel` | R1a |
| `order.createManual` | R1a |
| `payment.read` | R1a |
| `payment.proof.review` | R1a |
| `payment.recordReceipt` | R1a |
| `payment.rejectProof` | R1a |
| `payment.bankStatement.import` | R1b |
| `refund.read` | R1a |
| `refund.approve` | R1a |
| `refund.markPaid` | R1a |
| `fulfillment.read` | R1a |
| `fulfillment.allocate` | R1a |
| `fulfillment.pack` | R1a |
| `fulfillment.handOver` | R1a |
| `shipment.book` | R1a |
| `shipment.markDelivered` | R1a |
| `returns.read` | R1b |
| `returns.approve` | R1b |
| `returns.receive` | R1b |
| `returns.inspect` | R1b |

### 2.6 Inventory & costing

| Permission | R |
|---|---|
| `inventory.read` | R1a |
| `inventory.cost.read` | R1a |
| `inventory.cost.set` | R1a |
| `inventory.warehouse.manage` | R1a |
| `inventory.adjustment.create` | R1a |
| `inventory.adjustment.approve` | R1a |
| `inventory.stockCount.create` | R1a |
| `inventory.stockCount.submit` | R1a |
| `inventory.stockCount.approve` | R1a |
| `inventory.stockCount.post` | R1a |
| `inventory.transfer.manage` | R1b |
| `inventory.transfer.dispatch` | R1b |
| `inventory.transfer.receive` | R1b |
| `inventory.transfer.discrepancy.report` | R1b |
| `inventory.transfer.discrepancy.approve` | R1b |
| `inventory.transfer.recall` | R1b |
| `inventory.transfer.receipt.reverse` | R1b |
| `inventory.reconciliation.run` | R1a |
| `inventory.reconciliation.read` | R1a |
| `inventory.projection.rebuild` | R1a |

### 2.7 Purchasing

| Permission | R |
|---|---|
| `purchasing.read` | R1a |
| `purchasing.po.manage` | R1a |
| `purchasing.po.approve` | R1a |
| `purchasing.receipt.post` | R1a |
| `purchasing.bill.manage` | R1a |
| `purchasing.bill.approveVariance` | R1a |
| `purchasing.payment.record` | R1a |

### 2.8 Akuntansi & pajak

| Permission | R |
|---|---|
| `accounting.read` | R1a |
| `accounting.journal.createManual` | R1a |
| `accounting.journal.approve` | R1a |
| `accounting.journal.reverse` | R1a |
| `accounting.mapping.manage` | R1a |
| `accounting.period.startClosing` | R1b |
| `accounting.period.close` | R1b |
| `accounting.period.reopen` | R1b |
| `accounting.openingBalance.import` | R1a |
| `accounting.openingBalance.approve` | R1a |
| `accounting.openingBalance.post` | R1a |
| `accounting.export.create` | R1a |
| `tax.profile.manage` | R1b |
| `tax.profile.approve` | R1b |
| `tax.vat.activate` | R1b |
| `tax.vat.deactivate` | R1b |
| `tax.export.create` | R1b |
| `postingPolicy.approve` | R1a |

### 2.9 Notifikasi, analytics, produksi

| Permission | R |
|---|---|
| `notifications.template.read` | R1a |
| `notifications.template.manage` | R1a |
| `analytics.read` | R1a |
| `analytics.consent.read` | R1a |
| `manufacturing.read` | R5 |
| `manufacturing.manage` | R5 |

### 2.10 Integrasi

| Permission | R | Keterangan |
|---|---|---|
| `integration.credentials.manage` | R3 | Kelola kredensial integrasi (provider pembayaran, pengiriman, akuntansi). Aksi sensitif — lihat §5 |

## 3. Matriks role tenant × permission

Legenda: **T** = TENANT · **C** = COMPANY · **B** = BRANCH · **W** = WAREHOUSE · **O** = OWN_RECORD · **—** = tidak dimiliki.

### 3.1 Ringkasan 10 template

| # | Role | Scope maksimum | MFA wajib | Inti tugas |
|---|---|---|---|---|
| 1 | Owner | TENANT | **Ya** | Kendali penuh, pengesahan kebijakan, approval tertinggi |
| 2 | Tenant Administrator | TENANT | **Ya** | Kelola user/role/modul/parameter, tanpa posting |
| 3 | Finance | COMPANY | **Ya** | Pembayaran, jurnal, periode, pajak, saldo awal |
| 4 | Inventory Manager | COMPANY | Tidak | Stok, adjustment, opname, rekonsiliasi, transfer |
| 5 | Warehouse Operator | WAREHOUSE | Tidak | Fulfillment, handover, terima transfer |
| 6 | Purchasing | COMPANY | Tidak | PO, penerimaan, bill |
| 7 | Production Manager [R5] | COMPANY | Tidak | Produksi |
| 8 | Marketing / Content Editor | COMPANY | Tidak | Katalog, harga, promosi, CMS |
| 9 | Customer Support | COMPANY | Tidak | Order, retur, pelanggan |
| 10 | Read-only Auditor | TENANT | Tidak | Baca semua, tanpa tulis |

### 3.2 Matriks lengkap

| Permission | Owner | Tenant Admin | Finance | Inv. Manager | Wh. Operator | Purchasing | Prod. Mgr | Marketing | Support | Auditor |
|---|---|---|---|---|---|---|---|---|---|---|
| **Platform** (semua `is_platform_only`, tidak pernah sah di role tenant) | | | | | | | | | |
| `platform.tenant.read` | — | — | — | — | — | — | — | — | — | — |
| `platform.tenant.provision` | — | — | — | — | — | — | — | — | — | — |
| `platform.tenant.setStatus` | — | — | — | — | — | — | — | — | — | — |
| `platform.entitlement.set` | — | — | — | — | — | — | — | — | — | — |
| `platform.supportGrant.request` | — | — | — | — | — | — | — | — | — | — |
| `platform.supportGrant.approve` | — | — | — | — | — | — | — | — | — | — |
| `platform.breakGlass.resetMfa` | — | — | — | — | — | — | — | — | — | — |
| `platform.event.replay` | — | — | — | — | — | — | — | — | — | — |
| `platform.billing.read` | — | — | — | — | — | — | — | — | — | — |
| **Tenant & org** | | | | | | | | | |
| `tenant.read` | T | T | C | C | — | C | C | C | C | T |
| `tenant.manage` | T | T | — | — | — | — | — | — | — | — |
| `company.read` | T | T | C | C | W | C | C | C | C | T |
| `company.manage` | T | T | — | — | — | — | — | — | — | — |
| `branch.read` | T | T | C | C | W | C | C | C | C | T |
| `branch.manage` | T | T | — | — | — | — | — | — | — | — |
| `membership.read` | T | T | C | C | — | — | — | — | C | T |
| `membership.manage` | T | T | — | — | — | — | — | — | — | — |
| `role.read` | T | T | C | C | — | — | — | — | — | T |
| `role.manage` | T | T | — | — | — | — | — | — | — | — |
| `role.assign` | T | T | — | — | — | — | — | — | — | — |
| `module.read` | T | T | C | C | — | C | C | C | C | T |
| `module.manage` | T | T | — | — | — | — | — | — | — | — |
| `config.read` | T | T | C | C | — | C | C | C | C | T |
| `config.manage` | T | T | — | — | — | — | — | — | — | — |
| `audit.read` | T | T | C | — | — | — | — | — | — | T |
| `export.create` | T | T | C | C | — | C | — | — | — | — |
| **Katalog & pricing** | | | | | | | | | |
| `catalog.read` | T | T | C | C | W | C | C | C | C | T |
| `catalog.manage` | T | T | — | C | — | C | — | C | — | — |
| `catalog.media.manage` | T | T | — | C | — | — | — | C | — | — |
| `pricing.read` | T | T | C | C | — | C | — | C | C | T |
| `pricing.manage` | T | T | — | — | — | — | — | C | — | — |
| `pricing.approve` | T | — | C | — | — | — | — | — | — | — |
| `promotion.read` | T | T | C | C | — | — | — | C | C | T |
| `promotion.manage` | T | T | — | — | — | — | — | C | — | — |
| **Storefront, CMS, customer** | | | | | | | | | |
| `storefront.read` | T | T | C | C | — | — | — | C | C | T |
| `storefront.manage` | T | T | — | — | — | — | — | C | — | — |
| `storefront.domain.manage` | T | T | — | — | — | — | — | — | — | — |
| `cms.read` | T | T | C | C | — | — | — | C | C | T |
| `cms.manage` | T | T | — | — | — | — | — | C | — | — |
| `cms.publish` | T | T | — | — | — | — | — | C | — | — |
| `customer.read` | T | T | C | C | — | — | — | C | C | T |
| `customer.manage` | T | T | — | — | — | — | — | — | C | — |
| `customer.dataRequest.manage` | T | T | — | — | — | — | — | — | C | — |
| **Order & pembayaran** | | | | | | | | | |
| `order.read` | T | T | C | C | W | C | — | C | C | T |
| `order.manage` | T | T | — | — | — | — | — | — | C | — |
| `order.cancel` | T | T | C | — | — | — | — | — | C | — |
| `order.createManual` | T | T | — | — | — | — | — | — | C | — |
| `payment.read` | T | T | C | — | — | C | — | — | C | T |
| `payment.proof.review` | T | T | C | — | — | — | — | — | — | — |
| `payment.recordReceipt` | T | — | C | — | — | — | — | — | — | — |
| `payment.rejectProof` | T | — | C | — | — | — | — | — | — | — |
| `payment.bankStatement.import` | T | — | C | — | — | — | — | — | — | — |
| `refund.read` | T | T | C | — | — | — | — | — | C | T |
| `refund.approve` | T | — | C | — | — | — | — | — | — | — |
| `refund.markPaid` | T | — | C | — | — | — | — | — | — | — |
| `fulfillment.read` | T | T | C | C | W | — | — | — | C | T |
| `fulfillment.allocate` | T | T | — | C | W | — | — | — | — | — |
| `fulfillment.pack` | T | T | — | C | W | — | — | — | — | — |
| `fulfillment.handOver` | T | T | — | C | W | — | — | — | — | — |
| `shipment.book` | T | T | — | C | W | — | — | — | C | — |
| `shipment.markDelivered` | T | T | — | C | W | — | — | — | C | — |
| `returns.read` | T | T | C | C | W | — | — | — | C | T |
| `returns.approve` | T | T | C | — | — | — | — | — | C | — |
| `returns.receive` | T | T | — | C | W | — | — | — | — | — |
| `returns.inspect` | T | T | — | C | W | — | — | — | — | — |
| **Inventory & costing** | | | | | | | | | |
| `inventory.read` | T | T | C | C | W | C | C | C | C | T |
| `inventory.cost.read` | T | — | C | C | — | — | — | — | — | T |
| `inventory.cost.set` | T | — | C | C | — | — | — | — | — | — |
| `inventory.warehouse.manage` | T | — | — | C | — | — | — | — | — | — |
| `inventory.adjustment.create` | T | — | — | C | — | — | — | — | — | — |
| `inventory.adjustment.approve` | T | — | C | C | — | — | — | — | — | — |
| `inventory.stockCount.create` | T | — | — | C | W | — | — | — | — | — |
| `inventory.stockCount.submit` | T | — | — | C | W | — | — | — | — | — |
| `inventory.stockCount.approve` | T | — | C | C | — | — | — | — | — | — |
| `inventory.stockCount.post` | T | — | C | C | — | — | — | — | — | — |
| `inventory.transfer.manage` | T | — | — | C | — | — | — | — | — | — |
| `inventory.transfer.dispatch` | T | — | — | C | W | — | — | — | — | — |
| `inventory.transfer.receive` | T | — | — | C | W | — | — | — | — | — |
| `inventory.transfer.discrepancy.report` | T | — | — | C | W | — | — | — | — | — |
| `inventory.transfer.discrepancy.approve` | T | — | C | C | — | — | — | — | — | — |
| `inventory.transfer.recall` | T | — | — | C | — | — | — | — | — | — |
| `inventory.transfer.receipt.reverse` | T | — | C | C | — | — | — | — | — | — |
| `inventory.reconciliation.run` | T | — | C | C | — | — | — | — | — | — |
| `inventory.reconciliation.read` | T | T | C | C | — | — | — | — | — | T |
| `inventory.projection.rebuild` | T | — | — | — | — | — | — | — | — | — |
| **Purchasing** | | | | | | | | | |
| `purchasing.read` | T | T | C | C | — | C | C | — | — | T |
| `purchasing.po.manage` | T | — | — | C | — | C | — | — | — | — |
| `purchasing.po.approve` | T | — | C | C | — | — | — | — | — | — |
| `purchasing.receipt.post` | T | — | — | C | W | C | — | — | — | — |
| `purchasing.bill.manage` | T | — | C | — | — | C | — | — | — | — |
| `purchasing.bill.approveVariance` | T | — | C | — | — | — | — | — | — | — |
| `purchasing.payment.record` | T | — | C | — | — | — | — | — | — | — |
| **Akuntansi & pajak** | | | | | | | | | |
| `accounting.read` | T | T | C | — | — | — | — | — | — | T |
| `accounting.journal.createManual` | T | — | C | — | — | — | — | — | — | — |
| `accounting.journal.approve` | T | — | C | — | — | — | — | — | — | — |
| `accounting.journal.reverse` | T | — | C | — | — | — | — | — | — | — |
| `accounting.mapping.manage` | T | — | C | — | — | — | — | — | — | — |
| `accounting.period.startClosing` | T | — | C | — | — | — | — | — | — | — |
| `accounting.period.close` | T | — | C | — | — | — | — | — | — | — |
| `accounting.period.reopen` | T | — | — | — | — | — | — | — | — | — |
| `accounting.openingBalance.import` | T | — | C | — | — | — | — | — | — | — |
| `accounting.openingBalance.approve` | T | — | C | — | — | — | — | — | — | — |
| `accounting.openingBalance.post` | T | — | C | — | — | — | — | — | — | — |
| `accounting.export.create` | T | — | C | — | — | — | — | — | — | — |
| `tax.profile.manage` | T | — | C | — | — | — | — | — | — | — |
| `tax.profile.approve` | T | — | — | — | — | — | — | — | — | — |
| `tax.vat.activate` | T | — | C | — | — | — | — | — | — | — |
| `tax.vat.deactivate` | T | — | C | — | — | — | — | — | — | — |
| `tax.export.create` | T | — | C | — | — | — | — | — | — | — |
| `postingPolicy.approve` | T | — | — | — | — | — | — | — | — | — |
| **Notifikasi, analytics, produksi** | | | | | | | | | |
| `notifications.template.read` | T | T | C | C | — | — | — | C | C | T |
| `notifications.template.manage` | T | T | — | — | — | — | — | C | — | — |
| `analytics.read` | T | T | C | — | — | — | — | C | — | T |
| `analytics.consent.read` | T | T | — | — | — | — | — | C | — | T |
| `manufacturing.read` | T | T | C | C | W | C | C | — | — | T |
| `manufacturing.manage` | T | — | — | C | — | — | C | — | — | — |

### 3.3 Aturan yang mengikat matriks ini

1. **`accounting.period.reopen` hanya Owner.** Ini satu-satunya permission akuntansi yang tidak dimiliki Finance. Alasan: membuka periode tertutup mengubah laporan yang mungkin sudah dilaporkan; keputusan itu milik pemilik bisnis, bukan operator.
2. **`tax.profile.approve` dan `postingPolicy.approve` hanya Owner.** Sesuai 3.1.7.8 dan 3.1.15.11 — pengesahan tidak boleh dilakukan orang yang menyiapkan.
3. **`inventory.projection.rebuild` hanya Owner.** Default 10.6 menyebut "default hanya Owner"; matriks ini mengunci default itu.
4. **Tenant Administrator tidak punya permission posting apa pun.** Ia mengelola akses, bukan uang. Bila satu orang harus melakukan keduanya, ia diberi dua role — dan itu terlihat di audit.
5. **Read-only Auditor tidak punya satu pun permission tulis**, termasuk `export.create`. Auditor membaca; export adalah tindakan yang memindahkan data keluar.
6. **Warehouse Operator dibatasi `WAREHOUSE`**, bukan `COMPANY`. Ia hanya melihat stok dan order di gudangnya. Role ini di-assign dengan scope `WAREHOUSE`; assignment lebih luas ditolak (§1, #102).
7. **Marketing tidak punya `pricing.approve`.** Ia mengusulkan harga; Finance/Owner menyetujui (R2).

## 4. Role platform (FR-020)

| Permission | Platform Super Admin | Platform Support | Platform Billing |
|---|---|---|---|
| `platform.tenant.read` | ✓ | ✓ | ✓ |
| `platform.tenant.provision` | ✓ | — | — |
| `platform.tenant.setStatus` | ✓ | — | — |
| `platform.entitlement.set` | ✓ | — | ✓ |
| `platform.supportGrant.request` | ✓ | ✓ | — |
| `platform.breakGlass.resetMfa` | ✓ (butuh 2 orang) | — | — |
| `platform.event.replay` | ✓ | — | — |
| `platform.billing.read` | ✓ | — | ✓ |

**Pemisahan yang ditegakkan schema, bukan konvensi:**

- Role platform ada di `platform_roles`, bukan `roles`. Tidak ada FK dari `role_assignments` ke `platform_roles`, jadi role platform **tidak bisa** diberikan dalam konteks tenant.
- Sebaliknya, `platformProcedure` hanya membaca `platform_role_assignments`; role tenant tidak memberi akses platform.
- `platform.breakGlass.resetMfa` mensyaratkan **dua** `platform_role_assignments` aktif berbeda pada `break_glass_events` (12.3). Satu orang dengan permission ini tetap tidak bisa melakukannya sendiri.

## 5. Aksi sensitif (3.1.2.4) — wajib audit + maker-checker

| Aksi | Permission | Approver ≠ pembuat | Catatan |
|---|---|---|---|
| Verifikasi pembayaran | `payment.recordReceipt` | Tidak (satu langkah) | Audit wajib |
| Approval refund | `refund.approve` | Ya | |
| Jurnal manual | `accounting.journal.createManual` + `.approve` | Ya (bila `accounting.manual_journal_requires_approval`) | |
| Reversal jurnal | `accounting.journal.reverse` | Ya | |
| Adjustment inventory | `inventory.adjustment.create` + `.approve` | Ya (bila `inventory.adjustment_requires_approval`) | |
| Approval discrepancy transfer | `inventory.transfer.discrepancy.approve` | Ya (bila `transfer.discrepancy_requires_approval`) | |
| Approval varians harga supplier | `purchasing.bill.approveVariance` | Ya | |
| Posting ke periode `CLOSING` | `accounting.period.startClosing` + izin khusus | Ya | |
| Period close/reopen | `accounting.period.close` / `.reopen` | Ya | |
| Posting saldo awal | `accounting.openingBalance.post` | Ya | |
| Rebuild proyeksi | `inventory.projection.rebuild` | Tidak | Audit wajib |
| Perubahan mapping akun | `accounting.mapping.manage` | Ya | |
| Aktivasi/deaktivasi modul pajak | `tax.vat.activate` / `.deactivate` | Ya | |
| Kredensial integrasi | `integration.credentials.manage` | Ya | R3 |
| Perubahan role/membership | `role.assign` / `membership.manage` | Tidak | Audit wajib |
| Export data | `export.create` | Tidak | Audit wajib |

**Pengecualian satu approver** (3.1.2.4): bila company hanya punya **satu** user aktif yang memegang permission approve, self-approval diizinkan, ditandai `SELF_APPROVED` di `audit_logs.flags`, dan muncul di laporan audit bulanan. Ini bukan pelonggaran diam-diam — ia terlihat.

## 6. Uji (R0-17)

| ID | Uji |
|---|---|
| P-01 | Setiap dari 10 template role dapat dibuat dan menghasilkan set permission yang sama dengan matriks |
| P-02 | Role platform tidak dapat di-assign lewat `rbac.assignment.grant` |
| P-03 | User dengan role `FINANCE` pada company A tidak bisa memakai permission yang sama di company B |
| P-04 | `OWN_RECORD` menolak record milik user lain walaupun scope company cocok |
| P-05 | `WAREHOUSE` scope menolak resource di gudang lain |
| P-06 | Auditor tidak bisa memanggil satu pun mutation |
| P-07 | Tenant Administrator tidak bisa memanggil `payment.recordReceipt` |
| P-08 | `accounting.period.reopen` ditolak untuk Finance |
| P-09 | Tenant Admin tidak bisa membuat role berisi `payment.recordReceipt` — batas 1a DEF-14 (ADR-0032) |
| P-10 | Tenant Admin tidak bisa menetapkan role yang melebihi dirinya — batas 1b DEF-14 (ADR-0032) |
| P-11 | Pencabutan permission pembuat tidak mengubah role yang sudah ada — batas 4 DEF-14 (ADR-0032) |

## 7. Penegakan DEF-14 — role kustom tidak boleh melebihi pembuatnya

Dikonfirmasi Backend Architect 2026-12-11. Lima batas yang mengikat (dikunci di ADR-0032):

1. **Dua titik penegakan.** (a) Saat membuat/mengubah role: himpunan permission yang dimasukkan ⊆ himpunan permission pembuat. (b) Saat menetapkan role: pembuat tidak bisa menetapkan role yang melebihi dirinya.
2. **Dibandingkan pada scope yang sama, bukan hanya key.** `payment.recordReceipt` pada scope `COMPANY` ≠ ada scope `TENANT`. Perbandingan memakai pasangan `(permission_key, scope)`.
3. **`OWNER` dikecualikan hanya untuk tenant-nya sendiri**, tidak pernah untuk platform.
4. **Tidak ada kaskade surut.** Pencabutan permission pembuat **tidak** mencabut permission role yang sudah dibuat. Ini dinyatakan eksplisit supaya tidak menjadi bug.
5. **Role `is_system`/`is_template` tidak bisa diubah permission-nya oleh non-`OWNER`.**

Uji: P-09, P-10, P-11.

## 8. Ambiguitas

| ID | Temuan | Usulan |
|---|---|---|
| DEF-14 | 3.1.2.3 menyebut "role kustom boleh dibuat dari permission yang tersedia" tetapi tidak menetapkan apakah role kustom boleh melebihi role pembuatnya | **DIPUTUSKAN: tidak boleh.** Dikonfirmasi Backend Architect 2026-12-11; dikunci di ADR-0032. Penegakan di dua titik + lima batas — lihat §7 |
| DEF-15 | Tidak ada daftar resmi permission di dokumen; 10.5 hanya menyebut peran per procedure | **DISAHKAN sebagai baseline R0** oleh Backend Architect 2026-12-11, bersyarat setelah B2 + M2 selesai. Katalog §2 menjadi sumber kebenaran tunggal; key baru wajib lewat registry + ADR |
| DEF-16 | `Production Manager` [R5] dimasukkan ke 10 template tetapi rilisnya R5 | **DIPUTUSKAN Owner 2026-12-15; dikunci di ADR-0041.** Template `Production Manager` **ada di R0** sebagai salah satu dari 10 template role tenant; permission `manufacturing.*` **tidak aktif** karena modul `manufacturing` berstatus `DISABLED` dengan `availableFrom: 'R5'`. Saat R5 tiba cukup mengubah `module_settings.state` — tidak ada migrasi role. Isi §3.1/§3.2 tidak berubah |
| DEF-17 | Tidak jelas apakah `audit.read` untuk Finance mencakup audit tenant-level atau hanya company | **DIPUTUSKAN Owner 2026-12-15; dikunci di ADR-0041.** Finance memegang `audit.read` pada scope **`COMPANY`**, bukan `TENANT`; `Read-only Auditor` tetap `TENANT`. Finance **tidak** mendapat akses audit lintas company. Isi §3.1/§3.2 tidak berubah |
