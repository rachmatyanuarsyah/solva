# Doc-defect R1a

> Bagian dari [R1a Technical Contract Pack](README.md) · Status: DRAFT

Celah atau ketidakjelasan dokumen yang ditemukan saat menyusun kontrak. Setiap baris punya **keputusan default** yang dipakai kontrak; pemilik produk dapat mengubahnya lewat PR `docs`. Tidak ada baris yang menyentuh keputusan terbuka OD.

| ID | Temuan | Sumber | Keputusan default di kontrak | Perlu keputusan pemilik? |
|---|---|---|---|---|
| DEF-R1A-01 | `data-model.md` 9.3 hanya mendaftar nama tabel katalog dan pricing; tidak ada schema fisik | 9.3, 9.6 | Schema fisik ditetapkan di `01-erd-katalog-pricing.md`; ringkasannya dimasukkan ke `data-model.md` setelah slice 1 di-merge | Tidak |
| DEF-R1A-02 | SEO 15.1 menyebut slug kategori "unik per storefront", sedangkan katalog company-scoped dan satu company dapat punya beberapa storefront | 15.1, 3.1.1.2 | Slug unik per company (lebih ketat) — K-1 | Tidak |
| DEF-R1A-03 | 3.1.5.1 menyebut "effective date" tanpa tipe | 3.1.5.1 | `timestamptz` dengan rentang `[)` — K-2 | Tidak |
| DEF-R1A-04 | FR-133 (optimasi gambar, alt text) menyebut media produk, sedangkan `media_assets`/`media_renditions` ada di modul CMS | 3.1.18, 9.3 | `product_media` menyimpan `object_key` + `alt_text`; rendisi milik CMS (slice S2) — K-4 | Tidak |
| DEF-R1A-05 | Larangan ubah `track_inventory` setelah ada movement tidak bisa ditegakkan database sebelum `inventory_movements` ada | 3.1.4 | Ditegakkan aplikasi di slice 1 (INV-C1); wajib jadi trigger di slice S3 | Tidak |
| DEF-R1A-06 | 3.1.5.1 tidak menyebut berapa price list ACTIVE yang boleh ada per slot (default/channel) | 3.1.5.1 | Maksimal satu ACTIVE per slot; aktivasi baru mengarsipkan yang lama (INV-P1) | Tidak |
| DEF-R1A-07 | Perubahan slug produk mewajibkan redirect otomatis (FR-131) tetapi tabel `redirects` baru dibuat di slice S2 | 3.1.18, 15.1 | Sampai S2, slug produk `ACTIVE` tidak dapat diubah (INV-C3) | Tidak |
| DEF-R1A-08 | Policy RLS tabel R0 (`0001`) memakai `WITH CHECK` yang hanya membandingkan `tenant_id`: dengan konteks company A1, `INSERT` ke company A2 dalam tenant yang sama lolos (ditemukan review independen R1a-02) | `0001_tenancy_core.sql` RLS company-scoped | Tabel baru sejak `0006` memakai `WITH CHECK` yang juga membatasi company. Tabel R0 diperketat lewat migration tersendiri dengan uji, dilacak di issue terpisah. **Selesai:** `0008_r0_with_check_company.sql` menyamakan `WITH CHECK` dengan `USING` di 14 tabel R0; uji W-01…W-09 (`tests/0008_r0_with_check_company.test.mjs`); contoh pola di kontrak R0 `01` §RLS diperbarui. Contoh kode di ADR-0029 masih memuat pola lama — ADR tidak diedit (AGENTS.md §3); acuan pola adalah kontrak R0 `01` dan migration `0008` | Tidak (pengetatan, bukan pelonggaran) |
| DEF-R1A-09 | 9.1 menyebut `created_by` "nullable untuk system actor", sedangkan L-10 menuntut `NOT NULL` untuk tabel daftar tertutup | data-model 9.1, A-1 | Perubahan oleh sistem (R2 repricing, R3 sinkronisasi) memakai id aktor sistem yang tercatat, bukan NULL | Tidak |
