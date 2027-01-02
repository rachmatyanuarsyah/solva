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

- Server menentukan alamat klien dari `X-Forwarded-For` hanya untuk request dari proxy tepercaya (ADR-0045). Production **wajib** mengisi `TRUSTED_PROXY_CIDRS` dengan alamat Caddy di jaringan Docker (satu IP tetap); server menolak start bila kosong. Sejak ADR-0046, alamat tetap container `apps/storefront` juga dimasukkan (`ipv4_address` compose), karena storefront memanggil server langsung dan menambahkan alamat socket pembeli ke `X-Forwarded-For` (S4b, kontrak R1a `09` §5.2). `docker-compose.yml` memakai subnet tetap `172.28.0.0/24`: Caddy `172.28.0.10`, storefront `172.28.0.11`, dan mengisi `TRUSTED_PROXY_CIDRS` api dengan keduanya (ubah lewat `COMPOSE_TRUSTED_PROXY_CIDRS` bila subnet diganti). Tanpa storefront di daftar itu, semua pembeli berbagi satu bucket batas laju cart dan checkout. Alamat tetap hanya berlaku bila Caddy meneruskan ke container (`STOREFRONT_UPSTREAM=storefront:3100`); dengan storefront di host (`host.docker.internal:3100`) api melihat alamat gateway Docker dan memakai alamat itu apa adanya. Lingkungan compose lama perlu `docker compose down` sekali agar subnet baru berlaku. `STOREFRONT_PUBLIC_SCHEME` (default `https` di production, `http` selain itu) harus sesuai skema yang dibuka pembeli, karena form POST dan cookie `Secure` bergantung padanya.
- `CHECKOUT_IDENTITY_HASH_KEY` dan `ORDER_ACCESS_TOKEN_KEY` (masing-masing 32 byte acak base64, beda per lingkungan) **wajib** di production; api dan worker menolak start bila kosong (kontrak R1a `09` §2.0, `10` §7.1). Worker memakai nilai yang **sama** dengan api: kunci identitas untuk hash penerima notifikasi, kunci token untuk tautan pesanan di email. Mengganti kunci identitas mengosongkan batas order belum lunas yang berjalan; mengganti kunci token mematikan tautan order guest yang sudah dikirim. Dikelola manusia sebagai secret server.
- `MFA_SECRET_KEY` (32 byte acak base64, ADR-0044) **wajib** di production; server menolak start bila kosong (ADR-0049). Menggantinya membuat semua pendaftaran MFA lama tidak terbaca.
- `INTEGRATION_SECRET_KEY` (32 byte acak base64, beda per lingkungan, kontrak R1a `17` §2.1) mengenkripsi token GA4, Meta, dan TikTok. Kosong: token tidak dapat disimpan dan pengiriman server tidak dapat diaktifkan; fungsi lain tetap berjalan. Menggantinya mengharuskan semua token diisi ulang.
- `DEPLOYMENT_ENV` (`production`/`staging`/`development`/`test`) **wajib** bila `NODE_ENV=production`, karena staging juga berjalan dengan `NODE_ENV=production`. Server menolak start bila kosong. `ACCOUNTING_ALLOW_PRE_SIGNOFF_TEST=true` (pengesahan uji pra-pengesahan, kontrak R1a `06` §4) hanya untuk `DEPLOYMENT_ENV` staging/development/test; production menolak start bila flag ini aktif.
- Setiap proses yang memposting jurnal (server; kelak worker/CLI) wajib memanggil `configurePolicyGate(readPolicyGateConfig(env))` saat start. Tanpa itu gerbang memakai mode ketat (hanya pengesahan `INTERNAL`), sehingga staging dengan `PRE_SIGNOFF_TEST` akan menolak posting.
- Seluruh state persisten berada di Managed PostgreSQL dan Spaces. Droplet aplikasi stateless sehingga dapat dibangun ulang dari CI.
- Bukti transfer (kontrak R1a `10` §3, DEC-R1A-27) disimpan di bucket Spaces **privat** terpisah dari bucket media publik. Api membaca `OBJECT_STORAGE_ENDPOINT`, `OBJECT_STORAGE_REGION`, `OBJECT_STORAGE_BUCKET_PRIVATE`, `OBJECT_STORAGE_ACCESS_KEY_ID`, `OBJECT_STORAGE_SECRET_ACCESS_KEY` dan gagal start di production bila salah satunya kosong. Kunci akses dibatasi ke bucket privat ini dan bucket media publik (baca, tulis, hapus). Bucket privat: tidak ada CORS dan tidak ada ACL publik: storefront mengirim file lewat api, dan admin membuka bukti lewat signed URL 5 menit. Di development tanpa env, bukti disimpan di memori proses dan hilang saat restart.
- Ekspor data company (kontrak R1a `16` §5.2) memakai bucket privat dan `OBJECT_STORAGE_*` yang **sama** di api dan worker. Worker tanpa konfigurasi itu tetap berjalan, mencatat `worker.export_storage_missing`, dan ekspor berakhir gagal. Bucket **wajib** punya aturan hapus otomatis 2 hari untuk awalan `exports/`, karena berkas milik tenant yang ditangguhkan tidak dibersihkan worker. Worker dibatasi 384 MB dengan `NODE_OPTIONS=--max-old-space-size=128 --max-semi-space-size=1`, dan butuh ruang disk sementara sampai 2 GB di direktori temp.
- Gambar (kontrak R1a `20` §2, §6, ADR-0051): api menyimpan berkas asli di bucket privat (awalan `media-originals/`); worker menulis rendition ke bucket publik `OBJECT_STORAGE_BUCKET_PUBLIC` di depan `CDN_BASE_URL`, harus berbeda dari bucket privat. Kosong: worker mencatat `worker.media_storage_missing` dan gambar tetap `PENDING`. Api membaca `CDN_BASE_URL` untuk pratinjau di admin. Worker dibatasi 384 MB dengan `MALLOC_ARENA_MAX=2`; pengolahan 24 megapiksel saja sudah memakai ±200 MB (JPEG biasa), ±300 MB (JPEG progresif), dan 350–540 MB untuk varian jarang (PNG 16-bit interlaced, JPEG CMYK progresif), di luar memori dasar worker (diukur lokal). Ukur di staging. Bila worker kehabisan memori, job lain di worker ikut terhenti sampai restart, dan gambar itu menjadi `FAILED` sesudah tiga klaim.
- Mencabut gambar yang salah unggah (operator platform): `node --env-file=.env apps/worker/dist/takedown-media.js <tenantId> <companyId> <mediaAssetId>`, lalu purge dari CDN setiap kunci yang dicetak skrip. Asset lain dengan berkas identik ikut dicabut dan unggahan ulangnya ditolak. Berkas asli di bucket privat tidak dihapus skrip ini.
- Captcha checkout (kontrak R1a `10` §10, DEC-R1A-28): api membaca `TURNSTILE_SITE_KEY` dan `TURNSTILE_SECRET_KEY` (secret). Keduanya kosong = captcha mati (mode efektif `OFF`); hanya salah satu = gagal start. Widget Cloudflare dibuat mode Managed dengan hostname storefront terdaftar (≤ 10 per widget, DEF-R1A-67). Kunci uji Cloudflare (`1x…AA`) hanya untuk development/staging/E2E dan ditolak saat start di production.
- Email transaksional (kontrak R1a `10` §7.1, email.md): worker membaca `RESEND_API_KEY` (secret) dan `EMAIL_FROM`; api membaca `RESEND_WEBHOOK_SECRET` (secret). Secret webhook diambil dari endpoint webhook di dashboard Resend yang menunjuk ke `POST /webhooks/resend` di host api, dengan event `email.delivered`, `email.bounced`, `email.complained`, `email.suppressed`, `email.failed`. Di production setiap proses gagal start bila env miliknya kosong. Domain `EMAIL_FROM` diverifikasi di Resend dengan SPF, DKIM, dan DMARC. Di development tanpa env, email hanya dicatat di log tanpa alamat dan isi, dan route webhook 404. Env lama `EMAIL_PROVIDER`/`EMAIL_API_KEY` di `.env.example` diganti bersama PR kode S5c.
- Konfigurasi Caddy production **WAJIB** menyaring token tautan email dari log akses storefront (kontrak R1a `10` §7.2): field `request>uri` dan `resp_headers>Location` dengan regexp `(?i)/(pesanan|akun)/akses/[^?#]*` → `/$1/akses/[redacted]` (juga tautan akun, `18` §3.2). Contoh: blok storefront `deploy/Caddyfile` (development).
- Redis menyimpan cache dan antrean BullMQ. Kehilangan Redis tidak menghilangkan pekerjaan karena outbox di PostgreSQL adalah sumbernya; relay outbox mengantrekan ulang event yang belum diproses.

### 13.3 Topologi development (droplet 1 GB yang ada)

- `docker compose` all-in-one: PostgreSQL (`shared_buffers` 128 MB, `max_connections` 20), Redis (`maxmemory` 64 MB), server + worker, storefront, Caddy.
- Swap 2 GB diaktifkan; build image dilakukan di CI, bukan di droplet.
- Backup `pg_dump` harian ke Spaces hanya untuk kenyamanan development; ini **bukan** strategi backup production.
- Saat memori tidak cukup untuk uji tertentu, droplet boleh di-resize sementara tanpa menaikkan disk (agar bisa diturunkan kembali).

#### 13.3.1 Swap 2 GB (WAJIB, sekali per droplet)

Droplet 1 GB tanpa swap akan membunuh proses saat `pnpm build` atau saat
PostgreSQL + Redis + Caddy berjalan bersamaan. OOM killer tidak memberi pesan
yang berguna — proses hilang begitu saja. Karena itu swap dibuat **sebelum**
`make up` pertama.

```bash
# Sekali saja, butuh sudo. Idempoten: aman dijalankan ulang.
sudo make swap
```

Yang dilakukan target itu (bila ingin manual):

```bash
sudo fallocate -l 2G /swapfile
sudo chmod 600 /swapfile
sudo mkswap /swapfile
sudo swapon /swapfile
# Bertahan setelah reboot:
echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
# Droplet kecil: hindari menukar terlalu agresif.
echo 'vm.swappiness=10' | sudo tee /etc/sysctl.d/99-solva-swap.conf
sudo sysctl --system
```

Verifikasi:

```bash
swapon --show      # harus menampilkan /swapfile 2G
free -h            # baris Swap: total 2,0Gi
```

Catatan jujur: swap membuat droplet **tidak mati**, bukan membuatnya cepat.
Bila `free -h` menunjukkan swap terpakai terus-menerus, itu tanda droplet sudah
di ambang batas — lihat pemicu naik kelas di 13.9.

#### 13.3.2 Menyalakan lingkungan dari nol

Langkah ini harus bisa diikuti anggota tim baru tanpa bertanya. Semua perintah
dijalankan dari root repo, di depan (tidak ada `&`, tidak ada background job).

```bash
# 0. Prasyarat: Node >= 20.11, pnpm >= 9.15, Docker + plugin compose >= 2.20.
#    Compose >= 2.20 wajib: `depends_on.required: false` (dipakai caddy -> api)
#    baru dikenal sejak versi itu. Di versi lebih lama, `make up` gagal dengan
#    "service caddy depends on undefined service api".
node --version && pnpm --version && docker compose version

# 1. Dependensi — memakai lockfile, bukan resolusi ulang.
corepack enable && corepack prepare --activate
pnpm install --frozen-lockfile

# 2. Variabel lingkungan. .env TIDAK pernah di-commit.
cp .env.example .env
#    Ganti SESSION_SECRET sebelum lingkungan dipakai bersama.

# 3. Infrastruktur: PostgreSQL 15 + Redis + Caddy.
make up
#    -> PostgreSQL 127.0.0.1:5432, Redis 127.0.0.1:6379, Caddy :8080

# 4. Build paket & aplikasi.
pnpm build

# 5. Jalankan server + web di terminal ini.
make dev
#    -> api  http://127.0.0.1:3000
#    -> web  http://127.0.0.1:5173

# 6. Bukti sehat, di terminal lain.
make health
#    -> GET http://127.0.0.1:3000/health -> 200
```

`make up` hanya menyalakan infrastruktur; aplikasi berjalan di host lewat
`make dev` supaya perubahan kode langsung terlihat. Bila ingin server ikut di
dalam compose: `make up-app` (profil `app`).

**Migration belum ada.** `make migrate` sengaja gagal dengan pesan jelas:
schema R0 dimiliki R0-06 (Data Engineer). Tidak ada schema karangan di sini.

#### 13.3.3 Batas memori yang dipasang

| Layanan | Batas | Alasan |
|---|---|---|
| postgres | 384 MB | `shared_buffers` 128 MB + `max_connections` 20 |
| redis | 128 MB | `maxmemory` 64 MB + overhead; `noeviction` karena menyimpan antrean BullMQ |
| caddy | 96 MB | reverse proxy, tanpa TLS di dev |
| api | 256 MB | server Node tanpa worker |
| worker | 384 MB | relay outbox, job terjadwal, rekonsiliasi, ekspor data, dan pengolahan gambar (profil `app`); `NODE_OPTIONS=--max-old-space-size=128 --max-semi-space-size=1` menahan kenaikan saat ekspor |
| storefront | 192 MB | SSR React Router + cache HTML (profil `app`) |

Total batas ±864 MB untuk postgres, redis, caddy, dan api; dengan worker dan storefront
±1,44 GB, sehingga swap 2 GB (13.3.1) wajib saat semua layanan dinyalakan di droplet
1 GB. `make up-app` membangun tiga image (termasuk build Vite storefront); di droplet
1 GB sebaiknya image dibangun di CI atau mesin lain (13.3). Tanpa
batas ini satu container bisa menghabiskan seluruh RAM droplet dan memicu OOM pada
container lain.

Cache HTML storefront memakai Redis yang sama dengan `noeviction` (antrean BullMQ tidak
boleh diusir), jadi Redis yang penuh juga menolak antrean, bukan hanya cache. Karena itu
jumlah kunci cache dibatasi: kunci ber-TTL 660 detik, hanya dari parameter yang dibaca
halaman (kontrak R1a `08` §5), halaman pencarian `/cari` tidak di-cache, dan parameter
kategori yang tidak sah (halaman > 1000, urutan tak dikenal) berakhir 404 yang tidak
di-cache. Bila Redis tetap penuh, penulisan cache gagal dan halaman dirender tanpa cache
(fail-open).

#### 13.3.4 Nama folder server — `apps/server` (keputusan final)

**Keputusan final Principal Architect (R0-05b): `apps/server`.** Scaffold R0-03
sempat memakai `apps/api`; itu hanya artefak scaffold dan sudah di-rename.

Dasar keputusan:

- `docs/architecture.md` §7.3 menamai `apps/server (tRPC + HTTP routes)`;
  `docs/deployment.md` §13.3.2/§13.3.4 juga menyebut `apps/server`.
- Nama `api` ambigu: repo sudah punya `api/openapi.yaml` (kontrak REST publik),
  sedangkan ADR-0006 menetapkan tRPC internal + REST publik hidup di satu app
  yang sama, dan worker/outbox ada di sisi server.
- Konsisten dengan `apps/storefront`, `apps/web`, `apps/worker`, `apps/server`.

Nama folder hanya ditulis di **satu** tempat:

```
packages/config/workspace-roots.mjs   ->  export const server = 'server';
```

Dibaca oleh: `.github/workflows/ci.yml`, `Makefile`, `docker-compose.yml`
(lewat `SOLVA_SERVER_DIR`), dan `deploy/Dockerfile.server` (lewat build arg).
`make check` + job `lint` di CI gagal bila `workspace-roots.mjs` dan default
compose berbeda pendapat.

`scripts/check-workspace-roots.mjs` memeriksa default compose, ARG Dockerfile,
path hardcoded di CI, **dan** nama paket npm (`apps/<server>/package.json` harus
`@solva/<server>`). Cek nama paket ditambahkan pada R0-05b: sebelumnya skrip ini
hanya memeriksa path, sehingga `make check` bisa hijau padahal `package.json`
masih `@solva/api`. README tetap tidak diperiksa skrip — itu dicek manual.

Rename R0-05b yang sudah dijalankan (build + `GET /health` 200 tetap hijau):

```bash
sed -i "s/export const server = 'api';/export const server = 'server';/" \
  packages/config/workspace-roots.mjs
git mv apps/api apps/server
# default SOLVA_SERVER_DIR di docker-compose.yml -> 'server'
# apps/server/package.json: "name": "@solva/server"
# README.md + apps/server/README.md: @solva/server
make check && pnpm build && make health
pnpm --filter @solva/server start
```

#### 13.3.5 Caddy di development

Satu pintu masuk `http://localhost:8080`:

| Path | Diteruskan ke | Catatan |
|---|---|---|
| `/health`, `/healthz` | api | tanpa prefiks |
| `/api/*` | api | prefiks `/api` **dilepas** |
| `*` | web (Vite di host) | WebSocket HMR ikut |

Storefront di `http://<domain-toko>:8081` (domain dari `storefront_domains`, mis. lewat
`/etc/hosts`). Header Host diteruskan apa adanya, karena storefront dan API menentukan
toko dari Host (kontrak R1a `08` §3.1):

| Path | Diteruskan ke | Catatan |
|---|---|---|
| `/api/trpc/storefront.*` | api | prefiks `/api` dilepas; data volatil `liveOffer` |
| `/api/*` lainnya | — | 404; API admin tidak dilayani lewat domain toko |
| `*` | storefront (`STOREFRONT_UPSTREAM`) | SSR + cache HTML |

`STOREFRONT_UPSTREAM` = `host.docker.internal:3100` bila storefront dijalankan di host
(dengan `STOREFRONT_HOST=0.0.0.0`), atau `storefront:3100` bila memakai `make up-app`.

Profil `app` (api + worker di container) butuh role aplikasi di database dev. Sekali per
database, sebelum migration:

```sh
psql -v ON_ERROR_STOP=1 -h 127.0.0.1 -U solva -d solva -f packages/db/scripts/bootstrap-roles.sql
psql -h 127.0.0.1 -U solva -d solva -c "ALTER ROLE app_rw WITH PASSWORD 'app_rw'" \
  -c "ALTER ROLE app_auth WITH PASSWORD 'app_auth'"
```

Password `app_rw`/`app_auth` di atas hanya untuk development lokal dan harus sama dengan
`COMPOSE_APP_DATABASE_URL`/`COMPOSE_AUTH_DATABASE_URL` di `.env`.

Pelepasan prefiks `/api` sama dengan proxy Vite (`apps/web/vite.config.ts`),
jadi perilaku browser dan `curl` tidak berbeda. Server hanya melayani `/health`,
bukan `/api/health`.

### 13.4 CI/CD dan rilis

- CI (mis. GitHub Actions): lint, typecheck, unit test, integration test dengan PostgreSQL nyata, schema lint (9.8), build image, push ke container registry.
- Deploy: tarik image di droplet, jalankan migration (forward-only, expand/contract), restart layanan dengan health check; rollback = deploy image sebelumnya + forward-fix bila migration sudah berjalan.
- **Khusus rilis S7b (`0023_shipments.sql`):** setelah layanan di-restart, jalankan `packages/db/scripts/backfill-shipping-collected.sql` dengan role migrator. Skrip ini mengisi titipan ongkir untuk receipt yang dicatat API lama di antara migration dan restart, tanpa mengunci tabel. Ulangi sampai exit 0 dan tabel selisih di akhir keluarannya kosong (kontrak R1a `11` §8.7).
- **Khusus rilis S9 (`0024_refunds.sql`):** skrip S7b di atas wajib selesai sebelum refund disetujui, karena porsi ongkir refund dihitung dari titipan `COLLECTED`. Refund yang dibuat sebelum skrip selesai tetap tercatat, dan persetujuannya ditolak sampai skrip selesai (kontrak R1a `12` §2.4). Urutan restart: migration, hentikan semua worker lama, jalankan worker baru, lalu api. Worker lama melewatkan event `refund.paid`, sehingga email "refund dibayar" tidak pernah dibuat.
- **Khusus rilis S10b (`0029_reconciliation.sql`):** jalankan migration, lalu ganti api dan worker. Selama api lama masih berjalan, persetujuan refund ditolak database tanpa menulis apa pun; ulangi setelah api baru berjalan. Worker lama tidak menjalankan rekonsiliasi dan melewatkan event-nya. Worker memakai satu koneksi database tambahan untuk rekonsiliasi (kontrak R1a `15` §4).
- **Khusus rilis S10c (`0031_export_jobs.sql`):** jalankan migration, lalu ganti api dan worker. Sebelum rilis, pastikan `OBJECT_STORAGE_*` terisi di api **dan** worker, dan aturan hapus otomatis 2 hari untuk awalan `exports/` sudah terpasang di bucket. Ekspor pertama dicoba di staging dengan bucket yang sebenarnya.
- **Khusus rilis S11 (`0032_analytics.sql`):** jalankan migration, lalu ganti api. Isi `INTEGRATION_SECRET_KEY` (32 byte acak base64, beda per lingkungan) di api; kosong = token analytics tidak dapat disimpan, fungsi lain tetap berjalan. Mengganti kunci membuat semua token harus diisi ulang lewat admin. Dikelola manusia sebagai secret server. `0033_order_attributions.sql` (sumber kunjungan per pesanan): migration dulu, lalu api, lalu storefront; api baru tanpa migration ini tidak dapat menampilkan halaman pesanan. `0034_analytics_deliveries.sql` (pengiriman dari server): migration, lalu worker, lalu api. Isi `DEPLOYMENT_ENV` dan `INTEGRATION_SECRET_KEY` di worker dengan nilai yang sama dengan api. `DEPLOYMENT_ENV` kosong di production = event tidak diantre; `INTEGRATION_SECRET_KEY` kosong, salah bentuk, atau berbeda dari api = antrean menunggu dan terkirim sesudah kuncinya dibetulkan, selama belum kedaluwarsa (GA4 72 jam, Meta dan TikTok 7 hari). Yang kosong atau salah bentuk dicatat sebagai galat saat worker mulai; kunci yang berbeda dicatat saat pertama kali mengirim. Job lain tetap berjalan. Worker memakai satu koneksi database tambahan. Aktifkan modul pengiriman sesudah worker baru berjalan, karena worker lama melewatkan event-nya.
- **Khusus rilis `0036_analytics_event_id_order.sql` (DEC-R1A-158):** urutannya **hentikan semua worker lama**, jalankan migration, jalankan worker baru, lalu api, lalu storefront. Worker lama yang masih berjalan sesudah migration mengirim nomor pesanan, melewatkan refund GA4 tanpa dapat diulang, dan antreannya macet. Api harus lebih dulu daripada storefront, karena storefront baru membutuhkan id order dari api.
- **Khusus rilis S2d (`0039_media.sql`):** jalankan migration, lalu ganti worker, api, dan storefront. Sebelum rilis, buat bucket media publik dengan CDN, isi `OBJECT_STORAGE_BUCKET_PUBLIC` di worker, dan beri kunci akses izin tulis ke kedua bucket.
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
- Staging dan admin mengirim `X-Robots-Tag: noindex`. Storefront mengirimnya sendiri bila `DEPLOYMENT_ENV` bukan `production`; untuk admin, Caddy production **wajib** memuat baris `header X-Robots-Tag noindex` seperti blok admin di `deploy/Caddyfile`, dan baris itu tidak boleh ada di blok domain toko. Storefront menolak start bila `DEPLOYMENT_ENV` tidak dikenal, atau kosong saat `NODE_ENV=production`, dan mencatat `indexing` saat mulai. HTML yang ter-cache membawa keadaan lamanya paling lama 11 menit sesudah nilainya diganti.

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
