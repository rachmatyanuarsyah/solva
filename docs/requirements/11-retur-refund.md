# Kebutuhan 3.1.11 Retur & Refund
> Bagian dari [Blueprint Solva v.1](../blueprint.md) · Versi v.1 · Sumber kebenaran untuk: FR dan aturan normatif Retur & Refund

#### 3.1.11 Retur & Refund

| ID | Kebutuhan | Prioritas | Rilis |
|---|---|---|---|
| FR-082 | Refund sebelum handover (pembatalan, kelebihan bayar, late payment gagal) | Must | R1a |
| FR-083 | Return request dengan disposisi `RESTOCK`/`QUARANTINE`/`SCRAP` | Must | R1b |
| FR-084 | Credit note yang merujuk invoice asal | Must | R1b |
| FR-085 | Refund ongkir dan biaya kirim retur sebagai beban penjual | Must | R1b |
| FR-086 | Approval refund dengan maker-checker | Must | R1a |
| FR-087 | Refund via payment gateway | Should | R3, sebelum SaaS GA |

##### 3.1.11.1 Objek terpisah

Pembatalan, retur, penerimaan barang retur, credit note, dan refund adalah objek terpisah. Retur tidak otomatis berarti refund penuh, dan refund tidak otomatis membuat penerimaan barang. Sebelum R1b, retur setelah handover diproses di luar platform dan dicatat saat R1b tersedia (risiko RK-14).

##### 3.1.11.2 Return request [R1b]

```text
REQUESTED → APPROVED → IN_TRANSIT → RECEIVED → INSPECTED → CLOSED
     ├→ REJECTED
     └→ CANCELLED
```

- Diajukan dalam `returns.window_days` sejak shipment `DELIVERED` (`ACTUAL` atau `ASSUMED`) atau sejak handover pickup. Di luar jendela hanya oleh admin dengan `returns.override_window`.
- Qty retur per line ≤ qty handover − qty yang sudah diretur.
- Alasan: `DEFECTIVE`, `WRONG_ITEM`, `NOT_AS_DESCRIBED`, `CHANGED_MIND`, `UNDELIVERABLE`, `OTHER`. Alasan **kesalahan penjual**: `DEFECTIVE`, `WRONG_ITEM`, `NOT_AS_DESCRIBED`.

##### 3.1.11.3 Disposisi

| Disposisi | Efek inventory | Nilai |
|---|---|---|
| `RESTOCK` | `RETURN_IN` ke warehouse `PHYSICAL` `is_sellable = true` | Unit cost issue asal dari `cost_snapshots` |
| `QUARANTINE` | `RETURN_IN` ke warehouse `PHYSICAL` `is_sellable = false` | Sama |
| `SCRAP` | Tidak ada movement | COGS yang sudah diakui tetap |

##### 3.1.11.4 Refund

```text
REQUESTED → APPROVED → PAID
     │          └→ FAILED → APPROVED
     └→ CANCELLED
```

| Komponen refund | Sebelum handover [R1a] | Setelah handover (retur) [R1b] |
|---|---|---|
| Nilai barang + PPN | Proporsional terhadap qty yang dibatalkan; PPN dibalik (3.1.7.6) | Nilai bersih line teralokasi + PPN lewat credit note |
| Ongkir asal | Dari titipan, hanya bila seluruh order batal sebelum shipment pertama `BOOKED` (S-03) | Hanya bila **seluruh** qty yang di-handover diretur **dan** (`returns.refund_shipping = true` atau alasan kesalahan penjual atau `UNDELIVERABLE`). Dibebankan ke `SHIPPING_EXPENSE_SELLER` (S-04). Retur parsial tidak mengembalikan ongkir asal |
| Biaya kirim retur dari customer | — | Hanya untuk alasan kesalahan penjual; jumlah diisi admin berdasarkan bukti (S-07) |
| Kode unik | Dikembalikan penuh dari `UNIQUE_CODE_CLEARING` | Tidak dikembalikan (sudah diakui sebagai pendapatan) |
| Kelebihan bayar | Dikembalikan penuh | — |

- `SUM(refund PAID) ≤ amount_received`.
- Approval memerlukan `refunds.approve` dan aturan maker-checker 3.1.2.4.
- R1a/R1b: dibayar dengan transfer manual; Finance mencatat rekening sumber, tanggal, dan bukti → `PAID`. R3: via gateway bila didukung.

##### 3.1.11.5 Credit note [R1b]

Retur atas qty yang sudah di-invoice menghasilkan `sales_credit_notes` yang merujuk invoice asal, berisi qty, nilai bersih, PPN yang dibalik, dan baris refund ongkir/biaya kirim retur bila ada. Invoice asal tidak pernah diubah.
