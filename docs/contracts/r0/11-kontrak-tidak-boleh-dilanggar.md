# Kontrak yang Tidak Boleh Dilanggar — checklist Code Reviewer (N17)

> Bagian dari [Blueprint Solva v.1](../../blueprint.md) · Kontrak R0-01 · Pemilik: Principal Architect
> Ditetapkan **2026-12-13** pada N01. **20 butir, tidak lebih.** Setiap butir menyebut ADR dan cara memverifikasinya.
> Cara pakai: satu PR yang melanggar **satu** butir tidak boleh di-approve. Bila sebuah butir tidak dapat diverifikasi dari diff, reviewer menulis "TIDAK DAPAT DIVERIFIKASI" — bukan "lulus".

## A. Isolasi data (paling mahal bila salah)

**1. Setiap FK ke tabel company-scoped wajib komposit `(tenant_id, company_id, …)`.**
ADR-008 · Verifikasi: `grep -n "references(" packages/db/src/schema/*.ts` — setiap `references()` ke tabel yang punya `company_id` harus menyertakan `tenant_id`; jalankan `pnpm lint:schema` (L-3) dan pastikan hijau.

**2. Setiap tabel ber-`tenant_id` wajib `ENABLE` + `FORCE ROW LEVEL SECURITY` dan punya policy.**
ADR-029 · Verifikasi: query `SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname IN (…);` — ketiganya `true`; `pnpm lint:schema` L-9 hijau.

**3. Policy RLS wajib memakai `nullif(current_setting('app.<x>', true), '')::uuid`, bukan `current_setting(...)::uuid`.**
ADR-029 · Verifikasi: `grep -rn "current_setting" packages/db/migrations/` — setiap kemunculan harus dibungkus `nullif(..., '')`. Pola tanpa `nullif` = tolak.

**4. Konteks tenant/company di-set dengan `SET LOCAL` di dalam transaksi, tidak pernah `SET` session-level dan tidak pernah di pool.**
ADR-029 · Verifikasi: `grep -rn "SET LOCAL\|set_config" packages/db/src/` — semua di dalam `db.transaction(...)`; `grep -rn "SET app\." ` harus kosong.

**5. `companyProcedure` wajib selalu men-set `app.company_id`; `app.company_id` kosong berarti "semua company dalam tenant".**
ADR-029 · Verifikasi: baca builder di `apps/api/src/trpc/`; setiap procedure company-scoped harus lewat builder itu. Test T-15 harus ada dan lulus.

**6. Urutan 7 langkah pemeriksaan konteks tidak boleh diubah, dan langkah 5 (company milik tenant) tetap terpisah dari langkah 6 (membership company).**
`03-kontrak-trpc.md` §2.1 · Verifikasi: diff pada `apps/api/src/trpc/context.ts` — urutan pemanggilan harus identik dengan prosedur yang sudah ada; dua langkah itu tidak boleh digabung menjadi satu query.

## B. Otorisasi

**7. `permission(...)` dipasang sebagai modifier **setelah** builder konteks, tidak pernah sebagai builder mandiri dan tidak pernah sebagai cek ad-hoc di handler.**
ADR-0036 · Verifikasi: `grep -rn "permission(" apps/api/src/` — setiap kemunculan harus berbentuk `<builder>.use(permission(...))`; `grep -rn "hasPermission\|checkPermission" apps/api/src/routers/` harus kosong.

**8. Role kustom tidak boleh memuat `(permission_key, scope)` yang tidak dimiliki pembuatnya, dan tidak boleh di-assign oleh yang lebih lemah.**
ADR-0032 · Verifikasi: baca `role.create`/`role.update`/`role.assign`; harus ada perbandingan himpunan pada **pasangan** key+scope (bukan key saja). Test P-09, P-10, P-11 lulus.

**9. Permission `is_platform_only` tidak boleh masuk role tenant — ditegakkan trigger, bukan hanya kode.**
ADR-0032 · Verifikasi: `grep -n "role_permissions_platform_guard" packages/db/migrations/` harus ada; test S-03 lulus (insert langsung via psql ditolak).

**10. `platform.event.replay` hanya untuk Platform Super Admin dan tidak pernah diberikan ke role tenant.**
ADR-0038 · Verifikasi: `grep -n "platform.event.replay" docs/contracts/r0/05-matriks-permission.md` — hanya di kolom platform; `grep -rn "platform.event.replay" packages/db/src/seed/` tidak boleh muncul di role tenant mana pun.

## C. Uang, stok, idempotensi

**11. Setiap mutation yang menyentuh uang/stok/jurnal/status dokumen wajib memakai `idempotencyKey` dengan kunci unik `(tenant_id, operation, idempotency_key)`.**
ADR-0030 · Verifikasi: `grep -rn "idempotencyKey" apps/api/src/routers/` — setiap mutation finansial harus memakainya; `grep -n "UNIQUE" packages/db/migrations/*idempotency*` harus memuat ketiga kolom itu.

**12. `request_hash` wajib kanonis (key terurut, `undefined` dibuang, skala angka tetap); payload berbeda dengan key sama harus `IDEMPOTENCY_CONFLICT`, bukan mengembalikan respons lama.**
ADR-0030 · Verifikasi: baca fungsi hash; test T-07 (payload beda, key sama → 409) lulus.

**13. Alur idempotensi wajib memakai `SELECT ... FOR UPDATE` setelah `ON CONFLICT DO NOTHING`; dua request paralel dengan key sama tidak boleh menjalankan service dua kali.**
ADR-0030 · Verifikasi: baca implementasi; test konkurensi (dua request paralel) menghasilkan satu efek.

**14. Semua nominal uang dan quantity adalah `string`/`NUMERIC`, tidak pernah `number`/`float`/`double`/`real`.**
ADR-011 · Verifikasi: `grep -rn "float\|double\|real" packages/db/src/schema/` kosong untuk kolom bisnis; `pnpm lint:schema` L-6 hijau; `grep -rn ": number" apps/api/src/` pada field nominal = tolak.

**15. Outbox ditulis di dalam transaksi domain yang sama; tidak ada event yang ditulis setelah commit.**
ADR-0030, `04-kontrak-event.md` §2 · Verifikasi: `grep -rn "outbox" apps/api/src/` — setiap insert outbox harus berada di dalam `db.transaction(...)` yang sama dengan perubahan domain; test E-01 lulus (rollback → tidak ada baris outbox).

## D. Event

**16. Semua event memakai satu envelope §7.7.1; tidak ada field khusus per event di tingkat atas — semuanya di `payload`.**
`04-kontrak-event.md` §1 · Verifikasi: baca tipe `Envelope`; `grep -rn "event_type" apps/api/src/` — tidak ada objek event yang menambah field di luar envelope.

**17. Setiap consumer wajib idempoten: `INSERT INTO inbox_processed_events ... ON CONFLICT DO NOTHING` sebagai langkah pertama, dan konteks diambil dari envelope bukan payload.**
`04-kontrak-event.md` §5 · Verifikasi: baca setiap consumer; test E-02 lulus (event sama dua kali → efek satu kali).

**18. Nama event hanya dari katalog R0; nama baru = perubahan kontrak, bukan tambahan di PR fitur.**
`04-kontrak-event.md` §3 · Verifikasi: `grep -rn "eventType:\|event_type:" apps/api/src/` — setiap nilai harus ada di tabel katalog §3.

## E. Schema & proses

**19. Sembilan aturan lint L-1…L-9 wajib hijau; allowlist tabel platform murni harus eksplisit di kode, bukan pola nama.**
`06-checklist-dor.md` §5 · Verifikasi: `pnpm lint:schema` hijau di CI; baca allowlist di `scripts/` — harus array literal, bukan regex.

**20. Kontrak tidak boleh diubah untuk menyesuaikan kode. Perubahan kontrak = PR terpisah dengan alasan dan dampak consumer; ambiguitas = `doc-defect`, bukan tafsir sendiri.**
`solva-contract-r0` Aturan 0 · Verifikasi: diff PR — bila menyentuh `docs/contracts/r0/` **dan** kode yang bergantung padanya dalam satu PR, tolak. Bila menyentuh kontrak saja, harus ada alasan tertulis dan tidak boleh ada perubahan isi normatif yang terselubung di antara perubahan status.

## Yang TIDAK termasuk 20 butir ini

- **Bentuk final `TaxCalculator`** — belum disetujui Akuntan (N03). Jangan menilai PR atas dasar §4.3 `06-checklist-dor.md`.
- **Retensi `outbox_events`/`inbox_processed_events`** (DEF-12) — **diputuskan Owner 2026-12-15 dan dikunci di ADR-0042**: `PUBLISHED` 30 hari, `inbox_processed_events` 30 hari, `DEAD_LETTER` sampai di-replay/diputuskan manual. **Wajib dipatuhi.** Penegakannya belum dapat dibuktikan di R0 (test E-12).
- **Keputusan DEF-01, DEF-04, DEF-09, DEF-15** — **DEF-01, DEF-04, DEF-09 diputuskan Owner 2026-12-15 dan dikunci di ADR-0042; DEF-15 disahkan 2026-12-11.** Keempatnya kini **wajib** dipatuhi: kriteria provisioning R0 dipecah (COA/periode/mapping/warehouse di R1a); `module_settings.company_id IS NULL` hanya sah untuk modul `PLATFORM`/`TENANT`; MFA belum terdaftar = `FORBIDDEN` + `details.reason = 'MFA_ENROLLMENT_REQUIRED'` tanpa kode baru di 10.3; katalog permission §2 adalah sumber kebenaran tunggal. (DEF-14 sudah terkunci di ADR-0032 dan **wajib** dipatuhi — lihat butir 8.)
- **DEF-16 dan DEF-17 sudah TIDAK terbuka** — diputuskan Owner 2026-12-15 dan dikunci di **ADR-0041**. Keduanya kini **wajib** dipatuhi: template `Production Manager` ada di R0 dengan `manufacturing.*` ditahan modul `DISABLED`; Finance memegang `audit.read` pada scope `COMPANY` (bukan `TENANT`). PR yang melanggar keduanya boleh ditolak.
