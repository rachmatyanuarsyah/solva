# Kebutuhan 3.1.6 Promosi
> Bagian dari [Blueprint Solva v.1](../blueprint.md) · Versi v.1 · Sumber kebenaran untuk: FR dan aturan normatif Promosi

#### 3.1.6 Promosi

| ID | Kebutuhan | Prioritas | Rilis |
|---|---|---|---|
| FR-048 | Voucher dan diskon otomatis dasar dengan penegakan floor | Should | R1b |
| FR-049 | Redemption voucher hold/consume/release yang idempotent | Should | R1b |
| FR-050 | Promo lanjutan: BXGY, bundle, flash sale, stacking, free shipping | Could | R2 |

- **R1b:** voucher kode (persen/nominal, level order), diskon otomatis produk/kategori, minimum pembelian, masa berlaku, batas pemakaian total dan per customer; **satu voucher per order, tanpa stacking**.
- Urutan: diskon produk → voucher order → floor → pajak. Diskon level order dialokasikan proporsional ke line berdasarkan harga bersih; selisih pembulatan ke line terbesar.
- Voucher ditahan saat `PLACED`, dikonsumsi saat `CONFIRMED`, dilepas saat `CANCELLED`/`EXPIRED`; idempotent per `(voucher_id, order_id)`. Pada late payment (3.1.8.3), diskon voucher yang sudah ada di snapshot **tetap dihormati** karena customer sudah membayar sesuai nilai itu; redemption dicatat walaupun voucher sudah kedaluwarsa atau kuotanya habis, dan ditandai `LATE_REDEMPTION`.
- `promotion.floor_policy`: `CAP` (default; diskon line dibatasi sehingga harga bersih ≥ `floor × qty`) atau `ALLOW_FLAGGED` (diskon penuh; mensyaratkan `pricing.below_floor`; line ditandai `BELOW_FLOOR`).
- Free shipping [R2] dibebankan ke `SHIPPING_EXPENSE_SELLER` (3.1.10.5).
