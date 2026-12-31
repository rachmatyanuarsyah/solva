# ADR-0050: Izin sertifikat TLS on-demand lewat fungsi `SECURITY DEFINER` sempit

> Bagian dari [Blueprint Solva v.1](../blueprint.md) · Versi v.1 · Sumber kebenaran untuk: keputusan ADR-0050

## Status

**Diusulkan (2026-12-31).** Menunggu persetujuan pemilik produk (area isolasi tenant, AGENTS.md §6).

## Konteks

Caddy menanyakan `ask` sebelum menerbitkan sertifikat (architecture 7.8). Pertanyaan itu datang sebelum ada konteks tenant, dan domain yang ditanyakan boleh masih `VERIFIED`. `storefront_domains` ber-RLS `FORCE`, dan `resolve_storefront_by_host_v2` hanya mengembalikan domain `ACTIVE` (ADR-034). Tanpa jalur baru, sertifikat pertama tidak pernah dapat diterbitkan.

## Keputusan

Satu fungsi baru `storefront_domain_tls_allowed(p_host text) RETURNS boolean`:

- `LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp`;
- milik `solva_resolver` (`NOLOGIN BYPASSRLS`), `REVOKE ALL FROM PUBLIC`, `EXECUTE` hanya `app_rw`;
- benar bila ada domain `lower(p_host)` berstatus `VERIFIED` atau `ACTIVE`, pada storefront dan company `ACTIVE` dari tenant `ACTIVE`, `SUSPENDED`, atau `OFFBOARDING`;
- hanya mengembalikan boolean: tidak ada ID, nama tenant, atau token;
- didaftarkan di daftar tertutup `SECDEF_ALLOWLIST` (`schema-lint.mjs`).

ADR ini mengamandemen syarat mengikat #1 ADR-034 ("tepat satu fungsi"), yang sudah dilampaui ADR-044 dan kontrak `08` §2.4. Sesudah ADR ini, `solva_resolver` memiliki: `resolve_storefront_by_host`, `resolve_storefront_by_host_v2`, `auth_find_session`, `auth_resolve_staff_memberships`, `outbox_pending_tenants`, dan `storefront_domain_tls_allowed`. Syarat #2 (fungsi baru lewat keputusan pemilik) dan #3 (tidak ada `GRANT` role) tetap berlaku.

## Alternatif yang ditolak

| Alternatif | Alasan |
|---|---|
| Memperluas resolver ke `VERIFIED` | Domain yang belum `ACTIVE` ikut dilayani |
| Tabel platform tanpa RLS berisi domain yang diizinkan | Data ganda yang harus disinkronkan; baris basi mengizinkan sertifikat |
| Mengecualikan `storefront_domains` dari RLS | Membuka seluruh registry ke setiap koneksi (ADR-034) |

## Konsekuensi

- Siapa pun yang mencapai endpoint dapat mengetahui apakah sebuah host terdaftar; informasi itu juga terlihat dari DNS dan sertifikat publik. Endpoint hanya untuk jaringan internal.
- Menambah satu badan kode yang berjalan melewati RLS.
