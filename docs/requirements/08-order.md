# Kebutuhan 3.1.8 Order
> Bagian dari [Blueprint Solva v.1](../blueprint.md) · Versi v.1 · Sumber kebenaran untuk: FR dan aturan normatif Order

#### 3.1.8 Order

| ID | Kebutuhan | Prioritas | Rilis |
|---|---|---|---|
| FR-058 | State machine order dengan riwayat status | Must | R1a |
| FR-059 | Pembatalan order dan pembatalan per line/qty | Must | R1a |
| FR-060 | Batas waktu bayar yang berlaku untuk transfer/unggah bukti, dan expiry tepat satu kali | Must | R1a |
| FR-061 | Late payment: pemulihan order `EXPIRED` atau refund otomatis | Must | R1a |
| FR-062 | Penyelesaian order otomatis (`COMPLETED`) | Must | R1a |
| FR-063 | Order manual oleh admin (channel `MANUAL`) | Should | R1a |
| FR-064 | Order kredit/COD | Could | R4 |

##### 3.1.8.1 State machine

```text
DRAFT → PLACED → CONFIRMED → IN_FULFILLMENT → PARTIALLY_FULFILLED → FULFILLED → COMPLETED
          ├→ EXPIRED ──(late payment, 3.1.8.3)──→ CONFIRMED
          └→ CANCELLED (dari PLACED atau CONFIRMED, lihat 3.1.8.2)
```

| Status | Masuk saat | Efek |
|---|---|---|
| `DRAFT` | Admin membuat order `MANUAL` | Tidak ada reservasi |
| `PLACED` | Checkout berhasil | Reservasi stok dan penahanan voucher dalam satu transaksi; batas waktu bayar ditetapkan |
| `CONFIRMED` | Payment `PAID`, atau late payment berhasil | Voucher dikonsumsi; `expires_at` reservasi dikosongkan; masuk antrean fulfillment |
| `IN_FULFILLMENT` | Fulfillment pertama `ALLOCATED` | — |
| `PARTIALLY_FULFILLED` | Handover pertama yang belum mencakup semua qty | — |
| `FULFILLED` | Semua qty sudah handover atau batal | — |
| `COMPLETED` | `order.completion_days_after_delivery` hari setelah semua shipment `DELIVERED` (termasuk `ASSUMED`), atau setelah handover untuk pickup | — |
| `EXPIRED` | Job expiry (3.1.8.3) | Reservasi dan voucher dilepas tepat satu kali |
| `CANCELLED` | 3.1.8.2 | Reservasi dan voucher dilepas; refund bila sudah ada penerimaan |

Semua order v1 prabayar. Setiap transisi divalidasi state machine server dan dicatat di `order_status_history`.

##### 3.1.8.2 Pembatalan

| Kapan | Siapa | Efek |
|---|---|---|
| `PLACED` | Customer atau admin | Reservasi dan voucher dilepas; receipt parsial direfund (3.1.11.4) |
| `CONFIRMED`/`IN_FULFILLMENT`, untuk qty yang belum handover | Admin dengan `orders.cancel` | Reservasi qty terkait dilepas; refund nilai line termasuk PPN; ongkir titipan direfund hanya jika seluruh order batal sebelum shipment pertama `BOOKED` |
| Setelah handover | — | Tidak dapat dibatalkan; gunakan retur (3.1.11) |

##### 3.1.8.3 Batas waktu, expiry, dan late payment

- **Batas waktu bayar** berlaku untuk **mentransfer dan mengunggah bukti** (mode kode unik `NONE`) atau **mentransfer** (mode `ADD_1_999`), bukan untuk verifikasi admin. Nilainya: `checkout.guest.payment_deadline_hours` untuk guest, `payments.manual_transfer.deadline_hours` untuk customer terdaftar; disimpan di snapshot order.
- Job expiry (setiap menit, idempotent dengan key `order-expire:<order_id>`) hanya meng-expire order `PLACED` dengan payment `PENDING` yang batas waktunya lewat. Order dengan payment `UNDER_REVIEW` **tidak** di-expire; reservasinya tetap ditahan dan diawasi SLA review (3.1.9.3).
- Jika bukti ditolak setelah batas waktu lewat, payment kembali `PENDING` dan order di-expire oleh job berikutnya.
- **Late payment:** jika receipt dicatat untuk order `EXPIRED` dalam `payments.manual_transfer.late_payment_window_days` (default 7) sejak expiry:
  1. Sistem mencoba mereservasi ulang **semua** line dengan aturan alokasi 3.1.10.2 dalam satu transaksi.
  2. Berhasil → order `CONFIRMED` dengan alasan `LATE_PAYMENT`; voucher mengikuti 3.1.6.
  3. Gagal untuk salah satu line → order tetap `EXPIRED` dan refund `REQUESTED` otomatis sebesar seluruh penerimaan.
  4. Di luar jendela → selalu refund otomatis.
- Tax point receipt late payment adalah tanggal receipt.

##### 3.1.8.4 Snapshot order

Snapshot immutable: identitas customer, alamat, identitas pajak pembeli (opsional), channel, storefront, line (3.1.5.5), promosi, pajak, metode dan ongkir, mode kode unik dan nilai kodenya, batas waktu bayar, data atribusi (Bagian 16), serta versi kebijakan pricing, pajak, dan posting.

##### 3.1.8.5 Order manual dan penomoran

- Admin membuat order `MANUAL` (`DRAFT`), lalu menempatkannya; alur selanjutnya sama dengan order storefront, termasuk aturan bukti transfer (bukti diunggah admin).
- Nomor order dari sequence per company; tidak wajib tanpa celah.
