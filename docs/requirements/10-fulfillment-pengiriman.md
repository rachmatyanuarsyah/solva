# Kebutuhan 3.1.10 Fulfillment & Pengiriman
> Bagian dari [Blueprint Solva v.1](../blueprint.md) · Versi v.1 · Sumber kebenaran untuk: FR dan aturan normatif Fulfillment & Pengiriman

#### 3.1.10 Fulfillment & Pengiriman

| ID | Kebutuhan | Prioritas | Rilis |
|---|---|---|---|
| FR-074 | Fulfillment per warehouse dengan handover sebagai satu-satunya titik goods issue | Must | R1a |
| FR-075 | Alokasi gudang berdasarkan prioritas storefront | Must | R1a |
| FR-076 | Shipment dengan input resi manual dan state machine | Must | R1a |
| FR-077 | `DELIVERED` otomatis berbasis asumsi (`ASSUMED`) | Must | R1a |
| FR-078 | Metode pickup dan flat rate | Must | R1a |
| FR-079 | Ongkir sebagai titipan pass-through per order | Must | R1a |
| FR-080 | Tagihan kurir per shipment, pembayarannya, dan penutupan selisih titipan | Must | R1a |
| FR-081 | Tarif dan tracking RajaOngkir | Should | R3 |

##### 3.1.10.1 Fulfillment

```text
PENDING → ALLOCATED → PICKING → PACKED → HANDED_OVER
   └→ CANCELLED            └→ EXCEPTION → (PICKING/PACKED atau CANCELLED)
```

**`HANDED_OVER` adalah satu-satunya titik goods issue** (ADR-013). Dalam satu transaksi posting (3.1.12.4): reservasi dikonsumsi, movement `ISSUE_OUT` dan cost ledger dibuat, `cost_snapshots` aktual dibuat, sales invoice untuk qty yang di-handover dibuat, dan jurnal P-02/P-03 diposting. Handover sebagian didukung; setiap handover menghasilkan invoice sendiri.

##### 3.1.10.2 Alokasi gudang

- `fulfillment.warehouse_priority` per storefront/channel: daftar warehouse `PHYSICAL` `is_sellable` berurutan (default: warehouse default company).
- Saat `PLACED`, setiap line direservasi dari warehouse pertama yang dapat memenuhi seluruh qty; jika tidak ada, qty dipecah mengikuti prioritas; jika total tidak cukup, checkout ditolak `INSUFFICIENT_STOCK`.

##### 3.1.10.3 Shipment

```text
DRAFT → BOOKED → (IN_TRANSIT) → DELIVERED (ACTUAL | ASSUMED)
          ├→ FAILED
          ├→ CANCELLED
          └→ RETURN_TO_SENDER
```

- R1a: admin memilih kurir dan memasukkan resi → `BOOKED`.
- Shipment manual yang tidak diperbarui otomatis menjadi `DELIVERED` dengan `delivery_basis = ASSUMED` setelah `shipping.auto_deliver_days_after_booked` (default 7) hari sejak `BOOKED`. Admin boleh mengisi tanggal aktual lebih awal (`ACTUAL`).
- `DELIVERED` berbasis `ASSUMED` masih boleh diubah admin menjadi `FAILED` atau `RETURN_TO_SENDER` dengan alasan. `DELIVERED` berbasis `ACTUAL`, `CANCELLED`, dan `RETURN_TO_SENDER` adalah terminal.
- R3: event provider disimpan append-only di `shipment_events`; event terlambat tidak memundurkan status terminal.
- `FAILED` dan `RETURN_TO_SENDER` juga dapat dicapai dari `IN_TRANSIT`. Setelah `FAILED`, kirim ulang memakai shipment baru, atau shipment menjadi `RETURN_TO_SENDER` bila paketnya kembali.
- `RETURN_TO_SENDER` ditangani sebagai retur dengan alasan `UNDELIVERABLE`. Sampai retur tersedia (R1b), hanya statusnya yang dicatat (DEC-R1A-48).

##### 3.1.10.4 Metode pengiriman

| Metode | Rilis | Perilaku |
|---|---|---|
| `PICKUP` | R1a | Tanpa ongkir; handover ke customer |
| `FLAT_RATE` | R1a | Tarif tetap per order atau per tier berat; dikonfigurasi per storefront |
| `RAJAONGKIR` | R3 | Tarif aktual kurir dari adapter; quote disimpan (provider, layanan, harga, ETA, waktu) |

Tarif terpilih disimpan di snapshot order; perubahan tarif provider tidak mengubah order lama. Untuk perlakuan titipan, tarif aktual kurir (RajaOngkir) adalah bentuk yang disarankan. **Keputusan pemilik produk:** `FLAT_RATE` boleh dipakai; selisih antara ongkir yang ditagihkan ke customer dan tagihan kurir ditangani lewat jurnal S-05/S-06 (3.1.10.5). Penilaian agen/prinsipal atas pola ini ikut review akuntan (3.1.15.11).

##### 3.1.10.5 Ongkir sebagai titipan pass-through (ADR-018)

- Ongkir yang ditagihkan ke customer **bukan pendapatan dan bukan beban**. Saat diterima, porsi ongkir dicatat ke `SHIPPING_PASS_THROUGH` (liabilitas titipan) per order.
- Invoice menampilkan ongkir sebagai baris "Penggantian ongkos kirim" di luar pendapatan.
- Titipan dipakai saat kurir ditagih. Sejak R1a, tagihan kurir dicatat sebagai supplier bill bertipe `COURIER` dengan baris yang ditautkan ke shipment (3.1.13.3), lalu dibayar lewat pembayaran supplier (3.1.13.2).
- Setelah semua shipment order tertagih, sisa titipan order ditutup. Pengantaran sendiri (`SELF`) yang sudah terkirim dan shipment yang ditandai Finance "tidak akan ditagih" dengan alasan dianggap selesai tanpa tagihan (DEC-R1A-66):
  - Tagihan kurir > titipan → selisih ke `SHIPPING_EXPENSE_SELLER`.
  - Tagihan kurir < titipan → selisih ke `SHIPPING_PASS_THROUGH_SURPLUS` (pendapatan lain-lain); selisih tidak dikembalikan ke customer.
- Beban yang ditanggung penjual (`SHIPPING_EXPENSE_SELLER`): refund ongkir setelah barang dikirim, biaya kirim retur dan kirim ulang, dan free shipping [R2]. Ongkir pengiriman kurir pertama yang gagal memakai titipan lebih dulu; hanya kelebihannya yang ditanggung penjual (DEC-R1A-65).
- `SHIPPING_PASS_THROUGH` adalah control account (3.1.15.5). Rekonsiliasi: saldo GL = jumlah titipan terbuka per order.
- Jurnal S-01 s.d. S-08: 3.1.15.4.

##### 3.1.10.6 Shipping adapter [R3]

```ts
export interface ShippingAdapter {
  readonly capabilities: { rates: boolean; booking: boolean; tracking: boolean; cancel: boolean };
  getRates(input: RateRequest): Promise<RateOption[]>;
  createShipment?(input: ShipmentRequest): Promise<ShipmentResult>;
  getTracking?(trackingNumber: string): Promise<TrackingResult>;
  cancelShipment?(externalShipmentId: string): Promise<void>;
}
```

Aksi yang tidak didukung capability provider tidak ditampilkan di UI.
