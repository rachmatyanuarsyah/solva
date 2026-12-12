# R0-12 — Layar R0 (SCR-001, SCR-002, SCR-003)

> Bagian dari [Blueprint Solva v.1](../../blueprint.md) · Task R0-12 · Pemilik: Frontend
> Turunan dari: `docs/design-system.md` §14.1–14.3, `06-checklist-dor.md` §9, `03-kontrak-trpc.md` §5, ADR-015.
> Status: **DIIMPLEMENTASIKAN** di `apps/web` (Admin SPA). Storefront **tidak** disentuh (R1a).

## 1. Apa yang dibangun

| SCR     | Layar                        | Berkas                               | Procedure yang dipakai                                                                                |
| ------- | ---------------------------- | ------------------------------------ | ----------------------------------------------------------------------------------------------------- |
| SCR-001 | Login, MFA, recovery code    | `apps/web/src/screens/login.tsx`     | `auth.login`, `auth.mfa.verify`, `auth.mfa.useRecoveryCode`                                           |
| SCR-002 | Dashboard + company switcher | `apps/web/src/screens/dashboard.tsx` | `context.me`, `context.switchCompany`                                                                 |
| SCR-003 | Pengguna, role, scope        | `apps/web/src/screens/users.tsx`     | `membership.list`, `membership.invite`, `rbac.role.list`, `rbac.role.create`, `rbac.assignment.grant` |

Fondasi bersama:

- `apps/web/src/lib/trpc.ts` — klien tRPC (bentuk wire v10), satu bentuk error.
- `apps/web/src/lib/errors.ts` — 30 kode wire §4 + 3 kode klien.
- `apps/web/src/lib/contracts.ts` — tipe salinan §5, tanpa field karangan.
- `apps/web/src/lib/session.tsx` — konteks sesi di memori; **tidak menyentuh localStorage**.
- `apps/web/src/components/states.tsx` — loading, kosong, error, tanpa izin.
- `apps/web/src/styles.css` — token design system §14.1.

## 2. State per layar (DoR §17.5 butir 9)

| State      | SCR-001                                                            | SCR-002                                     | SCR-003                                                             |
| ---------- | ------------------------------------------------------------------ | ------------------------------------------- | ------------------------------------------------------------------- |
| Loading    | tombol + spinner, form dinonaktifkan                               | `LoadingState` saat `context.me` berjalan   | `TableSkeleton` per panel                                           |
| Kosong     | form awal (tanpa pesan)                                            | "Tidak ada company"                         | "Belum ada anggota" / "Belum ada role"                              |
| Error      | banner + `correlationId`, `RATE_LIMITED` menghormati `Retry-After` | `ErrorState` + coba lagi                    | `ErrorState` per panel + coba lagi                                  |
| Tanpa izin | `FORBIDDEN`/`TENANT_SUSPENDED` → "Akses ditolak"                   | `PermissionState` bila `context.me` menolak | `PermissionState` per panel; nav terkunci bila permission tidak ada |

## 3. Endpoint yang hilang (dilaporkan, tidak dikarang)

| Endpoint dibutuhkan       | Layar   | Akibat hari ini                                                                                                                             |
| ------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `dashboard.actionQueue`   | SCR-002 | Panel "Perlu tindakan" menampilkan state "belum tersedia". Tidak ada angka contoh.                                                          |
| `rbac.permission.list`    | SCR-003 | Editor role tidak bisa memilih permission; role dibuat tanpa permission. Katalog adalah data di tabel `permissions`, bukan salinan dokumen. |
| `org.branch.list`         | SCR-003 | Scope `BRANCH` tidak bisa dipilih.                                                                                                          |
| `org.warehouse.list`      | SCR-003 | Scope `WAREHOUSE` tidak bisa dipilih.                                                                                                       |
| `rbac.assignment.list`    | SCR-003 | Pemberian role yang sudah ada tidak bisa ditampilkan/dicabut dari UI.                                                                       |
| `auth.mfa.enroll` (layar) | SCR-001 | Enrolment MFA belum punya layar; procedure-nya ada di kontrak, tetapi alur "MFA wajib belum terdaftar" (DEF-09) belum diputuskan.           |

## 4. Yang sengaja TIDAK dibangun

- **Storefront** (`apps/storefront`) — ADR-015, R1a. Tidak ada berkas yang dibuat.
- **"Ingat saya"** yang mengubah masa sesi — kebijakan auth belum ada (H4).
- **Alur MFA alternatif** (SMS/email OTP) — kontrak hanya TOTP + recovery code (H4).
- **Router library** — tiga layar R0 tidak sepadan dengan dependensi baru; navigasi memakai state, URL tidak berubah.

## 5. Konfirmasi

- Tidak ada logika uang/stok di klien: tidak ada perhitungan nominal, qty, atau jurnal di `apps/web`.
- Tidak ada PII di `localStorage`: modul sesi tidak memanggil `localStorage`/`sessionStorage`/`document.cookie`.
- Tidak ada data mock/hardcode di aplikasi. Data contoh hanya dipakai di harness uji Playwright di luar repo untuk memverifikasi state.
