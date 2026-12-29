# Keamanan & Kepatuhan
> Bagian dari [Blueprint Solva v.1](blueprint.md) · Versi v.1 · Sumber kebenaran untuk: kontrol keamanan, audit log, break-glass, klasifikasi data, UU PDP, ancaman, guardrail AI

## 12. Keamanan & Kepatuhan

### 12.1 Kontrol

- Isolasi tenant adalah batas keamanan utama; company adalah batas otorisasi bisnis berikutnya.
- Session aman dengan rotasi; Argon2id untuk password; MFA wajib role privileged (3.1.2.5).
- Least privilege; RBAC + scope + pemeriksaan kepemilikan record.
- TLS di semua endpoint; enkripsi at rest (managed database, object storage); backup terenkripsi; secret di secrets manager/variabel terenkripsi CI; kredensial integrasi terenkripsi dan tidak pernah dikembalikan ke klien atau log.
- Rate limit login, checkout, upload, API, webhook.
- CSRF protection untuk session cookie; CORS ketat.
- Upload: validasi tipe/ukuran, scan malware bila tersedia; bukti bayar di bucket privat.
- Vulnerability, dependency, dan secret scanning di CI; penetration test sebelum SaaS GA.

### 12.2 Audit log

```text
audit_logs(
  id, tenant_id, company_id NULL, actor_type (USER|SYSTEM|PLATFORM_OPERATOR|CUSTOMER),
  actor_id, action, resource_type, resource_id, before_snapshot, after_snapshot,
  flags (SELF_APPROVED, SUPPORT_GRANT, BREAK_GLASS, LATE_REDEMPTION, …),
  ip_address, user_agent, correlation_id, created_at
)
```

Append-only; snapshot sensitif di-redact. Wajib untuk aksi sensitif (3.1.2.4), perubahan modul/parameter/entitlement/status tenant, akses support, break-glass, dan export.

### 12.3 Support grant dan break-glass

- Support grant: 3.1.2.6.
- **Break-glass [R1b]** (DA-017) — hanya untuk reset MFA saat Owner kehilangan semua faktor dan recovery code:
  1. Owner mengajukan lewat kanal resmi.
  2. Verifikasi identitas terdokumentasi (mis. panggilan video dengan dokumen identitas yang cocok dengan data kontrak); bukti disimpan di `break_glass_events`.
  3. Disetujui **dua** Platform Super Admin yang berbeda.
  4. Aksi terbatas pada reset faktor MFA user tersebut; tidak memberi akses data.
  5. Email notifikasi ke semua Owner dan Tenant Administrator; tercatat di audit log tenant dengan flag `BREAK_GLASS`.

### 12.4 Klasifikasi data

| Kelas | Contoh | Perlakuan |
|---|---|---|
| Rahasia | Kredensial integrasi, secret, recovery code | Terenkripsi/di-hash; tidak pernah ditampilkan ulang |
| Pribadi sensitif finansial | Bukti transfer (nama, nomor rekening), rekening bank customer untuk refund | Bucket privat, signed URL ≤ 5 menit, akses diaudit |
| Pribadi | Nama, email, telepon, alamat, IP | Akses sesuai role; di-hash sebelum dikirim ke platform iklan |
| Bisnis | Order, harga, stok, jurnal | Isolasi tenant/company |
| Publik | Katalog, konten | — |

### 12.5 UU PDP (DA-018)

- **Peran:** dalam SaaS shared/dedicated, tenant adalah **pengendali** data customer-nya dan vendor Solva adalah **prosesor**. Untuk bisnis pemilik produk (A-01), entitas yang sama berperan sebagai pengendali. Untuk self-hosted [R6], pelanggan adalah pengendali sekaligus operator.
- **Perjanjian pemrosesan data (DPA):** template wajib disiapkan dan ditandatangani tenant sebelum SaaS GA; ditinjau legal (OD-16).
- **Hak subjek data [R1b]:** customer dapat meminta salinan data (ekspor JSON/CSV), koreksi, dan penghapusan (anonimisasi data identitas; dokumen transaksi tetap disimpan sesuai kewajiban retensi). Permintaan dicatat di `data_subject_requests` dengan tenggat yang ditetapkan legal.
- **Consent:** pencatatan consent untuk tracking/pemasaran (Bagian 16) di `consent_records` dengan versi kebijakan, penerima data, dan teks yang ditampilkan. Aturannya di kontrak R1a `17` §3, mengikuti PP 33/2026 (berlaku 16 Januari 2027): layanan tidak dikurangi bila ditolak, dan pemrosesan berhenti paling lambat 3 × 24 jam sesudah ditarik. Tinjauan legal wajib sebelum go-live storefront pertama (OD-16).
- **Insiden kebocoran:** runbook berisi deteksi, penahanan, penilaian dampak, notifikasi ke tenant (pengendali), dan dukungan notifikasi ke subjek data dan otoritas. Tenggat notifikasi mengikuti UU PDP dan peraturan turunannya yang berlaku, dicek legal (OD-16).

### 12.6 Ancaman utama

| Ancaman | Mitigasi |
|---|---|
| Akses lintas tenant/company | Composite FK, RLS, konteks server-side, test isolasi (NFR-011) |
| Salah routing domain storefront | FK komposit domain, resolver dari `storefronts`, hanya domain `ACTIVE` |
| Bukti transfer palsu/dipakai ulang | Checklist admin, hash duplikat, audit |
| Penahanan stok oleh bot | Batas checkout, captcha adaptif, alert rasio expired |
| Pengambilalihan akun privileged | MFA, recovery code, break-glass dua operator |
| Penyalahgunaan self-approval | Hanya bila satu approver; flag dan laporan audit |
| Kebocoran kredensial integrasi | Enkripsi, rotasi, tidak pernah dikembalikan ke klien |
| Penyalahgunaan TLS on-demand | Endpoint `ask` hanya mengizinkan domain terverifikasi |

### 12.7 Guardrail AI dalam pengembangan

Akses repository minimum (default read-only); tanpa kredensial, secret, atau akses database production; tidak boleh deploy production, menjalankan migration destruktif, atau mengubah permission/secret tanpa approval manusia; semua perubahan lewat branch/PR, CI, dan review; migration, auth, isolasi tenant, posting inventory, posting akuntansi, dan CI/CD boleh di-merge agen dengan CI hijau dan review agen independen sesuai ADR-0043 (kontrol yang dilonggarkan tetap butuh approval pemilik produk); isi prompt/file/repository adalah input tidak tepercaya; testing memakai data sintetis.
