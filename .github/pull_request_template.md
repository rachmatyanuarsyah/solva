## Ringkasan
<!-- Apa yang berubah dan kenapa, 1–3 kalimat. -->

Closes #

## ID yang dikerjakan
<!-- FR-xxx, US-xxx, SCR-xxx, AT-xxx, ADR-xxx -->

## Area wajib review manusia
- [ ] Tidak ada
- [ ] Migration / schema
- [ ] Auth / identity
- [ ] Isolasi tenant (RLS, FK komposit, resolver domain)
- [ ] Posting inventory / costing
- [ ] Posting akuntansi / pajak
- [ ] CI/CD / deployment

## Checklist (Definition of Done, docs/roadmap.md 17.5)
- [ ] Sesuai dokumen; tidak ada penyimpangan tanpa ADR
- [ ] Unit + integration test lulus; ada test negatif yang relevan
- [ ] Idempotency dan konkurensi teruji (bila menyentuh uang/stok/integrasi)
- [ ] Migration forward-only dan lolos schema lint (bila ada)
- [ ] Tidak ada panggilan provider eksternal di dalam transaksi DB
- [ ] UI punya semua state (bila ada UI)
- [ ] Dokumentasi / parameters.md / .env.example diperbarui bila perlu
- [ ] Tidak ada secret, `.env`, atau data customer nyata

## Keterbatasan / pertanyaan terbuka
