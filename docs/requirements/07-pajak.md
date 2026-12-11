# Kebutuhan 3.1.7 Pajak
> Bagian dari [Blueprint Solva v.1](../blueprint.md) · Versi v.1 · Sumber kebenaran untuk: FR dan aturan normatif Pajak

#### 3.1.7 Pajak

| ID | Kebutuhan | Prioritas | Rilis |
|---|---|---|---|
| FR-051 | Mesin pajak inti yang menghasilkan pajak nol bila tidak ada modul pajak aktif | Must | R0 |
| FR-052 | Modul `tax.vat` per company dengan tanggal efektif dan syarat aktivasi | Must | R1b |
| FR-053 | Tax point PPN pada penerimaan pembayaran untuk order prabayar, dengan alokasi proporsional | Must | R1b |
| FR-054 | Pembalikan PPN pada pembatalan, refund, dan retur | Must | R1b |
| FR-055 | Ekspor data faktur pajak | Must | R1b |
| FR-056 | e-Faktur terintegrasi (`tax.vat.efaktur`) | Could | R6 |
| FR-057 | PPh potong/pungut (`tax.withholding`) | Could | R6 |

##### 3.1.7.1 Struktur modular (ADR-016)

- Mesin pajak adalah bagian inti dan dipanggil di setiap perhitungan order, pembayaran, invoice, bill, dan credit note melalui interface `TaxCalculator`. Setiap jenis pajak adalah modul terpisah yang mengimplementasikan interface tersebut.
- Tanpa modul pajak `ACTIVE`, mesin pajak menghasilkan pajak nol. Struktur order, invoice, dan jurnal tetap sama, sehingga mengaktifkan pajak tidak mengubah alur lain.
- Modul: `tax.vat` [R1b], `tax.vat.efaktur` [R6], `tax.withholding` [R6]. Jenis pajak lain ditambahkan sebagai modul baru lewat ADR.

##### 3.1.7.2 Aktivasi dan deaktivasi `tax.vat`

Syarat aktivasi (semua wajib):
1. `tax.vat_rate`, `tax.vat_base_ratio`, dan nomor identitas perpajakan company terisi dan disetujui Finance (OD-11).
2. Mapping akun `VAT_OUTPUT` dan `VAT_INPUT` ada.
3. `effective_from` ≥ hari ini dan berada di periode `OPEN`.
4. Fitur ekspor data faktur (3.1.7.7) tersedia di deployment.
5. Versi kebijakan posting aktif berstatus `ACCOUNTANT_REVIEWED` (3.1.15.11).
6. Pilihan perlakuan harga sudah dibuat: **pertahankan harga** (jika harga termasuk pajak, porsi PPN diambil dari harga yang sama sehingga pendapatan bersih turun) atau **sesuaikan harga** lewat job konversi price list yang diaudit.

Aturan berlaku:
- Status PPN yang menentukan komposisi DPP/PPN adalah status pada **tax point** (3.1.7.5). Harga yang sudah disepakati di order tidak berubah. Order yang ditempatkan sebelum `effective_from` tetapi dibayar sesudahnya dihitung ulang komposisinya dengan metode harga-termasuk-pajak atas jumlah yang sama, dan ditandai `TAX_RECOMPUTED_AT_TAX_POINT`. Hal yang sama berlaku terbalik saat deaktivasi.
- Deaktivasi tidak berlaku surut. Dokumen yang tax point-nya ber-PPN tetap diproses dengan PPN-nya: credit note dan refund atas dokumen itu tetap membalik PPN walaupun modul sudah `DISABLED`.
- Saldo `VAT_OUTPUT`/`VAT_INPUT` tidak hilang saat deaktivasi; akun tetap ada sampai disetor atau dikompensasi lewat jurnal manual.
- PPN masukan hanya diakui pada supplier bill bertanggal ≥ `effective_from` untuk baris `tax_creditable`.
- Aktivasi dan deaktivasi adalah aksi sensitif (3.1.2.4) dan tercatat di riwayat profil pajak company.

##### 3.1.7.3 Profil pajak company

| Parameter | Default | Aturan |
|---|---|---|
| `tax.vat_rate` | — | Wajib sebelum aktivasi (OD-11) |
| `tax.vat_base_ratio` | — | Faktor DPP terhadap harga jual; wajib sebelum aktivasi (OD-11) |
| `tax.prices_include_tax` | `true` | Perubahan memicu job konversi price list |

- `effective_vat_rate = vat_rate × vat_base_ratio`.
- `tax_category` per SKU: `STANDARD` (default) atau `EXEMPT`.
- **Ongkir titipan (3.1.10.5) dan kode unik (3.1.9.2) tidak masuk dasar pengenaan pajak.** Perlakuan ini dikonfirmasi konsultan pajak lewat OD-11.
- Checkout menyediakan kolom opsional identitas perpajakan pembeli untuk faktur bila `tax.vat` ACTIVE.

##### 3.1.7.4 Perhitungan per line

Setelah alokasi diskon:
- Harga termasuk pajak: `net = ROUND(gross / (1 + effective_vat_rate), skala)`; `tax = gross − net`.
- Harga belum termasuk pajak: `tax = ROUND(net × effective_vat_rate, skala)`; `gross = net + tax`.
- `skala` = skala tampilan currency (IDR 0); `ROUND_HALF_UP`; total = jumlah line; hasil disimpan di snapshot.

##### 3.1.7.5 Tax point dan alokasi pembayaran (ADR-016)

- Untuk order prabayar, **tax point PPN keluaran = saat payment receipt diverifikasi**, bukan saat handover.
- Setiap receipt (setelah porsi kode unik dipisahkan) dialokasikan proporsional ke komponen order: nilai barang bersih (dasar DPP), PPN, dan ongkir titipan. Receipt yang melunasi order mengambil sisa setiap komponen sehingga total komponen tepat sama dengan nilai order. Kelebihan bayar tidak dialokasikan ke komponen.
- Setiap alokasi membuat baris `tax_point_entries` (tanggal tax point, DPP, PPN, referensi receipt dan order) yang menjadi dasar ekspor faktur dan jurnal P-01.
- Invoice penjualan saat handover hanya memindahkan deposit menjadi pendapatan; PPN tidak diakui ulang.

##### 3.1.7.6 Pembalikan

- Refund sebelum handover membalik PPN secara proporsional terhadap nilai barang yang direfund, dengan baris koreksi di `tax_point_entries` (jenis `CANCELLATION`).
- Retur setelah handover membalik PPN lewat credit note (jenis `RETURN`).
- Setiap koreksi ikut dalam ekspor faktur sebagai pembatalan atau retur.

##### 3.1.7.7 Ekspor data faktur [R1b]

- Ekspor per periode dari `tax_point_entries` dan koreksinya: identitas perpajakan company, identitas pembeli (bila diisi), tanggal tax point, rincian barang, DPP, PPN, serta referensi order/receipt.
- Format file mengikuti spesifikasi impor sistem administrasi pajak DJP yang berlaku saat implementasi. Spesifikasi wajib dicek ke dokumentasi resmi DJP; adapter format dipisahkan supaya dapat diganti tanpa mengubah data.
- Modul `tax.vat` dan fitur ekspor ini rilis bersama di R1b. Sebelum itu, company PKP tidak didukung untuk transaksi nyata (A-07).

Konfigurasi dan perlakuan pajak wajib dikonfirmasi konsultan pajak sebelum go-live company PKP (OD-11).
