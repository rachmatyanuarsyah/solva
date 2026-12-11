# Deployment & Operasional
> Bagian dari [Blueprint Solva v.1](blueprint.md) · Versi v.1 · Sumber kebenaran untuk: lingkungan, topologi, CI/CD, backup/DR, performa web, observability, biaya

## 13. Deployment & Operasional

### 13.1 Lingkungan

| Lingkungan | Infrastruktur | Data | Tujuan |
|---|---|---|---|
| **Development** (sekarang) | Droplet DigitalOcean yang ada: 1 vCPU / 1 GB / 25 GB | Sintetis saja; **tidak boleh** uang atau data customer nyata | Pengembangan, demo, uji integrasi sandbox |
| **Staging** (mulai sebelum R1a go-live) | Droplet development yang sama dengan konfigurasi menyerupai production, atau droplet sementara saat uji beban | Sintetis/ter-masking | Uji migration, restore drill, QA SEO/analytics |
| **Production** (R1a go-live) | Opsi A (13.2) | Nyata | Operasi |

### 13.2 Topologi production (ADR-020)

```mermaid
flowchart LR
  U["Pengguna"] --> CADDY
  subgraph DO["DigitalOcean — region Singapura"]
    subgraph D1["Droplet 2 GB"]
      CADDY["Caddy (TLS on-demand, HTTP/2-3, kompresi)"]
      SF["storefront (SSR)"]
      WEB["web (static admin)"]
      API["server (tRPC)"]
      WRK["worker"]
      RDS["Redis"]
    end
    PG[("Managed PostgreSQL")]
    SP[("Spaces + CDN")]
  end
  CADDY --> SF
  CADDY --> WEB
  CADDY --> API
  SF --> API
  API --> PG
  WRK --> PG
  API --> RDS
  WRK --> RDS
  API --> SP
  WRK --> SP
  U --> SP
```

- Seluruh state persisten berada di Managed PostgreSQL dan Spaces. Droplet aplikasi stateless sehingga dapat dibangun ulang dari CI.
- Redis menyimpan cache dan antrean BullMQ. Kehilangan Redis tidak menghilangkan pekerjaan karena outbox di PostgreSQL adalah sumbernya; relay outbox mengantrekan ulang event yang belum diproses.

### 13.3 Topologi development (droplet 1 GB yang ada)

- `docker compose` all-in-one: PostgreSQL (`shared_buffers` 128 MB, `max_connections` 20), Redis (`maxmemory` 64 MB), server + worker, storefront, Caddy.
- Swap 2 GB diaktifkan; build image dilakukan di CI, bukan di droplet.
- Backup `pg_dump` harian ke Spaces hanya untuk kenyamanan development; ini **bukan** strategi backup production.
- Saat memori tidak cukup untuk uji tertentu, droplet boleh di-resize sementara tanpa menaikkan disk (agar bisa diturunkan kembali).

### 13.4 CI/CD dan rilis

- CI (mis. GitHub Actions): lint, typecheck, unit test, integration test dengan PostgreSQL nyata, schema lint (9.8), build image, push ke container registry.
- Deploy: tarik image di droplet, jalankan migration (forward-only, expand/contract), restart layanan dengan health check; rollback = deploy image sebelumnya + forward-fix bila migration sudah berjalan.
- Checklist rilis dan approval manusia untuk production; agen AI tidak men-deploy production (12.7).

### 13.5 Backup dan DR

| Komponen | Mekanisme | Target |
|---|---|---|
| PostgreSQL | Backup otomatis Managed PostgreSQL dengan point-in-time recovery; masa retensi dicek ke paket yang dipilih | RPO ≤ 15 menit (NFR-007) |
| Bukti transfer dan media | Spaces dengan versioning; lifecycle sesuai retensi | Tidak ada kehilangan file |
| Droplet aplikasi | Dibangun ulang dari CI + konfigurasi di repo | RTO ≤ 2 jam (NFR-008) |
| Restore drill | Per kuartal: pulihkan PITR ke cluster baru, jalankan rekonsiliasi, catat waktu | NFR-009 |

### 13.6 Konfigurasi performa web

- Caddy: HTTP/2 dan HTTP/3, kompresi gzip dan zstd (brotli lewat plugin bila diperlukan).
- `Cache-Control`: aset ber-hash `public, max-age=31536000, immutable`; HTML storefront `public, max-age=0, must-revalidate` (cache HTML ada di aplikasi, 7.8); halaman admin dan akun `private, no-store`.
- Gambar: worker mengonversi unggahan ke WebP dan AVIF dalam beberapa lebar (mis. 320/640/960/1280/1920) dan menyimpannya sebagai `media_renditions`; dilayani lewat CDN Spaces.
- Staging dan admin mengirim `X-Robots-Tag: noindex`.

### 13.7 Observability dan alert

- Log JSON terstruktur dengan correlation ID; OpenTelemetry ke stack Grafana-compatible; uptime check eksternal untuk storefront, admin, dan `readyz`.
- Metrik: latency, error rate, pool DB, kedalaman antrean, dead-letter, waktu verifikasi pembayaran, status rekonsiliasi, kegagalan posting, kegagalan notifikasi/analytics.
- Alert: SLA review terlampaui, rasio order kedaluwarsa melonjak, rekonsiliasi `FAILED`, dead-letter bertambah, upaya jurnal tidak seimbang, memori droplet > 85%, koneksi DB > 80%, sertifikat/custom domain gagal, token integrasi akan kedaluwarsa.

### 13.8 Estimasi biaya bulanan

Harga per Desember 2026 dan wajib dicek ulang sebelum membeli.

| Tahap | Komponen | Perkiraan |
|---|---|---|
| Development | Droplet 1 GB yang sudah ada | Sudah berjalan |
| Production tahap 1 | Droplet 2 GB (±$12) + Managed PostgreSQL paket terkecil (mulai ±$15) + Spaces dengan CDN (±$5) + provider email (bergantung volume, OD-15) | ±$32–40 |
| Production tahap 2 (pemicu: 13.9) | Droplet 4 GB (±$24) + Managed PostgreSQL lebih besar + read replica bila laporan berat | Dihitung ulang saat pemicu tercapai |

### 13.9 Pemicu naik kelas

CPU droplet rata-rata > 60% atau memori > 80% selama 7 hari; p95 API melampaui NFR-001/002; koneksi DB > 80% secara rutin; atau kebutuhan availability > 99,5% (menambah node aplikasi kedua di belakang load balancer).
