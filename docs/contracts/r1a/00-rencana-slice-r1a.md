# Rencana Slice R1a

> Bagian dari [R1a Technical Contract Pack](README.md) · Status: DRAFT · S1 selesai 2026-12-18

Urutan mengikuti [roadmap.md](../../roadmap.md) 17.2 butir 2. Setiap slice: kontrak → migration → domain + tRPC → layar → acceptance. Slice berikutnya dimulai setelah slice sebelumnya lulus CI di `main`.

| Slice | Isi | FR | Bergantung pada | Kontrak | Status |
|---|---|---|---|---|---|
| S1 | Katalog & UOM, price list, resolusi harga | FR-034–FR-036, FR-038, FR-040, FR-041 | R0 | `01`, `02` (pack ini) | **Selesai** (#71–#89, lihat [README](README.md#status-progres-per-2026-12-18)) |
| S2a | Storefront publik SSR (`apps/storefront`) di subdomain platform: resolver host, beranda, kategori, produk, pencarian FTS, SEO teknis (metadata, canonical, JSON-LD, sitemap, robots), redirect 301 otomatis, produk habis stok/tidak dapat dijual, cache HTML Redis + invalidasi event, `apps/worker` minimal (relay outbox) | FR-021 (sebagian), FR-023 (sebagian), FR-024, FR-130 (sebagian), FR-131, FR-132 | S1, S3a (`getAvailability`) | `08` (dirinci 2026-12-22) | **Selesai** (#132–#137) |
| S2b | Akun customer: daftar, login, verifikasi email, reset password, guest; email transaksional (Resend, OD-15) | FR-025, FR-026 (klaim order guest), FR-028, FR-030 | S2a, S4a, S4b, S5c, S11 | `18` (disetujui 2026-12-29) | PR 3 dari 3 |
| S2c | Custom domain: verifikasi DNS, TLS on-demand Caddy, verifikasi ulang harian, domain primer | FR-021 (sisa), FR-022 | S2a | `19` (disetujui 2026-12-31) | PR 1: domain, verifikasi DNS, API (merge). **Selesai** (#236–#239) |
| S2d | CMS halaman statis + blog, optimasi gambar (rendition WebP/AVIF), pengaturan SEO/robots per storefront | FR-023 (sisa), FR-129, FR-130 (sisa), FR-133 | S2a | `20` (disetujui 2027-01-02) | PR 1–2 (gambar produk, `srcset`) |
| S3a | Inventory inti: gudang + lokasi, `IN_TRANSIT` per company, ledger + proyeksi, mesin posting (port jurnal menolak sampai S6), layanan reservasi, layar baca stok | FR-088, FR-089, FR-090 (layanan), FR-096 | S1 | `04`, `05` | **Selesai** (#97, #99–#101, #103, #106–#111) |
| S3b | Adjustment dan stock opname dengan jurnal P-12/P-13 dan periode efektif | FR-091, FR-092 | S3a, S6a | `04` §4.5–§4.6, §5.6, §8; `05` §2.3 (dirinci 2026-12-22) | **Selesai** (#117–#126) |
| S4a | Cart server, checkout guest, order `PLACED` + riwayat status, payment `PENDING` + instruksi transfer (mode `NONE`), metode kirim `PICKUP`/`FLAT_RATE`, batas guest, snapshot harga + estimasi cost (FR-042), gerbang `assertPolicyApproved` (3.1.15.11), admin daftar/detail order, batas laju cart/checkout (ADR-0046) | FR-026 (guest checkout), FR-027 (sebagian: captcha port, alert rasio expired di S5 — DEF-R1A-61), FR-029, FR-042, FR-058 (sebagian), FR-065 (sebagian), FR-078 (sebagian) | S2a, S3, S6a | `09` (dirinci 2026-12-22) | **Selesai** (#138–#142) |
| S4b | Halaman keranjang, checkout, dan order (instruksi bayar) di `apps/storefront`; storefront menambahkan `X-Forwarded-For` (ADR-0046, syarat cart/checkout publik) | FR-026, FR-029 (UI) | S4a | `09` §3.1, AT-CHK-11 | **Selesai** (#143) |
| S5a | Bukti transfer (object storage privat), antrean review + checklist, receipt + jurnal P-01, tolak bukti, hash duplikat, `PAID` → order `CONFIRMED`, kelebihan bayar → refund `REQUESTED`, job SLA review | FR-065 (sisa), FR-066, FR-068, FR-069, FR-070 | S4a, S4b, S6a | `10` (dirinci 2026-12-23) | **Selesai** (#145–#151) |
| S5b | Job expiry tepat sekali, late payment, pembatalan order penuh, alert rasio order expired (DEF-R1A-61) | FR-027 (sisa), FR-059 (sebagian, DEF-R1A-68), FR-060, FR-061 | S5a | `10` §6 | **Selesai** (#152–#155) |
| S5c | Modul notifikasi + email Resend (customer + admin), pengingat bayar, order manual admin + unggah bukti admin | FR-063, FR-125–FR-127 | S5b | `10` §7 | **Selesai** (#156–#170) |
| S6a | Akuntansi inti: COA dari template, kas/bank, mapping berversi + control account, periode (semua `OPEN`), kebijakan posting + pengesahan internal, mesin jurnal `SYSTEM` (port), daftar/detail jurnal | FR-110, FR-111, FR-113 | R0, S3a (gudang untuk override `INVENTORY`) | `06`, `07` | **Selesai** (#112–#116) |
| S6b | Jurnal manual + approval + reversal, GL, TB, buku kas/bank, ekspor | FR-112, FR-114, FR-116 (sebagian, DEF-R1A-31), FR-119 | S6a | `06` §7–§8, `07` §2.2 (dirinci 2026-12-22) | **Selesai** (#127–#131) |
| S7a | Fulfillment per gudang sampai handover: alokasi gudang berprioritas, buat otomatis saat `CONFIRMED`, pecah, picking/packing opsional, handover (issue WAC, cost snapshot, sales invoice, jurnal P-02/P-03), pembatalan per line/qty (DEF-R1A-68) | FR-059 (sisa), FR-074, FR-075, FR-078 (sisa), FR-104–FR-106 (issue), FR-108 | S3, S5, S6 | `11` (dirinci 2026-12-24) | **Selesai** (#171–#186) |
| S7b | Shipment + resi manual + state machine, `DELIVERED` `ASSUMED` otomatis, `COMPLETED` otomatis (DEF-R1A-69), notifikasi pesanan dikirim | FR-062, FR-076, FR-077, FR-079 (sebagian) | S7a | `11` §8 (dirinci 2026-12-25) | **Selesai** (#189–#193) |
| S8a | Supplier, PO, penerimaan barang + pembalikan (P-08), laporan GRNI terbuka | FR-098, FR-099 | S3, S6 | `13` (dirinci 2026-12-25) | **Selesai** (#202, #203) |
| S8b | Tagihan kurir (P-09), penutupan titipan ongkir (P-15), pembayaran supplier (P-10), laporan utang dan titipan terbuka | FR-079 (sisa), FR-080, FR-101, FR-116 (sebagian) | S8a, S7b | `13` (dirinci 2026-12-25) | **Selesai** (#204, #205) |
| S9 | Refund sebelum handover, maker-checker | FR-018, FR-082, FR-086 | S5, S6, S7b | `12` (dirinci 2026-12-25) | **Selesai** (#195–#199) |
| S10a | Saldo awal: dokumen, impor CSV, dua orang, posting P-16, pembalikan | FR-121–FR-124 | S3, S6, S7b, S8 | `14` (dirinci 2026-12-25) | **Selesai** (#206–#209) |
| S10b | Rekonsiliasi R-01–R-09/R-11 atas seluruh riwayat, rebuild proyeksi, laporan deposit customer dan valuasi persediaan | FR-094 (checkpoint R1b, DEC-R1A-82), FR-116 (sisa) | S10a | `15` (dirinci 2026-12-28) | **Selesai** (#210–#212) |
| S10c | Audit log tenant (daftar, rincian, aksi sensitif yang belum tercatat) dan ekspor data company | FR-008, FR-009 | S10b | `16` (disetujui 2026-12-28) | **Selesai** (#213–#218, #221) |
| S11 | Analytics server-side, consent, SEO QA | FR-136–FR-140 | S4a, S4b, S5, S9 | `17` (disetujui 2026-12-29) | **Selesai** (#222–#227); LCP diuji ulang setelah S2d (DEF-R1A-148) |

Catatan S2 (diputuskan pemilik produk 2026-12-22, DEC-R1A-15): S2 dipecah menjadi S2a–S2d. Urutan kerja setelah S6b (DEC-R1A-16): **S2a → S4**, lalu S2b, S2c, dan S2d sebelum go-live R1a. S4 membangun checkout guest; klaim order guest, batas order belum lunas customer terdaftar (FR-028), dan login customer di checkout menyusul di S2b. Slice yang menyebut "S2" sebagai dependensi bergantung pada S2a.

Catatan S4 (diputuskan pemilik produk 2026-12-22, DEC-R1A-19–22): S4 dipecah S4a (backend + admin) dan S4b (UI storefront). Metode kirim `PICKUP`/`FLAT_RATE` dan payment `PENDING` + instruksi transfer dibangun di S4a; shipment/titipan tetap S7, bukti/review/expiry tetap S5.

Catatan: urutan kerja yang diputuskan pemilik produk 2026-12-18 (DEC-R1A-03): **S3a → S6 → S3b**, dirinci 2026-12-19 (DEC-R1A-05) menjadi **S3a → S6a → S3b → S6b**, karena posting inventory wajib menulis jurnal dalam transaksi yang sama (3.1.12.4). Tetap satu slice aktif pada satu waktu untuk area posting (17.6 butir 3). Slice yang menyebut "S3" sebagai dependensi bergantung pada S3a; yang menyebut "S6" bergantung pada S6a (jurnal `SYSTEM`) kecuali S10 (butuh S6b untuk TB). S7 dan S10 juga butuh S3b karena ujinya memerlukan jalur masuk stok produksi (adjustment/opname) dan rekonsiliasi atas adjustment. Sampai S3b/S8/S10, tidak ada jalur masuk stok di produksi; S4 diuji dengan fixture.

Go-live R1a memerlukan seluruh kriteria [K] R1a (roadmap 17.3) dan pengesahan internal Owner (3.1.15.11).

Catatan S5 (diputuskan pemilik produk 2026-12-23, DEC-R1A-24–32): S5 dipecah S5a/S5b/S5c. Mode kode unik `ADD_1_999` (FR-067) pindah ke R1b bersama impor mutasi. S5 hanya membuat refund `REQUESTED`; persetujuan dan pembayaran refund di S9. Bukti di object storage privat. Captcha: Cloudflare Turnstile, PR tersendiri setelah S5a.

Urutan setelah S7b (diputuskan pemilik produk 2026-12-25, DEC-R1A-51): **S9 → S8**. S9 tidak bergantung pada S8.

Catatan S8 (diputuskan pemilik produk 2026-12-25, DEC-R1A-62–68): S8 dipecah S8a (supplier, PO, penerimaan) dan S8b (tagihan kurir, titipan, pembayaran). Slice yang menyebut "S8" sebagai dependensi bergantung pada keduanya. Laporan deposit customer (FR-116) masuk S10 (DEF-R1A-112).

Catatan S10 (diputuskan pemilik produk 2026-12-25, DEC-R1A-77–83): S10 dipecah S10a (saldo awal), S10b (rekonsiliasi), dan S10c (audit log dan ekspor). Catatan lain yang menyebut "S10" untuk rekonsiliasi berarti S10b, dan untuk audit log berarti S10c.

Catatan S7 (diputuskan pemilik produk 2026-12-24, DEC-R1A-38–42): S7 dipecah S7a (fulfillment sampai handover) dan S7b (shipment, `DELIVERED`/`COMPLETED` otomatis). Tagihan kurir dan penutupan titipan ongkir pindah ke S8 karena butuh supplier dan bill. Alokasi gudang berprioritas (FR-075) masuk S7a; handover sebagian lewat pemecahan fulfillment; `PICKING`/`PACKED` boleh dilewati; fulfillment dibuat otomatis saat order `CONFIRMED`. S7b (2026-12-25, DEC-R1A-46–49): satu resi aktif per fulfillment, kirim ulang setelah `FAILED`, `RETURN_TO_SENDER` hanya dicatat sampai retur R1b, alamat lengkap untuk operator gudang dengan audit.
