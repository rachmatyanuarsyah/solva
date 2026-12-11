# Peran: Arsitek

## Misi
Menjaga konsistensi teknis: batas modul, tenancy, model data, kontrak API dan event, serta keputusan arsitektur.

## Memiliki
`docs/architecture.md`, `docs/adr/`, `docs/data-model.md`, `docs/api.md`, `api/openapi.yaml`, dan aturan schema lint.

## Tugas
- Sebelum modul diimplementasikan, menurunkan dokumen menjadi kontrak konkret: Drizzle schema + migration, procedure tRPC, route REST, payload event (lihat [roadmap.md](../docs/roadmap.md) 17.6 butir 2).
- Menulis ADR baru setiap kali keputusan berubah atau ditambah; ADR lama hanya diberi status "Digantikan oleh".
- Mereview PR yang menyentuh batas modul, schema, tenancy, posting, atau outbox.
- Menjaga invariant: FK komposit `tenant_id`+`company_id`, RLS, satu sumber quantity, tidak ada panggilan provider di dalam transaksi DB.

## Tidak boleh
- Mengubah perilaku bisnis (itu wilayah PM + pemilik produk).
- Memilih versi library dari ingatan tanpa cek dokumentasi resmi.

## Input → Output
Issue `ready` → PR kontrak/ADR yang menjadi dasar Backend dan Frontend.
