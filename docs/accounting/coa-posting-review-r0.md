# Catatan Pemeriksaan COA & Kebijakan Posting v1 — R0-21

> Status: **CATATAN PEMERIKSAAN AGEN AI — BUKAN PENGESAHAN AKUNTAN**
> Tanggal: 2026-12-16 · Rujukan: Blueprint v.1.2 §3.1.15.11, Lampiran B, Lampiran C.2
> Sumber yang diperiksa: `docs/accounting/coa-template.md`, `docs/requirements/15-akuntansi.md` §3.1.15.4–3.1.15.5, `docs/accounting/posting-signoff-checklist.md`

## 1. Apa yang diperiksa

Pemeriksaan mekanis atas dua berkas kontrak akuntansi R0:

- **Lampiran B — COA template** (`docs/accounting/coa-template.md`): 54 akun, 7 akun header, 29 mapping purpose.
- **Kebijakan posting versi 1** (`docs/requirements/15-akuntansi.md` §3.1.15.4): P-01…P-19 dan S-01…S-08.

## 2. Hasil pemeriksaan

| # | Butir | Hasil |
|---|---|---|
| 1 | Kode akun unik, format `K-NNNN` | ✅ 54 kode, 0 duplikat |
| 2 | Akun header tidak dipetakan ke purpose | ✅ 7 header (`1-0000`, `2-0000`, `3-0000`, `4-0000`, `5-0000`, `6-0000`, `8-0000`), semuanya `—` |
| 3 | Setiap purpose di kebijakan posting punya akun di COA | ✅ seluruh purpose yang dirujuk P-01…P-19 / S-01…S-08 terpetakan |
| 4 | Control account sesuai §3.1.15.5 | ✅ 9 akun: `1-1300` ACCOUNTS_RECEIVABLE, `1-1400` INVENTORY, `1-1410` INVENTORY_IN_TRANSIT, `2-1100` ACCOUNTS_PAYABLE, `2-1200` GRNI, `2-1300` CUSTOMER_DEPOSIT, `2-1310` UNIQUE_CODE_CLEARING, `2-1320` SHIPPING_PASS_THROUGH, `2-1330` REFUND_PAYABLE |
| 5 | Satu akun control tidak dipetakan ke purpose non-control | ✅ tidak ada |
| 6 | `BANK` dipetakan ke lebih dari satu akun | ⚠️ `1-1100` Kas dan `1-1201` Bank — sesuai §3.1.15.5 ("`BANK` per `cash_bank_account`"), tetapi template hanya membuat **satu** akun bank contoh; nama dan nomor rekening wajib diisi tenant |
| 7 | Purpose di COA yang tidak muncul di tabel kebijakan | ℹ️ `INVENTORY_IN_TRANSIT`, `INVENTORY_TRANSFER_LOSS`, `ROUNDING_DIFFERENCE` (dirujuk §3.1.15.5, bukan tabel P/S); `SYSTEM` adalah aktor, bukan purpose |
| 8 | Token di tabel kebijakan yang bukan purpose | ℹ️ `PAID`, `RESTOCK`, `QUARANTINE` adalah status/aksi, bukan mapping purpose |

## 3. Butir yang perlu perhatian Owner / Akuntan

1. **Kebijakan posting v1 belum punya berkas berversi tersendiri.** Teksnya hidup di `docs/requirements/15-akuntansi.md` §3.1.15.4. Tabel `posting_policy_versions` (yang menyimpan `review_status = ACCOUNTANT_REVIEWED`) **belum ada di skema R0** — ia tabel R1a. Karena itu status `ACCOUNTANT_REVIEWED` **tidak dapat dicatat di database pada R0**; pengesahan R0-21 hanya bisa berupa catatan tertulis.
2. **Nama akun bank masih placeholder** (`1-1201 Bank — (isi nama bank dan nomor rekening)`). Wajib diisi sebelum go-live R1a.
3. **`BANK` multi-akun** menuntut `cash_bank_account` per akun; di R0 tabel itu belum ada (R1a). Tidak menghalangi R0, tetapi mapping R1a harus dibuat per akun bank.
4. **Contoh jurnal C.3** belum diuji di staging — staging belum ter-deploy (lihat laporan gate R0-19 v7).

## 4. Batas catatan ini

- Ini **bukan** `ACCOUNTANT_REVIEWED`. Status review akuntan atas kebijakan posting v1 tetap **belum ada**; hanya Akuntan Perusahaan Senior yang dapat memberikannya.
- Tidak ada perubahan pada `docs/contracts/r0/`.
- Tidak ada akses production, tidak ada secret, tidak ada data customer nyata.
