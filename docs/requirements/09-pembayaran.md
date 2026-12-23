# Kebutuhan 3.1.9 Pembayaran
> Bagian dari [Blueprint Solva v.1](../blueprint.md) · Versi v.1 · Sumber kebenaran untuk: FR dan aturan normatif Pembayaran

#### 3.1.9 Pembayaran

| ID | Kebutuhan | Prioritas | Rilis |
|---|---|---|---|
| FR-065 | Transfer bank manual dengan instruksi bayar | Must | R1a |
| FR-066 | Mode kode unik `NONE`: verifikasi hanya bersumber dari bukti transfer | Must | R1a |
| FR-067 | Mode kode unik `ADD_1_999`: pencocokan mutasi; kode bukan bagian tagihan | Should | R1b (bersama FR-071, DEC-R1A-25) |
| FR-068 | Receipt parsial, kelebihan bayar, dan penolakan bukti | Must | R1a |
| FR-069 | Deteksi file bukti duplikat | Should | R1a |
| FR-070 | SLA review admin dengan alert | Must | R1a |
| FR-071 | Impor mutasi bank CSV/Excel dan pencocokan otomatis (mode `ADD_1_999`) | Should | R1b |
| FR-072 | Toleransi kurang bayar | Could | R1b |
| FR-073 | Payment gateway (modul dengan pilihan provider; OD-20) | Should | R3, sebelum SaaS GA |

##### 3.1.9.1 Rekening tujuan

Rekening tujuan adalah `cash_bank_accounts` company yang ditandai `show_for_transfer`. Data kartu (PAN/CVV) tidak pernah disimpan; gateway [R3] memakai hosted checkout atau tokenisasi provider.

##### 3.1.9.2 Mode kode unik (ADR-024)

Parameter `payments.manual_transfer.unique_code_mode`, disimpan di snapshot order; perubahan hanya berlaku untuk order baru dan diaudit.

| Aspek | `NONE` (default) | `ADD_1_999` |
|---|---|---|
| Jumlah ditransfer | Tepat total order | Total order + kode 1–999 |
| Sumber verifikasi | **Hanya bukti transfer** yang diunggah. Payment tidak dapat `PAID` tanpa bukti yang ditautkan ke receipt | Mutasi rekening dicocokkan dengan nominal unik; bukti opsional |
| Pencocokan ke order | Bukti diunggah dari halaman order | Nominal unik per rekening tujuan di antara order belum lunas |
| Impor mutasi (FR-071) | Tidak dipakai | Dipakai [R1b] |
| Status kode | — | Unik di antara order belum lunas per rekening; dilepas saat order `PAID`, `EXPIRED`, atau `CANCELLED` |

Aturan kode unik:
- Kode **bukan bagian tagihan**. Payment lunas bila total receipt ≥ total order (tanpa kode). Customer yang lupa menambahkan kode tetap lunas; admin mencocokkannya lewat bukti.
- Porsi kode dihitung kumulatif per order: `porsi_kode = MIN(kode, MAX(0, total_receipt − total_order))`; penerimaan di atas `total_order + kode` adalah kelebihan bayar.
- Porsi kode yang diterima dicatat ke `UNIQUE_CODE_CLEARING` (liabilitas), diakui sebagai `PAYMENT_UNIQUE_CODE_INCOME` saat invoice pertama order, dan **dikembalikan penuh** bila order batal sebelum handover.

Pemeriksaan bukti (mode `NONE`):
- Admin mengisi checklist: jumlah, tanggal, rekening tujuan, nama pengirim. Receipt dicatat sebesar jumlah pada bukti.
- Sistem menghitung hash SHA-256 setiap file bukti. Bukti yang hash-nya sudah dipakai di order lain memicu peringatan; verifikasi tetap dapat dilanjutkan hanya dengan alasan tertulis yang diaudit.

##### 3.1.9.3 Alur transfer manual

1. Checkout → order `PLACED`, payment `PENDING`; instruksi bayar ditampilkan dan dikirim lewat email (3.1.17).
2. Customer mentransfer dan mengunggah bukti → payment `UNDER_REVIEW`; admin menerima notifikasi.
3. Admin mencatat **payment receipt** (jumlah, rekening tujuan, tanggal mutasi) dengan sumber sesuai mode.
4. Hasil:
   - Total receipt ≥ total order → `PAID` → order `CONFIRMED`. Kelebihan di atas total order + kode → deposit kelebihan dan refund `REQUESTED` otomatis.
   - Kekurangan ≤ `payments.manual_transfer.underpayment_tolerance` → `PAID`; kekurangan diposting ke `PAYMENT_DIFFERENCE`. Parameter ini berlaku mulai R1b (FR-072); selama R1a toleransi selalu 0.
   - Kekurangan lebih besar → payment kembali `PENDING` dengan tanda `PARTIALLY_RECEIVED`; customer diminta melunasi sebelum batas waktu.
   - Bukti tidak valid → ditolak dengan alasan → `PENDING`.
5. **SLA review:** payment `UNDER_REVIEW` lebih lama dari `payments.manual_transfer.review_sla_hours` (default 12) memicu alert ke Finance dan tampil di dashboard. Reservasi tetap ditahan.

##### 3.1.9.4 State machine payment

```text
PENDING → UNDER_REVIEW → PAID → PARTIALLY_REFUNDED → REFUNDED
   │           └→ PENDING (bukti ditolak / diterima sebagian)
   ├→ EXPIRED ──(receipt late payment)──→ PAID
   ├→ REQUIRES_ACTION → PAID / FAILED   [R3, gateway]
   └→ CANCELLED
```

`SUM(refund PAID) ≤ amount_received`. Receipt dan refund idempotent; event disimpan append-only di `payment_events`.

##### 3.1.9.5 Impor mutasi bank [R1b]

- Hanya untuk rekening yang dipakai order mode `ADD_1_999`.
- File CSV/Excel per rekening dengan pemetaan kolom per bank (template disimpan per company; format bank dicek ke contoh file aktual).
- Setiap baris mutasi idempotent berdasarkan hash `(rekening, tanggal, nominal, deskripsi)`.
- Pencocokan otomatis: nominal tepat sama dengan total + kode order belum lunas di rekening itu, tanggal mutasi ≥ tanggal order. Hasil berupa **usulan**; status `PAID` tetap membutuhkan klik konfirmasi admin.
- Baris tanpa pasangan tetap di antrean untuk dicocokkan manual atau ditandai bukan pembayaran order.

##### 3.1.9.6 Data

`payments`, `payment_receipts`, `payment_proofs` (object key privat, hash, status review), `payment_events`, `bank_statement_imports`, `bank_statement_lines`, `refunds` (3.1.11.4).

##### 3.1.9.7 Gateway [R3]

Pilih adapter dan kredensial; buat payment session; verifikasi webhook bertanda tangan; update idempotent; tangani expiry, refund, partial refund sesuai capability; rekonsiliasi harian. Tax point gateway = saat payment `PAID`.
