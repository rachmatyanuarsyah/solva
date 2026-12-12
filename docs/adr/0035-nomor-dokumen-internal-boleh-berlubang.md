# ADR-0035: Nomor dokumen internal boleh berlubang

> Bagian dari [Blueprint Solva v.1](../blueprint.md) · Versi v.1 · Sumber kebenaran untuk: keputusan ADR-0035

## Status
**Diterima (2026-12-13).** Disahkan Principal Architect pada N01 (R0-02), menutup DEF-05.

## Konteks

9.5 menetapkan `orders (tenant_id, company_id, order_number)` unik dan `document_sequences` ada di 9.3, tetapi tidak menetapkan apakah nomor boleh berlubang. "Tanpa lubang" memaksa lock lintas transaksi dan membuat satu kegagalan memblokir seluruh penomoran; "boleh berlubang" lebih sederhana tetapi bisa ditanyakan auditor.

## Keputusan

**Nomor dokumen internal boleh berlubang.** `document_sequences` mengalokasikan nomor secara monoton per `(tenant_id, company_id, document_type)` tanpa menjamin kontinuitas. Alokasi memakai `UPDATE ... RETURNING` di dalam transaksi pemanggil; nomor yang dialokasikan lalu transaksinya rollback **tidak** dikembalikan.

Nomor faktur pajak resmi berasal dari DJP, bukan dari tabel ini, sehingga lubang pada nomor internal tidak menimbulkan masalah perpajakan.

## Alternatif yang ditolak

- **Tanpa lubang (gap-free).** Ditolak: menuntut lock tabel/baris yang bertahan selama transaksi bisnis, sehingga satu request lambat memblokir seluruh penomoran company itu. Biayanya tidak sebanding dengan manfaat audit.
- **Nomor dialokasikan di luar transaksi lalu di-commit terpisah.** Ditolak: menciptakan dua titik commit dan nomor yatim bila proses mati di antaranya.

## Konsekuensi

- Auditor dapat menemukan nomor yang tidak terpakai; ini harus dijelaskan sebagai konsekuensi desain, bukan indikasi dokumen hilang.
- `document_sequences` wajib punya `UNIQUE (tenant_id, company_id, document_type)` dan nilai `next_value` yang tidak pernah mundur.
- Dokumen yang dipakai audit internal (bukan pajak) tetap boleh memakai skema ini; bila kelak ada dokumen yang menuntut kontinuitas, itu ADR baru.

## Rujukan

Blueprint 9.3, 9.5 · `docs/contracts/r0/01-erd-fisik-r0.md` · `docs/contracts/r0/07-doc-defects.md` DEF-05
