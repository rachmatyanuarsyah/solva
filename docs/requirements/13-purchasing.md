# Kebutuhan 3.1.13 Purchasing
> Bagian dari [Blueprint Solva v.1](../blueprint.md) · Versi v.1 · Sumber kebenaran untuk: FR dan aturan normatif Purchasing

#### 3.1.13 Purchasing

| ID | Kebutuhan | Prioritas | Rilis |
|---|---|---|---|
| FR-098 | Supplier master | Must | R1a |
| FR-099 | Purchase order dan goods receipt dengan konversi UOM | Must | R1a |
| FR-100 | Supplier bill dengan 3-way match, varians harga, dan baris kurir | Must | R1b |
| FR-101 | Pencatatan pembayaran supplier (R1a: bill saldo awal dan tagihan kurir; R1b: semua bill) | Must | R1a |
| FR-102 | Retur ke supplier | Must | R1b |
| FR-103 | Approval matrix bertingkat dan reorder point | Could | R4 |

##### 3.1.13.1 Supplier, PO, dan goods receipt

- Supplier company-scoped: nama, kontak, identitas pajak (opsional), termin pembayaran default, rekening, status. Kurir pengiriman dicatat sebagai supplier bertipe `COURIER`.
- PO: `DRAFT → APPROVED → PARTIALLY_RECEIVED → RECEIVED → CLOSED`, atau `CANCELLED` bila belum ada receipt. Approval memerlukan `purchasing.approve`. Baris PO: SKU, warehouse tujuan `PHYSICAL`, `purchase_uom`, `conversion_to_base`, qty, `unit_price` sebelum pajak, `tax_creditable`. Penutupan manual dengan sisa qty diaudit. Selama R1a (company non-PKP, A-07) `unit_price` adalah harga yang benar-benar dibayar, termasuk PPN bila ada, karena PPN itu tidak dapat dikreditkan (DEC-R1A-63).
- Goods receipt wajib merujuk PO `APPROVED`/`PARTIALLY_RECEIVED`. Qty per baris ≤ sisa qty PO × (1 + `purchasing.over_receipt_tolerance_pct`) (default 0%). Posting: movement `RECEIPT_IN` (qty base, 3.1.4), cost ledger dengan **harga PO**, jurnal P-08. Penerimaan yang salah input dapat dibalik seluruhnya dengan syarat 3.1.14.6 (DEC-R1A-67).
- Selama R1a (sebelum supplier bill tersedia), saldo `GRNI` direkonsiliasi akuntan dari laporan GRNI terbuka yang diekspor. Pembayaran supplier barang selama R1a dicatat dengan jurnal manual ke Uang Muka Pembelian (DEC-R1A-62).

##### 3.1.13.2 Pembayaran supplier

Finance mencatat pembayaran (rekening sumber, tanggal, jumlah, referensi) terhadap bill terbuka; pembayaran parsial diizinkan; jumlah ≤ saldo terbuka bill; jurnal P-10. Di R1a, bill terbuka berasal dari saldo awal (3.1.16) dan tagihan kurir (3.1.13.3).

##### 3.1.13.3 Supplier bill [R1b]

- Header: supplier, nomor bill (unik per supplier), tanggal, jatuh tempo, total. Status `DRAFT → POSTED → PARTIALLY_PAID → PAID`; `ON_HOLD_PRICE_VARIANCE` sebelum `POSTED`; `VOID` hanya sebelum ada pembayaran.
- **Baris inventory** dicocokkan ke baris goods receipt: qty bill ≤ qty diterima yang belum ditagih (3-way match). Harga bill ≠ harga PO → `ON_HOLD_PRICE_VARIANCE`; user dengan `purchasing.variance.approve` menyetujui; selisih × qty ke `PURCHASE_PRICE_VARIANCE`. Nilai persediaan **tidak** direvaluasi.
- **Baris non-inventory** boleh tanpa PO dan diposting ke akun beban yang dipilih (bukan control account).
- **Tagihan kurir [R1a]:** bill bertipe `COURIER` dari supplier `COURIER`, tanpa PO; setiap baris wajib ditautkan ke shipment. Nilai baris dipakai untuk menutup titipan ongkir order terkait (3.1.10.5): bagian sampai saldo titipan terbuka order → `SHIPPING_PASS_THROUGH`; kelebihannya → `SHIPPING_EXPENSE_SELLER`. Shipment yang ongkirnya ditanggung penjual (retur, kirim ulang, free shipping) seluruhnya ke `SHIPPING_EXPENSE_SELLER`; pengiriman kurir pertama tetap memakai titipan walau gagal (DEC-R1A-65).
- Laporan GRNI terbuka dan titipan ongkir terbuka beserta umurnya.

##### 3.1.13.4 Retur ke supplier [R1b]

Inventory keluar dengan average cost saat posting. Kredit supplier dihitung dengan harga bill (atau harga PO bila belum ditagih); selisih ke `PURCHASE_PRICE_VARIANCE`. Bila baris sudah ditagih dan `tax.vat` ACTIVE, PPN masukan dibalik proporsional.
