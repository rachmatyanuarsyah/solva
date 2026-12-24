# Kebutuhan 3.1.4 Katalog & Unit of Measure
> Bagian dari [Blueprint Solva v.1](../blueprint.md) · Versi v.1 · Sumber kebenaran untuk: FR dan aturan normatif Katalog & Unit of Measure

#### 3.1.4 Katalog & Unit of Measure

| ID | Kebutuhan | Prioritas | Rilis |
|---|---|---|---|
| FR-034 | Produk, varian, SKU, barcode, kategori, brand, media, atribut | Must | R1a |
| FR-035 | SKU unik per company | Must | R1a |
| FR-036 | Flag `track_inventory` per SKU | Must | R1a |
| FR-037 | Lot, expiry, dan FEFO | Should | R2 |
| FR-038 | Base UOM dan konversi UOM pembelian | Must | R1a |
| FR-039 | Bundle/kit | Could | R2 |

- SKU unik `(tenant_id, company_id, sku_code)` (OD-02). Barcode unik per company bila diisi. ID eksternal disimpan di `integration_external_ids`, tidak pernah sebagai primary key.
- `track_inventory` tidak dapat diubah setelah SKU punya movement, atau selama SKU ada di order yang belum selesai (`PLACED` sampai `PARTIALLY_FULFILLED`). `track_lot`/`track_expiry` [R2] hanya dapat diubah saat on-hand SKU = 0 di semua warehouse. SKU `track_inventory = false` tidak punya movement, reservasi, maupun cost pool.
- **UOM:** satu base UOM per SKU; penjualan, reservasi, inventory, dan costing selalu dalam base UOM. Baris PO boleh memakai `purchase_uom` + `conversion_to_base` (`NUMERIC(20,6)` > 0). Saat goods receipt: `qty_base = qty_purchase × conversion_to_base`, `unit_cost_base = ROUND(unit_price_purchase / conversion_to_base, 8)`, nilai receipt = `ROUND(qty_purchase × unit_price_purchase, 4)`. UOM penjualan selain base tidak didukung v1.
- **Bundle [R2]:** SKU virtual tanpa stok sendiri; dipecah ke komponen saat order; harga dialokasikan proporsional terhadap harga list komponen.
- Berat dan dimensi opsional di R1a; wajib untuk SKU yang memakai tarif RajaOngkir [R3].
