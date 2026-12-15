# Doc-Defect R0-01

> Daftar ambiguitas yang ditemukan saat menurunkan Bagian 3, 7, 9, 10 menjadi kontrak R0.
> Aturan repo: ambiguitas **tidak ditebak** — dilaporkan sebagai issue `doc-defect` ke Senior Project Manager.
> Setiap butir menyebut: apa yang dokumen katakan, apa yang tidak, dan usulan. Usulan **bukan** keputusan.

## Ringkasan

| Status | Jumlah | ID |
|---|---|---|
| Diputuskan di kontrak (perlu dikunci ADR R0-02) | 7 | DEF-02, DEF-03, DEF-05, DEF-07, DEF-08, DEF-11, DEF-13 |
| **Diputuskan reviewer 2026-12-11** | 2 | DEF-14 (ADR-0032), DEF-15 (katalog disahkan) |
| **Diselesaikan di revisi kontrak** | 1 | DEF-18 (ADR-0033) |
| **Diputuskan Owner 2026-12-15** | 6 | DEF-16, DEF-17 (ADR-0041); DEF-01, DEF-04, DEF-09, DEF-12 (ADR-0042) |
| Butuh keputusan PM/Owner | 0 | — |
| Diselesaikan di task lain | 2 | DEF-06, DEF-10 |

---

## DEF-01 · Kriteria provisioning R0 tidak bisa dibuktikan penuh

**Dokumen:** 17.3 menetapkan kriteria R0 "Provisioning idempotent membentuk COA, periode, mapping, warehouse `IN_TRANSIT`, storefront subdomain". 3.1.1.5 mengulang daftar yang sama.

**Masalah:** tabel `accounts`, `accounting_periods`, `account_mappings`, `warehouses` baru masuk migration R1a (9.3 menandainya Company-scoped, tetapi 17.2 menempatkan modul akuntansi di R1a). Di R0 tidak ada tabel untuk menampung COA/periode/mapping/warehouse. Jadi R0-15 tidak bisa membuktikan kriteria itu.

**Dampak:** R0-15 tidak bisa dinyatakan selesai; gate R0-19 tidak bisa hijau.

**Usulan:** pecah kriteria menjadi dua baris —
- R0: provisioning idempotent membentuk tenant, company, membership, role template, storefront, domain, sequence, module_settings, config_parameters.
- R1a: provisioning membentuk COA, periode, mapping, warehouse `IN_TRANSIT` (dibuktikan di migration R1a).

**Butuh:** ~~keputusan PM. Ini blocker R0-15.~~ **DIPUTUSKAN 2026-12-15 oleh Owner: kriteria dipecah — R0 membuktikan tenant, company, membership, role template, storefront, domain, sequence, `module_settings`, `config_parameters`; COA/periode/mapping/warehouse `IN_TRANSIT` dibuktikan di R1a.** Dikunci di **ADR-0042**. R0-15 tidak lagi terblokir oleh DEF-01.

---

## DEF-02 · Bentuk session: satu tabel atau tiga?

**Dokumen:** 3.1.2.1 menyatakan "Session staf, customer, dan platform memakai cookie dan audiens berbeda." 9.3 mencantumkan satu tabel `sessions`.

**Masalah:** tidak ditetapkan apakah "audiens berbeda" berarti tiga tabel, tiga skema cookie, atau satu tabel dengan kolom `audience`.

**Dampak:** menentukan bentuk `sessions`, middleware auth, dan cara pencabutan session.

**Usulan kontrak:** satu tabel `sessions` + kolom `audience` + tiga `CHECK` yang memaksa bentuk konteks per audiens. Pemisahan cookie/audiens ditegakkan di transport (nama cookie berbeda, `aud` claim berbeda).

**Alasan:** rotasi, pencabutan, dan audit punya satu jalur kode; tiga tabel menggandakan itu tanpa menambah keamanan — keamanan datang dari `CHECK` dan dari transport, bukan dari jumlah tabel.

**Butuh:** dikunci di ADR R0-02.

---

## DEF-03 · Arti `app.company_id` NULL pada RLS

**Dokumen:** 7.6 mewajibkan "context di-set per transaksi dengan `SET LOCAL`" tetapi tidak menetapkan arti `app.company_id` bila NULL.

**Masalah:** dua tafsir yang sama-sama masuk akal:
- (a) NULL = "semua company dalam tenant" → memungkinkan dashboard agregasi 3.1.1.3.
- (b) NULL = "tidak ada company" → paling aman, tetapi mematikan agregasi tenant.

**Dampak:** menentukan policy RLS dan apakah `tenantProcedure` bisa membaca lintas company.

**Usulan kontrak:** (a), dengan kewajiban `companyProcedure` selalu men-set `app.company_id`. Risiko (a): procedure yang lupa men-set company akan membaca seluruh tenant. Mitigasi: test T-15 + guard repository.

**Butuh:** dikunci di ADR R0-02. Bila Owner memilih (b), agregasi tenant harus lewat procedure khusus dengan permission eksplisit.

---

## DEF-04 · Modul mana yang boleh tenant-level?

**Dokumen:** 9.4 menulis `module_settings(… company_id NULL …)` tanpa aturan modul mana yang boleh `company_id` NULL. 3.1.1.7 mendaftar modul dengan scope "Company" untuk semuanya.

**Masalah:** schema mengizinkan modul company-scoped aktif di level tenant, yang tidak punya arti.

**Dampak:** `module_settings` bisa berisi baris yang tidak pernah dibaca resolver, atau lebih buruk, dibaca sebagai default yang menimpa company.

**Usulan kontrak:** tambah `module_definitions.scope` + trigger `module_settings_scope_guard`. `company_id IS NULL` hanya sah untuk modul ber-scope `PLATFORM`/`TENANT`.

**Butuh:** ~~konfirmasi bahwa daftar 3.1.1.7 memang seluruhnya company-scoped (tidak ada modul tenant-level di R0–R6).~~ **DIPUTUSKAN 2026-12-15 oleh Owner: tambah `module_definitions.scope` + trigger `module_settings_scope_guard`; `company_id IS NULL` hanya sah untuk modul ber-scope `PLATFORM`/`TENANT`.** Dikunci di **ADR-0042**. Implementasi kolom + trigger ada di R0-06/R0-07.

**Status:** **SELESAI** — diimplementasikan di **PR #56** (merge commit `638b538`, 2026-12-15) atas dasar **ADR-0042** §2. Migration `packages/db/migrations/0003_module_scope_guard.sql` menegakkan `module_definitions.scope` (`PLATFORM`/`TENANT`/`COMPANY`) + trigger `module_settings_scope_guard` dan `module_definitions_scope_guard`; diuji 12/12 di `packages/db/tests/0003_module_scope_guard.test.mjs` dan dijalankan di job `db-integration`.

---

## DEF-05 · Apakah nomor dokumen harus tanpa lubang?

**Dokumen:** 9.5 menetapkan `orders (tenant_id, company_id, order_number)` unik dan `document_sequences` ada di 9.3, tetapi tidak menetapkan apakah nomor boleh berlubang.

**Masalah:** "tanpa lubang" memaksa lock lintas transaksi dan membuat satu kegagalan memblokir seluruh penomoran. "Boleh berlubang" lebih sederhana tetapi bisa ditanyakan auditor.

**Dampak:** strategi alokasi `document_sequences`.

**Usulan kontrak:** boleh berlubang. Nomor faktur pajak resmi berasal dari DJP, bukan dari tabel ini, sehingga lubang pada nomor internal tidak menimbulkan masalah perpajakan.

**Butuh:** konfirmasi Akuntan untuk dokumen yang dipakai audit internal.

---

## DEF-06 · `created_by` vs `actor_id` vs `headers.source_id`

**Dokumen:** 9.1 mewajibkan `created_by` pada tabel transaksi/ledger. 12.2 mendefinisikan `audit_logs.actor_id`. 7.7.1 memakai `source_id` di envelope.

**Masalah:** tiga nama untuk konsep serupa; lint bisa salah menuntut `created_by` pada `audit_logs`/`outbox_events`.

**Dampak:** aturan lint L-1/L-2.

**Usulan:** lint memakai allowlist per tabel; `audit_logs` memakai `actor_id`, `outbox_events` memakai `headers.source_id`.

**Diselesaikan di:** R0-07.

---

## DEF-07 · `permission(...)` builder atau modifier?

**Dokumen:** 10.2 mendaftar `permission(...)` sebagai salah satu dari enam "jenis procedure", sejajar dengan `tenantProcedure`.

**Masalah:** `permission(...)` tidak punya konteks sendiri — ia butuh konteks dari builder lain. Sebagai builder mandiri ia tidak bisa dibangun.

**Dampak:** bentuk kode middleware.

**Usulan kontrak:** modifier yang dipasang di atas builder konteks: `companyProcedure.use(permission('payment.recordReceipt','COMPANY'))`.

**Butuh:** dikunci di ADR R0-02.

---

## DEF-08 · TTL `idempotency_records`

**Dokumen:** 10.4 mewajibkan `idempotencyKey` untuk mutation yang menyentuh uang/stok/jurnal/status dokumen, tetapi tidak menetapkan berapa lama record disimpan.

**Masalah:** TTL terlalu pendek → retry sah dianggap operasi baru (risiko ganda). Terlalu panjang → tabel tumbuh.

**Dampak:** `idempotency_records.expires_at` dan job pembersihan.

**Usulan kontrak:** 24 jam default; 30 hari untuk provisioning (efeknya tidak boleh berulang selamanya).

**Butuh:** dikunci di ADR R0-02.

---

## DEF-09 · Tidak ada kode error untuk "MFA wajib belum terdaftar"

**Dokumen:** 3.1.2.5 mewajibkan MFA untuk Owner/Tenant Administrator/Finance/semua role platform. 10.3 tidak punya kode untuk kondisi "user wajib MFA tetapi belum enrolment".

**Masalah:** implementasi akan memilih sendiri antara `FORBIDDEN`, `UNAUTHORIZED`, atau `BAD_REQUEST` — dan UI akan menanganinya berbeda-beda.

**Dampak:** alur login pertama user privileged.

**Usulan:** `FORBIDDEN` dengan `details.reason = 'MFA_ENROLLMENT_REQUIRED'`, atau tambah kode baru `MFA_ENROLLMENT_REQUIRED` ke 10.3 lewat ADR.

**Butuh:** ~~keputusan PM (menambah kode error mengubah 10.3, yang merupakan sumber kebenaran).~~ **DIPUTUSKAN 2026-12-15 oleh Owner: `FORBIDDEN` + `details.reason = 'MFA_ENROLLMENT_REQUIRED'`; TIDAK ada kode error baru di 10.3.** Dikunci di **ADR-0042**. Sudah diterapkan di `packages/domain/src/auth/identity.ts:49`.

---

## DEF-10 · Login customer

**Dokumen:** 3.1.3.3 menjelaskan session customer terikat storefront, tetapi 10.5 tidak mendaftar procedure login customer.

**Masalah:** tidak jelas apakah customer login lewat `auth.login` yang sama atau procedure terpisah.

**Dampak:** kontrak R0 vs R1a.

**Usulan:** R0 hanya melayani `STAFF`/`PLATFORM`; customer login masuk R1a bersama storefront.

**Diselesaikan di:** R1a.

---

## DEF-11 · `tenant.provisioned` dan `company.provisioned` dalam satu transaksi?

**Dokumen:** 7.7.3 mencantumkan keduanya. 3.1.1.5 menyebut provisioning company sebagai bagian dari provisioning tenant.

**Masalah:** bila dua transaksi, consumer bisa melihat tenant tanpa company. Bila satu transaksi, dua event terbit bersamaan dan urutannya tidak dijamin.

**Dampak:** kontrak consumer provisioning.

**Usulan kontrak:** satu transaksi, dua event, `company.provisioned.causation_id = tenant.provisioned.event_id`. Consumer yang butuh keduanya menunggu `company.provisioned`.

**Butuh:** dikunci di ADR R0-02.

---

## DEF-12 · Retensi `outbox_events` dan `inbox_processed_events`

**Dokumen:** 9.9 mengatur retensi log aplikasi (30 hari) dan data transaksi (OD-12), tetapi tidak menyebut tabel infrastruktur event.

**Masalah:** tanpa kebijakan, kedua tabel tumbuh tanpa batas — pada 300 order/hari dengan ~5 event per order, itu ~550 ribu baris/tahun hanya dari order.

**Dampak:** job pembersihan, ukuran database.

**Usulan:** `outbox_events` berstatus `PUBLISHED` disimpan 30 hari; `inbox_processed_events` 30 hari. `DEAD_LETTER` disimpan sampai di-replay atau diputuskan manual.

**Butuh:** ~~keputusan PM.~~ **DIPUTUSKAN 2026-12-15 oleh Owner: `outbox_events` berstatus `PUBLISHED` disimpan 30 hari; `inbox_processed_events` 30 hari; `DEAD_LETTER` disimpan sampai di-replay atau diputuskan manual.** Dikunci di **ADR-0042**. Penegakan retensi belum dapat dibuktikan di R0 (test E-12).

---

## DEF-13 · Nama permission untuk replay event

**Dokumen:** 7.7.2 menyebut "replay manual memerlukan permission dan diaudit" tanpa menamainya.

**Dampak:** matriks permission.

**Usulan kontrak:** `platform.event.replay`, hanya Platform Super Admin.

**Butuh:** dikunci di ADR R0-02.

---

## DEF-14 · Apakah role kustom boleh melebihi role pembuatnya?

**Dokumen:** 3.1.2.3 menyatakan "Role kustom boleh dibuat dari permission yang tersedia." Tidak ada batas bahwa pembuat hanya bisa memberikan permission yang ia miliki.

**Masalah:** bila tidak dibatasi, Tenant Administrator (yang punya `role.manage`) bisa membuat role dengan `payment.recordReceipt` lalu memberikannya ke dirinya sendiri — eskalasi privilege penuh.

**Dampak:** keamanan inti. Ini bukan detail.

**Usulan:** pemberi role hanya bisa memberikan permission yang **ia miliki pada scope yang sama atau lebih luas**. Ditegakkan di `rbac.role.create`/`rbac.assignment.grant`.

**Butuh:** ~~keputusan PM/Owner~~ **DIPUTUSKAN 2026-12-11 oleh Backend Architect: tidak boleh.** Dikunci di ADR-0032 dengan lima batas (dua titik penegakan, perbandingan `(permission_key, scope)`, `OWNER` hanya untuk tenant sendiri, tanpa kaskade surut, role sistem tidak bisa diubah non-`OWNER`). Penegakan di R0-10; uji P-09/P-10/P-11.

---

## DEF-15 · Katalog permission belum resmi

**Dokumen:** 10.5 mendaftar procedure per peran, tetapi tidak ada katalog permission resmi. 3.1.2.3 menyebut "permission yang tersedia" tanpa mendaftarnya.

**Masalah:** R0-10 harus membangun RBAC di atas daftar yang belum ada. Tanpa katalog resmi, setiap modul akan menemukan permission-nya sendiri.

**Dampak:** seluruh R0-10 dan semua rilis berikutnya.

**Usulan:** sahkan `05-matriks-permission.md` §2 sebagai bagian blueprint (Bagian 3.1.2 atau lampiran baru), atau sebagai ADR.

**Butuh:** ~~keputusan PM~~ **DISAHKAN 2026-12-11 oleh Backend Architect sebagai baseline R0**, bersyarat setelah B2 + M2 selesai — keduanya selesai di revisi ini. Katalog §2 menjadi sumber kebenaran tunggal dan materialisasi sebagai tabel `permissions` (M2), sehingga key baru wajib lewat registry + ADR.

---

## DEF-16 · `Production Manager` di R0 padahal R5

**Dokumen:** 3.1.2.3 mendaftar 10 template role tenant termasuk "Production Manager [R5]". 17.1 menempatkan manufacturing di R5.

**Masalah:** template role dengan permission `manufacturing.*` yang modulnya `DISABLED` sampai R5.

**Dampak:** R0-10 membuat role yang tidak bisa dipakai.

**Usulan kontrak:** template dibuat di R0 dengan permission `manufacturing.*`; modul `manufacturing` `DISABLED` sehingga procedure-nya menolak `MODULE_DISABLED`. Role ada, kemampuannya mati sampai R5.

**Butuh:** ~~konfirmasi bahwa ini yang dimaksud, bukan "tunda template sampai R5"~~ **DIPUTUSKAN 2026-12-15 oleh Owner: template `Production Manager` ADA di R0, permission `manufacturing.*` ditahan modul `DISABLED` sampai R5.** Dikunci di **ADR-0041**. Sudah diterapkan di `packages/domain/src/rbac/catalog.generated.ts:1211`, `packages/domain/src/registry/modules.ts:147-151`, dan diuji `packages/domain/tests/unit/enforcement.test.mjs:69`.

---

## DEF-17 · Cakupan `audit.read` untuk Finance

**Dokumen:** 3.1.1.9 menyebut "Owner, Tenant Administrator, dan Read-only Auditor dapat membaca audit log tenant". 10.5 mendaftar `audit.list` untuk "Owner, Tenant Administrator, Auditor" — Finance tidak disebut.

**Masalah:** Finance adalah peran yang paling butuh audit (jejak approval pembayaran), tetapi tidak diberi akses.

**Dampak:** matriks permission.

**Usulan kontrak:** Finance mendapat `audit.read` pada scope `COMPANY` (bukan `TENANT`), sehingga bisa melihat jejak approval di company-nya tanpa melihat aktivitas tenant lain.

**Butuh:** ~~konfirmasi PM. Bila ditolak, Finance tidak bisa menelusuri approval-nya sendiri — itu masalah operasional nyata.~~ **DIPUTUSKAN 2026-12-15 oleh Owner: Finance mendapat `audit.read` pada scope `COMPANY`; Auditor tetap `TENANT`.** Dikunci di **ADR-0041**. Sudah diterapkan di `packages/domain/src/rbac/catalog.generated.ts:1047` dan diuji `packages/domain/tests/unit/enforcement.test.mjs:61`.

---

## Cara mengajukan

Setiap DEF di atas menjadi satu issue `doc-defect` dengan label `r0`, `contract`, dan `blocker` bila menyentuh R0-15/R0-17. Isi issue: ID DEF, kutipan dokumen, masalah, usulan, dampak bila tidak diputuskan.

**Blocker R0-15:** ~~DEF-01, DEF-04, DEF-05~~ — **DEF-01 dan DEF-04 sudah diputuskan (ADR-0042, 2026-12-15); DEF-05 terkunci di ADR-0035. R0-15 tidak lagi terblokir oleh DEF.**
**Blocker R0-17:** ~~DEF-01~~ — **diputuskan (ADR-0042, 2026-12-15); R0-17 tidak lagi terblokir oleh DEF.**
**Blocker R0-10:** ~~DEF-16, DEF-17~~ — **keduanya sudah diputuskan (ADR-0041, 2026-12-15); R0-10 tidak lagi terblokir oleh DEF.**

---

## DEF-18 · 10.3 tidak punya kode catch-all maupun kode rate limit

**Dokumen:** 10.3 menetapkan daftar kode error sebagai sumber kebenaran. Daftar itu tidak memuat kode untuk exception tak tertangani, dan tidak memuat kode untuk rate limit — padahal arsitektur menyatakan rate limit pada `auth.login`, `auth.mfa.verify`, `auth.mfa.useRecoveryCode`.

**Masalah:** tanpa catch-all, exception tak terduga dipetakan ke kode yang salah makna (mis. `VALIDATION_FAILED`), dan klien menanganinya dengan cara yang salah. Tanpa kode rate limit, klien tidak tahu harus menunggu dan mencoba lagi segera — memperparah limit.

**Dampak:** setiap procedure R0; khususnya R0-09 (auth).

**Usulan:** tambahkan `INTERNAL_ERROR` (500) dan `RATE_LIMITED` (429) ke 10.3.

**Status:** **diselesaikan di revisi kontrak** — ditambahkan ke `03-kontrak-trpc.md` §5 dan dikunci di ADR-0033. Karena 10.3 adalah sumber kebenaran, ADR-0033 perlu disetujui agar blueprint ikut diperbarui.
