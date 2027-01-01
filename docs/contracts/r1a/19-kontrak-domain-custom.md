# Kontrak R1a — 19 Domain custom (S2c)

> Bagian dari kontrak slice R1a. Sumber perilaku: [3.1.3.1](../../requirements/03-storefront-customer.md), [architecture 7.8](../../architecture.md), [security 12](../../security.md), [data-model 9.4](../../data-model.md), ADR-012, ADR-015, ADR-034, ADR-045, kontrak [`08`](08-erd-storefront.md) dan [`17`](17-kontrak-analytics.md). FR: FR-021 (sisa), FR-022. Layar: SCR-005.
>
> Status: **disetujui pemilik produk 2026-12-31** (§9 = DEC-R1A-159–167, menurut urutannya), termasuk [ADR-0050](../../adr/0050-izin-sertifikat-tls-on-demand.md).

## 0. Lingkup

| Bagian | S2c | Lain |
|---|---|---|
| Tambah, verifikasi, jadikan utama, dan hapus domain custom | ✔ | |
| Sertifikat TLS on-demand dan endpoint izinnya | ✔ | |
| Verifikasi ulang harian dan pemberitahuan | ✔ | |
| Buat, ubah nama, atau nonaktifkan storefront | | Di luar S2c; company punya satu storefront dari provisioning |
| Kuota `max_custom_domains` | | R1b (FR-004); R1a satu domain custom per storefront |
| Redirect `www` ↔ apex | | Tidak di R1a (§9 #3) |

## 1. Data (migration `0037`)

Tidak ada tabel baru. Perubahan pada `storefront_domains`, dan satu kolom `subject_domain` pada `notification_deliveries` (§7).

| Perubahan | Aturan |
|---|---|
| `verification_token` | Acak 32 byte, dibuat saat domain ditambahkan; NULL untuk subdomain platform. Bukan rahasia (dipasang di DNS publik), tetapi tidak diekspor dan tidak dicatat di audit |
| `last_checked_at`, `failure_reason` | Waktu pemeriksaan terakhir dan kode alasan gagal (§3) |
| `verification_started_at` | Awal jendela 7 hari verifikasi (§3) |
| `last_failure_counted_on` | Tanggal terakhir penghitung gagal naik (§6) |
| `last_tls_attempt_at` | Jeda antar percobaan sertifikat (§4) |
| Unik domain | `UNIQUE (domain)` diganti dua index: unik `(domain)` **hanya** untuk status `VERIFIED` atau `ACTIVE`, dan unik `(storefront_id, domain)`. Klaim yang belum terbukti tidak mengunci domain milik orang lain [K] |
| Satu domain custom | Unik `(storefront_id)` untuk `domain_type = 'CUSTOM'` |
| Grant | `REVOKE UPDATE, DELETE` dari `app_rw` lebih dulu (sekarang hak selebar tabel), lalu UPDATE hanya untuk kolom status, waktu, penghitung, alasan, `is_primary`, `updated_at`; DELETE hanya baris `CUSTOM` (dijaga trigger). `domain`, `domain_type`, `verification_token`, dan kolom kepemilikan tidak dapat diubah [K] |

Provisioning memakai `ON CONFLICT (domain)`, yang tidak dapat memakai index parsial: di PR yang sama diganti `ON CONFLICT (storefront_id, domain)`. Subdomain yang sudah dipakai toko lain tetap gagal lewat index unik, sebagai `CONFLICT` provisioning.

RLS `FORCE` dan FK komposit tidak berubah. `resolve_storefront_by_host_v2` tidak berubah: hanya domain `ACTIVE` yang dilayani [K].

## 2. Menambah domain

- Input: satu nama host. Disimpan lower-case, tanpa titik di akhir, dalam bentuk punycode.
- Ditolak `VALIDATION_FAILED`: alamat IP, satu label, port, path, wildcard, serta domain platform dan semua subdomainnya. Domain platform satu konstanta (`PLATFORM_DOMAIN`, `solva.id`) yang juga dipakai provisioning [K].
- Ditolak `CONFLICT`: storefront sudah punya domain custom. Pesan tidak menyebut apakah domain dipakai tenant lain.
- Storefront `MANUAL_ORDER` tidak boleh punya domain (sudah dijaga database).
- Status awal `PENDING_VERIFICATION`.

## 3. Verifikasi DNS

Admin memasang dua record di penyedia domainnya; layar menampilkan nilainya.

| Record | Nama | Nilai | Membuktikan |
|---|---|---|---|
| TXT | `_solva-verify.<domain>` | token | Kepemilikan |
| CNAME, atau A untuk apex | `<domain>` | `CUSTOM_DOMAIN_CNAME_TARGET` atau `CUSTOM_DOMAIN_IPV4` | Domain menunjuk ke platform |

- Lolos bila TXT memuat token **dan** semua alamat A hasil resolusi sama dengan IP platform. Record AAAA yang tidak menunjuk ke platform menggagalkan verifikasi.
- Pemeriksaan: tombol "Periksa sekarang" (paling sering sekali per menit per domain) dan job tiap 15 menit untuk `PENDING_VERIFICATION`.
- Lolos → `VERIFIED`, `verified_at` terisi. Domain yang sama sudah `VERIFIED`/`ACTIVE` di toko lain → tetap `PENDING_VERIFICATION`, alasan `IN_USE`.
- Tujuh hari sejak `verification_started_at` belum lolos → `FAILED`.
- Alasan gagal: `TXT_MISSING`, `TXT_MISMATCH`, `NOT_POINTED`, `IN_USE`, `TLS_FAILED`.
- Resolver DNS adalah port: implementasi bawaan `node:dns` dengan resolver publik; uji memakai pengganti, tanpa DNS sungguhan.

### 3.1 Perpindahan status

| Dari | Pemicu | Ke | Yang ikut berubah |
|---|---|---|---|
| — | tambah | `PENDING_VERIFICATION` | `verification_started_at` = sekarang |
| `PENDING_VERIFICATION` | DNS lolos | `VERIFIED` | `verified_at`; penghitung 0 |
| `PENDING_VERIFICATION` | 7 hari | `FAILED` | |
| `FAILED`, `DISABLED` | "Periksa sekarang" | `PENDING_VERIFICATION`, lalu langsung diperiksa | `verification_started_at` baru; penghitung 0; `verified_at`, `activated_at`, dan alasan dikosongkan |
| `VERIFIED` | sertifikat sah | `ACTIVE` | `activated_at` |
| `VERIFIED`, `ACTIVE` | gagal 7 hari berturut-turut (§6) | `DISABLED` | bila utama: subdomain platform menggantikan |
| custom, status apa pun | hapus | baris dihapus | bila utama: subdomain platform menggantikan |

## 4. Sertifikat dan aktivasi

1. Caddy production memakai `on_demand_tls` dengan `ask` ke `GET /internal/tls/ask?domain=`.
2. Jawaban 200 hanya untuk domain `VERIFIED` atau `ACTIVE` milik storefront dan company `ACTIVE` dari tenant `ACTIVE`, `SUSPENDED`, atau `OFFBOARDING` (supaya halaman 503 tetap ber-TLS); selain itu 404. Pembacaannya lewat fungsi sempit ADR-0050.
3. Worker memicu penerbitan: koneksi TLS ke `CUSTOM_DOMAIN_IPV4` port 443 dengan SNI = domain, lalu memeriksa sertifikatnya sah untuk domain itu. Sah → `ACTIVE`, `activated_at` terisi.
4. Gagal → tetap `VERIFIED`, alasan `TLS_FAILED`, dicoba lagi paling cepat 1 jam kemudian (batas kegagalan validasi Let's Encrypt).

- Worker hanya menyambung ke alamat platform, tidak ke alamat hasil resolusi domain, sehingga domain tenant tidak dapat mengarahkan koneksi ke jaringan internal [K].
- `/internal/*` tidak dapat dicapai dari luar: blok admin Caddy menjawab 404 untuk `/api/internal/*`, dan server menolak permintaan yang membawa `X-Forwarded-For` [K]. Tanpa aturan ini, `handle_path /api/*` yang ada meneruskannya ke publik (DEF-R1A-157).
- Development dan CI tidak menerbitkan sertifikat: probe TLS adalah port yang diganti di uji. Jalur ACME diperiksa pemilik di staging sebelum go-live.

## 5. Domain utama

- Domain `ACTIVE` tidak otomatis menjadi utama. Admin memilih "Jadikan domain utama".
- Sebelum konfirmasi, layar memberi tahu: pembeli harus masuk lagi, keranjang tamu kosong, dan persetujuan cookie ditanyakan lagi, karena cookie terikat ke host.
- Sesudahnya host lain milik storefront itu dialihkan 301 ke domain utama (`08` §3.1), termasuk tautan email lama. Path dan query dipertahankan.
- Sitemap, canonical, dan robots mengikuti domain utama.
- Aktivasi, ganti domain utama, `DISABLED`, dan hapus menerbitkan `storefront_domain.status_changed`, yang ditambahkan ke katalog event dan `HTML_CACHE_EVENTS`. Memo situs di server storefront (30 detik) tidak dibersihkan event, jadi perubahan terlihat paling lambat sesudah itu.
- Pengalihan antar-domain dikirim `no-store` (sekarang `max-age=3600`). Tanpa itu, browser tetap diarahkan ke domain yang sudah dicabut, atau berputar antara dua host [K].
- **Turnstile:** bila captcha aktif, domain custom hanya boleh menjadi utama bila terdaftar di `TURNSTILE_HOSTNAMES`; jika belum, `CONFLICT` dengan pesan agar menghubungi pengelola platform (§9 #2, DEF-R1A-67).

## 6. Verifikasi ulang, nonaktif, dan hapus

- Job harian memeriksa TXT dan arah DNS setiap domain custom `VERIFIED` dan `ACTIVE`, memakai `scheduled_job_companies` (tanpa fungsi `SECURITY DEFINER` baru).
- Gagal menaikkan `consecutive_verification_failures` paling banyak sekali per tanggal (`last_failure_counted_on`, dalam satu `UPDATE` bersyarat), berapa pun worker atau restart-nya; lolos mengembalikannya ke 0. Resolver DNS yang tidak menjawab (timeout, `SERVFAIL`) tidak dihitung [K].
- Tujuh hari gagal berturut-turut → `DISABLED`. Bila domain itu utama, subdomain platform menjadi utama lagi dalam transaksi yang sama, sehingga toko tetap terbuka [K].
- `scheduled_job_companies` hanya memberi company `ACTIVE` dari tenant `ACTIVE`/`OFFBOARDING`. Domain milik company atau tenant yang tidak aktif tidak diperiksa dan klaimnya tetap tertahan; bila pemilik baru membutuhkannya, pengelola platform melepasnya lewat runbook (§9 #9).
- Bila captcha aktif dan domain custom utama tidak lagi ada di `TURNSTILE_HOSTNAMES`, job harian mencatat error.
- Hapus: hanya domain custom; bila utama, subdomain platform menggantikannya dalam transaksi yang sama. Barisnya dihapus; riwayatnya ada di audit.
- Sesudah domain `DISABLED` atau dihapus, tautan email yang memakai domain itu tidak berfungsi; email berikutnya memakai domain utama yang baru.

## 7. Pemberitahuan, izin, dan audit

- Email ke pengguna aktif yang memegang `storefront.domain.manage`: pada kegagalan harian pertama (event `storefront_domain.check_failed`) dan saat `DISABLED` (event `storefront_domain.status_changed`), masing-masing satu template (DEF-R1A-156).
- Nama domain disimpan di `notification_deliveries.subject_domain` saat delivery dibuat, sehingga email tetap dapat disusun bila domainnya sudah dihapus.
- Izin yang sudah ada: `storefront.read` untuk melihat; `storefront.domain.manage` untuk tambah, periksa, jadikan utama, dan hapus. Tidak ada permission baru.
- Audit: `storefront.domain.add`, `.verify`, `.set_primary`, `.remove`, `.status_changed` (job). Metadata berisi domain dan status, tanpa token.

## 8. API, layar, dan konfigurasi

| Procedure | Isi |
|---|---|
| `storeDomain.storefronts` | Storefront publik company |
| `storeDomain.list` | Domain, status, alasan, record DNS yang harus dipasang |
| `storeDomain.add` / `.verify` / `.setPrimary` / `.remove` | §2–§6 |

Nama router `storeDomain`, bukan `storefront`: host toko meneruskan `/api/trpc/storefront.*` dari publik (kontrak `08` §3.2), sehingga prosedur admin tidak boleh memakai awalan itu (DEF-R1A-159) [K].

Layar admin SCR-005 "Storefront dan domain": daftar domain dengan status, panduan DNS dengan tombol salin, dan konfirmasi untuk domain utama serta hapus. Dapat dipakai di ponsel.

| Env | Isi | Bila kosong |
|---|---|---|
| `CUSTOM_DOMAIN_CNAME_TARGET`, `CUSTOM_DOMAIN_IPV4` | Tujuan DNS yang ditampilkan dan diperiksa | Tambah domain ditolak `INTEGRATION_NOT_CONFIGURED`; fitur lain berjalan |
| `TURNSTILE_HOSTNAMES` | Domain custom yang sudah didaftarkan di widget | Domain custom tidak dapat menjadi utama selama captcha aktif |

## 9. Keputusan pemilik

Disetujui 2026-12-31: usulan #1–#9 = DEC-R1A-159–167.

| # | Keputusan | Usulan | Alasan dan pilihan lain |
|---|---|---|---|
| 1 | Izin sertifikat sebelum ada konteks tenant | Fungsi `SECURITY DEFINER` baru milik `solva_resolver`: ADR-0050 | Pilihan lain: tabel tanpa RLS berisi domain yang diizinkan, yang harus disinkronkan |
| 2 | Turnstile di domain custom (DEF-R1A-67) | Satu widget platform; pemilik mendaftarkan hostname tiap toko (paket gratis 10 hostname per widget, jadi ±9 toko); lewat itu diputuskan lagi | Widget per toko (maks. 20 per akun, butuh penyimpanan secret per toko); Enterprise (berbayar); captcha mati di domain custom (melemahkan FR-027, tidak diusulkan) |
| 3 | `www` dan apex | Satu domain per storefront; admin memilih salah satu. Redirect pasangannya diatur di penyedia domain | Melayani keduanya butuh dua domain custom, berlawanan dengan batas 3.1.3.1 |
| 4 | Domain unik | Unik hanya sesudah terbukti (§1) | Tetap unik global sejak ditambahkan: siapa pun dapat memblokir domain orang lain |
| 5 | Siapa yang mengaktifkan `VERIFIED → ACTIVE` | Worker dengan probe TLS (§4) | Aktif pada kunjungan pertama: pengunjung pertama menanggung kegagalan sertifikat |
| 6 | Domain utama | Dipilih admin | Otomatis saat `ACTIVE`: sesi dan keranjang pembeli hilang tanpa peringatan |
| 7 | Metode DNS | TXT dan CNAME/A (§3) | TXT saja tidak memastikan domain menunjuk ke platform |
| 8 | Penerima pemberitahuan | Pemegang `storefront.domain.manage` | 3.1.3.1 menyebut Owner, 3.1.17 menyebut Admin/Finance |
| 9 | Domain tertahan oleh company atau tenant tidak aktif | Dilepas pengelola platform lewat runbook | Otomatis butuh iterator atau fungsi berhak khusus tambahan; kasusnya jarang |

## 10. Acceptance

| ID | Uji | PR |
|---|---|---|
| AT-DOM-01 | Tambah domain: bentuk yang ditolak, satu per storefront, izin, isolasi tenant dan company; dua tenant boleh menunggu domain yang sama tetapi hanya pemilik DNS yang lolos [K] | 1 |
| AT-DOM-02 | Verifikasi DNS dengan resolver pengganti: setiap alasan gagal, batas 7 hari, perpindahan status §3.1, batas "Periksa sekarang", provisioning tetap idempoten | 1 |
| AT-DOM-03 | Endpoint `ask`: 200 hanya `VERIFIED`/`ACTIVE`; `VERIFIED` tidak dilayani resolver; `/api/internal/*` 404 lewat Caddy dan permintaan ber-`X-Forwarded-For` ditolak [K] | 2 |
| AT-DOM-04 | Probe TLS dengan pengganti: aktivasi, jeda sesudah gagal, koneksi hanya ke IP platform [K] | 2 |
| AT-DOM-05 | Verifikasi ulang: hitungan per hari, resolver tidak menjawab tidak dihitung, 7 hari → `DISABLED`, domain utama kembali ke subdomain platform, email [K] | 2 |
| AT-DOM-06 | Domain utama: 301 dengan path dan query, canonical/sitemap/robots, cache dibersihkan, gerbang Turnstile, hapus, pengalihan `no-store` | 1, 3 |
| AT-DOM-07 | Layar di ponsel: panduan DNS, konfirmasi, status | 3 |

## 11. Urutan PR kode

1. Migration `0037`, layanan domain, port DNS, procedure, audit.
2. ADR-0050 (fungsi dan endpoint `ask`), job verifikasi dan aktivasi, email, Caddy development.
3. Layar SCR-005.

**Pekerjaan pemilik sebelum go-live:** record DNS dan IP platform; `on_demand_tls` dan blok `/api/internal/*` di Caddy production; sertifikat wildcard untuk subdomain platform (Let's Encrypt membatasi 50 sertifikat per domain terdaftar per 7 hari, jadi sertifikat per subdomain akan habis; wildcard butuh token API DNS); daftar hostname Turnstile; uji satu domain sungguhan di staging.
