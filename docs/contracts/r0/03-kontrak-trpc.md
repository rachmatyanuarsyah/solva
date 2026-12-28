# Kontrak tRPC R0

> Bagian dari [Blueprint Solva v.1](../../blueprint.md) · Kontrak R0-01 · Pemilik: Principal Architect
> Turunan dari: 10.1 (batas API), 10.2 (jenis procedure), 10.3 (kode error), 10.4 (idempotency), 3.1.2.2 (resolusi konteks), 3.1.2.3 (role & scope).
> Status: **DRAFT KONTRAK**. Implementasi: R0-09/R0-10/R0-11/R0-13/R0-14.

## 1. Prinsip yang tidak bisa dinegosiasikan

1. **Konteks dari server, bukan dari input.** `tenantId`/`companyId` **tidak pernah** menjadi field input. Bila klien mengirimnya, nilainya dibuang sebelum validasi — bukan ditolak, dibuang (3.1.2.2). Menolak akan membocorkan bahwa field itu bermakna.
2. **Router tipis.** Procedure hanya: parse input → panggil application service → bentuk output. Tidak ada query Drizzle di router.
3. **Entity Drizzle bukan DTO.** Output selalu tipe eksplisit; tidak ada `return row`.
4. **Setiap mutation yang menyentuh uang/stok/jurnal/status dokumen wajib `idempotencyKey`.** Di R0 yang relevan: provisioning, perubahan modul, perubahan parameter, perubahan role/membership.
5. **Pesan error tidak membocorkan** secret, payload provider, atau keberadaan data tenant lain (10.3).

## 2. Enam jenis procedure (10.2)

| # | Builder | Konteks yang dibangun | Gagal bila | Kode error |
|---|---|---|---|---|
| 1 | `storefrontProcedure` | `{ storefront, tenant, company, channel }` dari `Host` | Host tak dikenal; domain bukan `ACTIVE`; tenant `SUSPENDED`/`OFFBOARDING`; storefront `DISABLED` | `NOT_FOUND` (host tak dikenal), `TENANT_SUSPENDED` |
| 2 | `customerProcedure` | `storefrontProcedure` + `{ customerAccountId }` dari session customer | Tidak ada session; session bukan `audience='CUSTOMER'`; session terikat storefront lain | `UNAUTHORIZED`, `FORBIDDEN` |
| 3 | `tenantProcedure` | `{ tenantId, userId, membership }` dari session staf | Tidak ada session; `audience≠'STAFF'`; membership tenant tidak `ACTIVE`; tenant bukan `ACTIVE` | `UNAUTHORIZED`, `FORBIDDEN`, `TENANT_SUSPENDED` |
| 4 | `companyProcedure` | `tenantProcedure` + `{ companyId }` terverifikasi | `companyId` bukan milik tenant; `company_memberships` tidak `ACTIVE`; company bukan `ACTIVE` | `FORBIDDEN` (tanpa mengungkap keberadaan) |
| 5 | `permission(key, scope)` | Menambah pemeriksaan permission + scope pada konteks mana pun | Permission tidak dimiliki; scope tidak mencakup resource | `FORBIDDEN` |
| 6 | `platformProcedure` | `{ userId, platformRoles[] }` dari session platform | `audience≠'PLATFORM'`; tidak ada `platform_role_assignments` aktif | `UNAUTHORIZED`, `FORBIDDEN` |

### 2.1 Urutan pemeriksaan (wajib, berurutan)

```
1. session ada & belum kedaluwarsa & belum dicabut        → UNAUTHORIZED
2. audience cocok dengan builder                          → FORBIDDEN
3. membership tenant ACTIVE                               → FORBIDDEN
4. tenant ACTIVE (bila konteks tenant)                    → TENANT_SUSPENDED
4b. MFA terpenuhi bila role mewajibkannya (ADR-0049)      → FORBIDDEN + details.reason
5. company milik tenant (bila konteks company)            → FORBIDDEN
6. membership company ACTIVE                              → FORBIDDEN
7. permission + scope                                     → FORBIDDEN
8. module ACTIVE (bila procedure milik modul)             → MODULE_DISABLED
9. validasi input                                         → VALIDATION_FAILED / BAD_REQUEST
10. idempotency (bila mutation)                           → IDEMPOTENCY_CONFLICT
11. application service
```

Langkah 5 dan 6 **terpisah dan keduanya wajib**. Ini inti kriteria **[K]** "isolasi company": user dengan membership tenant yang sah tetapi tanpa `company_memberships` untuk Company A harus ditolak, walaupun `tenant_id`-nya benar dan RLS meloloskannya.

**Mengapa membership (3) mendahului status tenant (4)** — m3, hasil review Backend Architect: bila status tenant diperiksa lebih dulu, pemanggil yang **bukan anggota** tenant menerima `TENANT_SUSPENDED` dan bisa menyimpulkan status tenant yang bukan miliknya. Dengan urutan ini, non-anggota selalu menerima `FORBIDDEN` yang seragam dan tidak belajar apa pun tentang tenant itu. Anggota yang sah tetap menerima `TENANT_SUSPENDED` yang informatif — ia memang berhak tahu.

### 2.2 Mengapa langkah 5 mendahului 6

Bila urutannya dibalik, penyerang bisa membedakan "company tidak ada" dari "company ada tapi saya bukan anggota" lewat perbedaan waktu atau pesan. Keduanya harus menghasilkan `FORBIDDEN` yang identik. Kontrak ini menetapkan: **satu pesan, satu kode, untuk kedua kasus.**

## 3. Middleware: resolusi konteks

```ts
// packages/domain/context.ts — kontrak, bukan implementasi
export type Audience = 'STAFF' | 'CUSTOMER' | 'PLATFORM';

export interface RequestContext {
  correlationId: string;      // = audit_logs.correlation_id; satu nama, bukan dua
  audience: Audience;
  userId: string | null;
  tenantId: string | null;
  companyId: string | null;
  storefrontId: string | null;
  customerAccountId: string | null;
  permissions: ReadonlySet<string>;   // "permission:scope" yang dimiliki
  platformRoles: ReadonlySet<string>;
  mfaSatisfied: boolean;
}
```

Aturan pembentukan:

- `tenantId` diambil dari `tenant_memberships` aktif milik `session.userId`, **bukan** dari cookie pilihan tenant. Cookie hanya menyimpan *preferensi*; server memverifikasi bahwa preferensi itu masih sah setiap request.
- `companyId` diambil dari header `X-Company-Id` (atau parameter route), lalu **diverifikasi** terhadap `company_memberships`. Bila tidak sah → `FORBIDDEN`.
- `permissions` dirakit dari `role_assignments` aktif → `role_permissions`, difilter `scope` yang mencakup konteks. Dirakit ulang setiap request; tidak di-cache lintas request pada R0 (volume 20 user aktif, 7 req/detik — cache belum sepadan).
- `SET LOCAL app.tenant_id/app.company_id/app.actor_id/app.audience` di-set **di dalam** transaksi yang membungkus handler, bukan di pool connection. Ini yang mencegah kebocoran konteks antar-request (kriteria **[K]** ketiga).

## 4. Kode error (10.3) — pemetaan ke HTTP dan perilaku klien

| Kode | HTTP | Klien harus | Kapan di R0 |
|---|---|---|---|
| `UNAUTHORIZED` | 401 | Redirect ke login | Session tidak ada/kedaluwarsa |
| `FORBIDDEN` | 403 | Tampilkan "tidak berhak", jangan retry | Membership/permission/scope gagal |
| `NOT_FOUND` | 404 | Tampilkan kosong | Host tak dikenal, resource tidak ada |
| `CONFLICT` | 409 | Muat ulang state | Bentrok versi/unique |
| `BAD_REQUEST` | 400 | Perbaiki input | Input tidak masuk akal |
| `VALIDATION_FAILED` | 422 | Tandai field | Skema input gagal |
| `MODULE_DISABLED` | 409 | Sembunyikan aksi | Procedure modul non-`ACTIVE` |
| `ENTITLEMENT_LIMIT_REACHED` | 409 | Tampilkan batas paket | R1b |
| `TENANT_SUSPENDED` | 403 | Tampilkan status tenant | Tenant `SUSPENDED`/`OFFBOARDING` |
| `INTEGRATION_NOT_CONFIGURED` | 409 | Arahkan ke pengaturan | R3 |
| `PROVIDER_UNAVAILABLE` | 503 | Retry dengan backoff | R3 |
| `IDEMPOTENCY_CONFLICT` | 409 | **Jangan** retry dengan key sama | Key sama, payload beda |
| `INSUFFICIENT_STOCK` | 409 | Tampilkan stok tersedia | R1a |
| `PERIOD_CLOSED` | 409 | Tampilkan periode | R1b |
| `ACCOUNT_MAPPING_MISSING` | 409 | Arahkan ke mapping | R1a |
| `CONTROL_ACCOUNT_LOCKED` | 409 | Tolak jurnal manual | R1a |
| `INVALID_STATE_TRANSITION` | 409 | Muat ulang state | R0 (provisioning), R1a |
| `OVER_RECEIPT` | 409 | Batasi qty | R1b |
| `REVERSAL_NOT_ALLOWED` | 409 | Tampilkan alasan | R1b |
| `CONCURRENCY_RETRY_EXHAUSTED` | 503 | Retry manual | R1a |
| `PRICE_CHANGED` | 409 | Tampilkan harga baru | R1a |
| `POLICY_REVIEW_REQUIRED` | 409 | Arahkan ke PM/Owner | **R0** (tenant kedua) |
| `POLICY_APPROVAL_REQUIRED` | 409 | Arahkan ke Owner | R1a |
| `UNPAID_ORDER_LIMIT_REACHED` | 409 | Arahkan selesaikan order | R1a |
| `QTY_LIMIT_EXCEEDED` | 409 | Batasi qty | R1a |
| `OPENING_BALANCE_NOT_ALLOWED` | 409 | Tampilkan alasan | R1a |
| `TAX_ACTIVATION_INCOMPLETE` | 409 | Tampilkan syarat kurang | R1b |
| `PROOF_REQUIRED` | 409 | Minta bukti | R1a |
| `INTERNAL_ERROR` | 500 | Tampilkan "terjadi kesalahan", sertakan `correlationId` | **R0** — catch-all untuk exception tak tertangani |
| `RATE_LIMITED` | 429 | Hormati `Retry-After`, backoff | **R0** — `auth.login`, `auth.mfa.verify`, `auth.mfa.useRecoveryCode` (per email/challenge/user; plus per alamat klien `auth.ip`, ADR-0045); `auth.mfa.enroll`, `auth.mfa.confirm` (per user) |

**Mengapa dua kode ini wajib ada (M1):** tanpa `INTERNAL_ERROR`, setiap exception tak tertangani harus dipetakan ke kode yang salah makna — dan kode yang salah makna akan ditangani klien dengan cara yang salah. Tanpa `RATE_LIMITED`, rate limit pada endpoint login (yang sudah dinyatakan di arsitektur) tidak punya cara memberi tahu klien untuk menunggu. Keduanya adalah kode R0, bukan R1a.

**Bentuk error wire** (satu bentuk untuk semua kode):

```ts
interface AppErrorShape {
  code: ErrorCode;            // dari daftar 10.3 + INTERNAL_ERROR + RATE_LIMITED
  message: string;            // bahasa Indonesia, aman ditampilkan
  correlationId: string;      // = audit_logs.correlation_id, untuk support
  details?: Record<string, unknown>;  // hanya field-level untuk VALIDATION_FAILED
}
```

`details` **dilarang** memuat: nama tabel, SQL, stack trace, ID tenant lain, payload provider. Untuk `VALIDATION_FAILED`, `details` hanya `{ fieldErrors: { [path]: string[] } }`.

## 5. Procedure R0

Hanya procedure yang dibutuhkan untuk membuktikan R0. Semua yang lain menunggu rilisnya.

### 5.1 Platform

| Procedure | Builder | Permission | Input | Output | Idempotency |
|---|---|---|---|---|---|
| `platform.tenant.provision` | `platformProcedure` | `PLATFORM_SUPER_ADMIN` | `{ tenantSlug, tenantName, planCode, company: { legalName, displayName, timezone?, fiscalYearStartMonth? }, owner: { email, displayName } }` | `{ tenantId, companyId, storefrontId, primaryDomain, created: boolean }` | **Wajib** `idempotencyKey` |
| `platform.tenant.get` | `platformProcedure` | `PLATFORM_SUPER_ADMIN` \| `PLATFORM_SUPPORT` | `{ tenantId }` | `TenantSummary` | — |
| `platform.tenant.list` | `platformProcedure` | `PLATFORM_SUPER_ADMIN` \| `PLATFORM_SUPPORT` \| `PLATFORM_BILLING` | `{ cursor?, limit? }` | `{ items, nextCursor }` | — |

`platform.tenant.provision` adalah CLI di R0 (3.1.1.5), bukan endpoint publik. Kontraknya tetap sama supaya R1b bisa memindahkannya ke console tanpa mengubah service.

**Perilaku idempotensi provisioning** (kriteria **[K]** keempat):

- Key sama + payload sama → kembalikan `{ ...hasil, created: false }`, tanpa menulis apa pun.
- Key sama + payload beda → `IDEMPOTENCY_CONFLICT`.
- Key beda + `tenantSlug` sudah ada → `CONFLICT` (bukan membuat tenant kedua).
- Provisioning berjalan dalam **satu transaksi**; kegagalan di tengah tidak meninggalkan tenant setengah jadi.
- Tenant kedua (bukan tenant pertama) → `POLICY_REVIEW_REQUIRED` sampai ada `posting_policy_versions` berstatus `ACCOUNTANT_REVIEWED` (3.1.1.5, 3.1.15.11).

### 5.2 Modul & parameter (FR-006, FR-007)

| Procedure | Builder | Permission | Input | Output |
|---|---|---|---|---|
| `modules.list` | `companyProcedure` | `module.read` | `{}` | `{ modules: [{ key, state, scope, isDisableable, availableFrom }] }` |
| `modules.setState` | `companyProcedure` + `permission('module.manage','COMPANY')` | `module.manage` | `{ moduleKey, state: 'ACTIVE'\|'DISABLED', idempotencyKey }` | `{ moduleKey, state, changedAt }` |
| `config.list` | `companyProcedure` | `config.read` | `{ scope?: 'TENANT'\|'COMPANY'\|'STOREFRONT' }` | `{ parameters: [{ key, value, defaultValue, source, updatedAt }] }` |
| `config.setParameter` | `companyProcedure` + `permission('config.manage','COMPANY')` | `config.manage` | `{ parameterKey, value, idempotencyKey }` | `{ parameterKey, value, version }` |

Aturan yang mengikat:

- `modules.setState` menolak `moduleKey` yang tidak ada di `module_definitions` → `VALIDATION_FAILED` (bukan `NOT_FOUND`, karena ini kesalahan input, bukan resource hilang).
- Menonaktifkan modul yang `is_disableable = false` (`accounting.basic`) → `FORBIDDEN` dengan pesan yang menyebut aturannya.
- `config.setParameter` menolak key yang tidak terdaftar → `VALIDATION_FAILED`. Validasi nilai memakai `config_parameter_definitions.validation`; gagal → `VALIDATION_FAILED` dengan `fieldErrors`.
- Setiap perubahan menulis `audit_logs` **dalam transaksi yang sama** dan menerbitkan `module.state_changed` / `config.parameter_changed` ke outbox.
- Perubahan tidak berlaku surut: transaksi berjalan memakai snapshot konfigurasi (3.1.1.7).

### 5.3 Identitas & akses (FR-013, FR-014, FR-016, FR-017, FR-020)

| Procedure | Builder | Permission | Input | Output |
|---|---|---|---|---|
| `auth.login` | publik (rate-limited) | — | `{ email, password, audience: 'STAFF'\|'PLATFORM' }` | `{ mfaRequired: boolean, challengeToken? }` atau session cookie |
| `auth.mfa.verify` | publik + `challengeToken` | — | `{ challengeToken, totpCode }` | session cookie |
| `auth.mfa.enroll` | `tenantProcedure` | — (semua staf) | `{ currentPassword?, currentTotpCode? }` — `currentPassword` wajib bila MFA belum aktif (ADR-0045); `currentTotpCode` wajib bila MFA sudah aktif (ADR-0044) | `{ otpauthUri, recoveryCodes: string[] }` — **sekali tampil** |
| `auth.mfa.confirm` | `tenantProcedure` | — (semua staf) | `{ totpCode }` — kode dari secret **baru** | `{ confirmed: true }` (ADR-0044) + session cookie baru bila sesi pemanggil belum memenuhi MFA (ADR-0049) |
| `auth.mfa.useRecoveryCode` | publik + `challengeToken` | — | `{ challengeToken, recoveryCode }` | session cookie + `{ remainingCodes }` |
| `auth.logout` | semua | — | `{}` | `{ ok: true }` |
| `auth.session.list` | `tenantProcedure` | — | `{}` | `{ sessions: [{ id, audience, issuedAt, lastSeenAt, current }] }` |
| `auth.session.revoke` | `tenantProcedure` | — | `{ sessionId }` | `{ ok: true }` |
| `context.switchCompany` | `tenantProcedure` | — | `{ companyId }` | `{ companyId, permissions }` |
| `context.me` | `tenantProcedure` | — | `{}` | `{ user, tenant, companies[], activeCompanyId, permissions[], mfaSatisfied, mfaRequired, mfaEnrolled, singleOwnerWarning }` (ADR-0049) |
| `rbac.role.list` | `tenantProcedure` + `permission('role.read','TENANT')` | `role.read` | `{ includeTemplates? }` | `{ roles: [{ id, key, name, isTemplate, permissions[] }] }` |
| `rbac.role.create` | `tenantProcedure` + `permission('role.manage','TENANT')` | `role.manage` | `{ key, name, permissions: [{ key, scope }] }` | `{ roleId }` |
| `rbac.role.update` | idem | `role.manage` | `{ roleId, name?, permissions? }` | `{ roleId }` |
| `rbac.assignment.grant` | `tenantProcedure` + `permission('role.assign','TENANT')` | `role.assign` | `{ userId, roleId, scopeType, companyId?, branchId?, warehouseId? }` | `{ assignmentId }` |
| `rbac.assignment.revoke` | idem | `role.assign` | `{ assignmentId }` | `{ ok: true }` |
| `membership.list` | `tenantProcedure` + `permission('membership.read','TENANT')` | `membership.read` | `{ companyId? }` | `{ members[] }` |
| `membership.invite` | `tenantProcedure` + `permission('membership.manage','TENANT')` | `membership.manage` | `{ email, displayName, companyIds[], roleId }` | `{ userId, invitationSent }` |

**`auth.mfa.enroll` — kontrak yang mudah salah:**

- Mengembalikan 10 recovery code **plaintext sekali**, lalu hanya hash yang disimpan. Tidak ada procedure yang bisa membacanya kembali.
- Enrolment ulang **mencabut** batch lama (`mfa_recovery_codes` batch sebelumnya ditandai tidak berlaku) — bukan menambah 10 kode baru di samping yang lama.
- **ADR-0044:** `auth.mfa.enroll` hanya membuat enrolment **tertunda**. Secret baru dan batch recovery code baru berlaku setelah `auth.mfa.confirm` menerima kode dari secret baru (berlaku 15 menit); sampai itu, secret dan batch lama tetap berlaku dan `users.mfa_enrolled_at` tidak berubah. Bila MFA sudah aktif, `auth.mfa.enroll` wajib membawa `currentTotpCode` yang sah (step-up) — cookie session saja tidak cukup untuk mengganti faktor.
- **ADR-0049:** sesi staf yang belum memenuhi MFA dan memegang role wajib MFA di `tenantProcedure`/`companyProcedure`/route unggah staf hanya boleh memanggil `context.me`, `auth.mfa.enroll`, dan `auth.mfa.confirm`; selebihnya `FORBIDDEN` dengan `details.reason` `MFA_ENROLLMENT_REQUIRED` atau `MFA_VERIFICATION_REQUIRED`. `auth.mfa.confirm` menerbitkan sesi baru yang memenuhi MFA dan mencabut sesi lama yang belum.
- **ADR-0045:** enrolment MFA pertama wajib `currentPassword`; `auth.login`, `auth.mfa.verify`, `auth.mfa.useRecoveryCode` juga dibatasi per alamat klien (100 / 5 menit), alamat dari `X-Forwarded-For` hanya bila datang dari proxy tepercaya.
- **ADR-0044:** kode TOTP yang sudah dipakai ditolak (anti-replay). Kegagalan faktor kedua berturut-turut (TOTP atau recovery code) mengunci MFA user sementara; jawaban tetap `UNAUTHORIZED` yang sama.
- `auth.mfa.useRecoveryCode` menandai `used_at` pada kode yang cocok, dalam transaksi yang sama dengan pembuatan session. Kode yang sudah dipakai → `UNAUTHORIZED` (bukan `FORBIDDEN`; jangan membedakan "salah" dari "sudah dipakai").
- `context.me` mengembalikan `singleOwnerWarning: true` bila tenant hanya punya satu `users` aktif dengan role `OWNER` (FR-014). Ini peringatan, bukan blokir.

**`context.switchCompany` — kriteria [K] isolasi company:**

- `companyId` **wajib** ada di `company_memberships` aktif milik user. Bila tidak → `FORBIDDEN`, pesan identik dengan "company tidak ada".
- Procedure ini **tidak** mengubah `tenantId`. Company dari tenant lain tidak bisa dipilih karena `company_memberships` terikat `(tenant_id, company_id)`.
- Output `permissions` adalah hasil rakitan ulang untuk company itu — bukan subset dari company sebelumnya.

### 5.4 Audit

| Procedure | Builder | Permission | Input | Output |
|---|---|---|---|---|
| `audit.list` | `tenantProcedure` + `permission('audit.read','TENANT')` | `audit.read` | `{ companyId?, actorId?, action?, from, to, cursor?, limit? }` | `{ items[], nextCursor }` |

> Sejak R1a: scope `COMPANY` (Finance) diterima dan dibatasi ke company aktif (ADR-0041); bentuk lengkapnya di kontrak R1a [`16`](../r1a/16-kontrak-audit-ekspor.md) §3.

`audit.list` **tidak** mengembalikan `before_snapshot`/`after_snapshot` mentah; snapshot di-redact di service sebelum keluar (12.2). Field yang di-redact: hash password, hash recovery code, token, secret integrasi.

## 6. Idempotency — bentuk record dan alur

Bentuk record ada di `idempotency_records` (lihat ERD §4.5). Alur:

```
BEGIN;
  INSERT INTO idempotency_records (tenant_id, company_id, operation, idempotency_key,
                                   request_hash, status, expires_at)
  VALUES (..., 'IN_PROGRESS', now() + interval '24 hours')
  ON CONFLICT (tenant_id, operation, idempotency_key) DO NOTHING
  RETURNING id;

  -- tidak ada baris kembali → key sudah ada
  SELECT status, request_hash, response_status, response_body
    FROM idempotency_records
   WHERE tenant_id = ... AND operation = ... AND idempotency_key = ...
   FOR UPDATE;

  -- request_hash beda            → ROLLBACK, IDEMPOTENCY_CONFLICT
  -- status = 'COMPLETED'         → ROLLBACK, kembalikan response_body asli
  -- status = 'IN_PROGRESS'       → tunggu locked_until; habis → CONCURRENCY_RETRY_EXHAUSTED
  -- status = 'FAILED'            → boleh dicoba ulang (update ke IN_PROGRESS)

  -- lanjut: jalankan service, lalu
  UPDATE idempotency_records
     SET status='COMPLETED', response_status=..., response_body=..., resource_id=...
   WHERE id = ...;
COMMIT;
```

**`request_hash`** = SHA-256 dari JSON kanonis: key diurutkan, `undefined` dibuang, angka diformat dengan skala tetap (uang 4 desimal, qty 6 desimal). Tanpa kanonikalisasi, dua payload yang sama secara semantik akan dianggap berbeda dan menghasilkan `IDEMPOTENCY_CONFLICT` palsu.

**`expires_at`** default 24 jam. Setelah lewat, job pembersihan menghapus record; key yang sama setelah itu dianggap baru. Untuk operasi yang efeknya tidak boleh berulang selamanya (provisioning), `expires_at` diset 30 hari.

## 7. Yang harus diuji (R0-17)

| ID | Uji | Kriteria |
|---|---|---|
| T-01 | `tenantId`/`companyId` disisipkan ke payload setiap procedure | Nilai diabaikan; hasil sama seperti tanpa field itu |
| T-02 | User tenant A memanggil procedure dengan `companyId` tenant B | `FORBIDDEN`, pesan identik dengan company tak ada |
| T-03 | User dengan membership tenant tapi tanpa `company_memberships` | `FORBIDDEN` pada `companyProcedure` |
| T-04 | Session `audience='CUSTOMER'` memanggil `tenantProcedure` | `FORBIDDEN` |
| T-05 | Session `audience='PLATFORM'` memanggil `companyProcedure` | `FORBIDDEN` |
| T-06 | `platform.tenant.provision` dua kali, key sama, payload sama | Satu tenant; `created:false` pada panggilan kedua |
| T-07 | `platform.tenant.provision` dua kali, key sama, payload beda | `IDEMPOTENCY_CONFLICT` |
| T-08 | 20 panggilan paralel `provision` dengan key sama | Tepat satu tenant |
| T-09 | `auth.mfa.useRecoveryCode` dengan kode yang sudah dipakai | `UNAUTHORIZED` |
| T-10 | `context.me` pada tenant dengan satu Owner | `singleOwnerWarning: true` |
| T-11 | `modules.setState` untuk modul tak terdaftar | `VALIDATION_FAILED` |
| T-12 | `config.setParameter` untuk key tak terdaftar | `VALIDATION_FAILED` |
| T-13 | `modules.setState` menonaktifkan `accounting.basic` | `FORBIDDEN` |
| T-14 | `context.switchCompany` ke company tenant lain | `FORBIDDEN` |
| T-15 | `SET LOCAL` tidak bocor antar-request | Dua request paralel dengan tenant berbeda tidak saling melihat |
| T-16 | Non-anggota memanggil procedure pada tenant `SUSPENDED` | `FORBIDDEN` (bukan `TENANT_SUSPENDED`) — tidak membocorkan status tenant (m3) |
| T-17 | Exception tak tertangani | `INTERNAL_ERROR` 500 dengan `correlationId`, tanpa stack trace di `details` (M1) |
| T-18 | 11 panggilan `auth.login` berturut-turut | `RATE_LIMITED` 429 dengan `Retry-After` (M1) |
| T-19…T-23 | Penegakan MFA wajib | ADR-0049, bagian Acceptance test |

## 8. Ambiguitas

| ID | Temuan | Usulan |
|---|---|---|
| DEF-07 | 10.2 tidak menetapkan apakah `permission(...)` adalah builder tersendiri atau modifier. Kontrak ini memperlakukannya sebagai **modifier** yang dipasang di atas builder konteks | Konfirmasi di ADR R0-02 |
| DEF-08 | 10.4 mewajibkan `idempotencyKey` untuk "status dokumen", tetapi tidak menetapkan TTL record | Kontrak: 24 jam default, 30 hari untuk provisioning |
| DEF-09 | Tidak ada kode error untuk "MFA belum terdaftar padahal wajib" | Usul: `FORBIDDEN` dengan `details.reason='MFA_ENROLLMENT_REQUIRED'`, atau tambah kode baru lewat ADR |
| DEF-10 | `auth.login` untuk `audience='CUSTOMER'` tidak dijelaskan (customer login lewat storefront) | Kontrak R0 hanya melayani `STAFF`/`PLATFORM`; customer login masuk R1a |
| DEF-18 | 10.3 tidak punya kode catch-all maupun kode rate limit | **Diselesaikan di kontrak:** `INTERNAL_ERROR` (500) + `RATE_LIMITED` (429) ditambahkan (M1). Karena 10.3 adalah sumber kebenaran, penambahan ini perlu disahkan lewat ADR-0033 |
