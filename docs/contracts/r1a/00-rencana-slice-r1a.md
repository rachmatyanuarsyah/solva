# Rencana Slice R1a

> Bagian dari [R1a Technical Contract Pack](README.md) · Status: DRAFT · S1 selesai 2026-12-18

Urutan mengikuti [roadmap.md](../../roadmap.md) 17.2 butir 2. Setiap slice: kontrak → migration → domain + tRPC → layar → acceptance. Slice berikutnya dimulai setelah slice sebelumnya lulus CI di `main`.

| Slice | Isi | FR | Bergantung pada | Kontrak | Status |
|---|---|---|---|---|---|
| S1 | Katalog & UOM, price list, resolusi harga | FR-034–FR-036, FR-038, FR-040, FR-041 | R0 | `01`, `02` (pack ini) | **Selesai** (#71–#89, lihat [README](README.md#status-progres-per-2026-12-18)) |
| S2 | Storefront SSR + resolver + cache, pencarian FTS, akun customer & guest | FR-021–FR-025, FR-030 (sebagian), FR-129–FR-133 | S1 | belum | belum |
| S3 | Inventory dasar: warehouse, movement, balance, reservasi, adjustment, opname | FR-088–FR-092, FR-096 | S1 | belum | belum |
| S4 | Cart, checkout, order `PLACED`, batas guest, snapshot harga (FR-042) | FR-026–FR-029, FR-042, FR-058, FR-063 | S2, S3 | belum | belum |
| S5 | Pembayaran transfer manual, bukti, receipt, SLA, expiry, late payment, notifikasi email | FR-059–FR-062, FR-065–FR-070, FR-125–FR-127 | S4 | belum | belum |
| S6 | Akuntansi dasar: COA, mapping, jurnal sistem/manual, control account, GL/TB | FR-110–FR-114, FR-116, FR-119 | R0 | belum | belum |
| S7 | Fulfillment & handover (issue, WAC, cost snapshot, invoice, jurnal P-02/P-03), shipment, titipan ongkir | FR-074–FR-080, FR-104–FR-106, FR-108 | S3, S5, S6 | belum | belum |
| S8 | Purchasing dasar: supplier, PO, goods receipt, pembayaran supplier, tagihan kurir | FR-098, FR-099, FR-101 | S3, S6 | belum | belum |
| S9 | Refund sebelum handover, maker-checker | FR-018, FR-082, FR-086 | S5, S6 | belum | belum |
| S10 | Saldo awal, rekonsiliasi R-01–R-09/R-11, export data, audit log tenant | FR-008, FR-009, FR-094, FR-121–FR-124 | S3, S6, S7 | belum | belum |
| S11 | Analytics server-side, consent, SEO QA | FR-136–FR-140 | S4, S5 | belum | belum |

Catatan: S6 tidak bergantung pada S2–S5 dan boleh dikerjakan setelah S3 bila kapasitas memungkinkan, tetap satu slice aktif pada satu waktu untuk area posting (17.6 butir 3).

Go-live R1a memerlukan seluruh kriteria [K] R1a (roadmap 17.3) dan pengesahan internal Owner (3.1.15.11).
