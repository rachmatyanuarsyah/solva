# R1a Technical Contract Pack

> Kontrak R1a-01 · Pemilik: Principal Architect · Status: **DRAFT — slice 1 (Katalog & UOM + Pricing)**
> Turunan dari [requirements 3.1.4](../../requirements/04-katalog-uom.md), [3.1.5](../../requirements/05-pricing.md), [architecture 7.4/7.7](../../architecture.md), [data-model 9](../../data-model.md), [api 10](../../api.md). Bukan implementasi.

R1a dibangun sebagai **vertical slice** berurutan ([roadmap.md](../../roadmap.md) 17.2), bukan semua modul paralel. Pack ini diisi per slice; satu slice tidak boleh masuk implementasi sebelum berkas kontraknya ada di sini.

## Isi

| # | Berkas | Isi | Status |
|---|---|---|---|
| 0 | [`00-rencana-slice-r1a.md`](00-rencana-slice-r1a.md) | Urutan slice R1a, FR per slice, dependensi, ID issue | DRAFT |
| 1 | [`01-erd-katalog-pricing.md`](01-erd-katalog-pricing.md) | ERD fisik slice 1: 12 tabel, FK komposit, RLS, invariant, keputusan desain | DRAFT |
| 2 | [`02-kontrak-trpc-katalog-pricing.md`](02-kontrak-trpc-katalog-pricing.md) | Procedure, algoritme resolusi harga, event, permission, error | DRAFT |
| 3 | [`03-doc-defects-r1a.md`](03-doc-defects-r1a.md) | Celah dokumen yang ditemukan saat menyusun slice 1, dengan keputusan default | DRAFT |

## Yang dikunci slice 1

1. **Isolasi sama dengan R0.** Setiap tabel katalog/pricing company-scoped, `UNIQUE (tenant_id, company_id, id)`, FK komposit, RLS fail-closed (ADR-008, ADR-0029).
2. **SKU unik per company, kode tidak dipakai ulang** walau SKU dihapus (FR-035, OD-02).
3. **Satu base UOM per SKU**; konversi pembelian > 0 dan bukan base UOM (FR-038).
4. **Price list:** maksimal satu `ACTIVE` default per company dan satu `ACTIVE` per channel; rentang efektif item tidak tumpang tindih (3.1.5.1) — ditegakkan database.
5. **Resolusi harga** channel → default → `sku.base_price`, deterministik terhadap waktu `at` yang diberikan pemanggil (FR-041).

## Implementasi

| Slice 1 | PR | Isi |
|---|---|---|
| R1a-02 | migration `0006_catalog_pricing.sql` | Schema + 13 uji database (AT-CAT-01…06, AT-PRC-01…03) |
| R1a-03 | #78 (domain), #83 (router tRPC) | Application service katalog/pricing; procedure tRPC lewat HTTP (RTR-01…13) |
| R1a-04 | PR layar #76 | Layar SCR-016 (katalog & SKU), SCR-017 (price list & cek harga); `search` di `catalog.product.list` |

## Aturan repo yang dipatuhi

- ADR-0043: PR area kritis (migration/schema, isolasi tenant) di-merge setelah CI hijau dan review agen independen tercatat.
- Guardrail 12.7: tanpa akses production, tanpa secret, data uji sintetis.
