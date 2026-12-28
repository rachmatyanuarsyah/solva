# Kebutuhan 3.1.2 Identity & Akses
> Bagian dari [Blueprint Solva v.1](../blueprint.md) · Versi v.1 · Sumber kebenaran untuk: FR dan aturan normatif Identity & Akses

#### 3.1.2 Identity & Akses

| ID | Kebutuhan | Prioritas | Rilis |
|---|---|---|---|
| FR-013 | Login staf dengan session aman; MFA wajib untuk role privileged | Must | R0 |
| FR-014 | Recovery code saat enrolment MFA; peringatan bila tenant hanya punya satu Owner | Must | R0 |
| FR-015 | Prosedur break-glass reset MFA oleh dua operator platform | Should | R1b |
| FR-016 | RBAC dengan template role, role kustom, dan resource scope | Must | R0 |
| FR-017 | Company switcher dan resolusi konteks di server | Must | R0 |
| FR-018 | Maker-checker dengan pengecualian satu approver | Must | R1a |
| FR-019 | Support grant berbatas waktu yang disetujui Owner | Should | R1b |
| FR-020 | Role platform terpisah dari role tenant | Must | R0 |

##### 3.1.2.1 Jenis identitas

| Identitas | Tabel | Login ke |
|---|---|---|
| Staf | `users` (global) | Admin SPA |
| Operator platform | `users` + `platform_role_assignments` | Platform console |
| Customer | `customer_accounts` (company-scoped) | Storefront company tersebut |

Session staf, customer, dan platform memakai cookie dan audiens berbeda.

##### 3.1.2.2 Resolusi konteks

| Konteks | Sumber | Validasi |
|---|---|---|
| Tenant (admin) | Membership aktif dari session | Diverifikasi ulang setiap request; tenant `ACTIVE` |
| Company (admin) | Dipilih user dari company yang menjadi haknya | Diverifikasi ulang setiap request |
| Storefront (publik) | `Host` → domain `ACTIVE` → storefront → tenant, company, channel | 3.1.3.1 |
| Customer | Session customer yang terikat ke storefront | Harus sama dengan konteks storefront dari `Host` |
| Worker | Payload outbox/job tepercaya | Pasangan tenant/company divalidasi sebelum akses data |
| Platform | Session operator dengan role platform | Data tenant hanya lewat support grant atau break-glass |

`tenantId`/`companyId` dari payload diabaikan. Company yang bukan milik tenant aktif menghasilkan `FORBIDDEN` tanpa mengungkap keberadaan data.

##### 3.1.2.3 Role dan scope

- Role platform: Platform Super Admin, Platform Support, Platform Billing.
- Template role tenant: Owner, Tenant Administrator, Finance, Inventory Manager, Warehouse Operator, Purchasing, Production Manager [R5], Marketing/Content Editor, Customer Support, Read-only Auditor. Role kustom boleh dibuat dari permission yang tersedia.
- Scope: `TENANT`, `COMPANY`, `BRANCH`, `WAREHOUSE`, `OWN_RECORD`.

##### 3.1.2.4 Aksi sensitif dan maker-checker

Aksi berikut memerlukan permission khusus dan selalu diaudit: verifikasi pembayaran, approval refund, jurnal manual dan reversal, adjustment inventory, approval discrepancy transfer, approval varians harga supplier, posting ke periode `CLOSING`, period close/reopen, posting saldo awal, rebuild proyeksi, perubahan mapping akun, aktivasi/deaktivasi modul pajak, kredensial integrasi, perubahan role/membership, dan export data.

Jika suatu aksi mensyaratkan approver ≠ pembuat, aturan ini berlaku kecuali company hanya memiliki **satu** user aktif yang memegang permission approve tersebut. Dalam kondisi itu self-approval diizinkan, ditandai `SELF_APPROVED` di audit log, dan muncul di laporan audit bulanan.

##### 3.1.2.5 MFA dan pemulihan

- MFA wajib untuk Owner, Tenant Administrator, Finance, dan semua role platform. Staf dengan role itu yang belum memenuhi MFA dapat masuk, tetapi hanya untuk mendaftarkan MFA atau keluar (ADR-0049).
- Saat enrolment, user menerima 10 recovery code sekali pakai (di-hash di database).
- Tenant dengan hanya satu Owner aktif menampilkan peringatan permanen di dashboard yang menyarankan Owner kedua.
- Break-glass [R1b]: Bagian 12.3.

##### 3.1.2.6 Support grant [R1b]

Operator platform tidak memiliki akses data tenant secara default. Akses lewat support grant: diminta operator, disetujui Owner, berlaku maksimal 24 jam (default), read-only kecuali Owner memberi izin tulis. Seluruh akses tercatat dan terlihat di audit log tenant.
