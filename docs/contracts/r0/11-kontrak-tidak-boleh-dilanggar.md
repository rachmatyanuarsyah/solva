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

**15. Outbox ditulis di dalam transaksi domain yang sama; tidak ada event yang ditulis setelah commit; `recorded_at >= occurred_at` ditegakkan `CHECK`.**
ADR-0030, `04-kontrak-event.md` §2, `01-erd-fisik-r0.md` §4.6 (E-07) · Verifikasi: `grep -rn "outbox" apps/api/src/` — setiap insert outbox harus berada di dalam `db.transaction(...)` yang sama dengan perubahan domain; test E-01 lulus (rollback → tidak ada baris outbox); `grep -n "recorded_after_occurred" packages/db/migrations/` harus ada (di `0002`, bukan `0001`).

## D. Event

**16. Semua event memakai satu envelope §7.7.1; tidak ada field khusus per event di tingkat atas — semuanya di `payload`.**
`04-kontrak-event.md` §1 · Verifikasi: baca tipe `Envelope`; `grep -rn "event_type" apps/api/src/` — tidak ada objek event yang menambah field di luar envelope.

**17. Setiap consumer wajib idempoten: `INSERT INTO inbox_processed_events ... ON CONFLICT DO NOTHING` sebagai langkah pertama, dan konteks diambil dari envelope bukan payload.**
`04-kontrak-event.md` §5 · Verifikasi: baca setiap consumer; test E-02 lulus (event sama dua kali → efek satu kali).

**18. Nama event hanya dari katalog R0; nama baru = perubahan kontrak, bukan tambahan di PR fitur.**
`04-kontrak-event.md` §3 · Verifikasi: `grep -rn "eventType:\|event_type:" apps/api/src/` — setiap nilai harus ada di tabel katalog §3.

## E. Schema & proses

**19. Sepuluh aturan lint L-1…L-10 wajib hijau, dan tiga di antaranya harus bermakna persis seperti kontrak: L-4 = FK terpisah `tenant_id → tenants(id)` untuk `company_id` nullable; L-7 = `UNIQUE (tenant_id, company_id, id)`; L-10 = `created_by` pada daftar tertutup. Allowlist tabel platform murni harus literal di kode, bukan pola nama.**
`06-checklist-dor.md` §5 · Verifikasi: `pnpm lint:schema` hijau di CI **dan** fixture negatif `packages/db/tests/lint_violations.sql` membuat lint exit 1. Baca implementasi lint: bila L-4 memeriksa kolom `quantity*` atau L-7 memeriksa RLS, itu **salah aturan** — tolak, walaupun CI hijau. Lint harus membaca `pg_constraint`/`pg_index`, bukan teks migration.

**20. Kontrak tidak boleh diubah untuk menyesuaikan kode. Perubahan kontrak = PR terpisah dengan alasan dan dampak consumer; ambiguitas = `doc-defect`, bukan tafsir sendiri.**
`solva-contract-r0` Aturan 0 · Verifikasi: diff PR — bila menyentuh `docs/contracts/r0/` **dan** kode yang bergantung padanya dalam satu PR, tolak. Bila menyentuh kontrak saja, harus ada alasan tertulis dan tidak boleh ada perubahan isi normatif yang terselubung di antara perubahan status.

## Yang TIDAK termasuk 20 butir ini

- **Bentuk final `TaxCalculator`** — belum disetujui Akuntan (N03). Jangan menilai PR atas dasar §4.3 `06-checklist-dor.md`.
- **Retensi `outbox_events`/`inbox_processed_events`** (DEF-12) — masih terbuka, menunggu PM/Owner.
- **Keputusan DEF-01, DEF-04, DEF-09, DEF-14, DEF-15, DEF-16, DEF-17** — masih terbuka; jangan menolak PR karena tidak memenuhinya, tetapi jangan pula menganggapnya selesai.
- **`created_by` pada tabel yang sudah berisi data** — bentuk akhirnya (backfill vs tetap `NULL`-able) diputuskan N05/N06. Jangan menolak PR karena kolom itu belum `NOT NULL`; **tetapi** jangan menyatakan L-10 lulus bila kolomnya tidak ada sama sekali.
- **Redis/BullMQ** — ADR-007 hanya "Diterima sebagian"; rendering storefront digantikan ADR-015. Jangan menolak PR karena belum ada `bullmq` di `package.json`.
