# ADR-0042: Keputusan DEF-01 (kriteria provisioning R0), DEF-04 (scope modul), DEF-09 (kode error MFA) dan DEF-12 (retensi tabel event)

> Bagian dari [Blueprint Solva v.1](../blueprint.md) · Versi v.1 · Sumber kebenaran untuk: keputusan ADR-0042

## Status

**Diterima (2026-12-15).** Ditetapkan oleh Owner (bandarkaos.jakarta) melalui instruksi langsung pada 2026-12-15, menutup empat butir terakhir yang masih berstatus "Butuh keputusan PM/Owner" di `07-doc-defects.md`.

> Catatan tanggal: 2026-12-15 adalah tanggal keputusan dicatat, selaras dengan ADR-0041 dan laporan status R0 v5. Bila Owner menghendaki tanggal lain sebagai tanggal keputusan resmi, ADR ini diamandemen — bukan diedit diam-diam.

**Berlaku setelah PR yang memuat ADR ini disetujui dan di-merge ke `main`.** Sebelum itu, ADR ini berstatus usulan yang sudah disetujui Owner tetapi belum menjadi bagian dari register normatif.

## Konteks

`docs/contracts/r0/07-doc-defects.md` mencatat 17 temuan. Setelah ADR-0041 menutup DEF-16 dan DEF-17, tersisa **empat** butir yang dirutekan ke PM/Owner: DEF-01, DEF-04, DEF-09, DEF-12. Keempatnya berbeda sifat:

| DEF | Sifat masalah | Yang terblokir |
|---|---|---|
| DEF-01 | Cakupan kriteria [K] R0 tidak cocok dengan tabel yang ada di R0 | R0-15, gate R0-19 |
| DEF-04 | Schema mengizinkan keadaan yang tidak punya arti (`company_id IS NULL` untuk modul company-scoped) | R0-06/R0-07 |
| DEF-09 | Kontrak 10.3 tidak punya kode untuk satu kondisi login yang nyata | R0-09, R0-12 |
| DEF-12 | Tidak ada kebijakan retensi untuk dua tabel infrastruktur event | R0-14, ADR-0038 |

Keempatnya punya satu kesamaan: **kode atau kontrak sudah berjalan dengan salah satu tafsir, tetapi tafsir itu tidak pernah disahkan.** Itulah yang membuatnya berbahaya — bukan karena belum dikerjakan, tetapi karena belum ada dasar yang bisa dirujuk saat ada yang bertanya enam bulan kemudian.

## Keputusan

### 1. DEF-01 — Kriteria provisioning R0 dipecah; COA/periode/mapping/warehouse dibuktikan di R1a

**Keputusan:** kriteria provisioning 17.3 dipecah menjadi dua baris:

- **R0** membuktikan provisioning idempotent membentuk: **tenant, company, membership, role template, storefront, domain, sequence, `module_settings`, `config_parameters`**.
- **R1a** membuktikan provisioning membentuk: **COA, periode, mapping, warehouse `IN_TRANSIT`** (dibuktikan di migration R1a).

**Dasar:**
- 17.3 dan 3.1.1.5 menuntut provisioning R0 membentuk COA, periode, mapping, dan warehouse `IN_TRANSIT`.
- Tabel `accounts`, `accounting_periods`, `account_mappings`, `warehouses` baru masuk migration R1a — 17.2 menempatkan modul akuntansi di R1a, dan 9.3 menandainya Company-scoped.
- Di R0 tidak ada tabel untuk menampung artefak itu. Kriteria yang tidak punya tabel tidak bisa dibuktikan, dan gate yang tidak bisa dibuktikan tidak boleh dinyatakan hijau.
- Alternatif "bangun keempat tabel di R0" menambah ~4 tabel + RLS + trigger ke R0 yang belum punya satu pun pemakai — dan setiap tabel baru menambah permukaan isolasi yang harus diuji R0-17, yang suite-nya sendiri belum ada.

**Konsekuensi yang diterima:**
- R0-15 dapat dinyatakan selesai tanpa memindahkan pekerjaan R1a ke R0.
- R1a mewarisi satu kriteria provisioning yang eksplisit dan terukur, bukan asumsi.
- Gate R0-19 menilai provisioning pada artefak yang benar-benar ada di R0. Ia **tidak** boleh menilai COA/periode/mapping/warehouse — menilainya berarti menilai tabel yang tidak ada.
- Tidak ada kode yang berubah. Ini keputusan cakupan, bukan implementasi.

### 2. DEF-04 — `module_definitions.scope` + trigger `module_settings_scope_guard`

**Keputusan:** tambah kolom `module_definitions.scope` dan trigger `module_settings_scope_guard`. `module_settings.company_id IS NULL` **hanya sah** untuk modul ber-scope `PLATFORM` atau `TENANT`. Modul ber-scope `COMPANY` wajib punya `company_id` terisi.

**Dasar:**
- 9.4 menulis `module_settings(… company_id NULL …)` tanpa aturan modul mana yang boleh `company_id` NULL; 3.1.1.7 mendaftar modul dengan scope "Company" untuk semuanya.
- Tanpa aturan, schema mengizinkan modul company-scoped aktif di level tenant — keadaan yang tidak punya arti. Resolver akan membacanya sebagai default yang menimpa company, atau mengabaikannya sama sekali; keduanya bug yang sulit dilacak karena tidak ada yang error.
- Repo ini sudah punya preseden menegakkan aturan di database, bukan di disiplin kode: FR-020 ditegakkan `role_permissions_platform_guard`, bukan konvensi.
- Alternatif "semua modul company-scoped, `company_id` NOT NULL" lebih murah hari ini tetapi menutup kemungkinan modul tenant-level di rilis mendatang, dan memaksa migrasi ulang saat modul pertama muncul.

**Konsekuensi yang diterima:**
- Satu kolom + satu trigger masuk migration R0 (R0-06/R0-07). Pekerjaan kecil, dan menutup celah sebelum ada data.
- Pintu untuk modul tenant-level tetap terbuka tanpa migrasi ulang: cukup tandai `scope = 'TENANT'` pada definisinya.
- Trigger menolak baris yang melanggar, bukan memberi peringatan. Baris yang sudah terlanjur ada (bila ada) harus dibersihkan sebelum trigger dipasang.
- **Ketergantungan yang harus dikonfirmasi:** keputusan ini mengandaikan daftar 3.1.1.7 seluruhnya company-scoped untuk R0–R6. Bila ternyata ada modul tenant-level di daftar itu, ia diberi `scope = 'TENANT'` — keputusan ini tidak menghalanginya, hanya mewajibkan scope dinyatakan eksplisit.

### 3. DEF-09 — `FORBIDDEN` + `details.reason = 'MFA_ENROLLMENT_REQUIRED'`, tanpa kode baru di 10.3

**Keputusan:** kondisi "user wajib MFA tetapi belum enrolment" dikembalikan sebagai **`FORBIDDEN`** dengan **`details.reason = 'MFA_ENROLLMENT_REQUIRED'`**. **Tidak ada kode error baru** ditambahkan ke 10.3.

**Dasar:**
- 3.1.2.5 mewajibkan MFA untuk Owner/Tenant Administrator/Finance/semua role platform; 10.3 tidak punya kode untuk kondisi ini.
- Tanpa keputusan, tiap implementasi memilih sendiri antara `FORBIDDEN`, `UNAUTHORIZED`, atau `BAD_REQUEST` — dan UI menanganinya berbeda-beda.
- Kode sudah berjalan dengan bentuk ini: `packages/domain/src/auth/identity.ts:49` memuat `TODO-DEF-09` dengan komentar eksplisit bahwa yang dipakai adalah kode terdekat yang sudah ada, `FORBIDDEN` + `details.reason = 'MFA_ENROLLMENT_REQUIRED'`, dan konstanta `MFA_ENROLLMENT_REQUIRED_REASON` sudah diekspor.
- 10.3 adalah sumber kebenaran daftar kode error. Menambah entri berarti mengubah kontrak untuk satu kondisi yang bisa dinyatakan penuh di `details` — biaya permanen untuk keuntungan yang tidak sepadan.
- `FORBIDDEN` secara semantik benar: user terautentikasi (bukan `UNAUTHORIZED`), tetapi tidak diizinkan melanjutkan sampai enrolment selesai. `BAD_REQUEST` salah karena request-nya sendiri valid.

**Konsekuensi yang diterima:**
- **Nol perubahan kode, nol perubahan 10.3.** Yang berubah hanya status DEF-09 dari "terbuka" menjadi "diputuskan".
- Klien bercabang pada `error.code === 'FORBIDDEN' && error.details.reason === 'MFA_ENROLLMENT_REQUIRED'`, bukan pada `error.code` saja. Ini lebih verbose, tetapi tidak menambah entri permanen ke kontrak.
- Pola ini menjadi preseden untuk kondisi serupa (mis. `MFA_RESET_REQUIRED`): kode terdekat + `details.reason`, bukan kode baru.
- R0-12 dapat menyelesaikan layar enrolment MFA tanpa menunggu perubahan kontrak.

### 4. DEF-12 — Retensi 30 hari untuk outbox PUBLISHED dan inbox; DEAD_LETTER sampai di-replay

**Keputusan:**
- `outbox_events` berstatus **`PUBLISHED`** disimpan **30 hari**, lalu dipurge.
- `inbox_processed_events` disimpan **30 hari**, lalu dipurge.
- `outbox_events` berstatus **`DEAD_LETTER`** disimpan **sampai di-replay atau diputuskan manual** — tidak dipurge otomatis.

**Dasar:**
- 9.9 mengatur retensi log aplikasi (30 hari) dan data transaksi (OD-12), tetapi tidak menyebut dua tabel infrastruktur event.
- Tanpa kebijakan, keduanya tumbuh tanpa batas: pada 300 order/hari dengan ~5 event per order, itu ~550 ribu baris/tahun hanya dari order.
- 30 hari menyamakan kebijakan dengan retensi log aplikasi yang sudah ada di 9.9, sehingga hanya ada **satu** angka retensi yang perlu diingat dan diaudit.
- Jendela replay 30 hari cukup: replay manual adalah operasi pemulihan insiden, bukan operasi rutin. Insiden yang butuh replay lebih dari 30 hari sudah melewati jendela pemulihan yang wajar.
- `DEAD_LETTER` sengaja dikecualikan: ia adalah bukti kegagalan yang belum diselesaikan. Mem purge-nya otomatis berarti menghapus satu-satunya jejak bahwa ada event yang tidak pernah terkirim.
- ADR-0038:25 mencatat `DEAD_LETTER` "tetap disimpan sampai diputuskan manual (lihat DEF-12, masih terbuka)" — keputusan ini menutup ketergantungan itu.

**Konsekuensi yang diterima:**
- Satu job pembersihan + satu parameter retensi. Dapat dikerjakan di R0-14 (outbox/idempotency) atau ditunda ke R1a dengan catatan eksplisit.
- **Batas jujur:** test E-12 sudah mencatat bahwa retensi **tidak dapat ditegakkan di R0**. Keputusan ini menetapkan **kebijakan**, bukan membuktikan **penegakannya**. Gate R0 tidak boleh menyatakan retensi terverifikasi atas dasar ADR ini.
- Purge `PUBLISHED` hanya boleh menyentuh baris yang sudah terkirim. Baris `PENDING` yang lebih tua dari 30 hari adalah tanda consumer mati — ia harus memicu alarm, bukan dihapus.

## Alternatif yang ditolak

### DEF-01
- **Bangun keempat tabel di R0.** Ditolak: menambah ~4 tabel + RLS + trigger ke R0 tanpa pemakai, dan memperluas permukaan isolasi yang harus diuji R0-17.
- **Biarkan kriteria apa adanya dan tandai R0-15 "sebagian".** Ditolak: gate R0-19 tetap tidak bisa hijau, dan "sebagian" bukan status yang bisa ditutup — ia hanya menunda masalah ke review berikutnya.

### DEF-04
- **Semua modul company-scoped, `company_id` NOT NULL.** Ditolak: menutup modul tenant-level di rilis mendatang dan memaksa migrasi ulang saat modul pertama muncul.
- **Biarkan nullable tanpa guard.** Ditolak: bergantung pada disiplin kode — pola yang sudah terbukti gagal di repo ini (FR-020 butuh trigger, bukan konvensi).

### DEF-09
- **Tambah kode `MFA_ENROLLMENT_REQUIRED` ke 10.3 lewat ADR.** Ditolak: menambah entri permanen ke kontrak untuk kondisi yang bisa dinyatakan penuh di `details.reason`.
- **Pakai `UNAUTHORIZED`.** Ditolak: user sudah terautentikasi; `UNAUTHORIZED` akan memicu klien melakukan logout, padahal yang dibutuhkan adalah enrolment.
- **Pakai `BAD_REQUEST`.** Ditolak: request-nya valid; yang kurang adalah prasyarat keamanan, bukan bentuk request.

### DEF-12
- **90 hari untuk outbox, 30 hari untuk inbox.** Ditolak: menambah satu angka retensi lagi tanpa alasan terdokumentasi; replay >30 hari bukan skenario pemulihan yang wajar.
- **Tanpa purge — andalkan partisi/arsip di luar R0.** Ditolak: memindahkan masalah ke R1a tanpa menyelesaikannya, dan tabel tetap tumbuh di R0.

## Dampak ke kode dan kontrak

| Berkas | Dampak | Status |
|---|---|---|
| `packages/domain/src/auth/identity.ts:49` | Sudah memakai `FORBIDDEN` + `details.reason = 'MFA_ENROLLMENT_REQUIRED'`; `TODO-DEF-09` dapat ditutup dengan rujukan ADR ini. | **sesuai** — komentar TODO perlu diperbarui agar merujuk ADR-0042 |
| `packages/db/migrations/` (R0-06/R0-07) | DEF-04 menambah kolom `module_definitions.scope` + trigger `module_settings_scope_guard`. **Belum ada di migration `0001`.** | **perlu implementasi** |
| `packages/db/schema` (Drizzle) | Sama: kolom `scope` pada `module_definitions`. | **perlu implementasi** |
| `docs/contracts/r0/07-doc-defects.md` | DEF-01/04/09/12 dipindahkan ke kategori "Diputuskan Owner 2026-12-15"; ringkasan 4 → 0 butir yang menunggu keputusan. | **diperbarui di PR ini** |
| `docs/contracts/r0/11-kontrak-tidak-boleh-dilanggar.md` | Butir 80 dan 81: DEF-01/04/09/12 keluar dari daftar "masih terbuka" dan dinyatakan wajib dipatuhi. | **diperbarui di PR ini** |
| `docs/contracts/r0/06-checklist-dor.md` §11.2 | DEF-01/04/09/12 masih terdaftar sebagai butuh keputusan. | **perlu penandaan** — lihat "Yang masih terbuka" |
| `docs/contracts/r0/05-matriks-permission.md` §8 | DEF-01/04/09/12 tidak tercantum di tabel ambiguitas berkas itu (hanya DEF-14…DEF-17). | **tidak berubah** |
| `docs/contracts/r0/10.3` (daftar kode error) | **Tidak berubah** — DEF-09 sengaja tidak menambah kode. | **tidak berubah** |
| `docs/contracts/r0/09.9` (retensi) | Kebijakan retensi tabel event kini ditetapkan ADR ini; teks 9.9 sendiri tidak diubah. | **tidak berubah** |

**Tidak ada perubahan isi kontrak normatif.** DEF-01 adalah keputusan cakupan, DEF-09 memilih bentuk yang sudah berjalan, DEF-12 menetapkan kebijakan yang belum ada teksnya. Hanya DEF-04 yang menuntut perubahan schema — dan itu perubahan yang **menambah** penegakan, bukan melonggarkan.

**Tidak ada `continue-on-error`, tidak ada test dihapus atau di-skip, tidak ada perubahan `docs/contracts/r0/` di luar status DEF yang diputuskan.**

## Yang masih terbuka setelah ADR ini

1. **`06-checklist-dor.md` §11.2** masih mendaftar DEF-01/04/09/12 di tabel "Butuh keputusan PM/Owner". Berkas itu tidak diubah di PR ini karena berada di luar cakupan perubahan status DEF di `07` dan `11`; penandaan di sana adalah pekerjaan tersisa yang eksplisit.
2. **Implementasi DEF-04** (kolom `scope` + trigger) belum ada di migration. Keputusan ini menetapkan bentuknya; R0-06/R0-07 yang membangunnya.
3. **Penegakan retensi DEF-12** tidak dapat dibuktikan di R0 (test E-12 mencatatnya). Kebijakan ditetapkan; penegakan menyusul.
4. **Komentar `TODO-DEF-09`** di `identity.ts:49` masih berbunyi TODO. Perlu diperbarui agar merujuk ADR-0042 — perubahan komentar, bukan perilaku.

## Rujukan

`docs/contracts/r0/07-doc-defects.md` (DEF-01, DEF-04, DEF-09, DEF-12) · `docs/contracts/r0/11-kontrak-tidak-boleh-dilanggar.md` butir 80-81 · `docs/contracts/r0/06-checklist-dor.md` §11.2 · `docs/contracts/r0/05-matriks-permission.md` §8 · `packages/domain/src/auth/identity.ts` · `packages/domain/src/registry/modules.ts` · ADR-0038 (permission replay event) · ADR-0041 (DEF-16, DEF-17) · Blueprint 3.1.1.5, 3.1.1.7, 3.1.2.5, 9.4, 9.9, 10.3, 17.2, 17.3
