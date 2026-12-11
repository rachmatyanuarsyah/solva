# COA Template (Seed Provisioning)
> Bagian dari [Blueprint Solva v.1](../blueprint.md) · Versi v.1.1 · Sumber kebenaran untuk: daftar akun template dan mapping purpose

## Lampiran B — COA Template (Seed Provisioning)

COA template disusun oleh agen AI, disahkan Owner (keputusan v.1.1), dan dipasang otomatis saat provisioning company (3.1.1.5). Template netral terhadap SAK EMKM maupun SAK EP (OD-18); pilihan standar memengaruhi penyajian laporan, bukan struktur akun dasar.

### B.1 Aturan

- Kode akun: `K-NNNN`, digit pertama menunjukkan kelompok (1 Aset, 2 Liabilitas, 3 Ekuitas, 4 Pendapatan, 5 HPP, 6 Beban, 8 Pendapatan/Beban Lain). Kode unik per company.
- Akun **header** (ditandai H) tidak dapat diposting; hanya akun detail yang menerima jurnal.
- Tenant boleh mengganti nama dan menambah akun detail di bawah header yang sama tipenya. Akun yang sudah memiliki journal line tidak dapat dihapus, hanya dinonaktifkan.
- Status **control account** (3.1.15.5) melekat otomatis pada akun yang dipetakan ke purpose control; kolom "Control" di bawah hanya informasi.
- **Yang bebas dan yang baku.** Nama akun bebas, dan agen AI maupun tenant BOLEH mengganti nama atau menambah akun detail. Kerangkanya baku: kelompok kode di atas, pembedaan header/detail, dan **setiap mapping purpose yang dipakai rilis aktif wajib terpetakan ke tepat satu akun detail**. Posting `SYSTEM` bergantung pada mapping ini, sehingga perubahan COA yang meninggalkan purpose tanpa akun ditolak.
- Satu akun bank per `cash_bank_account`; template membuat satu akun bank contoh yang wajib diganti nama sesuai rekening nyata.

### B.2 Daftar akun

| Kode | Nama | Tipe | Saldo normal | Mapping purpose | Control | Rilis |
|---|---|---|---|---|---|---|
| 1-0000 | Aset (H) | Aset | D | — | — | R1a |
| 1-1100 | Kas | Aset | D | `BANK` (kas) | — | R1a |
| 1-1201 | Bank — (isi nama bank dan nomor rekening) | Aset | D | `BANK` | — | R1a |
| 1-1300 | Piutang Usaha | Aset | D | `ACCOUNTS_RECEIVABLE` | Ya | R4 |
| 1-1400 | Persediaan Barang Dagang | Aset | D | `INVENTORY` | Ya | R1a |
| 1-1410 | Persediaan dalam Perjalanan | Aset | D | `INVENTORY_IN_TRANSIT` | Ya | R1b |
| 1-1500 | PPN Masukan | Aset | D | `VAT_INPUT` | — | R1b |
| 1-1600 | Uang Muka Pembelian | Aset | D | — | — | R1a |
| 1-1700 | Kliring Payment Gateway | Aset | D | `PAYMENT_CLEARING` | — | R3 |
| 1-1800 | Biaya Dibayar di Muka | Aset | D | — | — | R1a |
| 1-2100 | Peralatan | Aset | D | — | — | R1a |
| 1-2190 | Akumulasi Penyusutan Peralatan | Aset (kontra) | K | — | — | R1a |
| 2-0000 | Liabilitas (H) | Liabilitas | K | — | — | R1a |
| 2-1100 | Utang Usaha | Liabilitas | K | `ACCOUNTS_PAYABLE` | Ya | R1a |
| 2-1200 | Barang Diterima Belum Ditagih | Liabilitas | K | `GRNI` | Ya | R1a |
| 2-1300 | Uang Muka Pelanggan | Liabilitas | K | `CUSTOMER_DEPOSIT` | Ya | R1a |
| 2-1310 | Penampung Kode Unik | Liabilitas | K | `UNIQUE_CODE_CLEARING` | Ya | R1a |
| 2-1320 | Titipan Ongkos Kirim | Liabilitas | K | `SHIPPING_PASS_THROUGH` | Ya | R1a |
| 2-1330 | Utang Refund Pelanggan | Liabilitas | K | `REFUND_PAYABLE` | Ya | R1a |
| 2-1400 | PPN Keluaran | Liabilitas | K | `VAT_OUTPUT` | — | R1b |
| 2-1410 | Utang Pajak Lainnya | Liabilitas | K | — | — | R1a |
| 2-1500 | Akrual Biaya Landed Cost | Liabilitas | K | `LANDED_COST_ACCRUAL` | — | R2 |
| 2-1600 | Kliring Marketplace | Liabilitas | K | `MARKETPLACE_CLEARING` | — | R3 |
| 2-1900 | Utang Lain-lain | Liabilitas | K | — | — | R1a |
| 3-0000 | Ekuitas (H) | Ekuitas | K | — | — | R1a |
| 3-1000 | Modal Disetor | Ekuitas | K | — | — | R1a |
| 3-2000 | Ekuitas Saldo Awal | Ekuitas | K | `OPENING_BALANCE_EQUITY` | — | R1a |
| 3-3000 | Laba Ditahan | Ekuitas | K | — | — | R1a |
| 3-4000 | Prive / Dividen | Ekuitas (kontra) | D | — | — | R1a |
| 4-0000 | Pendapatan (H) | Pendapatan | K | — | — | R1a |
| 4-1000 | Penjualan | Pendapatan | K | `SALES_REVENUE` | — | R1a |
| 4-1100 | Retur Penjualan | Pendapatan (kontra) | D | `SALES_RETURNS` | — | R1b |
| 5-0000 | Harga Pokok Penjualan (H) | HPP | D | — | — | R1a |
| 5-1000 | Harga Pokok Penjualan | HPP | D | `COGS` | — | R1a |
| 5-1100 | Penyesuaian HPP Landed Cost | HPP | D | `COGS_LANDED_COST_ADJUSTMENT` | — | R2 |
| 6-0000 | Beban (H) | Beban | D | — | — | R1a |
| 6-1100 | Beban Pengiriman Ditanggung Penjual | Beban | D | `SHIPPING_EXPENSE_SELLER` | — | R1a |
| 6-1200 | Beban Komisi dan Biaya Marketplace | Beban | D | `MARKETPLACE_FEES` | — | R3 |
| 6-1300 | Beban Iklan dan Promosi | Beban | D | — | — | R1a |
| 6-2100 | Beban Selisih Persediaan | Beban | D | `INVENTORY_ADJUSTMENT` | — | R1a |
| 6-2200 | Beban Kehilangan Persediaan dalam Perjalanan | Beban | D | `INVENTORY_TRANSFER_LOSS` | — | R1b |
| 6-2300 | Beban Selisih Harga Pembelian | Beban | D | `PURCHASE_PRICE_VARIANCE` | — | R1b |
| 6-3100 | Beban Gaji | Beban | D | — | — | R1a |
| 6-3200 | Beban Sewa | Beban | D | — | — | R1a |
| 6-3300 | Beban Listrik, Air, dan Internet | Beban | D | — | — | R1a |
| 6-3400 | Beban Administrasi Bank | Beban | D | — | — | R1a |
| 6-3500 | Beban Selisih Pembayaran | Beban | D | `PAYMENT_DIFFERENCE` | — | R1a |
| 6-3600 | Beban Penyusutan | Beban | D | — | — | R1a |
| 6-3900 | Beban Lain-lain | Beban | D | — | — | R1a |
| 8-0000 | Pendapatan dan Beban Lain (H) | Lain-lain | — | — | — | R1a |
| 8-1100 | Pendapatan Kode Unik | Pendapatan lain | K | `PAYMENT_UNIQUE_CODE_INCOME` | — | R1a |
| 8-1200 | Surplus Titipan Ongkos Kirim | Pendapatan lain | K | `SHIPPING_PASS_THROUGH_SURPLUS` | — | R1a |
| 8-1300 | Pendapatan Bunga Bank | Pendapatan lain | K | — | — | R1a |
| 8-1900 | Selisih Pembulatan | Pendapatan/beban lain | D/K | `ROUNDING_DIFFERENCE` | — | R1a |

Catatan: Beban gaji, sewa, penyusutan, dan sejenisnya dicatat dengan jurnal manual karena payroll dan fixed asset berada di luar scope v1.
