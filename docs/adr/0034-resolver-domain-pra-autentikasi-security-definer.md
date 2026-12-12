# ADR-0034: Resolver domain pra-autentikasi memakai `SECURITY DEFINER`

> Bagian dari [Blueprint Solva v.1](../blueprint.md) · Versi v.1 · Sumber kebenaran untuk: keputusan ADR-0034

## Status

**Diterima (2026-12-12).** Disetujui Owner (area isolasi tenant) sebagai penutup Issue #35.

Amandemen 2026-12-12 menetapkan dua hal. Pertama, pola `NOLOGIN BYPASSRLS` sebagai **owner fungsi** `SECURITY DEFINER` **sesuai** maksud ADR ini — lihat §"Dua makna `BYPASSRLS`". Kedua, `tenants` dan `users` tetap **non-RLS** dengan `app_rw` hanya boleh `SELECT` di atasnya — lihat §"Amandemen 2026-12-12 — `tenants` dan `users`". Migration `0001_tenancy_core.sql` (R0-06, PR #31) sudah mengimplementasikan kedua pola ini; ADR ini disahkan agar implementasi tersebut sah secara tata kelola, bukan sekadar temuan saat coding.

## Konteks

`storefront_domains` memetakan host → `(tenant_id, company_id, storefront_id)`. Resolver ini berjalan **sebelum** autentikasi: ia justru yang menentukan tenant mana yang dimaksud oleh request.

Tetapi `storefront_domains` punya `tenant_id`, jadi RLS aktif di atasnya (ADR-0029). Dengan RLS fail-closed, resolver yang berjalan tanpa `app.tenant_id` akan melihat **0 baris** — termasuk baris yang seharusnya ia temukan. Jalan buntu: resolver butuh data yang hanya bisa dibaca setelah resolver berjalan.

Ini B3 di review Backend Architect 2026-12-11.

## Keputusan

**Fungsi `SECURITY DEFINER` khusus**, `resolve_storefront_by_host(p_host text)`, yang membuka **tepat satu query** dan menutup sisanya.

```sql
CREATE OR REPLACE FUNCTION resolve_storefront_by_host(p_host text)
RETURNS TABLE (tenant_id uuid, company_id uuid, storefront_id uuid, status text)
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT d.tenant_id, d.company_id, d.storefront_id, d.status
    FROM storefront_domains d
    JOIN storefronts s ON s.tenant_id = d.tenant_id AND s.company_id = d.company_id AND s.id = d.storefront_id
    JOIN companies c   ON c.tenant_id = d.tenant_id AND c.id = d.company_id
    JOIN tenants t     ON t.id = d.tenant_id
   WHERE d.domain = lower(p_host)
     AND d.status = 'ACTIVE' AND s.status = 'ACTIVE' AND c.status = 'ACTIVE' AND t.status = 'ACTIVE';
$$;

REVOKE ALL ON FUNCTION resolve_storefront_by_host(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION resolve_storefront_by_host(text) TO app_rw;
```

### Lima batas yang membuat ini aman

1. **Hanya empat kolom** — tidak pernah `SELECT *`. Tidak ada `settings`, tidak ada `verification_token`.
2. **Hanya baris `ACTIVE`** di keempat tabel. Domain yang belum terverifikasi, storefront nonaktif, company nonaktif, atau tenant ditangguhkan tidak pernah ter-resolve.
3. **`SET search_path = pg_catalog, public`** — wajib untuk `SECURITY DEFINER`. Tanpa ini, pemanggil bisa menaruh fungsi/skema bernama sama lebih dulu di `search_path` dan mengeksekusi kode mereka dengan hak pemilik fungsi.
4. **`EXECUTE` hanya untuk `app_rw`; `PUBLIC` dicabut.** Default PostgreSQL memberi `EXECUTE` ke `PUBLIC` — itu harus dicabut eksplisit.
5. **Tidak menerima parameter selain `host`.** Tidak ada `tenant_id` yang bisa dipakai untuk membaca tenant lain; satu-satunya masukan adalah host yang dicari.

### Dua makna `BYPASSRLS` — yang ditolak vs yang diterima

ADR ini menolak **role koneksi** ber-`BYPASSRLS`. Ia **menerima** **role owner fungsi** `NOLOGIN BYPASSRLS`. Keduanya memakai atribut PostgreSQL yang sama, tetapi merupakan dua benda yang berbeda secara operasional.

| | **Role koneksi `BYPASSRLS` — DITOLAK** | **Role owner fungsi `NOLOGIN BYPASSRLS` — DITERIMA** |
|---|---|---|
| Siapa yang memakainya | aplikasi, lewat connection string | tidak ada; tidak bisa login |
| `rolcanlogin` | `true` | **`false`** |
| Punya password | ya | tidak |
| Punya connection string | ya | tidak |
| Bisa dipakai `SET ROLE` | ya, oleh siapa pun yang di-`GRANT` | **tidak boleh** (lihat syarat mengikat) |
| Cakupan `BYPASSRLS` | **seluruh tabel** yang disentuh koneksi itu, sepanjang hidup koneksi | hanya query di dalam satu fungsi, dengan `search_path` dipaku |
| Yang harus diaudit | jalur koneksi kedua: rotasi password, pemakaian, kebocoran | satu baris di `pg_roles` + satu baris di `pg_proc.proowner` |
| Alasan penolakan/penerimaan | menambah jalur koneksi yang bisa lupa diaudit; manfaatnya tidak lebih dari `SECURITY DEFINER` | bukan jalur koneksi, melainkan **properti kepemilikan satu fungsi** |

**Mengapa ini keharusan teknis, bukan pilihan gaya.** `SECURITY DEFINER` **tidak** melewati RLS: fungsi dieksekusi dengan hak pemiliknya, tetapi policy RLS tetap dievaluasi terhadap pemilik itu. `storefront_domains` ber-RLS `ENABLE` + `FORCE` (ADR-0029), sehingga owner fungsi **wajib** role yang melewati RLS. Alternatifnya hanya dua, dan keduanya lebih luas:

1. **superuser** sebagai owner fungsi — melewati RLS di **semua** tabel, jauh melebihi kebutuhan satu query empat kolom;
2. **mengecualikan `storefront_domains` dari RLS** — membuka seluruh registry domain ke setiap koneksi aplikasi.

`NOLOGIN BYPASSRLS` adalah pilihan paling sempit di antara ketiganya: `BYPASSRLS`-nya tidak pernah menjadi hak sebuah koneksi, hanya hak sebuah fungsi yang keberadaannya sudah dibatasi oleh ADR ini.

### Syarat mengikat atas role `solva_resolver`

Penerimaan pola ini bergantung pada tiga syarat berikut. Melanggarnya berarti keputusan ini tidak lagi berlaku dan wajib ADR baru.

1. **`solva_resolver` memiliki tepat satu fungsi** — `resolve_storefront_by_host(text)`. Tidak ada fungsi lain yang boleh di-`OWNER TO solva_resolver`.
2. **Setiap `SECURITY DEFINER` tambahan wajib lewat ADR baru.** Menambah fungsi `SECURITY DEFINER` kedua bukan perubahan implementasi, melainkan perubahan keputusan: ia menambah satu badan kode yang berjalan dengan hak melewati RLS.
3. **Tidak boleh ada `GRANT solva_resolver TO <role apa pun>`.** `GRANT` role membuat penerimanya bisa `SET ROLE solva_resolver`, dan itu mengubah role owner fungsi menjadi **jalur koneksi** — persis yang ditolak tabel di atas. Satu `GRANT` saja membatalkan seluruh alasan penerimaan pola ini.

### Amandemen 2026-12-12 — `tenants` dan `users` tetap non-RLS, hak tulis `app_rw` dicabut (N1/N2)

Dua tabel tidak masuk pola RLS ADR-0029 dan tetap non-RLS: **`tenants`** (akar hierarki tenant) dan **`users`** (identitas global, satu baris per `email_normalized` lintas tenant). Keputusannya **bukan** memasang RLS, melainkan **mencabut hak tulis** `app_rw` di keduanya.

**Mengapa RLS tidak dipasang.** Policy ADR-0029 berbentuk `tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid`. Kedua tabel **tidak punya `tenant_id`**, sehingga tidak ada predikat yang bisa ditulis. Memaksakannya berarti memilih di antara dua kegagalan:

- `ENABLE` + `FORCE` + policy yang selalu `false` → **0 baris untuk semua orang**, termasuk login dan provisioning. Itu bukan kontrol, itu gangguan layanan.
- `ENABLE` tanpa `FORCE` → hanya owner tabel yang lolos; `app_rw` bukan owner, jadi tetap 0 baris.

Selain itu, `tenants` adalah **akar** hierarki: baris tenant tidak bisa di-scope oleh `tenant_id` miliknya sendiri sebelum tenant itu ditemukan (sirkular), dan itulah tepatnya pekerjaan resolver di ADR ini. `users` bersifat **global by design**: RLS di atasnya akan memblokir autentikasi pra-konteks di setiap jalur login, lalu memaksa jalur `BYPASSRLS` untuk semua autentikasi — mengulang masalah yang ADR ini selesaikan, tetapi untuk seluruh permukaan auth, bukan satu query.

**Mengapa mencabut hak tulis adalah kontrol yang tepat.** Risiko nyata pada kedua tabel bukan pembacaan lintas tenant (itu konsekuensi identitas platform yang sudah diterima dan tercatat di `packages/db/README.md`), melainkan **penulisan**: `tenants` menentukan provisioning/penangguhan tenant, `users` menentukan pembuatan identitas. Keduanya operasi platform-admin. Koneksi yang melayani trafik pengguna akhir tidak punya kebutuhan sah untuk `INSERT`/`UPDATE`/`DELETE` di sana — dan migration 0001 saat ini memberikannya lewat loop generik "semua tabel non-platform". Grant itu harus dicabut.

**Grant akhir.**

| Role | `tenants` | `users` | Catatan |
|---|---|---|---|
| `app_rw` | **`SELECT` saja** | **`SELECT` saja** | `INSERT`, `UPDATE`, `DELETE` dicabut eksplisit setelah loop grant generik |
| role migrasi (pemilik tabel) | penuh | penuh | provisioning & seed; tidak dipakai aplikasi |
| `solva_resolver` | `SELECT` | — | hanya untuk `JOIN tenants` di resolver |
| `app_auth` (R1) | — | — | verifikasi kredensial; tidak menyentuh `tenants` |

Jalur tulis yang sah:

- **provisioning/penangguhan tenant** → fungsi `SECURITY DEFINER` milik role provisioning, atau migration berikutnya; bukan `app_rw`;
- **pembuatan identitas user** → `app_auth` (R1) atau fungsi `SECURITY DEFINER`; bukan `app_rw` langsung.

Biayanya nyata dan diterima: dua operasi platform butuh jalur privileged tersendiri, jadi ada satu jalur lagi yang harus diaudit. Tetapi jalur itu **bukan jalur koneksi** — pola dan alasannya sama dengan `solva_resolver` di atas. Alternatifnya — membiarkan `app_rw` menulis `tenants`/`users` — berarti satu bug otorisasi di lapisan aplikasi bisa membuat tenant baru atau mengubah identitas tanpa melewati pemeriksaan platform sama sekali.

### Assertion lint yang menegakkan syarat di atas

Didefinisikan di sini, **ditegakkan di `0001_grants.sql` (R0-06) dan diulang di `schema-lint.mjs` (R0-07)**, dijalankan terhadap katalog PostgreSQL setelah migration 0001 diterapkan.

| ID | Gagal bila | Query inti | Menegakkan |
|---|---|---|---|
| **S1** | ada baris `pg_auth_members` dengan `roleid = 'solva_resolver'::regrole` | `SELECT 1 FROM pg_auth_members WHERE roleid = 'solva_resolver'::regrole` | syarat 3 — tidak ada role lain yang boleh `SET ROLE` menjadi resolver |
| **S2** | `solva_resolver` tidak `rolcanlogin = false` **atau** tidak `rolbypassrls = true`; **atau** `app_rw` `rolbypassrls = true` | `SELECT rolname, rolcanlogin, rolbypassrls FROM pg_roles WHERE rolname IN ('solva_resolver','app_rw')` | tabel "ditolak vs diterima" — resolver bukan jalur koneksi, `app_rw` tidak boleh melewati RLS |
| **S3** | `app_rw` memegang `INSERT`/`UPDATE`/`DELETE` pada `tenants` atau `users` | `has_table_privilege('app_rw', c.oid, 'INSERT')` dst. untuk `c.relname IN ('tenants','users')` | amandemen N1/N2 — hak tulis dicabut |

Catatan implementasi untuk R0-07:

- S1 memakai `pg_auth_members`, bukan `pg_roles`, karena `GRANT role TO role` tidak mengubah atribut apa pun di `pg_roles` — satu-satunya jejaknya adalah baris keanggotaan. `roleid` adalah role yang **diberikan**; `member` adalah yang menerima. Yang dilarang adalah `roleid = solva_resolver`.
- S2 harus gagal juga bila salah satu role **tidak ada** — role yang hilang bukan role yang patuh. Jangan menulis `WHERE rolname IN (...)` lalu menghitung baris tanpa membandingkan jumlahnya dengan 2.
- S3 adalah assertion baru dari amandemen 2026-12-12; ia menggantikan asumsi implisit bahwa "tabel non-platform boleh ditulis `app_rw`".
- Ketiganya adalah aturan **gagal-tertutup**: exit 1, bukan peringatan.

### RLS tetap aktif pada tabelnya

Pengecualiannya adalah **fungsi ini**, bukan tabelnya. Semua jalur lain — console admin, verifikasi domain harian, job pembersihan — tetap tunduk pada RLS `storefront_domains`.

## Alternatif yang ditolak

| Alternatif | Alasan ditolak |
|---|---|
| **Kecualikan `storefront_domains` dari RLS** | Membuka seluruh registry domain (termasuk `verification_token`, status verifikasi, seluruh tenant) ke setiap koneksi aplikasi. Satu query yang lupa `WHERE` = kebocoran lintas tenant. |
| **Role database terpisah dengan `BYPASSRLS` sebagai role koneksi** | Menambah satu jalur koneksi kedua yang harus di-audit, di-rotasi, dan dipastikan tidak pernah dipakai jalur lain. Biaya operasionalnya nyata; manfaatnya tidak lebih dari `SECURITY DEFINER`. Lihat §"Dua makna `BYPASSRLS`". |
| **Resolver di lapisan aplikasi dengan koneksi superuser** | Superuser melewati RLS sepenuhnya — jauh lebih luas dari yang dibutuhkan. |
| **Menyimpan peta host→tenant di cache (Redis) saja** | Cache hilang saat restart; resolver harus tetap punya jalur database. Cache boleh ditambahkan di atas fungsi ini, bukan menggantikannya. |
| **Pasang RLS pada `tenants` dan `users`** | Keduanya tanpa `tenant_id`; policy ADR-0029 tidak punya predikat. Hasilnya 0 baris untuk login dan provisioning. Lihat §"Amandemen 2026-12-12". |

## Konsekuensi

- Satu fungsi `SECURITY DEFINER` harus ada di migration `0001` dan diverifikasi schema lint (R0-07): `prosecdef = true`, `proconfig` memuat `search_path`, dan `EXECUTE` tidak diberikan ke `PUBLIC`.
- Uji: S-06 (host tenant lain → 0 baris), S-07 (host `ACTIVE` → 1 baris, empat kolom).
- Fungsi ini adalah satu-satunya `SECURITY DEFINER` di R0. Setiap penambahan berikutnya wajib lewat ADR.
- `app_rw` hanya `SELECT` pada `tenants` dan `users`. Provisioning tenant dan pembuatan identitas wajib lewat jalur privileged tersendiri (`role migrasi`, `app_auth` di R1, atau fungsi `SECURITY DEFINER` baru dengan ADR).
- Schema lint menegakkan S1, S2, dan S3; pelanggaran menggagalkan CI, bukan sekadar review.

## Rujukan

7.6 (isolasi); ADR-0029 (RLS + `nullif`); 3.1.2.2 (resolusi konteks);
`docs/contracts/r0/01-erd-fisik-r0.md` §7.3; `09-sql-mentah-migration-0001.md` §5;
Issue #35 (pola `NOLOGIN BYPASSRLS` sebagai owner fungsi); PR #31 (R0-06 migration 0001).
