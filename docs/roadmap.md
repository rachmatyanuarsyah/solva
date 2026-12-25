# Roadmap, Acceptance, dan Risiko
> Bagian dari [Blueprint Solva v.1](blueprint.md) · Versi v.1.1 · Sumber kebenaran untuk: fase rilis, urutan, kriteria selesai, acceptance test, DoR/DoD, panduan kontraktor, risiko

## 17. Roadmap & Risiko

### 17.1 Fase

| Rilis | Tujuan | FR |
|---|---|---|
| **R0** — Fondasi | Tenancy, identitas, isolasi, fondasi posting | FR-001, FR-002, FR-006, FR-007, FR-013, FR-014, FR-016, FR-017, FR-020, FR-051 |
| **R1a** — Bisa berjualan | Transaksi D2C pertama dengan stok, HPP, dan jurnal benar | FR-008, FR-009, FR-018, FR-021–FR-030, FR-034–FR-036, FR-038, FR-040–FR-042, FR-058–FR-063, FR-065–FR-070, FR-074–FR-080, FR-082, FR-086, FR-088–FR-092, FR-094, FR-096, FR-098, FR-099, FR-101, FR-104–FR-106, FR-108, FR-110–FR-114, FR-116, FR-119, FR-121–FR-127, FR-129–FR-133, FR-136–FR-140 |
| **R1b** — Back-office | Purchasing penuh, transfer, retur, pajak, period close, SaaS operasional | FR-003–FR-005, FR-010, FR-015, FR-019, FR-031, FR-032, FR-043, FR-044, FR-048, FR-049, FR-052–FR-055, FR-071, FR-072, FR-083–FR-085, FR-093, FR-097, FR-100, FR-102, FR-107, FR-115 |
| **R2** — Growth & finance | Pricing/promo lanjutan, lot/expiry, landed cost, laporan keuangan | FR-033, FR-037, FR-039, FR-045, FR-046, FR-050, FR-109, FR-117, FR-134 |
| **R3** — Integrasi | Marketplace, gateway, RajaOngkir, Accurate/Mekari, WhatsApp | FR-047, FR-073, FR-081, FR-087, FR-095, FR-118, FR-128 |
| **R4** — Business management | Kredit/COD, approval matrix, AI customer care | FR-064, FR-103, FR-135 |
| **R5** — Manufacturing | Produksi | FR-141 |
| **R6** — Enterprise & otomasi SaaS | Signup/billing, dedicated/self-hosted, e-Faktur, PPh, intercompany, multi-currency, rekonsiliasi bank otomatis | FR-011, FR-012, FR-056, FR-057, FR-120, FR-142, FR-143 |

### 17.2 Urutan dan dependensi

1. R0: tenancy + identity → registry modul/parameter → outbox/idempotency → mesin pajak nol → schema lint.
2. R1a vertical slice: katalog → price list → storefront + resolver + cache → checkout + reservasi → pembayaran manual + notifikasi → fulfillment/handover (inventory issue, costing, invoice, jurnal) → saldo awal → rekonsiliasi → analytics server-side → SEO QA.
3. R1b: supplier bill + baris kurir → transfer `IN_TRANSIT` → retur/credit note → modul PPN + ekspor faktur → period close + R-10 → console platform + entitlement.
4. R3 marketplace dimulai dari Shopee (OD-07); RajaOngkir dan Accurate Online mengikuti OD-19/OD-21; payment gateway dan Mekari Jurnal dibangun sebelum SaaS GA (OD-20/OD-21); aktivasi pajak R1b memerlukan profil pajak yang disahkan sesuai 3.1.7.8; SaaS GA (tenant kedua) memerlukan review akuntan; go-live R1a memerlukan pengesahan internal (OD-04, 3.1.15.11).

### 17.3 Kriteria selesai per rilis

Seluruh test dijalankan di CI terhadap PostgreSQL nyata. **[K]** = kritis; rilis tidak boleh go-live bila gagal.

**R0**
- [K] Tenant A tidak dapat membaca/mengubah resource Tenant B meskipun ID diketahui (seluruh procedure dan repository).
- [K] User tanpa membership Company A tidak dapat mengakses Company A dalam tenant yang sama.
- [K] `tenantId`/`companyId` palsu di payload diabaikan; worker menolak job dengan pasangan tenant/company yang tidak cocok.
- Provisioning idempotent membentuk COA, periode, mapping, warehouse `IN_TRANSIT`, storefront subdomain.
- Recovery code memulihkan login; peringatan Owner tunggal tampil.
- Schema lint (9.8) aktif dan menolak FK non-komposit ke tabel company-scoped.

**R1a**
- [K] Request ke domain storefront Company A tidak pernah menampilkan atau menerima order untuk Company B; domain `VERIFIED` (belum `ACTIVE`) tidak dilayani.
- [K] Order dapat dibuat tanpa payment gateway; mode `NONE` tidak dapat `PAID` tanpa bukti (`PROOF_REQUIRED`).
- [K] Unggah bukti tidak mengubah payment menjadi `PAID`; receipt ganda dengan idempotency key sama tidak menggandakan payment maupun jurnal.
- [K] Order `UNDER_REVIEW` tidak di-expire; late payment memulihkan order bila stok cukup dan membuat refund bila tidak (US-009).
- [K] Expiry melepas reservasi dan voucher tepat satu kali walau job berjalan paralel.
- [K] Batas checkout guest menolak order ke-(n+1) per email, perangkat, dan IP; dua checkout paralel tidak sama-sama lolos.
- Mode `ADD_1_999`: transfer tanpa kode tetap lunas; pembatalan mengembalikan kode penuh dan saldo `UNIQUE_CODE_CLEARING` order kembali 0.
- File bukti duplikat memicu peringatan.
- [K] Handover adalah satu-satunya titik issue: movement, cost snapshot, invoice, dan jurnal P-02/P-03 terbentuk dalam satu transaksi; kegagalan di tengah tidak meninggalkan sisa (US-010).
- Shipment manual otomatis `DELIVERED` (`ASSUMED`) sesuai parameter; order menjadi `COMPLETED`.
- Titipan ongkir: P-01 mengkredit `SHIPPING_PASS_THROUGH`; refund pembatalan sebelum `BOOKED` mendebitnya (S-03); tagihan kurir menutup titipan order, kelebihan tagihan ke `SHIPPING_EXPENSE_SELLER`, sisa titipan ke `SHIPPING_PASS_THROUGH_SURPLUS`; contoh Lampiran C.3 tereproduksi tepat.
- [K] Checkout dan posting ditolak `POLICY_APPROVAL_REQUIRED` pada company production tanpa pengesahan internal; provisioning tenant kedua ditolak sebelum `ACCOUNTANT_REVIEWED`; aktivasi `tax.vat` ditolak bila profil pajak tanpa rujukan peraturan atau pengesahan Owner.
- [K] Saldo awal terposting sekali ke tanggal cut-over dan ditolak bila sudah ada transaksi operasional (US-016).
- [K] Jurnal manual ke control account ditolak `CONTROL_ACCOUNT_LOCKED`.
- [K] Setiap jurnal seimbang, company-scoped, dan source posting key mencegah duplikasi.
- [K] AT-INV R1a di 17.4 lulus.
- [K] `purchase` server-side hanya terkirim untuk order `PAID`, sekali per order.
- Checklist QA SEO (15.5) lulus; redirect otomatis saat slug berubah.
- Export per company lengkap; signed URL kedaluwarsa dalam 24 jam.

**R1b**
- [K] AT-INV R1b di 17.4 lulus.
- [K] Aktivasi `tax.vat` ditolak `TAX_ACTIVATION_INCOMPLETE` bila syarat 3.1.7.2 belum lengkap.
- [K] PPN keluaran tercatat di tanggal receipt (tax point), bukan handover; receipt parsial mengalokasikan PPN proporsional dan receipt pelunasan mengambil sisa tepat.
- Pembatalan setelah pembayaran membalik PPN; ekspor faktur memuat penjualan dan koreksinya.
- Order yang ditempatkan sebelum aktivasi tetapi dibayar sesudahnya dihitung ulang komposisinya tanpa mengubah jumlah bayar.
- Retur `RESTOCK` masuk dengan unit cost issue asal; refund ongkir setelah dikirim ke `SHIPPING_EXPENSE_SELLER`; `REFUND_PAYABLE` kembali 0 setelah refund dibayar.
- Bill dengan varians harga tertahan sampai disetujui; average cost tidak berubah.
- [K] Period close ditolak bila rekonsiliasi inventory/control account tidak `PASSED`; posting ke periode `CLOSED` ditolak.
- Posting cut-off ke periode `CLOSING` hanya oleh user berizin dan menghasilkan jurnal di periode tersebut.
- Break-glass memerlukan dua operator berbeda dan tercatat di audit tenant.
- Impor mutasi bank idempotent; usulan pencocokan tidak mengubah status tanpa konfirmasi admin.

**R2–R6:** acceptance rinci disusun sebagai bagian Definition of Ready modul. Minimal: approval harga tidak memublikasikan harga sebelum disetujui (R2); landed cost membagi persediaan vs COGS sesuai 3.1.14.9, memakai dasar alokasi per jenis biaya dengan fallback `VALUE` dan jumlah alokasi tepat sama dengan nilai biaya (R2); kegagalan provider tidak membatalkan transaksi internal dan kredensial tidak pernah dikembalikan ke klien (R3).

### 17.4 Acceptance test

Test dijalankan di CI terhadap PostgreSQL nyata (bukan mock). **R1a:** AT-INV-01 s.d. AT-INV-07, AT-INV-24 (skenario AT-INV-04 tanpa langkah transfer). **R1b:** seluruh test, termasuk AT-INV-08 s.d. AT-INV-23, AT-INV-25 (checkpoint dibuat period close, DEC-R1A-82), dan AT-INV-26.

**Satu sumber kebenaran quantity**

- **AT-INV-01** Schema `inventory_cost_balances` tidak memiliki kolom quantity, dan lint schema gagal jika kolom tersebut ditambahkan.
- **AT-INV-02** Seluruh logika posting membaca quantity hanya dari `inventory_balances` di bawah lock (diverifikasi dengan test yang sengaja membuat `inventory_cost_ledger.balance_quantity_after` berbeda: posting berikutnya tetap memakai `inventory_balances`, dan rekonsiliasi R-06 melaporkan exception).
- **AT-INV-03** Mencoba `UPDATE` atau `DELETE` pada `inventory_movements`, `inventory_cost_ledger`, dan `inventory_postings` gagal, baik dari role aplikasi maupun langsung via SQL.

**Rekonstruksi dan rekonsiliasi**

- **AT-INV-04** Setelah skenario campuran (receipt, issue, reservasi, transfer penuh, transfer sebagian, discrepancy, recall, adjustment, reversal), proyeksi dikosongkan lalu dibangun ulang dari ledger; hasilnya identik dengan proyeksi sebelum dikosongkan.
- **AT-INV-05** Rekonsiliasi R-01 s.d. R-11 `PASSED` setelah skenario AT-INV-04 (R-10 hanya diperiksa mulai R1b).
- **AT-INV-06** Mengubah `inventory_balances.quantity_on_hand` langsung (simulasi korupsi dengan role superuser) membuat run `FAILED` dengan exception R-01 dan memblokir period close.
- **AT-INV-07** Pembulatan: receipt 3 unit senilai Rp1.000, lalu tiga kali issue 1 unit. Saldo akhir qty 0 dan value tepat Rp0; R-08 lulus di setiap langkah.

**Transfer dan IN_TRANSIT**

- **AT-INV-08** Dispatch memindahkan quantity dan nilai dari pool asal ke pool `IN_TRANSIT` sesuai 3.1.12.7.3; total nilai persediaan company tidak berubah; jurnal Dr In-Transit / Cr Inventory terbentuk.
- **AT-INV-09** Receipt penuh memindahkan quantity dan nilai dari `IN_TRANSIT` ke pool tujuan; saldo in-transit transfer tersebut menjadi 0; status `COMPLETED`.
- **AT-INV-10** Average cost tujuan dihitung ulang dengan benar, mereproduksi contoh 3.1.12.7.6 tepat sampai desimal.
- **AT-INV-11** Receipt sebagian dua kali (misalnya 30 = 10 + 20) dengan nilai dispatch yang tidak habis dibagi; total nilai diterima = nilai dispatch tepat, tanpa residu.
- **AT-INV-12** Over-receipt ditolak dengan `OVER_RECEIPT`.
- **AT-INV-13** Discrepancy yang belum disetujui tidak mengubah saldo; setelah disetujui oleh user lain, nilai keluar ke akun transfer loss. Approval oleh user pelapor ditolak (default).
- **AT-INV-14** Recall mengembalikan quantity dan nilai outstanding ke gudang asal; average cost asal dihitung ulang.
- **AT-INV-15** Reversal receipt berhasil jika belum ada movement keluar dari pool tujuan; ditolak dengan `REVERSAL_NOT_ALLOWED` jika sudah ada.
- **AT-INV-16** Reservasi pada warehouse `IN_TRANSIT` ditolak; availability storefront tidak menghitung stok `IN_TRANSIT`.
- **AT-INV-17** Membuat transfer dengan gudang tujuan milik company lain gagal di level database (composite FK), bukan hanya validasi aplikasi.
- **AT-INV-18** Pembatalan dokumen `DISPATCHED` lewat `cancel` ditolak dengan `INVALID_STATE_TRANSITION`.

**Idempotency, concurrency, dan kegagalan**

- **AT-INV-19** Dispatch dan receipt yang dikirim ulang dengan idempotency key sama mengembalikan hasil asal dan tidak menggandakan quantity, nilai, maupun jurnal. Key sama dengan payload berbeda ditolak `IDEMPOTENCY_CONFLICT`.
- **AT-INV-20** 20 request dispatch paralel dengan key yang sama menghasilkan tepat satu posting.
- **AT-INV-21** Dispatch paralel dari gudang yang sama dengan total melebihi `available` menghasilkan sebagian berhasil dan sisanya `INSUFFICIENT_STOCK`; saldo tidak pernah negatif.
- **AT-INV-22** Transfer A→B dan B→A untuk SKU yang sama diposting bersamaan 50 kali tanpa deadlock yang lolos ke klien, dan rekonsiliasi `PASSED`.
- **AT-INV-23** Receipt bersamaan ke pool tujuan yang sama menghasilkan average cost identik dengan hasil eksekusi serial.
- **AT-INV-24** Fault injection: kegagalan dipaksa setelah insert movement, setelah update balance, dan setelah insert jurnal. Setiap kasus menghasilkan rollback penuh tanpa movement, cost ledger, jurnal, maupun outbox event yang tertinggal; pengulangan dengan key yang sama kemudian berhasil.
- **AT-INV-25** Rekonsiliasi berbasis checkpoint menghasilkan status dan exception yang sama dengan rekonsiliasi seluruh histori pada data yang sama, termasuk setelah period close dan saldo awal.
- **AT-INV-26** Stock opname yang diposting ke periode `CLOSING` oleh user berizin menghasilkan movement, cost ledger, dan jurnal di periode tersebut; user tanpa izin atau periode `CLOSED` ditolak.


### 17.5 Definition of Ready dan Definition of Done

**Definition of Ready** — modul tidak masuk sprint sebelum tersedia: problem statement dan pemilik; FR/NFR dan rilis; domain model, state machine, invariant; kontrak API dan event; physical schema dengan constraint tenant/company; matriks permission dan audit; perilaku kegagalan/retry/rekonsiliasi; acceptance test termasuk test negatif; layar (SCR) dengan semua state UI; parameter baru terdaftar di 3.3; keputusan terbuka yang memblokir sudah disahkan.

**Definition of Done** — domain rule dan validasi; procedure tRPC/route HTTP; schema dan migration teruji dan lolos lint; RBAC, scope, dan isolasi teruji; unit dan integration test lulus; audit dan observability untuk operasi sensitif; idempotency dan konkurensi teruji untuk uang/stok/integrasi; UI dengan semua state; modul dapat dinonaktifkan tanpa menghapus histori; dokumentasi, runbook, dan acceptance test diperbarui.

### 17.6 Panduan implementasi kontraktor

1. Kerjakan R0 lebih dulu dan demonstrasikan isolasi tenant/company sebelum modul commerce.
2. Turunkan Bagian 3, 7, 9, dan 10 menjadi ERD fisik, Drizzle schema, migration, kontrak API, kontrak event, dan test sebelum implementasi penuh.
3. Kerjakan vertical slice R1a end-to-end (17.2); jangan membangun semua modul paralel.
4. Setiap sprint menghasilkan kode, migration, test, dokumentasi, demo, dan daftar keterbatasan.
5. Penyimpangan dari dokumen ini memerlukan ADR; ambiguitas dilaporkan sebagai defect dokumen.
6. Tidak ada kredensial atau data production untuk agen AI/kontraktor (12.7).
7. Go-live memerlukan semua test **[K]** lulus dan keputusan yang memblokir di Bagian 18 disahkan.

### 17.7 Risiko

| ID | Risiko | Dampak | Mitigasi |
|---|---|---|---|
| RK-01 | API Accurate/Mekari berubah atau dibatasi | Sync gagal | Adapter, contract test, retry, rekonsiliasi |
| RK-02 | Capability plan RajaOngkir berbeda | Tarif/tracking tidak tersedia | Capability flag; fallback flat rate |
| RK-03 | Bukti transfer palsu | Fraud | Checklist, hash duplikat, audit; mode `ADD_1_999` dengan impor mutasi |
| RK-04 | Race condition stok | Oversell | Reservasi atomik dengan row lock |
| RK-05 | Kebijakan posting/pajak salah | Laporan dan SPT keliru | Kebijakan berversi; pengesahan Owner dengan review agen AI dan checklist; rujukan peraturan wajib di profil pajak; review akuntan wajib sebelum tenant kedua; konsultan pajak opsional |
| RK-06 | Salah routing domain | Order ke company lain | FK komposit, resolver dari `storefronts`, test kritis |
| RK-07 | Bot menahan stok | Kehilangan penjualan | Batas checkout, captcha, alert |
| RK-08 | Verifikasi admin lambat | Pelanggan kecewa, stok tertahan | SLA review, notifikasi, impor mutasi |
| RK-09 | Proyeksi inventory menyimpang | Stok/valuasi salah | Rekonsiliasi checkpoint, period close diblokir, rebuild terkontrol |
| RK-10 | Droplet tunggal mati | Downtime | Stateless app, rebuild dari CI, availability target 99,5% |
| RK-11 | Agen AI salah tafsir aturan | Bug data | Aturan normatif per modul, ADR, test kritis, review agen independen (ADR-0043), pengesahan Owner sebelum uang nyata |
| RK-12 | Data iklan salah | Budget iklan salah alokasi | `purchase` server-side saat pembayaran terverifikasi |
| RK-13 | Ketidakpatuhan UU PDP | Sanksi, reputasi | DPA, klasifikasi data, runbook insiden, review legal |
| RK-14 | Retur pasca-handover selama R1a ditangani di luar platform | Selisih stok/jurnal sementara | Pencatatan manual terkontrol; R1b diprioritaskan setelah R1a |
| RK-15 | Penilaian agen/prinsipal ongkir berbeda dari asumsi, terutama dengan tarif flat | Restatement pendapatan | Review agen AI + Owner (3.1.15.11), akuntan sebelum tenant kedua; laporan selisih ongkir per bulan; tarif aktual kurir di R3 |
