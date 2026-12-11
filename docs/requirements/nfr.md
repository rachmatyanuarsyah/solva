# Kebutuhan Non-fungsional
> Bagian dari [Blueprint Solva v.1](../blueprint.md) · Versi v.1 · Sumber kebenaran untuk: NFR-xxx dan target terukur

### 3.2 Non-fungsional

| ID | Kategori | Target terukur |
|---|---|---|
| NFR-001 | Performa API baca | p95 ≤ 500 ms pada 20 request/detik (production) |
| NFR-002 | Performa API tulis | p95 ≤ 800 ms untuk operasi non-batch |
| NFR-003 | Checkout | p95 ≤ 2 detik tanpa latency provider eksternal |
| NFR-004 | Storefront TTFB | p95 ≤ 300 ms untuk HTML dari cache; ≤ 1.200 ms saat cache miss |
| NFR-005 | Core Web Vitals | Di p75 mobile: LCP < 2,5 dtk, INP < 200 ms, CLS < 0,1 |
| NFR-006 | Availability production | 99,5% per bulan selama satu node aplikasi (ADR-020); 99,9% setelah ada redundansi aplikasi |
| NFR-007 | RPO production | ≤ 15 menit (Managed PostgreSQL dengan point-in-time recovery) |
| NFR-008 | RTO production | ≤ 2 jam |
| NFR-009 | Restore drill | Minimal sekali per kuartal, hasil terdokumentasi |
| NFR-010 | Integritas posting | 0 posting ganda stok/finansial (test idempotency + rekonsiliasi) |
| NFR-011 | Isolasi tenant | 100% test negatif isolasi tenant/company lulus |
| NFR-012 | Rekonsiliasi | Run harian per company selesai ≤ 10 menit pada 1 juta movement (berkat checkpoint) |
| NFR-013 | Notifikasi | p95 email terkirim ke provider ≤ 2 menit setelah event |
| NFR-014 | Keamanan | MFA wajib role privileged; tidak ada secret di log/bundle; pen-test sebelum SaaS GA |
| NFR-015 | Retensi log aplikasi | 30 hari; audit log mengikuti retensi data (OD-12) |
| NFR-016 | Aksesibilitas storefront | WCAG 2.1 AA untuk alur katalog → checkout |
| NFR-017 | Dukungan browser | Dua versi mayor terakhir Chrome, Safari (iOS), Firefox, Edge |
| NFR-018 | Lingkungan development | Tanpa SLA; tidak boleh memproses uang atau data customer nyata |
