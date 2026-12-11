# User Stories
> Bagian dari [Blueprint Solva v.1](blueprint.md) · Versi v.1 · Sumber kebenaran untuk: user story (US-xxx) dan kriteria penerimaan

## 4. User Stories (benih)

Story di bawah adalah benih. Kriteria Given/When/Then lengkap hanya ditulis untuk story kunci sebagai contoh pola; sisanya **perlu dilengkapi per modul** sebelum masuk sprint (Definition of Ready 17.5).

| ID | Story | FR |
|---|---|---|
| US-001 | Sebagai operator platform, saya memprovisioning tenant dan company baru tanpa menyentuh database | FR-002 |
| US-002 | Sebagai Owner, saya mengundang user dan memberi role dengan scope company/warehouse | FR-016, FR-017 |
| US-003 | Sebagai Owner, saya memulihkan akses dengan recovery code saat kehilangan perangkat MFA | FR-014 |
| US-004 | Sebagai Tenant Administrator, saya menghubungkan custom domain ke storefront | FR-021, FR-022 |
| US-005 | Sebagai pengunjung, saya mencari produk walau salah ketik | FR-024 |
| US-006 | Sebagai guest, saya checkout tanpa membuat akun | FR-026, FR-027 |
| US-007 | Sebagai customer, saya mengunggah bukti transfer dan melihat status pembayaran | FR-030, FR-065, FR-066 |
| US-008 | Sebagai Finance, saya memverifikasi bukti transfer dan mencatat jumlah yang diterima | FR-066, FR-068, FR-069 |
| US-009 | Sebagai customer yang membayar tepat sebelum batas waktu, order saya tidak hangus walau admin baru memverifikasi besok | FR-060, FR-061 |
| US-010 | Sebagai Warehouse Operator, saya menyerahkan paket ke kurir dan stok, HPP, invoice tercatat otomatis | FR-074, FR-108 |
| US-011 | Sebagai Customer Support, shipment tanpa update otomatis dianggap terkirim sehingga order selesai | FR-077, FR-062 |
| US-012 | Sebagai Finance, saya merefund order yang dibatalkan sebelum dikirim, termasuk ongkir dan kode unik | FR-082, FR-086 |
| US-013 | Sebagai Inventory Manager, saya memposting hasil stock opname dengan approval | FR-091, FR-092 |
| US-014 | Sebagai Inventory Manager, saya memindahkan stok antar-gudang dan melacak barang di jalan | FR-093 |
| US-015 | Sebagai Purchasing, saya menerima barang dari PO dengan satuan dus yang dikonversi ke pcs | FR-099, FR-038 |
| US-016 | Sebagai Finance, saya memasukkan saldo awal stok, utang, dan kas saat go-live | FR-121, FR-122, FR-123 |
| US-017 | Sebagai Finance, saya mencocokkan tagihan kurir dengan titipan ongkir per order | FR-080, FR-100 |
| US-018 | Sebagai Finance, saya mengaktifkan PPN saat company menjadi PKP | FR-052, FR-053 |
| US-019 | Sebagai Finance, saya mengekspor data faktur pajak per bulan | FR-055 |
| US-020 | Sebagai Finance, saya menutup periode setelah rekonsiliasi lulus | FR-115, FR-094 |
| US-021 | Sebagai Marketing, saya melihat penjualan per kampanye iklan berdasarkan pembayaran yang benar-benar masuk | FR-137, FR-138 |
| US-022 | Sebagai Content Editor, saya mengubah slug produk tanpa merusak tautan lama | FR-131 |
| US-023 | Sebagai customer, saya meminta salinan data pribadi saya | FR-032 |
| US-024 | Sebagai Owner, saya meng-export seluruh data company | FR-008 |

**US-009 — Kriteria penerimaan**
- **Given** order `PLACED` dengan batas waktu Sabtu 22:00, **when** customer mengunggah bukti Sabtu 21:30, **then** payment `UNDER_REVIEW` dan job expiry Sabtu 22:01 tidak meng-expire order.
- **Given** payment `UNDER_REVIEW` melewati `review_sla_hours`, **when** SLA terlampaui, **then** Finance menerima alert dan reservasi tetap ditahan.
- **Given** order `EXPIRED` dan stok masih cukup, **when** Finance mencatat receipt dalam jendela late payment, **then** order menjadi `CONFIRMED` dengan alasan `LATE_PAYMENT` dan reservasi dibuat ulang.
- **Given** order `EXPIRED` dan stok tidak cukup, **when** receipt dicatat, **then** order tetap `EXPIRED` dan refund `REQUESTED` sebesar seluruh penerimaan dibuat otomatis.

**US-010 — Kriteria penerimaan**
- **Given** fulfillment `PACKED` untuk 2 unit SKU dengan average cost Rp11.000, **when** Warehouse Operator menekan "Serahkan ke kurir", **then** dalam satu transaksi: reservasi berkurang 2, movement `ISSUE_OUT` −2, cost snapshot Rp22.000, sales invoice, dan jurnal P-02/P-03 terbentuk.
- **Given** kegagalan dipaksa setelah movement dibuat, **when** transaksi gagal, **then** tidak ada movement, invoice, maupun jurnal yang tertinggal, dan aksi dapat diulang dengan idempotency key yang sama.

**US-016 — Kriteria penerimaan**
- **Given** company tanpa transaksi operasional, **when** Finance mengimpor CSV stok 5.000 unit senilai Rp400 juta, AP Rp120 juta, dan bank Rp80 juta lalu dokumen disetujui user lain, **then** inventory, AP, dan bank terposting pada tanggal cut-over dan selisih Rp360 juta masuk `OPENING_BALANCE_EQUITY`.
- **Given** company sudah memiliki satu order dengan receipt, **when** Finance mencoba memposting saldo awal, **then** posting ditolak.
