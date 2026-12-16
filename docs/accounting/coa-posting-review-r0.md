# Catatan Pemeriksaan COA & Kebijakan Posting v1 — R0-21

> Status: **CATATAN PEMERIKSAAN AGEN AI — BUKAN PENGESAHAN AKUNTAN**
> Versi kebijakan yang diperiksa: **v1** (`docs/requirements/15-akuntansi.md` §3.1.15.4)
> Tanggal: 2026-12-16 · Rujukan: Blueprint v.1.2 §3.1.15.11, Lampiran B, Lampiran C.2
> Sumber yang diperiksa: `docs/accounting/coa-template.md`, `docs/requirements/15-akuntansi.md` §3.1.15.4–3.1.15.5, `docs/requirements/14-costing.md` §3.1.14.8–3.1.14.9, `docs/requirements/16-saldo-awal.md`, `docs/accounting/posting-signoff-checklist.md`

## 0. Identitas review

| Butir | Isi |
|---|---|
| Versi kebijakan | **v1** (kebijakan posting §3.1.15.4, COA Lampiran B) |
| Pemeriksa | Agen AI (catatan pemeriksaan mekanis + penilaian cakupan C.2) |
| Akuntan penelaah | Akuntan Perusahaan Senior — review akuntan terpisah; status `ACCOUNTANT_REVIEWED` **belum diberikan** |
| Tanggal pemeriksaan | 2026-12-16 |
| Kesimpulan | Catatan pemeriksaan; belum merupakan pengesahan akuntan |

## 1. Apa yang diperiksa

Pemeriksaan atas dua berkas kontrak akuntansi R0, ditambah penilaian cakupan review akuntan Lampiran C.2:

- **Lampiran B — COA template** (`docs/accounting/coa-template.md`): 54 akun, 7 akun header, 29 mapping purpose.
- **Kebijakan posting versi 1** (`docs/requirements/15-akuntansi.md` §3.1.15.4): P-01…P-19 dan S-01…S-08.
- **Cakupan Lampiran C.2**: ongkir titipan (ADR-018), WAC pada cut-off (§3.1.14.8), selisih harga beli, saldo awal (§3.1.16), contoh C.3, dan [R2] landed cost + `quantity_on_hand pool` (§3.1.14.9).

## 2. Hasil pemeriksaan mekanis

| # | Butir | Hasil |
|---|---|---|
| 1 | Kode akun unik, format `K-NNNN` | ✅ 54 kode, 0 duplikat |
| 2 | Akun header tidak dipetakan ke purpose | ✅ 7 header (`1-0000`, `2-0000`, `3-0000`, `4-0000`, `5-0000`, `6-0000`, `8-0000`), semuanya `—` |
| 3 | Setiap purpose di kebijakan posting punya akun di COA | ✅ seluruh purpose yang dirujuk P-01…P-19 / S-01…S-08 terpetakan |
| 4 | Control account sesuai §3.1.15.5 | ✅ 9 akun: `1-1300` ACCOUNTS_RECEIVABLE, `1-1400` INVENTORY, `1-1410` INVENTORY_IN_TRANSIT, `2-1100` ACCOUNTS_PAYABLE, `2-1200` GRNI, `2-1300` CUSTOMER_DEPOSIT, `2-1310` UNIQUE_CODE_CLEARING, `2-1320` SHIPPING_PASS_THROUGH, `2-1330` REFUND_PAYABLE |
| 5 | Satu akun control tidak dipetakan ke purpose non-control | ✅ tidak ada |
| 6 | `BANK` dipetakan ke lebih dari satu akun | ✅ `1-1100` Kas dan `1-1201` Bank — sesuai §3.1.15.5 ("`BANK` per `cash_bank_account`"). Lihat keputusan F-03 di §2.1. Template hanya membuat **satu** akun bank contoh; nama dan nomor rekening wajib diisi tenant |
| 7 | Purpose di COA yang tidak muncul di tabel kebijakan | ℹ️ `INVENTORY_IN_TRANSIT`, `INVENTORY_TRANSFER_LOSS`, `ROUNDING_DIFFERENCE` (dirujuk §3.1.15.5, bukan tabel P/S); `SYSTEM` adalah aktor, bukan purpose |
| 8 | Token di tabel kebijakan yang bukan purpose | ℹ️ `PAID`, `RESTOCK`, `QUARANTINE` adalah status/aksi, bukan mapping purpose |

### 2.1 Keputusan F-03 — `1-1100` Kas dan purpose `BANK`

**Keputusan: kas tunai adalah `cash_bank_account`; tidak dibuat purpose terpisah.**

- `1-1100` Kas adalah **kas tunai** (petty cash / kas di tangan) dan **memang** merupakan `cash_bank_account` bertipe kas. Karena itu pemetaannya ke purpose `BANK` **benar** dan dipertahankan.
- §3.1.15.5 mendefinisikan `BANK` **per `cash_bank_account`**, bukan per jenis rekening (bank vs kas). Satu `cash_bank_account` = satu akun detail ber-purpose `BANK`. Karena itu `BANK` multi-akun (`1-1100` Kas dan `1-1201` Bank) adalah perilaku yang dimaksud, bukan penyimpangan.
- **Tidak diperlukan purpose baru** (mis. `CASH_ON_HAND`). Menambah purpose akan mengubah kontrak §3.1.15.5 dan tabel kebijakan posting v1 tanpa kebutuhan akuntansi — ditolak.
- Konsekuensi R1a: setiap `cash_bank_account` (kas tunai maupun rekening bank) wajib memiliki tepat satu akun detail ber-purpose `BANK`; mapping R1a dibuat per akun. Nama akun bank `1-1201` masih placeholder dan wajib diisi sebelum go-live R1a.

## 3. Penilaian cakupan Lampiran C.2 (F-01)

Penilaian akuntansi per butir cakupan review (setuju / setuju dengan catatan / tidak setuju):

| # | Butir C.2 | Penilaian | Catatan |
|---|---|---|---|
| 1 | Kebijakan posting §3.1.15.4 (P-01…P-19, S-01…S-08) | **Setuju dengan catatan** | Seluruh purpose terpetakan ke akun detail; tidak ada control account yang dipakai untuk purpose non-control. Catatan: P-16 (saldo awal) dan P-17 (landed cost) baru aktif R1a/R2; P-17 memakai `LANDED_COST_ACCRUAL` atau `ACCOUNTS_PAYABLE` |
| 2 | COA Lampiran B | **Setuju dengan catatan** | Struktur header/detail, saldo normal, dan pemetaan konsisten. Catatan: klaim netralitas SAK ditarik — lihat §4 (F-02) |
| 3 | Ongkir titipan tarif flat (ADR-018) | **Setuju** | Titipan dicatat di `2-1320` Titipan Ongkos Kirim (control). Tagihan kurir mengurangi titipan; selisih lebih menjadi `8-1200` Surplus Titipan Ongkos Kirim, selisih kurang menjadi `6-1100` Beban Pengiriman Ditanggung Penjual. Perlakuan pada C.3 langkah 4a/4b dan variasi tagihan Rp23.000 benar dan seimbang |
| 4 | Perilaku WAC pada posting cut-off (§3.1.14.8) | **Setuju dengan catatan** | Average cost dihitung menurut **urutan posting**, bukan urutan tanggal; posting cut-off memakai dan memengaruhi average cost terkini; laporan valuasi per periode memakai `effective_period_id`; jurnal cut-off memakai periode yang sama sehingga R-10 per periode tetap seimbang. Catatan: cut-off hanya boleh ke periode `CLOSING` oleh pemegang `inventory.post_to_closing_period` dengan `document_date` di dalam periode; tidak diperlukan akun khusus |
| 5 | Perlakuan selisih harga beli | **Setuju** | Selisih harga beli dibebankan ke `6-2300` Beban Selisih Harga Pembelian dan **tidak** menyesuaikan nilai persediaan — konsisten dengan butir C.1 dan §3.1.15.4 |
| 6 | Saldo awal (§3.1.16) | **Setuju dengan catatan** | P-16 memposting per baris (mis. `INVENTORY`, `BANK`) lawan `ACCOUNTS_PAYABLE`/`CUSTOMER_DEPOSIT`/`GRNI`, selisih ke `3-2000` Ekuitas Saldo Awal. Catatan: jurnal pembuka wajib seimbang dan direkonsiliasi ke laporan periode sebelumnya; dokumen saldo awal diposting ke periode tanggal cut-over |
| 7 | Contoh jurnal C.3 | **Setuju** | Dihitung ulang: Dr = Cr pada 6 langkah; saldo akhir cocok (Bank 118.700; Persediaan −70.000; Penjualan 116.700; HPP 70.000; Surplus 2.000; laba 48.700); ketiga variasi (tagihan 23.000, pembatalan, kode unik) seimbang. Catatan: pengujian di staging adalah butir C.1 milik Owner, bukan penilaian akuntansi |
| 8 | [R2] alokasi landed cost per jenis biaya + `quantity_on_hand pool` pada rumus `r` (§3.1.14.9) | **Setuju dengan catatan** | Dasar alokasi per jenis biaya (`WEIGHT`/`VALUE`/`QUANTITY`), fallback `WEIGHT`→`VALUE` bila berat kosong, sisa pembulatan ke baris dengan `b_i` terbesar; `r = MIN(1, quantity_on_hand pool / qty_base)`, bagian persediaan `ROUND(A × r, 4)`, sisanya ke `5-1100` Penyesuaian HPP Landed Cost; `quantity_on_hand pool` lintas receipt disengaja dan konsisten dengan Perpetual WAC. Catatan: fitur R2, belum diuji; perlu skenario uji on-hand = 0 dan pool lintas receipt |

## 4. Klaim netralitas SAK ditarik (F-02)

Klaim pada Lampiran B bahwa COA template "netral terhadap SAK EMKM maupun SAK EP (OD-18)" **ditarik**. COA template adalah template yang berbentuk **SAK EMKM** dengan batas lingkup v1, dan **belum lengkap untuk SAK EP**.

Akun yang belum tersedia bila Solva memilih SAK EP:

- kelompok `7-xxxx` untuk **Beban Pajak Penghasilan** (tidak ada kelompok 7 sama sekali);
- **Utang PPh 21/23/4(2)/25/29** (hanya `2-1410` Utang Pajak Lainnya yang generik);
- **Pajak Tangguhan** (aset/liabilitas pajak tangguhan);
- **Penghasilan Komprehensif Lain (OCI)**;
- **Cadangan Kerugian Piutang**;
- **Provisi**;
- **Aset Hak-Guna / Liabilitas Sewa** (PSAK 116);
- **Aset Takberwujud**;
- **Liabilitas jangka panjang `2-2xxx`** (tidak ada kelompok 2-2xxx).

Pilihan standar (SAK EMKM vs SAK EP) dan konsekuensi penambahan akun di atas adalah **keputusan Owner (OD-18)** dan belum diambil. Sampai keputusan itu ada, dokumen ini tidak boleh menyatakan COA netral terhadap kedua standar.

## 5. Butir yang perlu perhatian Owner / Akuntan

1. **Kebijakan posting v1 belum punya berkas berversi tersendiri.** Teksnya hidup di `docs/requirements/15-akuntansi.md` §3.1.15.4. Tabel `posting_policy_versions` (yang menyimpan `review_status = ACCOUNTANT_REVIEWED`) **belum ada di skema R0** — ia tabel R1a. Karena itu status `ACCOUNTANT_REVIEWED` **tidak dapat dicatat di database pada R0**; pengesahan R0-21 hanya bisa berupa catatan tertulis.
2. **Nama akun bank masih placeholder** (`1-1201 Bank — (isi nama bank dan nomor rekening)`). Wajib diisi sebelum go-live R1a.
3. **`BANK` multi-akun** menuntut `cash_bank_account` per akun; di R0 tabel itu belum ada (R1a). Tidak menghalangi R0, tetapi mapping R1a harus dibuat per akun bank.
4. **Contoh jurnal C.3** belum diuji di staging — staging belum ter-deploy (lihat laporan gate R0-19 v7).
5. **OD-18 (standar akuntansi)** masih terbuka; lihat §4.

## 6. Perubahan pada revisi ini

| Temuan | Status | Perubahan |
|---|---|---|
| F-01 — cakupan C.2 belum dinilai | **Ditutup** | Ditambahkan §3 penilaian akuntansi per butir C.2 (8 butir) |
| F-02 — klaim netralitas SAK tidak terbukti | **Ditutup** | Klaim ditarik; daftar akun yang belum ada dicatat; OD-18 dicatat sebagai keputusan Owner (§4) |
| F-03 — `1-1100` Kas ke purpose `BANK` | **Ditutup** | Keputusan eksplisit di §2.1: kas tunai adalah `cash_bank_account`; tidak dibuat purpose terpisah; `BANK` per `cash_bank_account` |
| F-04 — identitas review belum lengkap | **Ditutup** | Ditambahkan §0 identitas review: versi kebijakan v1, pemeriksa, akuntan penelaah, tanggal |

## 7. Batas catatan ini

- Ini **bukan** `ACCOUNTANT_REVIEWED`. Status review akuntan atas kebijakan posting v1 tetap **belum ada**; hanya Akuntan Perusahaan Senior yang dapat memberikannya.
- Tidak ada perubahan pada `docs/contracts/r0/`.
- Tidak ada akses production, tidak ada secret, tidak ada data customer nyata.
