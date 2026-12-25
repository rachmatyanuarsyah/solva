# Kebutuhan 3.1.15 Akuntansi
> Bagian dari [Blueprint Solva v.1](../blueprint.md) · Versi v.1.1 · Sumber kebenaran untuk: FR dan aturan normatif Akuntansi

#### 3.1.15 Akuntansi

| ID | Kebutuhan | Prioritas | Rilis |
|---|---|---|---|
| FR-110 | COA dari template dan mapping purpose berversi | Must | R1a |
| FR-111 | Jurnal `SYSTEM` mengikuti kebijakan posting berversi | Must | R1a |
| FR-112 | Jurnal `MANUAL` dengan approval | Must | R1a |
| FR-113 | Control account yang menolak jurnal manual | Must | R1a |
| FR-114 | General ledger, trial balance, buku kas/bank | Must | R1a |
| FR-115 | Periode `OPEN`/`CLOSING`/`CLOSED` dan period close dengan rekonsiliasi | Must | R1b |
| FR-116 | Laporan subledger: deposit customer, titipan ongkir, AP terbuka (R1a); GRNI dan refund payable (R1b) | Must | R1a |
| FR-117 | P&L, Balance Sheet, aging AR/AP | Should | R2 |
| FR-118 | Adapter Accurate Online (R3) / Mekari Jurnal (sebelum SaaS GA); OD-21 | Should | R3 |
| FR-119 | Ekspor jurnal dan GL untuk akuntan (CSV/Excel) | Must | R1a |
| FR-120 | Rekonsiliasi bank otomatis | Could | R6 |
| FR-142 | Intercompany dan konsolidasi | Could | R6 |
| FR-143 | Multi-currency dan revaluasi | Could | R6 |

##### 3.1.15.1 Book of record

- Accounting Basic adalah **book of record untuk seluruh transaksi yang berasal dari platform** (ADR-002).
- Bila Accurate/Mekari aktif [R3], provider menjadi sistem pelaporan keuangan resmi company. Koreksi atas transaksi asal platform wajib dilakukan di platform lalu disinkronkan; mengedit dokumen hasil sinkronisasi di provider tidak didukung dan perbedaannya dilaporkan, tidak ditimpa otomatis. Jurnal yang hanya ada di provider (gaji, depresiasi, koreksi pajak) tidak diimpor di v1.
- Laporan platform diberi label "Laporan operasional platform — tidak mencakup jurnal yang dibuat di luar platform".
- Maksimal satu provider akuntansi eksternal aktif per company (ADR-005).

##### 3.1.15.2 Jenis posting

| Jenis | Pembuat | Approval |
|---|---|---|
| `SYSTEM` | Dibentuk dari transaksi sumber mengikuti kebijakan posting berversi (3.1.15.4) | Tidak per jurnal; kebijakannya yang disahkan (3.1.15.11) |
| `MANUAL` | Finance | Bila `accounting.manual_journal_requires_approval = true` (default), approver ≠ pembuat (3.1.2.4). Ditolak `CONTROL_ACCOUNT_LOCKED` bila menyentuh control account |
| Posting oleh AI atau tanpa aturan | — | **Dilarang** |

##### 3.1.15.3 Lingkup per rilis

R1a: COA, jurnal sistem P-01–P-04, P-07, P-08, P-09 (hanya tagihan kurir), P-10, P-12, P-13, P-15, P-16, jurnal manual, GL, TB, buku kas/bank, laporan subledger dasar, ekspor ke akuntan. Semua periode `OPEN`. R1b: seluruh tabel 3.1.15.4 untuk R1b, period close, R-10. R2: P&L, Balance Sheet, aging. R3: integrasi provider dan jurnal R3.

##### 3.1.15.4 Kebijakan posting (versi kebijakan 1)

Kebijakan ini berlaku untuk semua company dan tidak dapat diubah lewat konfigurasi; perubahan memerlukan versi kebijakan baru lewat ADR dan pengesahan sesuai 3.1.15.11. Nama akun adalah **mapping purpose** (3.1.15.5). Komponen ber-PPN hanya muncul bila `tax.vat` ACTIVE pada tax point.

| # | Peristiwa (pemicu) | Debit | Kredit | Rilis |
|---|---|---|---|---|
| P-01 | Payment receipt diverifikasi (alokasi 3.1.7.5) | `BANK`; `PAYMENT_DIFFERENCE` (kekurangan dalam toleransi) | `CUSTOMER_DEPOSIT` (porsi barang bersih dan kelebihan bayar); `VAT_OUTPUT` (porsi PPN); `SHIPPING_PASS_THROUGH` (porsi ongkir, S-01); `UNIQUE_CODE_CLEARING` (porsi kode unik) | R1a |
| P-02 | Sales invoice (handover) | `CUSTOMER_DEPOSIT` (nilai bersih qty yang di-handover); `UNIQUE_CODE_CLEARING` (invoice pertama order) | `SALES_REVENUE`; `PAYMENT_UNIQUE_CODE_INCOME` (invoice pertama order) | R1a |
| P-03 | COGS (handover) | `COGS` | `INVENTORY` (warehouse asal) | R1a |
| P-04 | Refund disetujui sebelum handover | `CUSTOMER_DEPOSIT`; `VAT_OUTPUT` (pembalikan); `SHIPPING_PASS_THROUGH` (S-03, bila berlaku); `UNIQUE_CODE_CLEARING` | `REFUND_PAYABLE` | R1a |
| P-05 | Credit note retur (refund retur disetujui) | `SALES_RETURNS`; `VAT_OUTPUT`; `SHIPPING_EXPENSE_SELLER` (S-04 ongkir asal, S-07 biaya kirim retur) | `REFUND_PAYABLE` | R1b |
| P-06 | Barang retur `RESTOCK`/`QUARANTINE` diterima | `INVENTORY` (warehouse penerima) | `COGS` (unit cost issue asal) | R1b |
| P-07 | Refund dibayar | `REFUND_PAYABLE` | `BANK` | R1a |
| P-08 | Goods receipt | `INVENTORY` | `GRNI` | R1a |
| P-09 | Supplier bill | `GRNI` (baris inventory, harga PO); `PURCHASE_PRICE_VARIANCE` (±); `VAT_INPUT`; akun beban (baris non-inventory); `SHIPPING_PASS_THROUGH` dan/atau `SHIPPING_EXPENSE_SELLER` (baris kurir, 3.1.13.3) | `ACCOUNTS_PAYABLE` | R1a (tagihan kurir); R1b (lainnya) |
| P-10 | Pembayaran supplier | `ACCOUNTS_PAYABLE` | `BANK` | R1a |
| P-11 | Retur ke supplier | `ACCOUNTS_PAYABLE` atau `GRNI`; `PURCHASE_PRICE_VARIANCE` (±) | `INVENTORY`; `VAT_INPUT` (pembalikan) | R1b |
| P-12 | Adjustment/opname masuk | `INVENTORY` | `INVENTORY_ADJUSTMENT` | R1a |
| P-13 | Adjustment/opname keluar | `INVENTORY_ADJUSTMENT` | `INVENTORY` | R1a |
| P-14 | Transfer antar-gudang | 3.1.12.8 | | R1b |
| P-15 | Penutupan titipan ongkir order dengan surplus (S-06) | `SHIPPING_PASS_THROUGH` | `SHIPPING_PASS_THROUGH_SURPLUS` | R1a |
| P-16 | Saldo awal (3.1.16) | Per baris (mis. `INVENTORY`, `BANK`) | Per baris (mis. `ACCOUNTS_PAYABLE`, `CUSTOMER_DEPOSIT`, `SHIPPING_PASS_THROUGH`, `GRNI`); selisih ke `OPENING_BALANCE_EQUITY` | R1a |
| P-17 | Landed cost | `INVENTORY` (bagian persediaan); `COGS_LANDED_COST_ADJUSTMENT` | `LANDED_COST_ACCRUAL` atau `ACCOUNTS_PAYABLE` | R2 |
| P-18 | Settlement marketplace | `BANK`; `MARKETPLACE_FEES` | `MARKETPLACE_CLEARING` | R3 |
| P-19 | Payment gateway | `PAYMENT_CLEARING` saat `PAID`; `BANK` saat settlement | Komponen P-01 saat `PAID`; `PAYMENT_CLEARING` saat settlement | R3 |

**Ringkasan jurnal ongkir titipan (ADR-018):**

| # | Peristiwa | Debit | Kredit | Bagian dari |
|---|---|---|---|---|
| S-01 | Porsi ongkir diterima | `BANK` | `SHIPPING_PASS_THROUGH` | P-01 |
| S-02 | Tagihan kurir sampai saldo titipan order | `SHIPPING_PASS_THROUGH` | `ACCOUNTS_PAYABLE` (kurir) | P-09 |
| S-03 | Refund ongkir, order batal sebelum dikirim | `SHIPPING_PASS_THROUGH` | `REFUND_PAYABLE` | P-04 |
| S-04 | Refund ongkir asal setelah dikirim | `SHIPPING_EXPENSE_SELLER` | `REFUND_PAYABLE` | P-05 |
| S-05 | Tagihan kurir melebihi titipan | `SHIPPING_EXPENSE_SELLER` | `ACCOUNTS_PAYABLE` (kurir) | P-09 |
| S-06 | Titipan bersisa setelah semua shipment tertagih | `SHIPPING_PASS_THROUGH` | `SHIPPING_PASS_THROUGH_SURPLUS` | P-15 |
| S-07 | Penggantian biaya kirim retur ke customer | `SHIPPING_EXPENSE_SELLER` | `REFUND_PAYABLE` | P-05 |
| S-08 | Ongkir yang ditanggung penjual (retur, kirim ulang, free shipping R2; pengiriman pertama yang gagal mengikuti S-02/S-05, DEC-R1A-65) | `SHIPPING_EXPENSE_SELLER` | `ACCOUNTS_PAYABLE` (kurir) | P-09 |

Catatan: semua order v1 prabayar, sehingga P-02 selalu didebit ke `CUSTOMER_DEPOSIT`; `ACCOUNTS_RECEIVABLE` untuk penjualan kredit: R4. Pendapatan diakui bersih setelah diskon.

##### 3.1.15.5 Mapping akun dan control account

- Mapping purpose R1a/R1b: `BANK` (per `cash_bank_account`), `CUSTOMER_DEPOSIT`, `SALES_REVENUE`, `SALES_RETURNS`, `VAT_OUTPUT`, `VAT_INPUT`, `COGS`, `INVENTORY` (default company, override per warehouse), `INVENTORY_IN_TRANSIT`, `INVENTORY_TRANSFER_LOSS`, `INVENTORY_ADJUSTMENT`, `GRNI`, `ACCOUNTS_PAYABLE`, `PURCHASE_PRICE_VARIANCE`, `REFUND_PAYABLE`, `SHIPPING_PASS_THROUGH`, `SHIPPING_EXPENSE_SELLER`, `SHIPPING_PASS_THROUGH_SURPLUS`, `UNIQUE_CODE_CLEARING`, `PAYMENT_UNIQUE_CODE_INCOME`, `PAYMENT_DIFFERENCE`, `OPENING_BALANCE_EQUITY`, `ROUNDING_DIFFERENCE`.
- Mapping dibuat dari COA template (Lampiran B) saat provisioning, divalidasi tipe akunnya, company-scoped, dan berversi. Mapping yang hilang → posting ditolak `ACCOUNT_MAPPING_MISSING`; tidak ada akun suspense otomatis.
- **Control account (ADR-019):** akun yang dipetakan ke `INVENTORY`, `INVENTORY_IN_TRANSIT`, `GRNI`, `CUSTOMER_DEPOSIT`, `ACCOUNTS_PAYABLE`, `REFUND_PAYABLE`, `SHIPPING_PASS_THROUGH`, `UNIQUE_CODE_CLEARING`, dan `ACCOUNTS_RECEIVABLE` [R4]. Jurnal `MANUAL` yang menyentuh akun ini ditolak `CONTROL_ACCOUNT_LOCKED`; koreksi wajib lewat dokumen subledger (adjustment, bill, refund, saldo awal). Satu akun control tidak boleh sekaligus dipetakan ke purpose non-control.
- Akun PPN bukan control account karena penyetoran dan kompensasi PPN dicatat dengan jurnal manual.

##### 3.1.15.6 Invariant jurnal

- Journal entry selalu satu company, seimbang, satu currency (base currency), dan satu periode.
- Posted journal append-only; koreksi lewat reversal tertaut atau jurnal penyesuaian.
- Jurnal `SYSTEM` menyimpan `source_type`, `source_id`, `source_version`, `posting_purpose`, versi kebijakan posting, idempotency key, aktor, `posted_at`, `effective_period_id`, dan correlation ID.
- Unique `(tenant_id, company_id, source_type, source_id, posting_purpose)` mencegah posting ganda.
- Saldo GL setiap control account wajib sama dengan total subledger-nya (inventory, deposit per order/customer, AP per bill, GRNI per receipt, refund per refund, titipan per order, kode unik per order). Pemeriksaan ini ikut rekonsiliasi harian (3.1.12.10).

##### 3.1.15.7 Periode dan currency

- Base currency IDR dan timezone Asia/Jakarta per company. Currency lain ditolak (OD-03).
- **Tahun buku (OD-03, diputuskan v.1.2):** `fiscal_year_start_month` per company (1–12, default Januari) diisi saat setup company **sesuai akta pendirian atau data tahun buku di DJP**, bukan diturunkan dari tanggal company dibuat di Solva. Tahun buku selalu dimulai tanggal 1 bulan tersebut dan berlangsung 12 bulan, sehingga periode bulanan sejajar dengan masa pajak.
- Tahun buku pertama boleh pendek: periode pertama dimulai dari bulan `cut_over_date` (3.1.16) dan berakhir pada akhir tahun buku berjalan.
- `fiscal_year_start_month` **dikunci** setelah ada periode dengan posting. Perubahan sesudahnya hanya oleh Owner lewat aksi sensitif (3.1.2.4) dengan lampiran surat keputusan persetujuan perubahan tahun buku dari DJP, berlaku mulai tahun buku berikutnya, dan tercatat di audit log.
- Periode bulanan: `OPEN → CLOSING → CLOSED`. `CLOSING` diaktifkan Finance setelah akhir bulan; selama `CLOSING` hanya posting cut-off (3.1.14.8) dan jurnal manual yang diizinkan. Reopen `CLOSED → OPEN` memerlukan `accounting.period.reopen`, alasan, dan audit. Permission ini secara default hanya ada di template role **Owner** dan **Finance**, dan tidak boleh ditambahkan ke role kustom lain (OD-06, diputuskan v.1.2). Satu pemegang permission cukup untuk melakukan reopen; aturan aksi sensitif 3.1.2.4 tetap berlaku.
- Period close ditolak bila: ada error posting belum selesai, run rekonsiliasi inventory terakhir setelah posting terakhir periode tidak `PASSED`, ada reversal tertunda, atau trial balance tidak seimbang. Posting ke periode `CLOSED` ditolak `PERIOD_CLOSED`.
- R1a: semua periode `OPEN`; period close mulai R1b.

##### 3.1.15.8 Laporan

R1a: GL, TB, daftar jurnal, buku kas/bank, deposit customer terbuka, titipan ongkir terbuka, AP terbuka, valuasi persediaan. R1b: GRNI terbuka, refund payable terbuka, valuasi vs GL. R2: P&L, Balance Sheet, aging AR/AP.

##### 3.1.15.9 Pembulatan di jurnal

Jurnal memakai nilai transaksi sumber apa adanya. Selisih ≤ 1 unit currency antara penjumlahan baris dan total dokumen diposting ke `ROUNDING_DIFFERENCE`; selisih lebih besar adalah error posting.

##### 3.1.15.10 Integrasi Accurate/Mekari [R3]

Module state, kredensial OAuth/API, mapping akun dan master, sync job, status kesehatan, rekonsiliasi harian. Alur: jurnal internal → outbox (hanya bila modul `ACTIVE`) → worker → adapter → ID dokumen eksternal. Sync idempotent; retry dengan backoff; dead-letter dengan alert; kegagalan tidak pernah mengubah transaksi internal. Kontrak adapter: Bagian 11.

##### 3.1.15.11 Release gate akuntansi

Pengesahan kebijakan posting dan COA template dilakukan **bertahap** (OD-04, diubah v.1.1; ADR-026). Pengesahan internal dicatat **per company** di `company_policy_approvals`; review akuntan dicatat **per versi kebijakan** di `posting_policy_versions.review_status` (`NOT_REVIEWED`, `ACCOUNTANT_REVIEWED`), karena satu versi kebijakan berlaku untuk semua tenant. Di deployment production, checkout dan posting `SYSTEM` pada company yang belum memiliki pengesahan internal untuk versi kebijakan aktif ditolak `POLICY_APPROVAL_REQUIRED`.

| Tahap | Siapa | Syarat | Membuka |
|---|---|---|---|
| **Pengesahan internal** | Owner company, dibantu staf Finance; review agen AI sebagai bahan | Checklist Lampiran C lengkap; laporan review agen AI atas kebijakan posting dan COA (Lampiran C.2) dilampirkan; test akuntansi di 17.3 lulus | Transaksi nyata untuk company milik tenant pertama, termasuk laporan keuangan tahunan, SPT, pengajuan kredit, dan pelaporan ke investor |
| **Review akuntan** (sekali per versi kebijakan, bukan pendampingan rutin) | Akuntan yang ditunjuk pemilik produk | Memeriksa cakupan Lampiran C.2; hasil dan nama pemeriksa dicatat | Provisioning tenant selain tenant pertama |

Penegakan oleh sistem:
1. **Provisioning tenant selain tenant pertama** → ditolak `POLICY_REVIEW_REQUIRED` bila versi kebijakan aktif belum `ACCOUNTANT_REVIEWED`, karena kebijakan posting berlaku untuk pembukuan tenant lain. Ini satu-satunya pemicu yang mewajibkan review akuntan.
2. **Aktivasi `tax.vat`** → mengikuti syarat 3.1.7.2 (profil pajak disahkan Owner dan Finance dengan rujukan peraturan). Status `ACCOUNTANT_REVIEWED` **tidak** disyaratkan.
3. **Laporan P&L/Balance Sheet [R2]** pada versi kebijakan yang belum `ACCOUNTANT_REVIEWED` menampilkan label informatif "Kebijakan posting disahkan Owner; belum direview akuntan". Label tidak memblokir laporan maupun ekspor.

Laporan review agen AI adalah bahan pengesahan, bukan pengesahan itu sendiri: keputusan dan tanggung jawab ada pada Owner. Setiap versi kebijakan baru memerlukan pengesahan internal ulang per company, dan review akuntan ulang hanya bila sudah ada tenant selain tenant pertama. Test debit-kredit seluruh peristiwa rilis, reversal, event duplikat, rekonsiliasi control account, dan refund wajib lulus untuk setiap tahap (17.3).
