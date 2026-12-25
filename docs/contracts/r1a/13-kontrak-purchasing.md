# Kontrak R1a — 13 Purchasing dasar dan tagihan kurir (S8)

> Bagian dari kontrak slice R1a. Sumber perilaku: [3.1.13](../../requirements/13-purchasing.md), [3.1.10.5](../../requirements/10-fulfillment-pengiriman.md), [3.1.4](../../requirements/04-katalog-uom.md), [3.1.12.4](../../requirements/12-inventory.md), [3.1.14](../../requirements/14-costing.md), [3.1.15.4 P-08, P-09, P-10, P-15](../../requirements/15-akuntansi.md), matriks R0 [`05`](../r0/05-matriks-permission.md), kontrak [`04`](04-erd-inventory.md), [`06`](06-erd-akuntansi.md), [`11`](11-kontrak-fulfillment.md), [`12`](12-kontrak-refund.md). FR: FR-079 (sisa), FR-080, FR-098, FR-099, FR-101. Bila kontrak ini bertentangan dengan sumber itu, sumbernya yang berlaku dan pertentangannya dicatat sebagai DEF di [`03`](03-doc-defects-r1a.md).
>
> Status: **disetujui pemilik** (#200); §10 disetujui sebagai DEC-R1A-69–76. Keputusan pemilik produk 2026-12-25:
>
> - DEC-R1A-62: pembayaran supplier barang selama R1a dicatat dengan jurnal manual ke Uang Muka Pembelian; bill barang tetap R1b (§5.4).
> - DEC-R1A-63: selama R1a harga PO adalah harga yang benar-benar dibayar, termasuk PPN bila ada (§3.2).
> - DEC-R1A-64: pembuat PO boleh menyetujui PO-nya sendiri; tercatat di audit (§3.3).
> - DEC-R1A-65: pengiriman kurir pertama memakai titipan walau gagal; kirim ulang menjadi beban penjual (§7.1).
> - DEC-R1A-66: "Diantar toko" yang sudah terkirim dianggap tanpa tagihan; untuk kurir lain Finance dapat menandai "tidak akan ditagih" dengan alasan. Sisa titipan lalu otomatis menjadi surplus (§7.2, §7.3).
> - DEC-R1A-67: pembalikan penerimaan barang masuk S8 dengan syarat 3.1.14.6 (§5.3).
> - DEC-R1A-68: S8 dipecah S8a dan S8b; operator gudang menerima barang tanpa melihat harga beli; tagihan kurir dapat di-void selama belum ada pembayaran, beserta jurnal dan titipannya.

## 0. Lingkup

| Bagian | S8a | S8b | Lain |
|---|---|---|---|
| Supplier, termasuk tipe `COURIER` | ✔ | | |
| PO, persetujuan, penutupan, pembatalan | ✔ | | |
| Penerimaan barang (P-08) dan pembalikannya, laporan GRNI terbuka | ✔ | | |
| Tagihan kurir (P-09: S-02, S-05, S-08), void | | ✔ | |
| Penutupan titipan (P-15, S-06), laporan titipan terbuka | | ✔ | |
| Pembayaran supplier (P-10), laporan utang terbuka | | ✔ | |
| Bill saldo awal (`OPENING`) | | | S10; dibayar dengan procedure S8b |
| Bill barang, 3-way match, varians harga, baris beban, retur supplier | | | R1b |
| `VAT_INPUT`, `tax_creditable = true` | | | R1b, bersama `tax.vat` |
| Landed cost | | | R2 |

## 1. Batas modul dan urutan lock

- Purchasing memiliki semua tabel §2 kecuali tabel titipan. Purchasing memanggil Catalog (SKU, UOM), Inventory (`postInventory`), Accounting, dan Order.
- Order menyediakan kunci order dan meneruskan titipan ke Fulfillment, sama seperti untuk Payment (`12` §1). Purchasing tidak membaca `orders`, `shipments`, atau `shipping_pass_through_entries` langsung. Architecture 7.4 diperbarui.
- Order dan Fulfillment tidak memanggil Purchasing. Karena itu tagihan aktif setiap shipment dan tanda "tidak akan ditagih" disimpan Fulfillment (§2.3).

| Alur | Urutan lock |
|---|---|
| Penerimaan dan pembalikan | `purchase_orders` → `goods_receipts` → urutan `postInventory` (`04` §5.7) |
| Tagihan kurir dan void | `supplier_bills` → `orders` (urut id) → shipment (urut id) → periode dan `assertPolicyApproved` → mapping → counter jurnal |
| Pembayaran dan pembalikannya | `supplier_bills` → `supplier_payments` → periode → mapping → counter jurnal |
| Job penutupan; tanda "tidak akan ditagih" (hanya sampai shipment) | `orders` → shipment → periode → mapping → counter jurnal |

Semua mapping yang dibutuhkan satu transaksi dikunci dengan `lockJournalMappings` sebelum jurnal pertama (`11` §1.2 butir 6); ini berlaku untuk void yang membalik P-09 dan P-15 sekaligus. Alur order, payment, dan refund tidak pernah mengunci `supplier_bills`, sehingga tidak ada siklus.

## 2. Data

Semua tabel: `tenant_id`, `company_id`, RLS company `FORCE`, FK komposit company, dan grant `app_rw` minimal per kolom. Tanpa `BYPASSRLS`, `SECURITY DEFINER`, atau permission baru.

### 2.1 S8a (migration `0025_purchasing`)

| Tabel | Isi dan aturan |
|---|---|
| `suppliers` | `supplier_type` `GOODS`/`COURIER` (tidak dapat diubah), `name` 2–120 (unik tanpa beda huruf besar per company dan tipe), `contact_name`, `phone`, `email`, `address`, `tax_id` (opsional), `payment_term_days` 0–365 (default 0), `status` `ACTIVE`/`INACTIVE`, `updated_at`. Tidak dihapus |
| `supplier_bank_accounts` | Append-only dengan `version`; `bank_name`, `account_number`, `account_holder` dengan batas sama dengan `12` §2.2 |
| `purchase_orders` | `po_number`, `supplier_id` (tipe `GOODS`), `status`, `order_date`, `expected_date`, `note`, pelaku dan waktu persetujuan, pembatalan, dan penutupan, `status_reason`, `updated_at` |
| `purchase_order_lines` | `line_no`, `sku_id`, `warehouse_id`, `purchase_uom_id`, `base_uom_id`, `conversion_to_base` `NUMERIC(20,6)` > 0 (1 bila satuannya base UOM), `quantity` `NUMERIC(20,6)` > 0, `unit_price` `NUMERIC(19,4)` ≥ 0, `tax_creditable` (wajib `false` di R1a), `quantity_received` ≥ 0 |
| `goods_receipts` | `receipt_number`, `purchase_order_id`, `warehouse_id`, `status` `POSTED`/`REVERSED`, `document_date`, `delivery_note` (nomor surat jalan, opsional), `note`, `total_value`, `inventory_posting_id`, `updated_at`; `reversal_posting_id`, `reversed_by`, `reversed_at`, `reversal_reason` terisi tepat saat `REVERSED` |
| `goods_receipt_lines` | Append-only; `purchase_order_line_id` (FK memuat PO dan gudang yang sama), `quantity`, `quantity_base`, `unit_cost_base` `NUMERIC(24,8)`, `value` `NUMERIC(19,4)` |

- Nomor: `PO-YYYY-` dan `GR-YYYY-` dari `document_sequences`.
- **INV-C2** (`01` §4): `base_uom_id` SKU yang dipakai baris PO tidak dapat diubah; dijaga FK baris PO ke `skus (id, base_uom_id)`, sehingga Catalog tidak perlu memanggil Purchasing. Membuat, mengubah, dan menyetujui PO mengunci SKU-nya dengan `lockSkusForInventory` (`FOR SHARE`) dan membandingkan base UOM, sehingga perubahan yang bersamaan tidak lolos.
- Kolom isi PO hanya berubah saat `DRAFT`. Penjaga transisi §3.1 di trigger [K]. Constraint trigger tertunda memeriksa `quantity_received` = Σ penerimaan `POSTED` dan status PO sesuai qty [K]. Baris penerimaan hanya dapat ditulis di transaksi yang membuat dokumennya, dan jumlahnya = `total_value` [K]. `DELETE` ditolak untuk semua tabel, kecuali baris PO dan baris bill saat dokumennya `DRAFT`.

### 2.2 S8b (migration `0026_supplier_bills`)

| Tabel | Isi dan aturan |
|---|---|
| `supplier_bills` | `bill_type` `COURIER`/`OPENING` (S10), `supplier_id`, `bill_number` 1–60, `bill_date`, `due_date` ≥ `bill_date`, `total` > 0, `amount_paid` 0..`total`, `status` `DRAFT`/`POSTED`/`PARTIALLY_PAID`/`PAID`/`VOID`, `journal_entry_id`, `void_journal_id`, pelaku, `void_reason`, `updated_at` |
| `supplier_bill_lines` | `line_no`, `shipment_id`, `order_id`, `charge_kind` (`MAIN` ongkir utama, `CORRECTION` koreksi berat atau tarif, `RETURN` biaya retur), `amount` `NUMERIC(19,4)` > 0; `pass_through_amount` dan `seller_amount` terisi saat diposting, jumlahnya = `amount`. Satu shipment maksimal sekali per jenis per bill |
| `supplier_payments` | `bill_id`, `cash_bank_account_id`, `paid_on`, `amount` > 0, `reference` 1–100, `supplier_bank_account_id` (versi rekening supplier saat dicatat; NULL bila belum ada), `journal_entry_id`, `status` `POSTED`/`REVERSED`, `reversal_journal_id`, pelaku dan alasan pembalikan, `updated_at` |

- Nomor bill unik per supplier (tanpa beda huruf besar) **untuk bill yang tidak `VOID`**, supaya tagihan yang salah input dapat dibuat ulang dengan nomor aslinya (DEF-R1A-110).
- `status` dan `amount_paid` dijaga trigger [K]: `amount_paid` = Σ pembayaran `POSTED`; `POSTED` bila 0, `PARTIALLY_PAID` bila di antaranya, `PAID` bila = `total`. `VOID` mensyaratkan `amount_paid = 0`.
- CHECK `bill_type`: `ON_HOLD_PRICE_VARIANCE` dan tipe barang ditambahkan di R1b.

### 2.3 Titipan (Fulfillment, migration `0026`)

- `shipment_charges`: satu baris per baris bill yang **diposting**: `shipment_id`, `order_id`, `bill_line_id`, `bill_number`, `charge_kind`, `pass_through_amount`, `voided_at` (NULL → waktu, sekali). Unik parsial `(shipment_id) WHERE charge_kind = 'MAIN' AND voided_at IS NULL` [K]. Bill `DRAFT` tidak menulis apa pun di sini, sehingga draft yang ditinggalkan tidak memengaruhi penagihan atau penutupan. Constraint trigger tertunda menjaga isinya sama dengan baris bill dan aktif tepat selama bill tidak `VOID`.
- Shipment **tertagih** = punya baris `MAIN` yang `voided_at`-nya NULL.
- `fulfillment_billing_waivers` (append-only, unik per fulfillment): `fulfillment_id`, `order_id`, `reason`, `waived_by`, `created_at`.
- `shipments` dan `fulfillments` tidak berubah, sehingga penjaga kolomnya (`0021`, `0023`) dan `expectedUpdatedAt` layar gudang tidak terpengaruh.
- `shipping_pass_through_entries.entry_type` ditambah `COURIER_BILL_VOIDED` dan `SURPLUS_REOPENED`, serta kolom `reversal_of_id` (unik; wajib tepat untuk kedua tipe itu, order dan jumlahnya sama dengan entri asal).

| Tipe | Tanda saldo | `source_type` | `shipment_id` |
|---|---|---|---|
| `COLLECTED` | + | `PAYMENT_RECEIPT` | NULL |
| `REFUNDED` | − | `REFUND` | NULL |
| `COURIER_BILLED` | − | `SUPPLIER_BILL_LINE` | wajib |
| `SURPLUS_CLOSED` | − | `PASS_THROUGH_CLOSURE` | NULL |
| `COURIER_BILL_VOIDED` | + | `SUPPLIER_BILL_LINE` | wajib |
| `SURPLUS_REOPENED` | + | `PASS_THROUGH_CLOSURE` | NULL |

Saldo titipan per order ≥ 0 dijaga constraint trigger tertunda [K].

## 3. Supplier dan PO (S8a)

### 3.1 Status PO

| Dari | Ke | Aturan |
|---|---|---|
| `DRAFT` | `APPROVED` | `purchasing.po.approve`; minimal satu baris |
| `DRAFT` | `CANCELLED` | `purchasing.po.manage` |
| `APPROVED` | `CANCELLED` | `purchasing.po.approve` dengan alasan; tidak ada penerimaan `POSTED` |
| `APPROVED`, `PARTIALLY_RECEIVED`, `RECEIVED` | `PARTIALLY_RECEIVED`, `RECEIVED`, `APPROVED` | Hanya akibat penerimaan atau pembalikannya: tidak ada yang diterima → `APPROVED`; semua baris `quantity_received ≥ quantity` → `RECEIVED`; selain itu `PARTIALLY_RECEIVED` |
| `PARTIALLY_RECEIVED`, `RECEIVED` | `CLOSED` | `purchasing.po.approve`; alasan wajib bila ada sisa qty, dan sisa per baris dicatat di audit |

`CLOSED` dan `CANCELLED` terminal. Pembalikan penerimaan pada PO `CLOSED` diizinkan dan statusnya tetap `CLOSED`.

### 3.2 Baris PO

- Supplier `ACTIVE` saat PO dibuat, diubah, dan disetujui.
- SKU `ACTIVE` dan `track_inventory = true`; gudang `PHYSICAL` `ACTIVE`. Satu PO boleh memuat beberapa gudang, dan SKU yang sama lebih dari sekali (misalnya barang bonus dengan harga 0).
- Konversi diisi dari `sku_uom_conversions` sebagai default, boleh diubah, dan disimpan sebagai snapshot (`01` K-5).
- `quantity × conversion_to_base` wajib tepat dalam 6 desimal; selain itu `VALIDATION_FAILED` `QUANTITY_PRECISION`, karena quantity tidak dibulatkan (3.1.14.4).
- **Harga (DEC-R1A-63):** label "Harga per satuan beli, termasuk PPN bila ada". Company R1a selalu non-PKP (A-07), sehingga PPN supplier tidak dapat dikreditkan dan menjadi bagian harga perolehan. Aturan "sebelum pajak" berlaku sejak `tax.vat` aktif di R1b.

### 3.3 Persetujuan

Permission-nya `purchasing.po.approve` (DEF-R1A-103). Pembuat boleh menyetujui (DEC-R1A-64). Audit `purchase_order.approved` memuat `selfApproved`, tanpa flag `SELF_APPROVED`: flag itu khusus pengecualian aturan dua orang (3.1.2.4), yang tidak berlaku untuk PO. PO `APPROVED` tidak dapat diubah; perubahan = batalkan lalu buat baru.

## 4. Procedure S8a

| Procedure | Permission | Aturan |
|---|---|---|
| `purchasing.supplier.list` / `.get` | `purchasing.read` | Rekening disamarkan; lengkap di `.get` hanya untuk pemegang `purchasing.payment.record` |
| `purchasing.supplier.create` / `.update` | `purchasing.po.manage` atau `purchasing.bill.manage` | Tanpa rekening |
| `purchasing.supplier.setBankAccount` | `purchasing.payment.record` | Versi baru; `expectedUpdatedAt`, tanpa `idempotencyKey` (alasan sama dengan DEC-R1A-61; DEF-R1A-114) |
| `purchasing.po.list` / `.get` | `purchasing.read` | Filter status, supplier, awalan nomor; kursor |
| `purchasing.po.create` / `.update` / `.cancel` | `purchasing.po.manage` (`.cancel` dari `APPROVED`: `.po.approve`) | 1–200 baris; `.update` mengganti seluruh isi `DRAFT` |
| `purchasing.po.approve` / `.close` | `purchasing.po.approve` | §3.1 |
| `purchasing.receipt.openOrders` | `purchasing.receipt.post` | PO `APPROVED`/`PARTIALLY_RECEIVED` dengan sisa baris untuk gudang dalam scope: nomor PO, supplier, nomor baris, SKU, satuan, konversi, sisa, dan `updatedAt` PO untuk `receipt.post`. **Tanpa harga** |
| `purchasing.receipt.post` | `purchasing.receipt.post` | §5 |
| `purchasing.receipt.list` / `.get` | `purchasing.read` atau `purchasing.receipt.post` | Nilai dan biaya hanya untuk pemegang `purchasing.read`; scope `W` hanya melihat gudangnya |
| `purchasing.receipt.reverse` | `purchasing.po.approve` | §5.3 |
| `purchasing.report.openGrni` | `purchasing.read` | §8; terlama dulu, dengan total seluruh laporan |
| `purchasing.report.exportOpenGrni` | `purchasing.read` dan `accounting.export.create` | CSV §8; mutation tRPC tanpa `idempotencyKey`, setiap unduhan menulis audit `report.exported` |

- Mutation selain `setBankAccount` membawa `idempotencyKey`. Mutation atas dokumen yang ada membawa `expectedUpdatedAt` (`CONFLICT` `STALE_PURCHASE_ORDER`, `STALE_RECEIPT`, `STALE_SUPPLIER`; S8b: `STALE_BILL`, `STALE_PAYMENT`).
- Status lain → `INVALID_STATE_TRANSITION`. Data company lain, atau gudang di luar scope → `NOT_FOUND`. Permission diperiksa sebelum validasi.
- `purchasing.read`, `.po.*`, `.bill.*`, dan `.payment.record` hanya berlaku pada scope company ke atas. Operator gudang tidak punya `purchasing.read`, sehingga ia memakai `receipt.openOrders` (DEF-R1A-108).
- Audit untuk setiap mutation, tanpa nomor rekening dan teks bebas. Event: `purchase_order.approved`, `goods_receipt.posted`, `goods_receipt.reversed` (`{receiptId, purchaseOrderId, warehouseId}`, tanpa nilai).

## 5. Penerimaan barang (S8a)

### 5.1 Posting

Satu dokumen = satu PO, satu gudang, 1–200 baris, langsung `POSTED`. Satu transaksi:

1. Kunci PO; status `APPROVED`/`PARTIALLY_RECEIVED`, versi cocok. Supplier `INACTIVE` tidak menghalangi penerimaan PO yang sudah disetujui.
2. Setiap baris: qty > 0 dalam satuan beli, dan ≤ (`quantity − quantity_received`) × (1 + `purchasing.over_receipt_tolerance_pct` / 100). Melebihi → kode `OVER_RECEIPT` (409, api.md 10.3) dengan batasnya. Baris yang sisanya ≤ 0 selalu ditolak. Satu baris PO maksimal sekali per dokumen.
3. `quantity_base = quantity × conversion_to_base` (tepat, §3.2), `value = ROUND(quantity × unit_price, 4)`, `unit_cost_base = ROUND(unit_price / conversion_to_base, 8)`.
4. `postInventory` `RECEIPT` dengan `RECEIPT_IN` ke lokasi default, atau lokasi `ACTIVE` lain yang dipilih per baris. Baris dengan gudang, lokasi, dan SKU sama **digabung** menjadi satu movement (qty dan nilai dijumlahkan), karena mesin menolak movement ganda (`04` §5) dan pembalikannya (DEF-R1A-22).
5. Port produksi (`04` §5.6): `RECEIPT` → satu jurnal **P-08**, Debit `INVENTORY` (gudang), Kredit `GRNI`, sebesar Σ `value`; nilai 0 → `NO_GL_IMPACT`. Gerbang kebijakan dan periode `CURRENT` sama dengan `ADJUSTMENT`.
6. `quantity_received` dan status PO diperbarui.

`order_date` ≤ hari ini. `document_date` ≤ hari ini (default hari ini) dan ≥ `order_date`; periode tetap dari waktu posting (ADR-017). Posting ke periode `CLOSING` (FR-107) adalah R1b.

### 5.2 Respons untuk operator gudang

`receipt.post`, `openOrders`, `list`, dan `get` tidak memuat harga, nilai, total, atau jurnal bagi pengguna tanpa `purchasing.read`, termasuk di pesan error.

### 5.3 Pembalikan (DEC-R1A-67)

- Seluruh dokumen sekaligus, dengan alasan 3–500 karakter; `POSTED → REVERSED`. Memakai `postInventory` `REVERSAL`; port mengizinkan `RECEIPT` sebagai posting asal dan membalik P-08.
- Syarat 3.1.14.6 ditegakkan mesin: tidak ada movement keluar dari pool sejak penerimaan, dan stok tersedia ≥ qty; selain itu `REVERSAL_NOT_ALLOWED`. Layar menjelaskan pilihan sisanya: adjustment memperbaiki stok, sedangkan `GRNI`-nya tetap terbuka sampai ada jalur di R1b (DEF-R1A-115).
- **Pembalikan lain tidak dihitung sebagai movement keluar.** Movement `REVERSAL` atas transaksi masuk mengeluarkan qty dan nilai persis sebesar yang dimasukkannya, jadi nilai penerimaan ini tetap utuh di pool. Tanpa aturan ini, dua salah input pada SKU yang sama tidak dapat dibalik keduanya; dengan aturan ini keduanya dapat dibalik dalam urutan mana pun.
- **Average cost setelah pool kosong.** Biasanya average terakhir disimpan (3.1.14.3 butir 5). Bila pembalikan penerimaan mengosongkan pool, average dipulihkan ke `average_cost_after` baris ledger terakhir yang bukan pembalikan dan belum dibalik; bila tidak ada, average 0 dan pool diperlakukan belum pernah punya average cost, sehingga adjustment masuk berikutnya meminta unit cost. Tanpa ini, harga yang salah ketik terus dipakai menilai opname.
- `ADJUSTMENT_IN` yang diposting di antara penerimaan salah dan pembalikannya tetap bernilai average saat itu; itu akibat urutan posting (3.1.14.8). Layar pembalikan memperingatkan bila ada, dan koreksinya lewat adjustment.
- `quantity_received` dikurangi dan status PO dihitung ulang (§3.1).

### 5.4 Pembayaran supplier barang selama R1a (DEC-R1A-62)

`GRNI` adalah control account dan bill barang baru ada di R1b (FR-101). Pembayaran dicatat dengan jurnal manual: Debit `1-1600` Uang Muka Pembelian, Kredit bank. Saat bill R1b dibayar, uang muka itu dibalik dengan jurnal manual. Layar PO menampilkan petunjuk ini. Laporan GRNI terbuka (§8) menjadi bahan rekonsiliasi akuntan (3.1.13.1).

## 6. Tagihan kurir (S8b)

| Procedure | Permission | Aturan |
|---|---|---|
| `purchasing.bill.list` / `.get` | `purchasing.read` | Filter status, supplier, jatuh tempo |
| `purchasing.bill.matchShipments` | `purchasing.bill.manage` | Sampai 200 resi → shipment, order, kurir, status, sudah ditagih di bill mana; resi tidak dikenal atau ganda ditandai. `SELF` tidak ikut. Mutation tRPC tanpa `idempotencyKey` walau hanya membaca, karena 200 resi melebihi panjang URL query; sama untuk `preview` |
| `purchasing.bill.saveDraft` | `purchasing.bill.manage` | Buat atau ganti seluruh isi `DRAFT`; 1–200 baris; memperingatkan shipment yang juga ada di draft lain (`alsoInDrafts`). Jumlah baris boleh belum sama dengan `total` sampai diposting |
| `purchasing.bill.preview` | `purchasing.bill.manage` | Pembagian §7.1 tanpa menulis; baris bermasalah diberi kode yang sama dengan penolakan `post` |
| `purchasing.bill.post` | `purchasing.bill.manage` | `DRAFT → POSTED` |
| `purchasing.bill.void` | `purchasing.bill.manage` | Alasan wajib; `DRAFT` atau `POSTED` tanpa pembayaran |
| `purchasing.fulfillment.waiveBilling` | `purchasing.payment.record` | §7.2 |
| `purchasing.payment.record` / `.reverse` | `purchasing.payment.record` | §6.2 |
| `purchasing.report.openPayables` / `.openPassThrough` dan `.exportOpenPayables` / `.exportOpenPassThrough` | `purchasing.read` | §8 |

### 6.1 Posting dan void

1. Supplier `COURIER` `ACTIVE` (kurir shipment yang berbeda hanya diperingatkan, karena satu tagihan dapat berasal dari agregator; supplier tidak menyimpan kode kurir, jadi peringatannya di layar SCR-024 dari nama kurir setiap baris); Σ baris = `total`, selain itu `VALIDATION_FAILED` `TOTAL_MISMATCH`. `bill_date` ≤ hari ini. `due_date` default `bill_date` + termin supplier. Jumlah adalah yang benar-benar ditagih, termasuk PPN bila ada.
2. Setiap shipment sudah pernah `BOOKED`; `SELF` ditolak. Status apa pun boleh, termasuk `CANCELLED`, karena kurir tetap dapat menagihnya.
3. Baris `MAIN` untuk shipment yang sudah tertagih → `CONFLICT` `SHIPMENT_ALREADY_BILLED` dengan nomor bill-nya. `CORRECTION` dan `RETURN` mensyaratkan shipment itu tertagih, di bill lain atau di bill yang sama; selain itu `VALIDATION_FAILED` `MAIN_CHARGE_REQUIRED`.
4. Order dikunci dan pembagian §7.1 dihitung ulang di bawah lock. Σ `COLLECTED` order harus sama dengan porsi ongkir P-01; bila tidak, `INTERNAL_ERROR` `PASS_THROUGH_MISMATCH` (`12` §2.4).
5. Jurnal **P-09** (`sourceType = 'SUPPLIER_BILL'`): Debit `SHIPPING_PASS_THROUGH` Σ `pass_through_amount`, Debit `SHIPPING_EXPENSE_SELLER` Σ `seller_amount`, Kredit `ACCOUNTS_PAYABLE` `total`; baris 0 dihilangkan. `document_date` = `bill_date`, periode `CURRENT`.
6. `shipment_charges` per baris dan entri `COURIER_BILLED` per baris dengan porsi titipan > 0. Penutupan §7.3 dilakukan job, sehingga tagihan dengan banyak order tidak menahan counter jurnal company untuk ratusan P-15.

**Void:** P-09 dibalik, entri `COURIER_BILL_VOIDED` ditulis, dan `shipment_charges.voided_at` diisi. Untuk order yang baris bill-nya memakai titipan dan titipannya sudah ditutup, penutupan itu ikut dibalik (§7.3); job menutupnya lagi setelah syaratnya terpenuhi. Order yang barisnya tidak memakai titipan tidak disentuh. Koreksi atau biaya retur di bill lain tetap berlaku, tetapi tidak membuat shipment tertagih: titipan menunggu tagihan utama pengganti.

**Jurnal pembalik** memakai sumber sendiri karena kunci sumber juga berlaku untuk pembalikan (`06` §1.7, §5.4): `SUPPLIER_BILL_VOID` (id bill), `SUPPLIER_PAYMENT_REVERSAL` (id pembayaran), dan `PASS_THROUGH_REOPEN` (id penutupan), dengan `posting_purpose` asal. `document_date` = hari ini, periode `CURRENT`.

Shipment dengan `shipment_charges` yang belum di-void tidak dapat dibatalkan (`shipment.cancel` → `CONFLICT` `SHIPMENT_BILLED`), karena pembatalan dapat mengubah pengiriman mana yang memakai titipan.

### 6.2 Pembayaran (FR-101)

- Bill `POSTED`/`PARTIALLY_PAID` tipe apa pun. `amount` ≤ `total − amount_paid`, selain itu `VALIDATION_FAILED` `OVERPAYMENT`. Rekening kas/bank `ACTIVE`; `paid_on` antara `bill_date` dan hari ini.
- Jurnal **P-10** (`sourceType = 'SUPPLIER_PAYMENT'`): Debit `ACCOUNTS_PAYABLE`, Kredit `BANK` rekening sumber; `document_date` = `paid_on`, periode `CURRENT`.
- **`.reverse`:** untuk salah input atau transfer yang kembali; alasan wajib, jurnal dibalik, `amount_paid` dan status dihitung ulang. Bill baru dapat di-void setelah semua pembayarannya dibalik.
- Event: `supplier_bill.posted`, `supplier_bill.voided`, `supplier_payment.recorded`, `supplier_payment.reversed`.

## 7. Titipan ongkir (S8b)

### 7.1 Pembagian (S-02, S-05, S-08; DEC-R1A-65)

- **Pengiriman pertama** satu fulfillment = shipment paling awal (`created_at`, `id`) yang bukan `CANCELLED` dan bukan `SELF`. "Diantar toko" dilewati supaya titipan tetap tersedia bila barang akhirnya dikirim lewat kurir.
- Baris `MAIN` dan `CORRECTION` untuk pengiriman pertama: `min(amount, saldo titipan terbuka order)` → titipan; sisanya → beban penjual. Baris lain (`RETURN`, kirim ulang, shipment `CANCELLED`) seluruhnya → beban penjual.
- Baris diproses menurut `line_no`, sehingga beberapa paket satu order memakai titipan yang sama secara berurutan. Hasilnya disimpan di baris bill dan tidak dihitung ulang, juga bila bill lain di-void.
- Order `PICKUP` tidak punya shipment. Retur dan free shipping belum ada di R1a.

### 7.2 Tanda "tidak akan ditagih" (DEC-R1A-66)

`purchasing.fulfillment.waiveBilling`, per fulfillment; alasan 3–500 karakter; audit `fulfillment.billing_waived`. Fulfillment harus `HANDED_OVER` milik order `FLAT_RATE`, pengiriman pertamanya belum tertagih, dan tidak ada shipment `BOOKED`/`IN_TRANSIT`. Ini mencakup:

- pengiriman pertama yang `DELIVERED`, `FAILED`, atau `RETURN_TO_SENDER`;
- hanya "Diantar toko" yang `FAILED` atau `RETURN_TO_SENDER`;
- barang diserahkan tanpa shipment, atau semua shipment-nya `CANCELLED`.

"Diantar toko" yang `DELIVERED` tanpa pengiriman kurir tidak memerlukan tanda (§7.3) dan ditolak. Penolakan memakai `BILLING_NOT_WAIVABLE`; tanda kedua `CONFLICT` `BILLING_ALREADY_WAIVED`.

Tanda itu tidak dapat dicabut. Bila tagihannya ternyata datang, bill tetap dapat diposting: sebelum penutupan ia memakai titipan, sesudahnya menjadi beban penjual dengan laba bersih yang sama. Bila bill itu di-void, tandanya tetap berlaku.

### 7.3 Penutupan (P-15, S-06)

Order ditutup bila saldo titipannya > 0 dan:

- statusnya `FULFILLED` atau `COMPLETED` (tidak ada barang yang masih akan dikirim); dan
- setiap fulfillment `HANDED_OVER` memenuhi salah satu: pengiriman pertamanya tertagih; ditandai §7.2; atau tidak punya pengiriman pertama dan shipment `SELF`-nya `DELIVERED`.

Kirim ulang tidak ditunggu karena tidak pernah memakai titipan.

- Jurnal **P-15**: Debit `SHIPPING_PASS_THROUGH`, Kredit `SHIPPING_PASS_THROUGH_SURPLUS` sebesar seluruh saldo, `sourceType = 'PASS_THROUGH_CLOSURE'` dengan id baru per penutupan, `document_date` hari ini. Entri `SURPLUS_CLOSED` dan event `shipping_pass_through.closed` (`{orderId, amount}`) di transaksi yang sama.
- Selalu dilakukan job `shipping.closePassThrough` setiap jam, per company, satu transaksi per order dengan `SKIP LOCKED`; syarat diperiksa ulang di bawah lock. Kandidat ditelusuri dengan kursor sampai habis. Dengan begitu pencatatan pengiriman dan tagihan tidak gagal atau tertahan karena penutupan.
- Aktornya `SYSTEM`. `JournalScope` sekarang hanya mengenal pengguna, sehingga mesin jurnal diperluas dengan jenis aktor: event `journal.posted` memakai `actor.type = 'SYSTEM'` dan `created_by` memakai id aktor sistem yang sudah dipakai job lain.
- **Pembalikan** hanya terjadi akibat void (§6.1): jurnal P-15 dibalik dan entri `SURPLUS_REOPENED` ditulis.
- `DELIVERED` `ASSUMED` yang kemudian dikoreksi tidak membuka penutupan kembali.

Lampiran C.3 (`accounting/posting-signoff-checklist.md`) wajib tereproduksi tepat: 4a/4b, variasi Rp23.000, dan langkah 5.

## 8. Laporan

| Laporan | Isi |
|---|---|
| GRNI terbuka | Penerimaan `POSTED`: supplier, PO, tanggal, nilai, umur hari; total. Sejak S10a juga GRNI saldo awal (`14` §6) |
| Utang terbuka | Bill `POSTED`/`PARTIALLY_PAID`: supplier, nomor, jatuh tempo, sisa, lewat berapa hari; total |
| Titipan terbuka | Order dengan saldo > 0: diterima, terpakai, saldo, umur, dan yang ditunggu (resi, tagihan, pengiriman) |

- Total setiap laporan = saldo GL akun kontrolnya [K] dalam uji. Pemeriksaan harian R-11 di S10.
- Unduh CSV memerlukan `accounting.export.create` selain `purchasing.read`, diaudit, dan memakai batas baris serta pelindung formula yang sama dengan ekspor akuntansi (`06` §8). Tanpa nama, telepon, atau alamat customer.
- Laporan deposit customer (FR-116) belum dibangun di slice mana pun; ditempatkan di S10 (DEF-R1A-112).

## 9. Layar

- **SCR-023 (S8a):** Pembelian → Supplier, PO, Penerimaan. Form PO dengan konversi default dan total; detail PO dengan qty dipesan, diterima, dan sisa; form penerimaan untuk operator tanpa harga; pembalikan dengan konfirmasi dampak; laporan GRNI.
- **SCR-024 (S8b):** daftar tagihan; input tagihan dengan menempel daftar resi dan jumlah; pratinjau porsi titipan dan beban; pembayaran; tanda "tidak akan ditagih" dari laporan titipan terbuka; laporan utang.
- Aksi mengikuti permission. Label dan pola konfirmasi mengikuti layar S9.

## 10. Keputusan kontrak (tanpa sumber, disetujui pemilik DEC-R1A-69–76)

| Aturan | Nilai | Alasan |
|---|---|---|
| Izin mengelola supplier | `purchasing.po.manage` atau `purchasing.bill.manage` | Matriks tidak punya permission supplier; Finance perlu mendaftarkan kurir (DEF-R1A-109) |
| Izin mengubah rekening supplier | `purchasing.payment.record` (Owner, Finance) | Mencegah pembuat PO mengarahkan pembayaran ke rekening lain; sejalan dengan DEC-R1A-56 |
| Izin membalik penerimaan | `purchasing.po.approve` (Owner, Finance, Inventory Manager) | Operator yang salah input tidak dapat menghapus jejaknya sendiri |
| Pembalikan penerimaan lain tidak menghalangi pembalikan, dan average cost dipulihkan bila pool menjadi kosong | §5.3 | Dua salah input dapat dibalik keduanya; harga salah ketik tidak dipakai lagi |
| Pembayaran supplier dapat dibalik | §6.2 | Utang adalah control account; tanpa ini jumlah atau rekening yang salah tidak punya jalur koreksi |
| Satu shipment boleh ditagih lagi sebagai koreksi atau biaya retur | §6.1 butir 3, §7.1 | Kurir menagih keduanya menyusul; koreksi boleh memakai titipan, biaya retur selalu beban penjual |
| Satu orang Finance dapat mengisi rekening kurir, memposting tagihan, dan membayarnya | diizinkan, semuanya diaudit; versi rekening disimpan di pembayaran | Sumber tidak mewajibkan dua orang untuk pembayaran supplier |
| S-08 dipersempit: gagal kirim memakai titipan bila itu pengiriman pertama | versi kebijakan posting tetap 1 | Akun P-09 tidak berubah dan belum ada posting nyata. Diputuskan DEC-R1A-76 (DEF-R1A-113) |
| Batas | 200 baris PO, penerimaan, dan bill | Transaksi tetap singkat; tagihan kurir yang lebih besar dipecah dengan akhiran nomor |

## 11. Acceptance test

| ID | Isi |
|---|---|
| AT-PUR-01 | Penjaga DB S8a: transisi §3.1 saja; isi PO terkunci setelah `DRAFT`; `DELETE` ditolak; `base_uom_id` SKU pada baris PO tidak berubah; FK lintas company dan lintas PO ditolak; RLS company lain [K] |
| AT-PUR-02 | US-015: PO dus (konversi 24) diterima bertahap → qty base, `unit_cost_base`, average cost, dan P-08 tepat; harga 0; SKU sama dua baris digabung dengan nilai per baris tetap |
| AT-PUR-03 | Toleransi 0% dan 10%: batas dari **sisa** qty; dua penerimaan bersamaan tidak melewati batas [K]; qty base di luar 6 desimal ditolak |
| AT-PUR-04 | Pembalikan: qty, nilai, GRNI, dan status PO kembali; ditolak setelah ada stok keluar atau stok direservasi; dua penerimaan salah pada SKU yang sama dapat dibalik keduanya dalam **kedua** urutan; pool kosong setelah pembalikan memulihkan average sebelumnya, atau meminta unit cost bila tidak ada; dua pembalikan bersamaan → satu berhasil |
| AT-PUR-05 | Scope `W`: hanya gudangnya; tidak ada harga atau nilai di respons dan error; `purchasing.read` ditolak |
| AT-PUR-06 | Σ GRNI terbuka = GL [K]; kebijakan belum disahkan atau mapping hilang → ditolak tanpa sisa |
| AT-PUR-07 | Rekening supplier disamarkan; nomor tidak ada di audit, outbox, dan `idempotency_records`; hanya `purchasing.payment.record` yang dapat mengubah |
| AT-BIL-01 | Penjaga DB S8b: status, `amount_paid`, saldo titipan ≥ 0, entri pembalik §2.3, nomor bill unik kecuali `VOID`; RLS [K] |
| AT-BIL-02 | Lampiran C.3: 18.000 (4a, 4b, 5) dan 23.000 tereproduksi tepat [K] |
| AT-BIL-03 | Pembagian: dua paket satu order; gagal lalu kirim ulang; `SELF` gagal lalu kurir; `CANCELLED`; koreksi sebelum dan sesudah penutupan; biaya retur tidak memakai titipan paket lain; draft lain tidak memblokir |
| AT-BIL-04 | Penutupan: menunggu semua paket; order `PARTIALLY_FULFILLED` menunggu lalu ditutup setelah sisa dibatalkan; `SELF` `DELIVERED`; setiap keadaan §7.2 dapat ditandai lalu ditutup; ditandai lalu tagihan datang lalu di-void; job dua kali dan bersamaan dengan bill atau void → satu P-15; aktor `SYSTEM` |
| AT-BIL-05 | Void: P-09, titipan, dan penutupan dibalik; bill pengganti bernomor sama; void tagihan utama yang punya koreksi → titipan menunggu pengganti, lalu pengganti memakai titipan; void bill tanpa porsi titipan tidak membalik P-15; ditolak bila ada pembayaran |
| AT-BIL-06 | Pembayaran parsial sampai `PAID`; kelebihan ditolak; dua pembayaran bersamaan tidak melewati sisa [K]; pembalikan lalu void; replay sama |
| AT-BIL-07 | Σ titipan terbuka dan Σ utang terbuka = GL setelah urutan acak bill, void, bayar, balik, refund, dan penutupan [K] |
| AT-BIL-08 | Konkurensi tanpa deadlock: dua bill dengan order beririsan, bill dengan handover, bill dengan `shipment.cancel`, void dengan pembayaran, void dengan perubahan mapping akun; bill 200 order selesai jauh di bawah `lock_timeout` 5 detik |

## 12. Urutan PR kode

1. S8a: migration `0025`, domain, port `RECEIPT`, API.
2. S8a: layar SCR-023.
3. S8b: migration `0026`, domain, job, API.
4. S8b: layar SCR-024.
