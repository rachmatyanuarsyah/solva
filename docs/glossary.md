# Glossary
> Bagian dari [Blueprint Solva v.1](blueprint.md) · Versi v.1 · Sumber kebenaran untuk: istilah bisnis dan sistem

## 5. Glossary

| Istilah | Arti | Contoh |
|---|---|---|
| Tenant | Pelanggan platform dan batas isolasi data | Grup usaha "Contoh Group" |
| Company | Badan hukum/entitas pembukuan di dalam tenant | PT A, PT B |
| Storefront | Situs publik satu company | `toko-a.solva.id`, `tokoa.com` |
| SKU | Unit barang yang dijual dan distok | Kopi 250 g varian robusta |
| Base UOM | Satuan dasar stok dan penjualan sebuah SKU | pcs |
| Cost pool | Unit perhitungan average cost `(tenant, company, warehouse, SKU)` | Kopi 250 g di Gudang Jakarta |
| WAC | Weighted Average Cost (Perpetual) | Average cost Rp11.000/unit |
| HPP / COGS | Harga pokok penjualan yang diakui saat handover | 2 unit × Rp11.000 |
| Movement | Baris immutable perubahan quantity | `ISSUE_OUT −2` |
| Reservasi | Stok yang ditahan untuk order belum dikirim | 2 unit untuk order #1001 |
| `IN_TRANSIT` | Virtual warehouse untuk barang yang sedang dipindah antar-gudang | Transfer T-01 |
| Handover | Penyerahan barang ke kurir atau customer; titik goods issue | Paket diambil kurir |
| PO / GR | Purchase order / goods receipt | PO-0001, GR-0001 |
| GRNI | Goods Received Not Invoiced: kewajiban atas barang diterima yang belum ditagih | — |
| Customer deposit | Liabilitas atas pembayaran customer sebelum barang diserahkan | — |
| Titipan ongkir | Ongkir yang diterima dari customer untuk diteruskan ke kurir (pass-through) | Rp20.000 per order |
| Kode unik | Angka 1–999 penanda nominal transfer, bukan bagian tagihan | Rp150.437 |
| Tax point | Saat PPN keluaran terutang; untuk order prabayar = saat pembayaran diverifikasi | — |
| PKP | Pengusaha Kena Pajak | — |
| Control account | Akun GL yang saldonya harus sama dengan subledger dan tidak boleh dijurnal manual | `INVENTORY`, `CUSTOMER_DEPOSIT` |
| Saldo awal | Saldo akun dan stok pada tanggal cut-over | — |
| Periode `CLOSING` | Periode yang sudah berakhir tetapi masih menerima posting cut-off | Januari, diproses 1–5 Februari |
| Late payment | Pembayaran yang dicatat setelah order kedaluwarsa | — |
| `ASSUMED` delivery | Status terkirim berdasarkan asumsi waktu, bukan konfirmasi | 7 hari setelah resi |
| Maker-checker | Pemisahan pembuat dan penyetuju | — |
| Book of record | Catatan akuntansi acuan untuk transaksi asal platform | — |
| Proyeksi | Tabel turunan yang dapat dibangun ulang dari ledger | `inventory_balances` |
