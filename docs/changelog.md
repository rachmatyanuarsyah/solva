# Riwayat Penyelesaian Temuan dan Keputusan
> Bagian dari [Blueprint Solva v.1](blueprint.md) · Versi v.1.1 · Sumber kebenaran untuk: penyelesaian temuan review desain dan keputusan pemilik produk

### A.2 Penyelesaian register DA-2026-12-11

| Temuan | Keputusan | Perubahan |
|---|---|---|
| DA-001 Order dibayar kedaluwarsa | Diterima | Batas waktu untuk transfer/unggah bukti; `UNDER_REVIEW` tidak di-expire; SLA review; late payment (3.1.8.3, 3.1.9.3, FR-060, FR-061, FR-070) |
| DA-002 Tidak ada saldo awal | Diterima | Modul saldo awal (3.1.16, FR-121–FR-124, P-16, ADR-017) |
| DA-003 Tax point PPN | Diterima | PPN saat receipt, alokasi proporsional, `tax_point_entries` (3.1.7.5, P-01/P-02/P-04, ADR-016) |
| DA-004 Kode unik merusak deposit | Diterima | Kode bukan tagihan, `UNIQUE_CODE_CLEARING`, toleransi kurang bayar (3.1.9.2, ADR-024) |
| DA-005 Refund ongkir tanpa jurnal | Diterima | Ongkir titipan dan S-01–S-08; refund ongkir di credit note (3.1.10.5, 3.1.11.4, 3.1.15.4, ADR-018) |
| DA-006 Jurnal manual ke akun kontrol | Diterima | Control account dan `CONTROL_ACCOUNT_LOCKED` (3.1.15.5, ADR-019) |
| DA-007 Cut-off tanpa backdating | Diterima | Periode `CLOSING` dan posting cut-off (3.1.14.8, 3.1.15.7, ADR-017) |
| DA-008 FK domain tidak komposit | Diterima | FK komposit, resolver dari `storefronts`, hanya `ACTIVE`, lint diperluas (3.1.3.1, 9.4, 9.8) |
| DA-009 Guest menahan stok | Diterima | Parameter batas guest/customer, captcha, alert (3.1.3.4, 3.3) |
| DA-010 SSR Vite kustom | Diterima | React Router v7 framework mode, cache HTML, Caddy on-demand TLS (7.8, ADR-015) |
| DA-011 R0+R1 terlalu besar | Diterima | R1a/R1b; dedicated/self-hosted ke R6 (2.2, 17.1, ADR-021) |
| DA-012 Analytics tidak ada | Diterima | Bagian 16, FR-136–FR-140, ADR-022 |
| DA-013 SEO R1 bolong | Diterima | Redirect otomatis R1a, perlakuan stok habis/dihapus, NFR-005, kebijakan crawler AI (15) |
| DA-014 `DELIVERED` tak pernah diisi | Diterima | `ASSUMED` delivery (3.1.10.3, FR-077) |
| DA-015 Verifikasi tidak berskala; notifikasi | Diterima | Impor mutasi (3.1.9.5), modul notifikasi (3.1.17) |
| DA-016 Topologi deployment | Diterima opsi A; development memakai droplet yang ada | Bagian 13, ADR-020, NFR-006–NFR-009 |
| DA-017 MFA Owner hilang | Diterima | Recovery code, peringatan Owner tunggal, break-glass (3.1.2.5, 12.3) |
| DA-018 UU PDP tipis | Diterima | 12.4–12.5, FR-032, OD-16 |
| DA-019 Rekonsiliasi seluruh histori | Diterima | Checkpoint `inventory_period_snapshots` (3.1.12.10, ADR-025, NFR-012) |
| DA-020 PKP tanpa ekspor faktur | Diterima | Ekspor data faktur R1b sebagai syarat aktivasi PPN (3.1.7.7, A-07) |
| DA-021 FTS tanpa stemmer Indonesia | Diterima | `simple` + `unaccent` + `pg_trgm` (3.1.3.2, ADR-023) |

### A.3 Keputusan pemilik produk dalam versi ini

| Keputusan | Bagian |
|---|---|
| Pajak modular dan dapat diaktifkan/dinonaktifkan per company | 3.1.7, 3.1.1.7 |
| Kode unik on/off; saat off verifikasi hanya bersumber dari bukti transfer | 3.1.9.2 |
| Ongkir sebagai beban penerusan (titipan, agen menurut PSAK 115, dahulu PSAK 72) dengan jurnal S-01–S-08 | 3.1.10.5, 3.1.15.4, ADR-018 |
| Batas guest checkout dapat dikonfigurasi (jumlah dan lama waktu) | 3.1.3.4, 3.3 |
| Deployment opsi A untuk production; development memakai droplet 1 GB yang ada | 13, ADR-020 |
| Tarif flat boleh; selisih dengan tagihan kurir ditangani lewat jurnal (opsi b) — disahkan 11 Des 2026 | 3.1.10.4, OD-14 |
| PO, goods receipt, dan pembayaran supplier untuk utang saldo awal di R1a — disahkan; tagihan kurir ikut R1a agar titipan dapat ditutup | 2.2, 3.1.13, FR-080, FR-101 |
| Company PKP baru didukung mulai R1b karena modul pajak `tax.vat` rilis di R1b — disahkan | A-07, 3.1.7 |
| Toleransi kurang bayar default 0 — disahkan | 3.1.9.3, 3.3 |
| OD-04 dipecah: pengesahan internal untuk R1a, review akuntan sebelum PPN/tenant kedua/laporan tahunan; COA template dibuat sendiri | 3.1.15.11, Lampiran B, Lampiran C |

### A.4 Keputusan pemilik produk dalam v.1.1 (2026-12-11)

| Keputusan | Bagian |
|---|---|
| OD-05: dasar alokasi landed cost per jenis biaya (ongkos angkut `WEIGHT`; bea masuk dan asuransi `VALUE`; default `VALUE`), fallback `VALUE` bila berat SKU tidak lengkap, override per dokumen, dasar yang dipakai disimpan per alokasi, sisa pembulatan ke baris terbesar | 3.1.14.9, 3.3, 9.7 |
| Perilaku `quantity_on_hand pool` pada rumus `r` dinyatakan eksplisit dan masuk cakupan review | 3.1.14.9, Lampiran C.2 |
| OD-04 diubah: pengesahan oleh Owner dengan review agen AI dan pemeriksaan Finance untuk tenant pertama, termasuk aktivasi PPN, laporan tahunan, SPT, kredit bank, dan investor; review akuntan hanya wajib sebelum tenant kedua | 3.1.15.11, Lampiran C, ADR-026 |
| OD-11: tanpa konsultan pajak; agen AI menyiapkan profil pajak dengan rujukan peraturan wajib, Finance memeriksa, Owner mengesahkan; konsultan opsional | 3.1.7.2, 3.1.7.3, 3.1.7.8, ADR-026 |
| Lampiran B: COA template disusun agen AI dan disahkan Owner; nama akun bebas, kerangka dan mapping purpose baku | Lampiran B |
| OD-18: owner diubah menjadi Owner + agen AI | Bagian 18 |

### A.5 Keputusan pemilik produk dalam v.1.2 (2026-12-11)

| Keputusan | Bagian |
|---|---|
| OD-06: reopen periode oleh role Owner dan Finance; permission tidak dapat diberikan ke role lain | 3.1.15.7 |
| OD-01: master data tidak dibagi lintas company (company-scoped) — default dikukuhkan | 3.1.1, Bagian 18 |
| OD-02: keunikan SKU per company — default dikukuhkan | 3.1.4, Bagian 18 |
| OD-07: marketplace connector pertama adalah Shopee | 11.3, 17.2 |
| OD-08 dipecah: OD-19 RajaOngkir via API key di konfigurasi; OD-20 payment gateway sebagai modul berpilihan provider, sebelum SaaS GA; OD-21 integrasi akuntansi berpilihan provider — Accurate Online (Client ID/Secret, database, gudang) di R3, Mekari Jurnal sebelum SaaS GA | 11.2, integrasi RajaOngkir/payment gateway/Accurate, FR-073, FR-087, FR-118 |
| OD-03: bulan awal tahun buku per company sesuai akta/DJP (default Januari), mulai tanggal 1, tahun pertama boleh pendek, dikunci setelah ada posting | 3.1.15.7, data-model `companies` |
| OD-15: provider email transaksional Resend untuk R1a lewat adapter; Amazon SES sebagai jalur pindah; aturan domain pengirim | 3.1.17, integrasi email |

### A.6 Penutupan doc-defect #35 dan #36 (2026-12-15)

Dua temuan `doc-defect` yang menunggu keputusan Principal Architect ditutup. Keduanya **tidak** menuntut perubahan kode: keputusannya sudah tercatat sebagai ADR dan sudah ada di `main`.

| Issue | Temuan | Keputusan | ADR | Dampak kode |
|---|---|---|---|---|
| #35 | Resolver domain pra-autentikasi butuh owner fungsi `BYPASSRLS` — bertentangan dengan ADR-0034? | Pola `NOLOGIN BYPASSRLS` sebagai **owner fungsi** `SECURITY DEFINER` **sesuai** maksud ADR-0034; `tenants` dan `users` tetap non-RLS dengan `app_rw` hanya `SELECT` | ADR-0034 (Diterima 2026-12-12) | Tidak ada — migration `0001_tenancy_core.sql` (R0-06, PR #31) sudah mengimplementasikan pola ini |
| #36 | `data-model.md` §9.8 hanya mendefinisikan 5 kondisi lint, R0-07 menyebut L-1…L-9 | `L-1`…`L-9` di `06-checklist-dor.md` §5 adalah **kanonik**; `schema-lint.mjs` wajib menyesuaikan ID-nya | ADR-0040 (Diterima 2026-12-13) | Perbaikan ID di `schema-lint.mjs` dirutekan ke Senior Developer (retry_count=1) |

**Catatan tata kelola.** Kedua ADR sudah di-merge ke `main` sebelum entri ini ditulis. Entri ini mencatat **penutupan** temuan, bukan keputusan baru. Tidak ada berkas di `docs/contracts/r0/` yang diubah oleh entri ini.

**Yang masih terbuka dari kedua temuan ini:**

- #36: penyesuaian ID di `packages/db/scripts/schema-lint.mjs` agar cocok dengan penomoran kanonik — pekerjaan Senior Developer, dilacak terpisah.
- #35: tidak ada. Implementasi sudah sesuai keputusan.

### A.7 Izin merge area kritis oleh agen (2026-12-17)

| Keputusan | Bagian |
|---|---|
| Pemilik produk memberi izin agen AI me-merge PR area kritis (migration, auth, isolasi tenant, posting stok dan akuntansi, CI/CD) tanpa approval manusia per PR, dengan syarat CI hijau, review agen independen, dan ringkasan dampak di PR. Kontrol yang dilonggarkan tetap butuh approval pemilik; larangan production tidak berubah; pengesahan Owner sebelum uang nyata tetap wajib | ADR-0043, AGENTS.md §5–§6, security.md 12.7, A-02, RK-11 |

### A.8 Login staf dan MFA TOTP (2026-12-18)

| Keputusan | Bagian |
|---|---|
| Login STAFF dan pembacaan session dari cookie memakai dua fungsi database khusus read-only `SECURITY DEFINER` (`auth_resolve_staff_memberships`, `auth_find_session`), pola sama dengan resolver domain ADR-0034 | ADR-0044, migration `0007` |
| Secret TOTP disimpan di tabel baru `user_mfa_totp_secrets`, terenkripsi AES-256-GCM dengan kunci `MFA_SECRET_KEY` di server (menutup DEF-41) | ADR-0044 |

### A.9 Throttle login per IP dan re-auth enrolment MFA (2026-12-18)

| Keputusan | Bagian |
|---|---|
| Throttle login & faktor kedua per alamat klien (100 / 5 menit; production gagal start tanpa daftar proxy), alamat dari `X-Forwarded-For` hanya bila datang dari proxy tepercaya (`platform.trusted_proxy_cidrs`) | ADR-0045, parameters.md |
| Enrolment MFA pertama wajib password ulang (`currentPassword`) | ADR-0045, kontrak R0 `03` §5.3 |

### A.10 Harga berbatas waktu pada price list aktif (2026-12-18)

| Keputusan | Bagian |
|---|---|
| DEC-R1A-01 opsi A (#80): harga berbatas waktu boleh ditambahkan ke price list `ACTIVE`; setelah batasnya, harga yang berlaku sebelumnya otomatis berlaku lagi lewat item lanjutan yang disisipkan sistem. Promo tetap boleh dibuat sebagai list `DRAFT` terpisah | kontrak R1a `02` §2.2, §7; `01` INV-P2 |

### A.11 Urutan slice inventory dan akuntansi (2026-12-18)

| Keputusan | Bagian |
|---|---|
| DEC-R1A-03: slice S3 dipecah menjadi S3a (gudang, ledger, proyeksi, mesin posting, reservasi, layar baca) dan S3b (adjustment, stock opname dengan jurnal). Urutan kerja S3a → S6 → S3b, karena posting inventory wajib menulis jurnal dan periode efektif dalam transaksi yang sama (3.1.12.4) | kontrak R1a `00`, `04` §0, `05` |
| Provisioning company juga membuat gudang fisik default `MAIN` + lokasi `MAIN` (selain `IN_TRANSIT`), dengan backfill untuk company yang sudah ada (DEF-R1A-17) | kontrak R1a `04` §7 |

### A.12 Batas nilai keluar WAC dan scope efektif permission (2026-12-18)

| Keputusan | Bagian |
|---|---|
| #98 opsi A: nilai keluar sebagian dibatasi `MIN(ROUND(out_qty × average_cost, 4), inventory_value)`, sehingga pengeluaran sah pada kuantitas ekstrem tidak ditolak dan nilai persediaan tidak pernah negatif (DEF-R1A-23) | 3.1.14.3, kontrak R1a `03` |
| #102: scope efektif permission = yang lebih sempit dari scope di role dan scope assignment. Grant `BRANCH`/`WAREHOUSE` lewat assignment `COMPANY`/`TENANT` tidak memberi akses cabang/gudang; assign role lebih luas dari batas scope role ditolak saat fitur assign dibuat | matriks R0 `05` §1, §3.3; kontrak R1a `04` §6 |

### A.13 Permission pengelolaan gudang (2026-12-19)

| Keputusan | Bagian |
|---|---|
| DEC-R1A-04: gudang dan lokasi dikelola dengan permission baru `inventory.warehouse.manage` (Owner `T`, Inventory Manager `C`), bukan `company.manage`. Mutation gudang butuh scope ≥ `COMPANY`; mutation lokasi cukup bila gudangnya ada di himpunan gudang aktor untuk permission itu (DEF-R1A-11) | matriks R0 `05` §2.6, §3; kontrak R1a `04` §6, `05` §1–§2 |

### A.14 Pembagian slice akuntansi (2026-12-19)

| Keputusan | Bagian |
|---|---|
| DEC-R1A-05: S6 dipecah menjadi S6a (COA, kas/bank, mapping, periode, kebijakan posting + pengesahan, mesin jurnal `SYSTEM`) dan S6b (jurnal manual, GL/TB/buku kas, ekspor); urutan kerja S3a → S6a → S3b → S6b | kontrak R1a `00`, `06`, `07` |
| DEC-R1A-07: gerbang `POLICY_APPROVAL_REQUIRED` berlaku di semua lingkungan; staging memakai pengesahan `PRE_SIGNOFF_TEST` yang dikunci `DEPLOYMENT_ENV` + flag | kontrak R1a `06` §4, `07` §6, DEF-R1A-33 |
| Koreksi kontrak R1a `06` §5.3 (defect dokumen): nama event jurnal mengikuti architecture 7.7.3, `journal.posted` dan `journal.reversed` | kontrak R1a `06` |
| Parameter baru `platform.deployment_env` (`DEPLOYMENT_ENV`, wajib bila `NODE_ENV=production`) dan `platform.accounting_allow_pre_signoff_test` untuk gerbang pengesahan (DEC-R1A-07) | `parameters.md`, `deployment.md`, kontrak R1a `06` §4 |

### A.15 Kontrak S3b: adjustment dan stock opname (2026-12-22)

| Keputusan | Bagian |
|---|---|
| Adjustment diberi `document_date`; nomor `ADJ-{YYYY}-{6 digit}` dan opname `CNT-{YYYY}-{6 digit}` dari `document_sequences` (DEF-R1A-41) | kontrak R1a `04` §4.5–§4.6 |
| Mesin posting menerima `fallbackUnitCost` (dipakai hanya bila pool belum pernah punya riwayat biaya saat dikunci) (DEF-R1A-42); port inventory menerima data posting asal untuk reversal | kontrak R1a `04` §5.1–§5.2 |
| Usulan (diputuskan di A.16): selisih opname = hitungan − on-hand saat barang dihitung (DEC-R1A-09), dan maker-checker `approve` opname (DEC-R1A-10) (DEF-R1A-43) | kontrak R1a `04` §4.6 |
| Port produksi inventory S3b: `ADJUSTMENT`/`STOCK_COUNT` menulis jurnal P-12/P-13 lewat mesin jurnal S6a; jenis posting lain tetap ditolak sampai slicenya | kontrak R1a `04` §5.6 |
| Permission baru `inventory.cost.set` (DEF-R1A-12; pemegang DEC-R1A-08, baris matriks R0 `05` dimajukan ke PR keputusan, A.16) | kontrak R1a `05` §1 |

### A.16 Keputusan S3b (2026-12-22)

| Keputusan | Bagian |
|---|---|
| DEC-R1A-08: permission baru `inventory.cost.set` untuk Owner `T` dan Inventory Manager `C` (DEF-R1A-12) | matriks R0 `05`, kontrak R1a `05` §1 |
| DEC-R1A-09: selisih opname = hitungan − on-hand saat barang pertama kali dihitung (`system_qty_at_count`; diperbarui hanya lewat `recount`), diposting sebagai delta terhadap on-hand terkini (DEF-R1A-43) | kontrak R1a `04` §4.6 |
| DEC-R1A-10: `approve` opname wajib oleh orang selain pengaju dan penghitung, kecuali satu pemegang (`SELF_APPROVED`) (DEF-R1A-43) | kontrak R1a `04` §4.6, `05` §2.3 |

### A.17 Penyempurnaan S3b dari review implementasi (2026-12-22)

| Keputusan | Bagian |
|---|---|
| Koreksi hasil hitung opname tanpa `recount` hanya oleh penghitung baris itu; barang temuan opname parsial wajib dalam scope; mengosongkan `fallbackUnitCost` butuh `inventory.cost.set` | kontrak R1a `04` §4.6, `05` §2.3 |
| Pengecualian satu approver (`self_approved`) untuk dokumen gudang dihitung dari pemegang lain yang mencakup gudang dokumen (scope TENANT/COMPANY/BRANCH/WAREHOUSE), bukan hanya pemegang company-wide | kontrak R1a `04` §4.5–§4.6, `05` §2.3, AT-ADJ-02 |
| DEF-R1A-44 (issue #123): bila semua pemegang lain `inventory.stockCount.approve` juga pembuat dokumen (pengaju/penghitung), tidak ada yang dapat menyetujui. Diputuskan di A.18 (DEC-R1A-11) | kontrak R1a `04` §4.6 |
| Parameter `inventory.adjustment_requires_approval` memakai nilai default (`true`) di R1a karena belum ada penyimpanan nilai parameter company | parameters.md (tanpa perubahan) |

### A.18 Keputusan DEF-R1A-44 (2026-12-22)

| Keputusan | Bagian |
|---|---|
| DEC-R1A-11: `approve` opname menghitung pemegang lain `inventory.stockCount.approve` di luar seluruh pembuat (pengaju dan semua penghitung). Bila nol, salah satu pembuat boleh menyetujui; dokumen ditandai `self_approved` dan audit `SELF_APPROVED` (DEF-R1A-44, issue #123) | kontrak R1a `04` §4.6, `05` §2.3, §7, AT-CNT-07 |
| Catatan: pengecualian ini khusus dokumen gudang (A.17 per gudang, A.18 di luar pembuat opname) dan merinci aturan satu-approver 3.1.2.4 untuk dokumen dengan lebih dari satu pembuat; teks 3.1.2.4 dan matriks R0 `05` tidak berubah | 3.1.2.4 |

### A.19 Kontrak S6b dirinci (2026-12-22)

| Keputusan | Bagian |
|---|---|
| Jurnal manual: alur `DRAFT → PENDING_APPROVAL → POSTED`/`REJECTED` dan `DRAFT → CANCELLED` (DEC-R1A-13, migration 0014), ditegakkan trigger; kolom keputusan; dimensi kas/bank diisi server saat simpan dan submit; periode, nomor, `accounting_date` saat approve; outbox `journal.posted`/`journal.reversed` (event yang ada) | kontrak R1a `06` §7, `07` §2.2 |
| Reversal jurnal manual = jurnal pembalik yang disetujui pemegang `accounting.journal.reverse` lain; reversal ditolak dapat diajukan ulang (DEF-R1A-47) | `06` §7.3 |
| `accounting.manual_journal_requires_approval` memakai default `true` di R1a (DEC-R1A-14); jalur `false` ditunda (DEF-R1A-48) | `06` §7.2 |
| GL, TB, buku kas/bank, ekspor berbasis `accounting_date` (kolom baru 0014, DEF-R1A-49); ekspor CSV unduh langsung, ≤ 366 hari dan ≤ 50.000 baris, anti formula injection (DEC-R1A-12, DEF-R1A-45) | `06` §8, `07` §2.2 |
| Audit ekspor dan `SELF_APPROVED` ditunda ke S10 (DEF-R1A-46) | `06` §8 |
| AT-ACC-11–13 dirinci, AT-ACC-15 baru | `06` §9 |
| Status S3b: selesai | `00` |

### A.20 Pembagian S2 dan kontrak S2a (2026-12-22)

| Keputusan | Bagian |
|---|---|
| DEC-R1A-15 (diputuskan pemilik produk): S2 dipecah menjadi S2a (storefront publik SSR + pencarian + SEO teknis di subdomain platform), S2b (akun customer + email), S2c (custom domain DNS/TLS), S2d (CMS halaman/blog + gambar) | kontrak R1a `00` |
| DEC-R1A-16 (diputuskan pemilik produk): urutan kerja S2a → S4; S2b, S2c, S2d menyusul sebelum go-live R1a | `00` |
| Kontrak S2a: migration 0015 (`unaccent`, `pg_trgm`, `products.search_document`, `redirects`, `pricing_sku_has_price`), fungsi publik baru katalog/inventory/CMS & SEO (batas modul), redirect lewat port CMS & SEO dengan rantai diratakan, procedure `storefront.*` termasuk `liveOffer`, cache HTML Redis + invalidasi event, `apps/worker` minimal, AT-SF-01–11 | `08` |
| Perubahan slug produk `ACTIVE`/`ARCHIVED` tidak lagi ditolak sejak S2a (mencabut INV-C3 penolakan sementara) dan menerbitkan `product.slug_changed` | `01` INV-C3, `02` §2, `08` §2.2 |
| S4 hanya checkout guest; klaim order guest dan FR-028 pindah ke S2b | `00` |
| Resolver 0001 dipakai apa adanya; tenant ditangguhkan → 404 sementara (DEF-R1A-50). Ketersediaan dari gudang default (DEF-R1A-51). Gambar tanpa rendition sampai S2d (DEF-R1A-52). DEF-R1A-53–56 | `08` |
| DEC-R1A-17 (diputuskan pemilik produk): fungsi SECURITY DEFINER baru `outbox_pending_tenants` (hanya ID tenant) untuk relay outbox lintas tenant; worker tetap `app_rw` per tenant | `08` §2.4, §5.1 |
| DEC-R1A-18 (diputuskan pemilik produk): fungsi SECURITY DEFINER baru `resolve_storefront_by_host_v2` mengembalikan status tenant; tenant `SUSPENDED`/`OFFBOARDING` → 503 (DEF-R1A-50) | `08` §2.4, §3.1 |
| Status S6b: selesai (#127–#131) | `00` |

### A.21 Ruang lingkup S4 dan kontrak checkout (2026-12-22)

| Keputusan | Bagian |
|---|---|
| DEC-R1A-19 (diputuskan pemilik produk): metode kirim `PICKUP` dan `FLAT_RATE` per storefront dibangun di S4; shipment dan titipan ongkir tetap S7 | `00`, `09` §2.3 |
| DEC-R1A-20 (diputuskan pemilik produk): checkout membuat payment `PENDING` + batas waktu + instruksi transfer (mode kode unik `NONE`); bukti, review, expiry, `ADD_1_999` di S5 | `09` §2.7, §4.3 |
| DEC-R1A-21 (diputuskan pemilik produk): captcha sebagai port; penyedia diputuskan kemudian (DEF-R1A-57), mode efektif `OFF` sampai itu | `09` §6 |
| DEC-R1A-22 (diputuskan pemilik produk): S4 dipecah S4a (migration, domain, API, admin) dan S4b (UI storefront) | `00` |
| Kontrak S4: migration 0016 (customer guest, cart, metode kirim, order, line, riwayat status, payment, kolom rekening transfer), `cart.*`, `order.checkout`, `order.view`, admin order/metode kirim, AT-CHK-01–11; FR-063 dipindah ke S5 (DEF-R1A-60) | `09`, `00` |
| Status S2a: selesai (#132–#137) | `00` |
| Review independen PR #138: idempotency lewat `idempotency_records`, nomor order lewat `document_sequences`, hash identitas HMAC berkunci rahasia, token order diturunkan HMAC, rumus total tanpa pajak ganda, customer guest tidak ditimpa, scope `W` untuk `order.read`, AT [K] tambahan (03, 07, 08), AT-CHK-12–15 | `09` |
| DEC-R1A-23 (diputuskan pemilik produk): ADR-0046 diterima: storefront sebagai proxy tepercaya kedua dan batas laju cart/checkout; menyelesaikan DEF-R1A-54 | ADR-0046, `09` §3.1, §4.1 |
| DEF-R1A-59 dikoreksi (berat SKU sudah ada); DEF-R1A-61 (alert rasio expired → S5), DEF-R1A-62 (api.md 10.5) | `03` |

### A.22 Storefront S4b (2026-12-23)

| Perubahan | Bagian |
|---|---|
| Halaman `/keranjang`, `/checkout`, `/pesanan` dan form "Tambah ke keranjang" di halaman produk; token cart/order dan ID perangkat di cookie `httpOnly`; halaman bercookie tanpa cache HTML (`no-store`); POST lintas origin ditolak | `09` §5.2 |
| `PRICE_CHANGED` di storefront: ringkasan server (termasuk pajak) ditampilkan, pembeli mengonfirmasi ulang dengan `idempotencyKey` yang sama | `09` §5.2 |
| Storefront menambahkan alamat socket ke `X-Forwarded-For`; compose memberi Caddy dan storefront IP tetap dan mengisi `TRUSTED_PROXY_CIDRS` api (ADR-0046) | `09` §5.2, deployment.md |
| §5 kontrak checkout dipecah: 5.1 admin S4a, 5.2 storefront S4b | `09` §5 |
| Review independen PR #143: cookie order `Path=/` (navigasi `.data`), `STOREFRONT_PUBLIC_SCHEME`, Origin dicocokkan penuh (skema + host + port), ringkasan dimuat ulang setelah `PRICE_CHANGED`, error field tanpa input ditampilkan, tambah ke keranjang berhenti bila jumlah sekarang tidak terbaca | `09` §5.2, deployment.md |

### A.23 Ruang lingkup S5 dan kontrak pembayaran (2026-12-23)

Keputusan pemilik produk:

| ID | Keputusan |
|---|---|
| DEC-R1A-24 | S5 dipecah S5a (bukti, review, receipt + P-01, SLA), S5b (expiry, late payment, pembatalan, alert rasio expired), S5c (notifikasi email, order manual) |
| DEC-R1A-25 | Mode kode unik `ADD_1_999` (FR-067) pindah dari R1a ke R1b bersama impor mutasi (FR-071); R1a hanya `NONE` |
| DEC-R1A-26 | S5 hanya membuat refund `REQUESTED`; persetujuan, jurnal P-04, dan pembayaran refund di S9 |
| DEC-R1A-27 | File bukti transfer di object storage privat S3-compatible (Spaces); signed URL ≤ 5 menit, diaudit |
| DEC-R1A-28 | Penyedia captcha: Cloudflare Turnstile (menutup DEF-R1A-57) |
| DEC-R1A-29 | Fungsi `SECURITY DEFINER` sempit `scheduled_job_companies()` untuk job terjadwal lintas tenant (disetujui pemilik, AGENTS §6) |
| DEC-R1A-30 | ADR-0047: bucket batas laju unggah bukti dan batal pesanan |
| DEC-R1A-31 | Tautan email `/pesanan/akses/<token>` memakai token order yang sama, ditukar menjadi cookie |
| DEC-R1A-32 | Late payment parsial: order tetap `EXPIRED`, refund otomatis saat jendela tutup; order `EXPIRED` tidak dapat dibatalkan; kelebihan saat pemulihan direfund; `EXPIRED → REFUNDED` di S9 |
| DEC-R1A-33 | Tagihan transfer (`amount_due`) = total order dibulatkan ke atas ke rupiah penuh; selisih pecahan diselesaikan saat invoice S7 (ditetapkan 2026-12-23, temuan review PR #147) |
| DEC-R1A-34 | Order manual memakai storefront internal "Order manual" per company di channel `MANUAL` (tanpa domain, tidak dihitung `max_storefronts`), menutup DEF-R1A-83 (ditetapkan 2026-12-23) |
| DEC-R1A-35 | Semua aksi order manual memakai permission `order.createManual`; unggah bukti oleh admin memakai `payment.proof.review` (ditetapkan 2026-12-23) |
| DEC-R1A-36 | Receipt atas bukti yang diunggah pengguna yang sama boleh dicatat dengan alasan wajib (10–500 karakter) dan audit `payment.receipt.self_verified` (ditetapkan 2026-12-23, temuan review PR #162) |
| DEC-R1A-37 | ADR-0048: unggah bukti oleh staf dibatasi per pengguna (`admin.upload.user`, 30 / 10 menit) (ditetapkan 2026-12-24, temuan review PR #167) |
| DEC-R1A-38 | S7 dipecah S7a (fulfillment sampai handover) dan S7b (shipment, `DELIVERED`/`COMPLETED` otomatis); tagihan kurir dan penutupan titipan ongkir (FR-080, P-09, P-15) pindah ke S8 (ditetapkan 2026-12-24) |
| DEC-R1A-39 | Alokasi gudang berprioritas (FR-075, `fulfillment.warehouse_priority`) dibangun di S7a (ditetapkan 2026-12-24) |
| DEC-R1A-40 | Handover sebagian lewat pemecahan fulfillment; setiap fulfillment di-handover utuh (ditetapkan 2026-12-24) |
| DEC-R1A-41 | `PICKING` dan `PACKED` boleh dilewati; handover dari `ALLOCATED`/`PICKING`/`PACKED` (ditetapkan 2026-12-24) |
| DEC-R1A-42 | Fulfillment dibuat otomatis dalam transaksi konfirmasi order, satu per gudang reservasi (ditetapkan 2026-12-24) |
| DEC-R1A-43 | Kontrak S7 `11` §9 (prioritas gudang 1–20, urutan pengurangan qty batal, refund `ceil` kumulatif, sisa pembulatan ke `ROUNDING_DIFFERENCE`, baris ongkir di invoice pertama, pecah dari `EXCEPTION`, penomoran `FUL-`/`INV-`), arah modul Order → Fulfillment (architecture 7.4, DEF-R1A-87), dan edge `CANCELLED` DEF-R1A-88 disetujui (ditetapkan 2026-12-24, review PR #171) |
| DEC-R1A-44 | Handover mengambil stok dari satu lokasi per baris: lokasi default dulu, lalu lokasi `ACTIVE` lain yang cukup urut kode; tidak ada yang cukup → ditolak `NO_SINGLE_LOCATION` (#178 opsi A, ditetapkan 2026-12-24) |
| DEC-R1A-45 | `track_inventory` SKU tidak dapat diubah selama SKU ada di order yang belum selesai (#181 opsi A, ditetapkan 2026-12-24) |
| DEC-R1A-46 | Satu shipment (resi) aktif per fulfillment; barang dalam beberapa paket dipecah menjadi beberapa fulfillment sebelum handover (ditetapkan 2026-12-25) |
| DEC-R1A-47 | Setelah shipment `FAILED` boleh dibuat shipment pengganti; order `COMPLETED` setelah pengganti terkirim (ditetapkan 2026-12-25) |
| DEC-R1A-48 | `RETURN_TO_SENDER` di R1a hanya mencatat status dan alasan; order tertahan `FULFILLED`, stok dan refund menunggu retur R1b (ditetapkan 2026-12-25) |
| DEC-R1A-49 | Operator gudang boleh melihat nama, telepon, dan alamat lengkap customer untuk order di gudangnya sejak fulfillment diproses sampai paket terkirim; setiap pembukaan diaudit (ditetapkan 2026-12-25) |
| DEC-R1A-50 | Kontrak S7b `11` §9: daftar kurir (12 kurir, `SELF` dengan resi opsional, `OTHER` dengan nama bebas); shipment `FAILED` terakhir boleh menjadi `RETURN_TO_SENDER`; order `COMPLETED` tidak mundur walau shipment `ASSUMED` dikoreksi (ditetapkan 2026-12-25) |
| DEC-R1A-51 | Urutan slice setelah S7b: S9 (refund sebelum handover) dulu, lalu S8 (purchasing dasar) (ditetapkan 2026-12-25) |
| DEC-R1A-52 | Refund selalu melibatkan dua orang: pembuat tidak boleh menyetujui; untuk refund buatan sistem/customer, pembayar ≠ penyetuju; satu-satunya pemegang hak boleh keduanya dengan tanda `SELF_APPROVED` (ditetapkan 2026-12-25) |
| DEC-R1A-53 | Rekening tujuan refund diisi staf setelah menghubungi customer, sebelum persetujuan (ditetapkan 2026-12-25) |
| DEC-R1A-54 | Permintaan refund tidak dapat dibatalkan di R1a; transfer gagal → `FAILED` lalu diproses ulang (ditetapkan 2026-12-25) |
| DEC-R1A-55 | Pengisi rekening tujuan tidak boleh menyetujui refund yang sama. Pembuat hanya boleh menyetujui bila satu-satunya pemegang hak; pengisi hanya bila satu-satunya pemegang lain adalah pembuat, dan pembayarnya harus orang lain selama ada (ditetapkan 2026-12-25) |
| DEC-R1A-56 | Rekening tujuan refund hanya diisi Owner dan Finance (`refund.markPaid`) (ditetapkan 2026-12-25) |
| DEC-R1A-57 | Setelah transfer gagal, refund wajib disetujui ulang (ditetapkan 2026-12-25) |
| DEC-R1A-58 | Bukti transfer refund hanya dibuka pemegang `refund.markPaid` atau `refund.approve` (Owner, Finance) (ditetapkan 2026-12-25) |
| DEC-R1A-59 | Sisa pembulatan < Rp1 per order tetap di `CUSTOMER_DEPOSIT` bila tidak ada refund yang dapat membawanya (ditetapkan 2026-12-25) |
| DEC-R1A-60 | Dua CHECK `payments` dilonggarkan khusus `EXPIRED → REFUNDED`; penjaga refund baru menggantikan `refunds_immutable`, jumlah dan penghapusan tetap ditolak (ditetapkan 2026-12-25) |
| DEC-R1A-61 | `refund.setDestination` tanpa `idempotencyKey`, sebagai pengecualian api.md 10.4 (ditetapkan 2026-12-25) |
| DEC-R1A-62 | Pembayaran supplier barang selama R1a dicatat dengan jurnal manual ke Uang Muka Pembelian; bill barang tetap R1b (ditetapkan 2026-12-25) |
| DEC-R1A-63 | Selama R1a harga PO adalah harga yang benar-benar dibayar, termasuk PPN bila ada (ditetapkan 2026-12-25) |
| DEC-R1A-64 | Pembuat PO boleh menyetujui PO-nya sendiri; tercatat di audit (ditetapkan 2026-12-25) |
| DEC-R1A-65 | Pengiriman kurir pertama memakai titipan ongkir walau gagal; kirim ulang menjadi beban penjual (ditetapkan 2026-12-25) |
| DEC-R1A-66 | "Diantar toko" yang sudah terkirim dianggap tanpa tagihan; kurir lain dapat ditandai Finance "tidak akan ditagih" dengan alasan; sisa titipan otomatis menjadi surplus (ditetapkan 2026-12-25) |
| DEC-R1A-67 | Pembalikan penerimaan barang masuk S8 dengan syarat 3.1.14.6 (ditetapkan 2026-12-25) |
| DEC-R1A-68 | S8 dipecah S8a dan S8b; operator gudang menerima barang tanpa melihat harga beli; tagihan kurir dapat di-void sebelum ada pembayaran, beserta jurnal dan titipannya (ditetapkan 2026-12-25) |
| DEC-R1A-69 | Supplier dikelola pemegang `purchasing.po.manage` atau `purchasing.bill.manage`; rekening supplier hanya diubah pemegang `purchasing.payment.record` (Owner, Finance) (ditetapkan 2026-12-25) |
| DEC-R1A-70 | Pembalikan penerimaan barang memerlukan `purchasing.po.approve` (ditetapkan 2026-12-25) |
| DEC-R1A-71 | Pembalikan penerimaan lain tidak menghalangi pembalikan, dan average cost dipulihkan bila pool menjadi kosong (ditetapkan 2026-12-25) |
| DEC-R1A-72 | Pembayaran supplier dapat dibalik dengan alasan (ditetapkan 2026-12-25) |
| DEC-R1A-73 | Satu shipment boleh ditagih lagi sebagai koreksi (boleh memakai titipan) atau biaya retur (selalu beban penjual) (ditetapkan 2026-12-25) |
| DEC-R1A-74 | Satu orang Finance boleh mengisi rekening kurir, memposting tagihan, dan membayarnya; semuanya diaudit (ditetapkan 2026-12-25) |
| DEC-R1A-75 | Batas 200 baris untuk PO, penerimaan, dan tagihan kurir (ditetapkan 2026-12-25) |
| DEC-R1A-76 | S-08 dipersempit sesuai DEC-R1A-65 sebagai klarifikasi versi kebijakan posting 1, tanpa ADR, karena belum ada posting nyata (DEF-R1A-113) (ditetapkan 2026-12-25) |

| Perubahan | Bagian |
|---|---|
| Kontrak baru `10` (S5a–S5c, captcha), AT-PAY-01–15 | `10` |
| FR-067 → R1b | 3.1.9 |
| Rencana `00`: baris S5a/S5b/S5c; FR-059 (sisa) dan FR-062 ke S7 | `00` |
| DEF-R1A-66–73; DEF-R1A-57 diputuskan; DEF-R1A-61 dirinci | `03` |
| DEC-R1A-33, DEF-R1A-74–75; replay unggah bukti per order + hash isi; audit tanpa teks bebas | `10` §2.1, §4.1, §8; `03` |
| S5b: `refund.requested` dan `storefront.expired_ratio_spiked` masuk katalog event (DEF-R1A-73); pembilang alert rasio dari riwayat status order; kolom `id` di `scheduled_alert_state` | architecture 7.7.3; `10` §6.4; `03` |
| Turnstile: kedua key dibaca API, site key lewat `checkout.options`; `ADAPTIVE` tanpa dimensi email; CSP ditunda (DEF-R1A-76–77, mohon tinjau pemilik); catatan deploy `TURNSTILE_*` | `10` §10; `03`; deployment 13.2 |
| S5c: alur kirim notifikasi (klaim `SKIP LOCKED`, `Idempotency-Key` provider), mesin status pengiriman, webhook Resend bertanda tangan dengan tenant dari tag email tanpa `SECURITY DEFINER`, hash penerima HMAC (DEF-R1A-78–80, DEF-R1A-79 mohon tinjau pemilik); tabel event → template → penerima; pengingat bayar sekali per batas waktu; lease klaim, cek ulang alamat sebelum kirim, pemetaan galat provider; webhook 503 bila `SENT` belum tercatat; secret per proses; penjaga order `DRAFT` migration `0019` | `10` §7.1, §7.3, §11, §13; `09` §2.0; `03`; deployment 13.2 |
| Review kode S5c (#158, DEF-R1A-81): render memakai bukti/refund terbaru, email rasio expired tanpa nama storefront; `payment_confirmed` dilewati untuk late payment; webhook 503 hanya untuk `PENDING`; worker membaca `CHECKOUT_IDENTITY_HASH_KEY`/`ORDER_ACCESS_TOKEN_KEY` | `10` §7.1; `03`; deployment 13.2 |
| Review tautan email (PR kode #160, PR docs #161): token di-redact juga dari `Location`; hanya bentuk kanonik `/pesanan/akses`; risiko cookie order ditimpa situs lain diterima (DEF-R1A-82, mohon tinjau pemilik); filter log Caddy production | `10` §7.2; `03`; deployment 13.2 |
| S5c order manual: storefront internal channel `MANUAL` (`storefronts.kind`, migration `0020`), procedure `order.createManual`/`updateDraft`/`discardDraft`/`place`, unggah bukti oleh admin, verifikasi oleh pengunggah dengan alasan (DEC-R1A-34–36, DEF-R1A-83) | `10` §7.3, §8, §12; 3.1.3; 3.1.1; data-model 9.4; api.md 10.5; `03` |
| Review kode order manual (#164): nama pengirim email order manual = nama tampilan company (DEF-R1A-84); `order.place` opsional `expectedUpdatedAt`; `STALE_DRAFT`; batas 100 baris dan qty 9.999 (§11); varian teks keempat template dan fallback reply-to | `10` §7.1, §7.3, §11; `03` |
| Rincian unggah bukti staf dan DEC-R1A-36: pemeriksaan Origin = Host, hash idempotency varian staf, `uploadedByUserId` di event (pengunggah tidak menerima `payment_proof_new`), `payment.get` `uploadedByCaller` + `selfVerificationReason` | `10` §7.3 |
| ADR-0048 (DEC-R1A-37): unggah bukti oleh staf dibatasi `admin.upload.user` 30 / 10 menit per pengguna; bucket per order ADR-0047 tidak lagi dipakai varian staf (bucket IP memang tidak berlaku) | `adr/0048`, `10` §7.3 |
| Kontrak S7 (`11`): alokasi gudang + ketersediaan storefront sesuai prioritas (menutup DEF-R1A-51), fulfillment, handover + invoice + P-02/P-03, pembagian nilai kumulatif dan sisa pembulatan (DEF-R1A-74), pembatalan per line/qty; S7b garis besar; architecture 7.4: Order boleh memanggil Fulfillment (DEF-R1A-87); status slice S4a–S5c diperbarui; DEF-R1A-85–88 | `11`, `00`, `03`, `08` §4.3, `09` §3.2, `10` §6.3, architecture 7.4 |
| Review kode S7a alokasi (#173): prioritas gudang disimpan compare-and-set, daftar kosong sebagai `[]` (bukan hapus baris), set tanpa perubahan tidak menaikkan versi; gudang diperiksa ulang di bawah lock; ketersediaan = ada gudang dengan stok > 0; tanpa gudang sellable → `INTEGRATION_NOT_CONFIGURED`; late payment memakai alokasi berprioritas; `details.skuId` untuk stok kurang | `11` §2.7, §3; `08` §4.3; `10` §6.2 |
| S7a fulfillment: semua procedure `fulfillment.*` (termasuk bacaan) lewat orkestrator Order karena kunci order wajib lebih dulu (§1.2) dan Fulfillment tidak membaca `orders`; `FULFILLMENT_QTY_MISMATCH` untuk pelanggaran Invariant Q; alasan riwayat `FULFILLMENT_ALLOCATED`; gudang cadangan fisik aktif untuk order tanpa stok saat konfirmasi bila gudang sellable habis (late payment tetap refund) | `11` §1.1, §4.1, §4.2 |
| Review kode S7a handover (#177): porsi ongkir receipt bertahap minimal `teralokasi − sisa barang` supaya total ongkir tepat (DEF-R1A-89); status reservasi yang habis dilepas = `CLOSED` (bukan `RELEASED`); lokasi asal stok handover (DEF-R1A-90) dan perubahan `track_inventory` sebelum handover (DEF-R1A-91) terbuka; `04`/`05` disesuaikan: `ISSUE` diterima port produksi sejak S7a (P-03) | `10` §5; `11` §6, §11; `03`; `04` §5.6; `05` |
| DEF-R1A-90 dan DEF-R1A-91 diputuskan (DEC-R1A-44, DEC-R1A-45): pemilihan lokasi `ISSUE_OUT` di mesin posting; `SKU_IN_OPEN_ORDER`; late payment dengan flag SKU berubah → refund; AT-FUL-11, AT-SKU-02 | 3.1.4; `01` INV-C1; `02`; `03`; `04` §3, §5.1, §5.3; `05`; `09` §4.2; `10` §6.2, §7.3; `11` §1.2, §5, §10, §11 |
| `order.cancelLines`: `STALE_ORDER`, alasan riwayat `REMAINING_LINES_CANCELLED`, dan event ikutan (`order.cancelled`/`order.fulfilled`/`refund.requested`) dirinci; email refund menyebut nominal hanya bila payment punya satu refund; `order.get` memuat id line dan qty batal | `11` §6; `10` §7.1; `09` §3.2 |
| Layar S7a: `order.cancelLinesPreview`; `fulfillment.list` dengan `orderId`, nama gudang, dan invoice; aturan line terlihat untuk scope gudang; letak layar prioritas gudang; qty belum diserahkan di `order.get` | `11` §4.1, §6, §7; `09` §3.2 |
| Kontrak S7b dirinci: shipment, resi manual, `DELIVERED` `ASSUMED`, `COMPLETED` otomatis, alamat untuk gudang, email pesanan dikirim dan diterima, titipan `COLLECTED` (`REFUNDED` pindah ke S9); DEF-R1A-92–96; AT-SHP-01–09 | `11` §0, §8–§11; `00`; `03`; `09` §3.2; `10` §7.1; 3.1.10.3; api.md 10.5 |
| Implementasi S7b PR 1: `shipment.recipient` berupa mutation tRPC; potongan SQL metode kirim di `shipment.list`; skrip backfill titipan dijalankan setelah restart | `11` §8.2, §8.5, §8.7; deployment 13.4 |
| Kontrak S9 (`12`): persetujuan dan pembayaran refund, P-04/S-03/P-07, porsi ongkir, sisa pembulatan, rekening tujuan disamarkan dan diaudit; DEF-R1A-97–100; AT-RFD-01–12 | `12`, `00`, `03`, `10` §7.1, api.md 10.5 |
| Perbaikan kontrak S9 dari review: pengecualian dua orang diperketat, CHECK `payments` untuk `EXPIRED → REFUNDED`, porsi ongkir refund dari kode lama, penjaga kolom refund, akses bukti transfer; DEF-R1A-101–102 | `12` §2–§5, §8–§9, `03`, api.md 10.4–10.5 dan 10.7, data-model 9, deployment 13.4 |
| Implementasi S9 PR 2: `order.view` mengirim `PROCESSING`/`PAID`, bukan status refund mentah; bucket ADR-0048 `admin.upload.user` dipakai bersama oleh `POST /uploads/refund-proof`; urutan restart rilis S9 (worker lebih dulu); route unggah bukti masuk OpenAPI | `12` §3, §6; deployment 13.4; `api/openapi.yaml` |
| Kontrak S8 (`13`): supplier, PO, penerimaan dan pembalikan, tagihan kurir, titipan, pembayaran supplier; DEF-R1A-103–115; AT-PUR-01–07, AT-BIL-01–08 | `13`, `00`, `03`, `04` §5.6; 3.1.10.5; 3.1.13; 3.1.14.6; 3.1.15.4 S-08; architecture 7.4, 7.7; api.md 10.5; data-model 9.5, 9.7 |
| Implementasi S8a PR 1: `purchasing.report.exportOpenGrni`; INV-C2 dijaga FK baris PO; constraint trigger qty dan status PO; AT-POST-01 memakai `OPENING_BALANCE` karena `RECEIPT` kini didukung | `13` §2.1, §4; `04` §5.6 |
| Implementasi S8a PR 2 (layar SCR-023): `catalog.sku.uomConversions` (baca) untuk konversi default di form PO; nomor baris di `receipt.openOrders` | `02`; `13` §3.2, §4 |
| Implementasi S8b PR 3: `bill.matchShipments` dan `bill.preview` berupa mutation tRPC; ekspor laporan utang dan titipan; `BILLING_NOT_WAIVABLE`; pembalik titipan dijaga FK ke entri asalnya; index saldo titipan menggantikan index order; isi `shipment_charges` dijaga terhadap baris bill-nya; kode `PASS_THROUGH_MISMATCH` juga di pratinjau | `13` §6, §7.2; data-model 9.7 |
| Implementasi S8b PR 4 (layar SCR-024): tab Tagihan kurir, Utang, dan Titipan ongkir di Pembelian; peringatan kurir berbeda dari nama supplier | `13` §6.1, §9 |
| Kontrak S10a (`14`): dokumen saldo awal, impor CSV, order saldo awal, posting P-16, pembalikan; S10 dipecah S10a–S10c; AT-INV-25 pindah ke R1b; porsi ongkir pesanan lama masuk titipan; DEC-R1A-77–95, DEF-R1A-116–121; AT-OPB-01–12 | `14`, `00`, `03`, `04` §5.6; 3.1.16; 3.1.15.4 P-16; architecture 7.4, 7.7; api.md 10.5; data-model 9.7; roadmap 17.4 |
| Implementasi S10a PR 1: migration `0027` dibagi dengan `0028` (order, payment, titipan); `companies.cut_over_date` diisi saat posting; kolom CSV tak dikenal atau baris berjumlah sel berbeda ditolak; akun lain diisi tepat satu sisi; mengubah tanggal atau mengosongkan baris dihitung sebagai pembuat; AT-POST-01b memakai `REVERSAL` atas `ISSUE` | `14` §1–§3, §5, §11; architecture 7.4 |
| Implementasi S10a PR 2: migration `0028`; draft pesanan lama terkunci menolak `order.place`, ubah, dan buang di database; baris pesanan lama ditulis ulang dengan id baru saat posting (reservasi draft tidak dapat diubah, `0018`); `.voidOrder` memakai versi order (`STALE_ORDER`); `.copyFromReversed` memakai versi dokumen yang dibalik; alasan penolakan pembalikan `ORDER_STATUS`, `FULFILLMENT_STARTED`, `HAS_REFUND`, `BILL_CHANGED`, `STOCK_RESERVED`; `POST /uploads/opening-balance` di OpenAPI | `14` §4, §6–§8, §11; api.md 10.7; `api/openapi.yaml` |
| Implementasi S10a PR 3: layar SCR-025; `.list` juga mengembalikan `today`, `firstPeriodStart`, dan `locked` untuk form cut-over dan peringatan jurnal pertama; kolom, contoh, dan batas CSV pindah ke `@solva/shared/opening-balance` supaya domain dan web memakai satu sumber | `14` §7, §8, §11 |
| Kontrak S10b (`15`): rekonsiliasi R-01–R-09/R-11 lewat antrean worker, rebuild proyeksi per pool, laporan deposit customer dan valuasi persediaan; modul Rekonsiliasi; DEF-R1A-122–127; DEC-R1A-96–106 (pemilik produk, 2026-12-28); AT-REC-01–08 | `15`, `00`, `03`, `10` §3; architecture 7.4; api.md 10.6; data-model 9.6; 3.1.12.2; 3.1.12.10; 3.3 |
| Implementasi S10b PR 1: migration `0029`; pemeriksaan, antrean, dan loop worker rekonsiliasi dengan pool database sendiri; `refunds.deposit_amount` ditulis saat refund disetujui; `posted_at` jurnal manual dan masa berlaku mapping memakai waktu sesudah akun dikunci (`15` §3.1); kerusakan satu kolom proyeksi dapat memunculkan beberapa kode sekaligus (stok salah memunculkan R-01, R-02, dan R-06), sehingga AT-REC-02 menguji himpunan kodenya; nilai R-09 di gudang transit juga butuh `inventory.cost.read`; kueri pemeriksaan membaca ledger per company, bukan per pool, dan mematikan nested loop serta JIT di transaksinya, supaya waktunya tidak bergantung pada statistik tabel; worker yang dihentikan tidak mengklaim run berikutnya | `15` §2–§5, §7, §9 |
| Implementasi S10b PR 2: laporan deposit customer dan valuasi, SCR-022, status pemeriksaan di dashboard; tanggal dan umur deposit dihitung dari saat penerimaan dicatat, termasuk pesanan lama (saat saldo awal diposting), sama dengan laporan titipan; saldo yang tidak cocok dengan status pesanan ditandai tanpa penyebab; ekspor laporan dibaca dalam satu keadaan database | `15` §6, §7, §9 |
| DEC-R1A-107 (pemilik produk, 2026-12-28): average cost yang rusak pada barang berstok 0 dicatat sebagai DEF-R1A-128 dan diperbaiki di R1b | `03`, `15` §5.2 |
| Kontrak S10c (`16`): audit log tenant dengan rincian menurut izin modulnya, audit untuk aksi sensitif yang belum tercatat, ekspor data company sebagai ZIP lewat worker; modul Audit & ekspor; DEF-R1A-129–137; DEC-R1A-108–122 (pemilik produk, 2026-12-28); AT-AUD-01–05, AT-EXP-01–08 | `16`, `00`, `03`; 3.1.1.9; R0 `03` §5.4; architecture 7.4, 7.7.4; api.md 10.5 |
| Perbaikan #179: late payment mereservasi ulang stok sebelum posting P-01, sehingga tidak lagi dapat deadlock dengan handover atau adjustment; hasil dan jurnalnya tidak berubah | `10` §6.2 |
| Implementasi S10c PR 1: migration `0030` (indeks audit), aksi §2.2 dicatat, registry aksi dan kunci snapshot, `audit.*`, SCR-033 tab audit log, `ip_hash`/`user_agent_hash` diisi dari permintaan HTTP; `companyId` pada `audit.*` diterima sebagai data filter; laporan bulanan = tombol "Laporan bulan lalu"; DEF-R1A-138 | `16` §2–§3, §6, §8 |
| Implementasi S10c PR 2: migration `0031` (`export_jobs`, `export_objects`), registry setiap tabel dan kolom, ZIP dari satu snapshot, worker ekspor dan pembersihan di loop rekonsiliasi, `export.*`, SCR-033 tab Ekspor data; adapter S3 pindah ke `@solva/domain/storage-s3`; memori worker 256 MB; atribut produk, opsi varian, dan alamat gudang tidak ikut karena kunci JSON-nya bebas diketik | `16` §4–§6, §8, deployment 13.2, 13.3.3, 13.4 |
| Kontrak S11 (`17`): consent, atribusi order, tag browser, `purchase` dan `refund` server-side per storefront, QA SEO; DEF-R1A-139–147; DEC-R1A-125–141 (pemilik produk, 2026-12-29). Bagian 9.7, 7.4, 10.5, 12.5, 14, dan 16 diselaraskan | `17`, `03`, `09` §4.2, data-model, architecture, api, security, analytics, integrations |
| DEC-R1A-124 (pemilik produk, 2026-12-29): atribut produk, opsi varian, dan alamat gudang tetap di luar ekspor data | `16` §4 |
| Implementasi S11 PR 1: migration `0032_analytics`, tujuan analytics per storefront dengan token terenkripsi (`INTEGRATION_SECRET_KEY`), aktivasi pengiriman server, `storefront.consent.*`, ringkasan consent, dan layar Analytics. Tabel atribusi dan pengiriman menyusul bersama kodenya; tujuh variabel analytics per deployment dihapus dari `.env.example` | `17` §2, §3, §8, §11, deployment |
| Implementasi S11 PR 2a: banner persetujuan, "Pengaturan privasi", tag GA4 per host, Pixel Meta dan TikTok di bingkai terisolasi `/privasi/tag`, kamus event browser, dan cookie sumber kunjungan. Atribusi di pesanan menyusul di PR 2b | `17` §3, §4, §6, §11 |
| Implementasi S11 PR 2b: migration `0033` (`order_attributions`), sumber kunjungan dan keadaan persetujuan per order, bukti serta penarikan persetujuan lewat `/pesanan` dan oleh staf (SCR-012), pengosongan identitas saat ditarik. UTM, path, dan host perujuk masuk ekspor "Order" | `17` §3.4, §4.3, §5.5, §6; `data-model` 9.7 |
| Implementasi S11 PR 3: migration `0034` (`analytics_deliveries`), pengiriman `purchase` dan `refund` dari worker di loop sendiri, status dan ulang manual, "Uji kirim", dan penghapusan identitas pelacakan 180 hari. Worker kini membaca `DEPLOYMENT_ENV` dan `INTEGRATION_SECRET_KEY` | `17` §5, §6, §8; `data-model` 9.7; `deployment` |
| Implementasi S11 PR 4: `pnpm seo:qa` dan ujinya, panduan QA analytics, `X-Robots-Tag: noindex` di storefront di luar production dan di admin (13.6). Gambar produk kembali 1:1 (atribut `height` mengalahkan `aspect-ratio`), dan satu gambar kandidat LCP per halaman didahulukan. Target LCP diperiksa lagi setelah S2d (DEF-R1A-148) | `17` §7, `03`, `seo` 15.5, `deployment` 13.6, integrations |
| Kontrak S2b (`18`, draf): akun customer dengan password dibuat sesudah email terbukti, sesi customer di `sessions`, cart akun, checkout customer dan FR-028, pesanan dan klaim pesanan tamu, `sign_up`; DEF-R1A-149–152. Token order tidak lagi dicabut saat klaim | `18`, `03`, `09` §3.3, data-model, api |
| DEC-R1A-123 (pemilik produk, 2026-12-28): provisioning memberi Owner role dengan assignment `TENANT`, supaya ia melihat audit log seluruh tenant (DEF-R1A-138); keanggotaan company tetap diperlukan untuk data company | 3.1.1.5, `03` |
| ADR-0049 (pemilik produk, 2026-12-28): MFA wajib ditegakkan pada setiap permintaan staf, bukan saat login; sesi yang tertahan hanya dapat mendaftarkan MFA atau keluar; production wajib `MFA_SECRET_KEY` | adr, 3.1.2.5, R0 `03` §5.3 |
| ADR-0047 (batas laju unggah bukti dan batal pesanan) | adr |
| Kontrak S2b (`18`) disetujui (pemilik produk, 2026-12-29; PR #228 di-merge tanpa catatan): DEC-R1A-142 password dibuat sesudah tautan email; 143 minimal 10 karakter, menolak password umum (di bawah syarat NIST, risiko diterima); 144 sesi 30 hari; 145 klaim pesanan tamu dipilih sendiri; 146 tautan pesanan lama tetap berlaku sesudah klaim; 147 penggabungan cart memakai jumlah terbesar; 148 customer 3 order belum lunas, batas bayar 24 jam, tanpa captcha, 10 per barang sampai ada pesanan dibayar; 149 email checkout terkunci ke akun; 150 email terdaftar tidak diungkap di layar; 151 satu akun per company, masuk per toko; 152 ganti email dan hapus akun di R1b; 153 order manual staf tidak tampil di akun; 154 permintaan tautan dihapus sesudah 7 hari; 155 captcha mulai permintaan ke-5 dan paling banyak 200 email akun per toko per jam | `18` §10 |
| DEF-R1A-148 (LCP) disetujui (pemilik produk, 2026-12-29): Lighthouse diulang setelah S2d dan target LCP wajib terpenuhi sebelum go-live R1a | `17` §7.1, `03` |
| Implementasi S2b PR 1: migration `0035_customer_accounts`, `storefront.account.*` untuk permintaan tautan, aktivasi, atur ulang, masuk, keluar, dan ganti password; tiga template email akun; job hapus permintaan tautan; DEF-R1A-153–154 | `18`, `16` §3.2, architecture 7.7.3, `03` |
| Implementasi S2b PR 2: layar akun (`/akun`, masuk, daftar, lupa password, password, profil, alamat), `storefront.account.updateProfile` dan `.address.*`, cart akun dan penggabungan saat masuk, saringan log `/akun/akses`. Checkout dengan akun ditolak sampai PR 3 | `18`, `deployment.md`, `00-rencana` |
| DEC-R1A-156 (pemilik produk, 2026-12-30): nama dan telepon wajib saat aktivasi akun customer (sebelumnya telepon opsional). Atur ulang password tidak meminta dan tidak mengubah keduanya | `18` §3.1 |
| DEC-R1A-157 (pemilik produk, 2026-12-30): sesi customer yang tidak sah atau berakhir dijawab `UNAUTHORIZED` dengan pesan "Silakan masuk kembali", bukan pesan gagal masuk | `18` §8 |
| Pilihan implementasi S2b disetujui (pemilik produk, 2026-12-30): daftar password umum pendek yang tertanam di kode; kelompok audit "Akun customer" dengan izin rincian `customer.read`; event `customer.access_requested` dan `customer.password_changed`; action Turnstile `account` | `18`, `16` §3.2, architecture 7.7.3 |
| Implementasi S2b PR 3: checkout customer (batas per akun, batas waktu 24 jam, "Simpan alamat ini"), `storefront.account.order.*`, unggah bukti lewat sesi (`X-Order-Number`), `/akun/pesanan` dan klaim pesanan tamu, audit `customer.order.claimed`, `sign_up`, nomor pesanan tidak dilaporkan ke platform. Ikut diperbaiki: header 1 px melebihi layar 360 px | `18` §6, §8, `00-rencana` |
| DEC-R1A-158 (pemilik produk, 2026-12-30): nomor pesanan tidak pernah dikirim ke GA4, Meta, atau TikTok. `order_id`, `transaction_id`, dan `event_id` memakai id order. Berlaku untuk `order_placed`, `purchase`, dan `refund`. Kode menyusul di PR terpisah | 16.3–16.4, `17` §4.2, §5.1, `18` AT-ACC-09, `qa-analytics` |
| Implementasi DEC-R1A-158: event analytics memakai id order; migration `0036` menulis ulang `event_id` `purchase` lama | `17` §4.2, §5.1 |
| Kontrak S2c (`19`) dan ADR-0050 (draf): domain custom, verifikasi DNS, TLS on-demand, domain utama, verifikasi ulang; DEF-R1A-156–158; AT-DOM-01–07. Usulan `19` §9 (termasuk #9) menunggu pemilik | `19`, `00`, `03`; 3.1.3.1; data-model 9.4; api.md 10.5–10.6 |
| DEC-R1A-159 (pemilik produk, 2026-12-31): Izin sertifikat lewat fungsi `SECURITY DEFINER` sempit milik `solva_resolver` (ADR-0050, mengubah syarat #1 ADR-034) | `19` §9 #1 |
| DEC-R1A-160 (pemilik produk, 2026-12-31): Satu widget Turnstile platform; pemilik mendaftarkan hostname tiap toko | `19` §9 #2 |
| DEC-R1A-161 (pemilik produk, 2026-12-31): Satu domain custom per storefront; admin memilih `www` atau apex | `19` §9 #3 |
| DEC-R1A-162 (pemilik produk, 2026-12-31): Domain unik hanya sesudah terbukti (`VERIFIED`/`ACTIVE`) | `19` §9 #4 |
| DEC-R1A-163 (pemilik produk, 2026-12-31): Worker mengaktifkan `VERIFIED → ACTIVE` dengan probe TLS | `19` §9 #5 |
| DEC-R1A-164 (pemilik produk, 2026-12-31): Domain utama dipilih admin | `19` §9 #6 |
| DEC-R1A-165 (pemilik produk, 2026-12-31): Bukti kepemilikan TXT ditambah CNAME/A | `19` §9 #7 |
| DEC-R1A-166 (pemilik produk, 2026-12-31): Pemberitahuan ke pemegang `storefront.domain.manage` | `19` §9 #8 |
| DEC-R1A-167 (pemilik produk, 2026-12-31): Domain yang dipegang company atau tenant nonaktif dilepas manual oleh operator platform | `19` §9 #9 |
| Koreksi kontrak S2c: prosedur admin domain bernama `storeDomain.*`, bukan `storefront.*`, agar tidak masuk awalan yang diteruskan host toko (DEF-R1A-159) | `19` §8, api.md, `03` |
| Implementasi S2c PR 1: migration `0037`, layanan domain, verifikasi DNS, `storeDomain.*`, audit, redirect antar-domain `no-store` | `19` §1–§3, §5, §7–§8 |
| Implementasi S2c PR 2: migration `0038` (fungsi izin sertifikat), `GET /internal/tls/ask`, job verifikasi, aktivasi, dan verifikasi ulang di worker, email domain, blok `/api/internal/*` di Caddy development | `19` §3–§4, §6–§7; ADR-0050; AT-DOM-03–05 |
| Implementasi S2c PR 3: layar admin SCR-005 "Storefront dan domain" (status, panduan DNS, periksa, domain utama, hapus) | `19` §8; 3.1.3.1 |
| Kontrak S2d (`20`) dan ADR-0051 (draf): gambar dan rendition, halaman dan blog, SEO per storefront; DEF-R1A-160–162; AT-MED-01–03, AT-CMS-01–03, AT-SEO-02. Usulan `20` §10 menunggu pemilik | `20`, `00`, `03` |
| DEC-R1A-168 (pemilik produk, 2027-01-02): Format isi artikel: Markdown terbatas tanpa HTML; editor teks biasa dengan pratinjau | `20` §10 #1 |
| DEC-R1A-169 (pemilik produk, 2027-01-02): Pengolah gambar `sharp` di worker, satu gambar pada satu waktu (ADR-0051) | `20` §10 #2 |
| DEC-R1A-170 (pemilik produk, 2027-01-02): Unggahan JPEG/PNG/WebP, 5 MiB, 24 megapiksel, 200 per 10 menit; worker 384 MB | `20` §10 #3 |
| DEC-R1A-171 (pemilik produk, 2027-01-02): Kategori blog satu label teks per artikel, tanpa arsip kategori di R1a | `20` §10 #4 |
| DEC-R1A-172 (pemilik produk, 2027-01-02): Penulis artikel: nama tampilan yang diketik editor | `20` §10 #5 |
| DEC-R1A-173 (pemilik produk, 2027-01-02): Berkas gambar tidak dihapus di R1a; hanya lepas kaitan | `20` §10 #6 |
| DEC-R1A-174 (pemilik produk, 2027-01-02): Ekspor data mendapat dataset `content`, tanpa berkas gambar | `20` §10 #7 |
| DEC-R1A-175 (pemilik produk, 2027-01-02): Halaman kebijakan tiga peran, tidak wajib untuk go-live tetapi diingatkan di layar | `20` §10 #8 |
| DEC-R1A-176 (pemilik produk, 2027-01-02): Peringatan deskripsi produk ganda ditunda ke sesudah R1a (DEF-R1A-162) | `20` §10 #9 |
| DEC-R1A-177 (pemilik produk, 2027-01-02): Ongkir tier berat dikerjakan sebelum go-live R1a: daftar tier "sampai berat X" per metode kirim | `09` §2.3.1 |
| DEC-R1A-178 (pemilik produk, 2027-01-02): Berat melebihi tier tertinggi → metode tidak ditawarkan | `09` §2.3.1 |
| DEC-R1A-179 (pemilik produk, 2027-01-02): Ada SKU tanpa berat → metode bertier tidak ditawarkan; admin diberi peringatan | `09` §2.3.1 |
| Implementasi S2d PR 1: migration `0039`, `POST /uploads/media`, `catalog.media.*`, rendition `sharp` di worker, runbook pencabutan, gambar produk di SCR-016 | `20` §1–§2, §5–§6; `16`; api.md; deployment.md; ADR-0051; AT-MED-01–03 |
| Implementasi S2d PR 2: `<picture>` AVIF/WebP dengan `srcset`, `width`/`height` asli, dan preload produk; Lighthouse diulang di laboratorium | `20` §4; `03` DEF-R1A-148; `17` §7; AT-MED-03 |
| Implementasi S2d PR 3: migration `0040`, `cms.content.*`, `cms.seo.*`, `cms.media.list`, Markdown terbatas di `@solva/shared`, SCR-031. Batas panjang: judul 200, ringkasan 500, isi 40.000 (dan 50.000 byte), kategori 60, penulis 100, judul SEO 200, deskripsi SEO 320 karakter. Slug terbit unik per toko untuk halaman dan artikel bersama. Kolom `redirects.content_item_id` mencatat konten pemilik redirect. Halaman toko menyusul di PR 4 | `20` §1, §3–§6; `16` §2–§4; architecture.md; data-model.md; AT-CMS-01–03 |
| Implementasi S2d PR 4: rute toko `/blog`, `/blog/{slug}`, `/halaman/{slug}`; `storefront.content.*`; tautan kebijakan di footer dan halaman produk; metode dan ongkir di HTML halaman produk; judul dan deskripsi beranda dari pengaturan SEO; konten di sitemap; blokir crawler AI di `robots.txt` (`503` bila pilihan tenant tidak dapat dibaca); layar analytics menawarkan alamat halaman privasi toko | `20` §3–§4; `08` §3.2; seo.md §15.4–§15.5; AT-SEO-02, AT-CMS-01–02 |
