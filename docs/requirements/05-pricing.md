# Kebutuhan 3.1.5 Pricing
> Bagian dari [Blueprint Solva v.1](../blueprint.md) · Versi v.1 · Sumber kebenaran untuk: FR dan aturan normatif Pricing

#### 3.1.5 Pricing

| ID | Kebutuhan | Prioritas | Rilis |
|---|---|---|---|
| FR-040 | Price list default dan per channel dengan effective date | Must | R1a |
| FR-041 | Resolusi harga: channel → default → fallback SKU | Must | R1a |
| FR-042 | Snapshot harga dan estimasi cost per order line | Must | R1a |
| FR-043 | Kalkulator margin/markup/fee dengan validasi dan pembulatan | Should | R1b |
| FR-044 | Floor price dan laporan margin alert | Should | R1b |
| FR-045 | Harga customer group/customer dan wholesale tier | Should | R2 |
| FR-046 | Needs-review dan approval perubahan harga | Should | R2 |
| FR-047 | Publikasi harga ke channel eksternal dan realized margin | Should | R3 |

##### 3.1.5.1 Struktur dan resolusi

- `price_lists`: company, `channel_id` (nullable), `customer_group_id` [R2], `customer_id` [R2], currency = base currency, `rounding_rule`, status `DRAFT`/`ACTIVE`/`ARCHIVED`.
- `price_list_items`: `sku_id`, `price`, `min_qty` (default 1; >1 untuk tier R2), `effective_from`, `effective_until`. Rentang efektif `(price_list_id, sku_id, min_qty)` tidak boleh tumpang tindih (exclusion constraint).
- Harga disimpan sesuai mode `tax.prices_include_tax` company (3.1.7.3).
- Urutan resolusi: customer-specific [R2] → customer group [R2] → channel → default company → `sku.base_price`. Dalam satu price list dipilih `min_qty` terbesar ≤ qty. SKU tanpa harga di semua level tidak dapat dijual.
- Pricing Engine tidak pernah mengubah nilai persediaan, dan perubahan cost tidak pernah mengubah harga jual secara otomatis di v1.

##### 3.1.5.2 Kalkulator [R1b]

`pricing.calculate` bersifat read-only.

| `cost_basis` | Definisi |
|---|---|
| `COMPANY_AVERAGE` (default) | `SUM(inventory_value) / SUM(quantity_on_hand)` semua pool `PHYSICAL` SKU di company; jika quantity = 0: unit cost goods receipt terakhir; jika belum pernah ada: wajib `MANUAL` |
| `WAREHOUSE` | Average cost pool tertentu dengan fallback yang sama |
| `MANUAL` | Diinput user |

| Target | Rumus (sebelum pajak) |
|---|---|
| Markup `k` | `P = (C + F_unit) × (1 + k)` |
| Margin `m` | `P = (C + F_unit) / (1 − m)` |
| Margin setelah fee persentase `f` | `P = (C + F_unit) / (1 − m − f)` |

- `F_unit = F / expected_units_per_order` (default 1); validasi `0 ≤ m < 1`, `k ≥ 0`, `0 ≤ f < 1`, `m + f < 1`, selain itu `VALIDATION_FAILED`.
- Jika `tax.vat` ACTIVE dan harga termasuk pajak: `P_display = P × (1 + effective_vat_rate)`.
- Contoh: C = Rp70.000, m = 30%, f = 10% → Rp116.666,67 → `CEIL_100` → Rp116.700.

| `rounding_rule` | Perilaku |
|---|---|
| `NONE` | Ke skala tampilan currency (IDR 0 desimal), `ROUND_HALF_UP` |
| `CEIL_100` (default IDR) | Ke atas ke kelipatan 100 |
| `CEIL_500` / `CEIL_1000` | Ke atas ke kelipatan 500 / 1.000 |
| `CHARM_900` | Bilangan terkecil ≥ nilai dengan tiga digit terakhir 900 |

##### 3.1.5.3 Floor price dan margin alert [R1b]

- `floor = cost_basis / (1 − min_margin_rate)` (default `min_margin_rate` 0). Dibandingkan dengan harga bersih setelah diskon, sebelum pajak, tanpa fee.
- Input harga di bawah floor memerlukan permission `pricing.below_floor` dan ditandai `BELOW_FLOOR`.
- Laporan margin alert menampilkan SKU yang harga aktifnya di bawah floor atau target margin setelah cost berubah.

##### 3.1.5.4 Repricing dan publikasi

- **[R2]** `inventory.cost.updated` → price list terkait `NEEDS_REVIEW` → rekomendasi dihitung ulang → `price_change_request` → approval (approver ≠ pembuat, 3.1.2.4) → berlaku sesuai `effective_from`.
- **[R3]** Harga yang disetujui dipublikasikan ke channel eksternal lewat outbox dengan retry dan status per channel.
- **[R6]** Auto-repricing berbasis policy.

##### 3.1.5.5 Snapshot dan margin

- Saat `PLACED`, order line menyimpan SKU, nama, qty, unit price, sumber price list, diskon teralokasi, pajak, harga bersih, channel, dan **estimasi cost**.
- Saat handover, `cost_snapshots` menyimpan cost aktual (3.1.14.7).
- Laporan membedakan estimated margin dan realized margin [R3]; laporan historis tidak dihitung ulang dengan cost terkini.
